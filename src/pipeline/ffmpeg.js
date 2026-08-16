'use strict';

/**
 * ffmpeg / ffprobe 封装：
 * - 探测视频尺寸与帧率（ffprobe 优先，失败回退 ffmpeg stderr 解析）
 * - 逐帧读取原始 RGB24 数据（管道输出）
 * - 启动编码器（管道输入），输出 H.264 + AAC + faststart
 * - 压缩视频（CRF 28 / preset medium）
 */
const { spawn } = require('child_process');
const fs = require('fs');

function makeCancelledError() {
  const err = new Error('已取消');
  err.name = 'AbortError';
  err.cancelled = true;
  return err;
}

function runCapture(bin, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => {
      stdout += c.toString();
      if (stdout.length > 1e6) stdout = stdout.slice(-1e6);
    });
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > 1e6) stderr = stderr.slice(-1e6);
    });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`命令超时: ${bin}`));
    }, timeoutMs);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${bin} 退出码 ${code}: ${stderr.slice(-2000)}`));
      }
    });
  });
}

function formatFps(fps) {
  if (!isFinite(fps) || fps <= 0) return '25';
  const rounded = parseFloat(fps.toFixed(3));
  return String(rounded);
}

/**
 * 探测视频尺寸与帧率。
 * @returns {Promise<{width:number,height:number,fps:number}>}
 */
async function probeVideo(inputPath, { ffprobePath = 'ffprobe', ffmpegPath = 'ffmpeg', logger = () => {} } = {}) {
  let width = 0;
  let height = 0;

  try {
    const { stdout } = await runCapture(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=s=x:p=0',
      '-i', inputPath,
    ]);
    const line = stdout.trim();
    if (line) {
      const parts = line.split('x');
      const w = parseInt(parts[0], 10);
      const h = parseInt(parts[1], 10);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
  } catch (e) {
    logger(`[FFPROBE] ffprobe 失败，回退到 ffmpeg: ${e.message}`);
  }

  if (!width || !height) {
    try {
      const { stderr } = await runCapture(ffmpegPath, ['-i', inputPath, '-f', 'null', '-']);
      const m1 = stderr.match(/Stream #0:\d+\(?\w*\)?.*Video:.*?(\d+)x(\d+)/);
      const m2 = stderr.match(/\b(\d+)x(\d+)\b/);
      const match = m1 || m2;
      if (match) {
        width = parseInt(match[1], 10);
        height = parseInt(match[2], 10);
      }
    } catch (e) {
      logger(`[FFMPEG] 尺寸探测失败: ${e.message}`);
    }
  }

  if (!width || !height) {
    throw new Error(`无法解析视频尺寸: ${inputPath}`);
  }

  let fps = 0;
  try {
    const { stdout } = await runCapture(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=r_frame_rate',
      '-of', 'csv=p=0',
      '-i', inputPath,
    ]);
    const rate = stdout.trim();
    if (rate.includes('/')) {
      const [num, den] = rate.split('/').map((v) => parseFloat(v));
      if (den && den !== 0 && isFinite(num)) fps = num / den;
    } else {
      const v = parseFloat(rate);
      if (isFinite(v) && v > 0) fps = v;
    }
  } catch (e) {
    logger(`[FFPROBE] ffprobe 获取帧率失败，回退到 ffmpeg: ${e.message}`);
  }

  if (!fps) {
    try {
      const { stderr } = await runCapture(ffmpegPath, ['-i', inputPath, '-f', 'null', '-']);
      const match = stderr.match(/(\d+(?:\.\d+)?)\s*(?:fps|tbr)/);
      if (match) {
        const v = parseFloat(match[1]);
        if (isFinite(v) && v > 0) fps = v;
      }
    } catch {
      // ignore
    }
  }

  if (!fps) {
    logger('[FFMPEG] 无法解析帧率，使用默认值 25.0');
    fps = 25.0;
  }

  return { width, height, fps };
}

/**
 * 逐帧读取原始 RGB24（async generator）。
 */
async function* streamFrames(inputPath, ffmpegPath, { width, height, signal, logger = () => {} } = {}) {
  const frameSize = width * height * 3;
  const args = ['-y', '-i', inputPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-vsync', '0', 'pipe:1'];

  const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let stderrTail = '';
  proc.stderr.on('data', (c) => {
    stderrTail = (stderrTail + c.toString()).slice(-8000);
  });

  const exitPromise = new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code) => resolve(code));
  });

  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  if (signal) {
    if (signal.aborted) {
      proc.kill();
      throw makeCancelledError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  let index = 0;
  // 预分配累积缓冲 + 游标滑动：避免逐块 Buffer.concat 导致的 O(n²) 整段重拷。
  // 每帧只做一次 frameSize 拷贝（交付出独立帧）+ 一次小块尾部搬移。
  let acc = Buffer.allocUnsafe(Math.max(frameSize, 1));
  let filled = 0;
  try {
    for await (const chunk of proc.stdout) {
      if (acc.length - filled < chunk.length) {
        const grown = Buffer.allocUnsafe(Math.max(acc.length * 2, filled + chunk.length));
        acc.copy(grown, 0, 0, filled);
        acc = grown;
      }
      chunk.copy(acc, filled);
      filled += chunk.length;
      while (filled >= frameSize) {
        const frame = Buffer.allocUnsafe(frameSize);
        acc.copy(frame, 0, 0, frameSize);
        acc.copyWithin(0, frameSize, filled);
        filled -= frameSize;
        index++;
        yield { index, width, height, buffer: frame };
      }
      if (signal && signal.aborted) {
        throw makeCancelledError();
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }

  const code = await exitPromise;
  if (code !== 0 && !(signal && signal.aborted)) {
    throw new Error(`ffmpeg 读取失败（退出码 ${code}）: ${stderrTail.slice(-1500)}`);
  }
}

/**
 * 启动编码器进程（管道输入原始 RGB24）。
 * @param {object} opts { ffmpegPath, preserveAudio, audioCopy }
 *   audioCopy=true 时音频流复制（-c:a copy），false 时重编码为 AAC 192k。
 */
function startWriter(outputPath, width, height, fps, inputPath, { ffmpegPath = 'ffmpeg', preserveAudio = true, audioCopy = false } = {}) {
  const args = [
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-s', `${width}x${height}`,
    '-r', formatFps(fps),
    '-i', 'pipe:0',
  ];

  if (preserveAudio) {
    args.push('-i', inputPath);
  }

  args.push('-map', '0:v:0');
  if (preserveAudio) {
    args.push('-map', '1:a?');
  } else {
    args.push('-an');
  }

  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');

  if (preserveAudio) {
    if (audioCopy) {
      args.push('-c:a', 'copy');
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k');
    }
    args.push('-shortest');
  }

  args.push('-movflags', '+faststart', outputPath);

  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  return proc;
}

function writeFrame(writer, buffer) {
  return new Promise((resolve, reject) => {
    writer.stdin.write(buffer, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function closeWriter(writer) {
  return new Promise((resolve) => {
    writer.stdin.end(() => resolve());
  });
}

/**
 * 压缩视频（CRF 28 / preset medium）。
 */
async function compressVideo(inputPath, outputPath, { ffmpegPath = 'ffmpeg', preserveAudio = true, logger = () => {} } = {}) {
  fs.mkdirSync(require('path').dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath)) {
    fs.unlinkSync(outputPath);
  }

  const args = ['-y', '-i', inputPath, '-c:v', 'libx264', '-preset', 'medium', '-crf', '28'];
  if (preserveAudio) {
    // 输入是本次批处理自己生成的 mp4，音频直接流复制，无需重编码
    args.push('-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', outputPath);

  logger(`[FFMPEG] 开始压缩: ${inputPath} → ${outputPath}`);
  try {
    await runCapture(ffmpegPath, args, 600000);
  } catch (e) {
    throw new Error(`压缩失败: ${e.message}`);
  }
}

/** MP4 容器可直接流复制的常见音频编码。 */
const MP4_SAFE_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'flac', 'opus', 'vorbis', 'dts']);

/**
 * 探测音频流编码名。无音频流时返回 null。
 */
async function probeAudioCodec(inputPath, { ffprobePath = 'ffprobe' } = {}) {
  try {
    const { stdout } = await runCapture(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'csv=p=0',
      '-i', inputPath,
    ]);
    const name = stdout.trim().split(/\r?\n/)[0];
    return name || null;
  } catch {
    return null;
  }
}

/**
 * 音频是否可以直接流复制进 MP4（安全编码白名单）。
 * 无音频流时返回 false（不影响流程，-map 1:a? 会自动忽略）。
 */
async function canCopyAudio(inputPath, { ffprobePath = 'ffprobe' } = {}) {
  const codec = await probeAudioCodec(inputPath, { ffprobePath });
  return !!codec && MP4_SAFE_AUDIO_CODECS.has(codec);
}

module.exports = {
  probeVideo,
  streamFrames,
  startWriter,
  writeFrame,
  closeWriter,
  compressVideo,
  formatFps,
  probeAudioCodec,
  canCopyAudio,
};

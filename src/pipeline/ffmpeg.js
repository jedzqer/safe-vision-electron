'use strict';

/**
 * ffmpeg / ffprobe 封装：
 * - 探测视频尺寸与帧率（ffprobe 优先，失败回退 ffmpeg stderr 解析）
 * - 逐帧读取原始 RGB24 数据（管道输出）
 * - 启动编码器（管道输入），输出 H.264 + AAC + faststart
 * - 压缩视频（CRF 28 / preset veryfast）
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
 * 探测视频尺寸、帧率与容器声明帧数。
 * @returns {Promise<{width:number,height:number,fps:number,frames:?number}>}
 */
async function probeVideo(inputPath, { ffprobePath = 'ffprobe', ffmpegPath = 'ffmpeg', logger = () => {} } = {}) {
  let width = 0;
  let height = 0;
  let frames = null; // 容器声明的帧数（可能缺失）

  try {
    const { stdout } = await runCapture(ffprobePath, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,nb_frames',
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
      // nb_frames：容器声明的帧数（MP4 通常有；MKV/TS 等可能为 N/A）。
      // 仅用于解码侧帧数对账（丢帧/错位检测），缺失时保持 null 跳过检查。
      const nf = parseInt(parts[2], 10);
      if (Number.isFinite(nf) && nf > 0) frames = nf;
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

  return { width, height, fps, frames };
}

/**
 * 逐帧读取原始 RGB24（async generator）。
 */
async function* streamFrames(inputPath, ffmpegPath, { width, height, signal, logger = () => {}, expectedFrames = null } = {}) {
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
  if (!(signal && signal.aborted) && expectedFrames && expectedFrames > 0 && index !== expectedFrames) {
    logger(`[FFMPEG][警告] 帧数对账不一致：实际读取 ${index} 帧，容器声明 ${expectedFrames} 帧。视频可能损坏，输出可能错位。`);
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

  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');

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
 * 批量写入帧到编码器 stdin（带背压）。
 *
 * 组内帧连续 write、不逐帧 await：累计未完成写超过阈值（帧数或字节）时
 * 等待 drain，防止编码器跟不上时内存无限膨胀。调用方在组结束 / closeWriter
 * 前 await 本函数，即可保证所有帧已写入。
 *
 * @param {object} writer startWriter() 返回的编码器进程
 * @param {Buffer[]} buffers 帧缓冲（每帧独立 Buffer，写入不涉及复用）
 * @param {object} [opts]
 * @param {number} [opts.maxPendingFrames=16] 未完成写帧数上限
 * @param {number} [opts.maxPendingBytes=32*1024*1024] 未完成写字节上限
 * @param {AbortSignal} [opts.signal] 取消信号（写前检查）
 */
async function writeFrames(writer, buffers, { maxPendingFrames = 16, maxPendingBytes = 32 * 1024 * 1024, signal } = {}) {
  // stdin 断开（编码器进程死亡 → EPIPE）时，流会 emit 'error'；无监听会以
  // uncaught 'error' 崩溃进程。真实错误仍会经 write 回调的 err 传播。
  if (!writer.__sfWriteErrorGuard) {
    writer.__sfWriteErrorGuard = true;
    writer.stdin.on('error', () => {});
  }

  let pendingFrames = 0;
  let pendingBytes = 0;
  let underThreshold = null; // 未完成写低于阈值时 resolve 的等待者（至多一个）
  const completions = [];

  const kick = () => {
    if (underThreshold && pendingFrames < maxPendingFrames && pendingBytes < maxPendingBytes) {
      const resolve = underThreshold;
      underThreshold = null;
      resolve();
    }
  };

  const writeOne = (buf) => {
    pendingFrames++;
    pendingBytes += buf.length;
    const p = new Promise((resolve, reject) => {
      writer.stdin.write(buf, (err) => {
        pendingFrames--;
        pendingBytes -= buf.length;
        kick();
        if (err) reject(err);
        else resolve();
      });
    });
    // 标记已处理：调用方早退（取消/其它错误）时，在途写回调的 EPIPE rejection
    // 不会成为 unhandled rejection；await 该 promise 仍能看到真实错误。
    p.catch(() => {});
    return p;
  };

  for (const buf of buffers) {
    if (signal && signal.aborted) {
      const err = new Error('已取消');
      err.name = 'AbortError';
      err.cancelled = true;
      throw err;
    }
    completions.push(writeOne(buf));
    if (pendingFrames >= maxPendingFrames || pendingBytes >= maxPendingBytes) {
      // 等待未完成写降到阈值以下（由完成回调 kick 唤醒；无自旋）
      await new Promise((resolve) => {
        underThreshold = resolve;
        kick();
      });
    }
  }
  await Promise.all(completions);
}

/**
 * 启动帧预取泵：独立 async 循环持续从 ffmpeg stdout 读帧，填充有界队列
 * （帧数 / 字节双上限），对外按组消费。
 *
 * 解决原逐帧 generator 的串行问题：解码不再被下游推理 / 编码阻塞，
 * readGroup(n) 因队列已预读而几乎立即返回。
 *
 * @param {string} inputPath
 * @param {string} ffmpegPath
 * @param {object} opts { width, height, signal, maxBufferedFrames, maxBufferedBytes, logger }
 * @returns {{ readGroup: (n:number)=>Promise<Array|null>, stop: ()=>Promise<void> }}
 *   readGroup(n) 返回至多 n 帧（{index,width,height,buffer}）；EOF 时返回剩余帧
 *   （可能少于 n）或 null（无剩余帧）。
 *   stop() 终止读取进程并等待泵退出；正常 EOF 后调用为无操作。
 */
function startFramePrefetcher(inputPath, ffmpegPath, { width, height, signal, maxBufferedFrames = 60, maxBufferedBytes = 64 * 1024 * 1024, logger = () => {}, expectedFrames = null } = {}) {
  const frameSize = width * height * 3;
  const args = ['-y', '-i', inputPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-vsync', '0', 'pipe:1'];

  const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let stderrTail = '';
  proc.stderr.on('data', (c) => {
    stderrTail = (stderrTail + c.toString()).slice(-8000);
  });

  // 进程退出信息：spawn 错误或 close 退出码（统一 resolve，避免未处理 rejection）
  const exitInfo = new Promise((resolve) => {
    proc.once('error', (err) => resolve({ error: err }));
    proc.once('close', (code) => resolve({ code }));
  });

  const queue = []; // 已就绪帧
  let queuedBytes = 0;
  let eof = false; // 泵已结束（无论成败）
  let cleanEof = false; // 正常读到 EOF 且进程退出码 0
  let fatalError = null; // 泵致命错误（非 0 退出 / spawn 失败 / 取消）
  let aborted = false; // AbortSignal 触发
  let stopped = false; // stop() 触发
  const waiters = []; // {type:'group'|'space', want?, resolve, reject}

  const makeAbort = () => {
    const err = new Error('已取消');
    err.name = 'AbortError';
    err.cancelled = true;
    return err;
  };

  const isFull = () => queue.length >= maxBufferedFrames || queuedBytes >= maxBufferedBytes;

  function kick() {
    if (fatalError) {
      const err = fatalError;
      const list = waiters.splice(0);
      for (const w of list) w.reject(err);
      return;
    }
    if (cleanEof) {
      // 泵结束：满足所有等待者（组等待者取剩余帧，可能不足 want）
      const list = waiters.splice(0);
      for (const w of list) {
        if (w.type === 'group') {
          const frames = queue.splice(0, Math.min(w.want, queue.length));
          queuedBytes -= frames.reduce((a, f) => a + f.length, 0);
          w.resolve(frames.length ? frames : null);
        } else {
          w.resolve();
        }
      }
      return;
    }
    // 常规：满足组等待者 + 释放空间等待者（循环至无进展）
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < waiters.length; i++) {
        const w = waiters[i];
        if (w.type === 'space') {
          if (!isFull()) {
            waiters.splice(i, 1);
            w.resolve();
            progressed = true;
            break;
          }
          continue;
        }
        if (queue.length >= w.want) {
          waiters.splice(i, 1);
          const frames = queue.splice(0, w.want);
          queuedBytes -= w.want * frameSize;
          w.resolve(frames);
          progressed = true;
          break;
        }
      }
    }
  }

  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
    queue.length = 0;
    queuedBytes = 0;
    const err = makeAbort();
    const list = waiters.splice(0);
    for (const w of list) w.reject(err);
  };

  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  function waitForSpace() {
    if (aborted || stopped || eof || fatalError || !isFull()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      waiters.push({ type: 'space', resolve, reject });
      kick(); // 防止状态在 push 前已变化而漏唤醒
    });
  }

  const pump = (async () => {
    // 预分配累积缓冲 + 游标滑动（与 streamFrames 相同的 O(n) 策略）
    let acc = Buffer.allocUnsafe(Math.max(frameSize, 1));
    let filled = 0;
    let index = 0;
    try {
      for await (const chunk of proc.stdout) {
        if (aborted || stopped) throw makeAbort();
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
          queue.push({ index, width, height, buffer: frame });
          queuedBytes += frameSize;
        }
        kick();
        // 背压：队列满时暂停读取，等待消费腾出空间
        while (!aborted && !stopped && !eof && !fatalError && isFull()) {
          await waitForSpace();
        }
      }
      // stdout EOF：等待进程退出码确认成功
      const info = await exitInfo;
      if (aborted || stopped) throw makeAbort();
      if (info.error) throw info.error;
      if (info.code !== 0) {
        throw new Error(`ffmpeg 读取失败（退出码 ${info.code}）: ${stderrTail.slice(-1500)}`);
      }
      if (expectedFrames && expectedFrames > 0 && index !== expectedFrames) {
        logger(`[FFMPEG][警告] 帧数对账不一致：实际读取 ${index} 帧，容器声明 ${expectedFrames} 帧。视频可能损坏，输出可能错位。`);
      }
      cleanEof = true;
    } catch (err) {
      if (aborted || stopped) {
        fatalError = makeAbort();
      } else {
        fatalError = err;
      }
    } finally {
      eof = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      kick();
    }
  })();

  function readGroup(n) {
    if (fatalError) return Promise.reject(fatalError);
    if (aborted || stopped) return Promise.reject(makeAbort());
    if (cleanEof) {
      if (queue.length === 0) return Promise.resolve(null);
      const frames = queue.splice(0, Math.min(n, queue.length));
      queuedBytes -= frames.reduce((a, f) => a + f.length, 0);
      kick();
      return Promise.resolve(frames);
    }
    if (queue.length >= n) {
      const frames = queue.splice(0, n);
      queuedBytes -= n * frameSize;
      kick();
      return Promise.resolve(frames);
    }
    return new Promise((resolve, reject) => {
      waiters.push({ type: 'group', want: n, resolve, reject });
      kick();
    });
  }

  async function stop() {
    if (!(stopped || eof)) {
      stopped = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
      const err = makeAbort();
      const list = waiters.splice(0);
      for (const w of list) w.reject(err);
    }
    // 防御：进程未能及时退出时最多等 2s，避免悬挂
    await Promise.race([
      pump.catch(() => {}),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  }

  return { readGroup, stop };
}

/**
 * 压缩视频（CRF 28 / preset veryfast）。
 */
async function compressVideo(inputPath, outputPath, { ffmpegPath = 'ffmpeg', preserveAudio = true, logger = () => {} } = {}) {
  fs.mkdirSync(require('path').dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath)) {
    fs.unlinkSync(outputPath);
  }

  const args = ['-y', '-i', inputPath, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28'];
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
  startFramePrefetcher,
  startWriter,
  writeFrame,
  writeFrames,
  closeWriter,
  compressVideo,
  formatFps,
  probeAudioCodec,
  canCopyAudio,
};

'use strict';
// 精确定位验证：对第 N 帧运行检测得到框，比较输出视频同帧在框内/框外的差异
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { Detector } = require('../src/inference/detectors');
const { nudenetPrepare } = require('../src/core/preprocess');
const { processOutput } = require('../src/inference/nudenet');

function extractFrame(videoPath, frameIndex, outFile) {
  const ffmpeg = path.join(__dirname, '..', 'ffmpeg.exe');
  const res = spawnSync(ffmpeg, ['-y', '-i', videoPath, '-vf', `select=eq(n\\,${frameIndex})`, '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', outFile], { encoding: null });
  if (res.status !== 0) throw new Error('extract failed: ' + (res.stderr || '').toString().slice(-500));
}

/** 用 ffprobe 读取视频尺寸（避免硬编码测试视频分辨率）。 */
function probeSize(videoPath) {
  const ffprobe = path.join(__dirname, '..', 'ffprobe.exe');
  const res = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', '-i', videoPath], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error('probe failed: ' + (res.stderr || '').toString().slice(-300));
  const [w, h] = res.stdout.trim().split('x').map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw new Error('无法解析视频尺寸: ' + res.stdout.trim());
  }
  return { width: w, height: h };
}

async function detectOnBuffer(buffer, width, height) {
  const size = 320;
  const meta = nudenetPrepare(buffer, width, height, size);
  const ort = require('onnxruntime-node');
  const session = await ort.InferenceSession.create(path.join(__dirname, '..', 'model', '320n.onnx'), { executionProviders: ['dml'] });
  const results = await session.run({ images: new ort.Tensor('float32', new Float32Array(meta.blob), [1, 3, size, size]) });
  const out = Object.values(results)[0];
  const dets = processOutput(
    out.data instanceof Float32Array ? out.data : new Float32Array(out.data),
    Array.from(out.dims),
    meta, size, size, 0.2, 0.25, 0.45
  );
  session.release();
  return dets;
}

async function main() {
  const root = path.join(__dirname, '..');
  const orig = path.join(root, '测试视频.mp4');
  const masked = path.join(root, 'scripts', 'smoke_output.mp4');
  const a = path.join(root, 'scripts', '_orig2.rgb');
  const b = path.join(root, 'scripts', '_masked2.rgb');

  const frameIndex = 120;
  extractFrame(orig, frameIndex, a);
  extractFrame(masked, frameIndex, b);
  const fa = fs.readFileSync(a);
  const fb = fs.readFileSync(b);
  const { width, height } = probeSize(orig);

  // 用原始帧检测（管线在组中间帧检测，此处近似）
  const dets = await detectOnBuffer(fa, width, height);
  console.log('本帧检测框:', dets.map((d) => `${d.className}@${JSON.stringify(d.box)}`).join(', ') || '无');

  let insideDiff = 0, insidePixels = 0, outsideDiff = 0, outsidePixels = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const d = Math.abs(fa[o] - fb[o]) + Math.abs(fa[o + 1] - fb[o + 1]) + Math.abs(fa[o + 2] - fb[o + 2]);
      let inside = false;
      for (const det of dets) {
        const box = det.box;
        if (x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height) {
          inside = true;
          break;
        }
      }
      if (inside) { insideDiff += d; insidePixels++; } else { outsideDiff += d; outsidePixels++; }
    }
  }
  console.log(`框内像素: ${insidePixels}, 平均差异: ${(insideDiff / Math.max(1, insidePixels) / 3).toFixed(2)}/255`);
  console.log(`框外像素: ${outsidePixels}, 平均差异: ${(outsideDiff / Math.max(1, outsidePixels) / 3).toFixed(2)}/255`);
  console.log('结论:', insidePixels > 100 && insideDiff / insidePixels / 3 > outsideDiff / Math.max(1, outsidePixels) / 3 * 2 ? '遮挡已在检测区域显著生效 ✓' : '遮挡差异不明显，需排查');

  fs.unlinkSync(a);
  fs.unlinkSync(b);
  process.exit(0);
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });

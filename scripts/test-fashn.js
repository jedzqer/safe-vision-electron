'use strict';
// 验证 FASHN 模型：CPU 推理 + 输出维度 + 分割结果
const path = require('path');
const { Detector } = require('../src/inference/detectors');
const { startFramePrefetcher, probeVideo } = require('../src/pipeline/ffmpeg');

async function main() {
  const root = path.join(__dirname, '..');
  const input = path.join(root, '测试视频.mp4');
  const logger = (m) => console.log(m);

  const detector = new Detector({
    modelPath: path.join(root, 'model', 'fashn_human_parser.onnx'),
    modelType: 'fashn',
    inputWidth: 384,
    inputHeight: 576,
    scoreThreshold: 0.2,
    nmsScoreThreshold: 0.25,
    nmsIoUThreshold: 0.45,
    preferredProviders: ['dml'], // 应触发 DML 运行失败 → 回退 CPU
    dimensionOverrides: { batch_size: 1, num_channels: 3, height: 576, width: 384 },
  }, logger);
  await detector.init();

  const { width, height } = await probeVideo(input, { ffmpegPath: path.join(root, 'ffmpeg.exe'), ffprobePath: path.join(root, 'ffprobe.exe'), logger });
  const prefetcher = startFramePrefetcher(input, path.join(root, 'ffmpeg.exe'), { width, height });
  const first = (await prefetcher.readGroup(1))[0];
  console.log('frame:', first.width, 'x', first.height);

  const t0 = Date.now();
  const dets = await detector.detect({ buffer: first.buffer, width: first.width, height: first.height });
  console.log('FASHN detections:', dets.length, 'in', Date.now() - t0, 'ms');
  for (const d of dets.slice(0, 6)) {
    console.log(`  ${d.className} score=${d.score.toFixed(3)} box=${JSON.stringify(d.box)} maskRows=${d.maskSegments ? d.maskSegments.filter((r) => r).length : 0}`);
  }
  if (dets.length > 0) {
    // 统计稀疏 mask 的命中像素数（与原全帧 mask 的 nonZero 对比用）
    const segs = dets[0].maskSegments;
    let pixels = 0;
    let segments = 0;
    for (const row of segs) {
      if (!row) continue;
      for (const [x0, x1] of row) {
        pixels += x1 - x0;
        segments++;
      }
    }
    console.log(`mask rows=${segs.length}, segments=${segments}, pixels=${pixels}`);
  }
  await prefetcher.stop();
  detector.release();
  process.exit(0);
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });

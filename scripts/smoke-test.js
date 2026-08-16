'use strict';
// 端到端管线冒烟测试：单视频处理（NudeNet DML），验证 ffmpeg 读写 + 推理 + 遮挡 + 编码。
const path = require('path');
const fs = require('fs');
const { processVideo } = require('../src/pipeline/video-processor');
const { Detector } = require('../src/inference/detectors');

async function main() {
  const root = path.join(__dirname, '..');
  const input = path.join(root, '测试视频.mp4');
  const output = path.join(root, 'scripts', 'smoke_output.mp4');

  if (!fs.existsSync(input)) {
    console.error('测试视频不存在:', input);
    process.exit(1);
  }

  const start = Date.now();
  const logger = (m) => console.log(m);

  // 先探测 fashn 输出维度（单独）
  try {
    const d = new Detector({
      modelPath: path.join(root, 'model', 'fashn_human_parser.onnx'),
      modelType: 'fashn',
      inputWidth: 384,
      inputHeight: 576,
      scoreThreshold: 0.2,
      nmsScoreThreshold: 0.25,
      nmsIoUThreshold: 0.45,
      preferredProviders: ['dml'],
      dimensionOverrides: { batch_size: 1, num_channels: 3, height: 576, width: 384 },
    }, logger);
    await d.init();
    const { width, height, fps } = await require('../src/pipeline/ffmpeg').probeVideo(input, { ffmpegPath: path.join(root, 'ffmpeg.exe'), ffprobePath: path.join(root, 'ffprobe.exe'), logger });
    const prefetcher = require('../src/pipeline/ffmpeg').startFramePrefetcher(input, path.join(root, 'ffmpeg.exe'), { width, height });
    const first = (await prefetcher.readGroup(1))[0];
    console.log('first frame:', first && first.index, first && first.width, 'x', first && first.height);
    if (first) {
      const dets = await d.detect({ buffer: first.buffer, width: first.width, height: first.height });
      console.log('FASHN detections:', dets.length, 'classes:', dets.map((x) => x.className).join(','));
      console.log('FASHN sample box:', dets.length ? JSON.stringify(dets[0].box) : '-');
    }
    await prefetcher.stop();
    d.release();
  } catch (e) {
    console.log('FASHN probe failed:', e.message);
  }

  const result = await processVideo({
    inputPath: input,
    outputPath: output,
    classFilter: null,
    maskStyle: 'mosaic',
    skipWindow: 3,
    optimizeSkip: true,
    reverseMask: false,
    preserveAudio: true,
    ffmpegPath: path.join(root, 'ffmpeg.exe'),
    ffprobePath: path.join(root, 'ffprobe.exe'),
    detectors: [{
      modelPath: path.join(root, 'model', '320n.onnx'),
      modelType: 'nudenet',
      inputSize: 320,
      scoreThreshold: 0.2,
      nmsScoreThreshold: 0.25,
      nmsIoUThreshold: 0.45,
      preferredProviders: ['dml'],
    }],
    logger,
  });

  const elapsed = ((Date.now() - start) / 1000).toFixed(2);
  console.log('---');
  console.log('anyDetectionHit:', result.anyDetectionHit);
  console.log('totalAppliedDetections:', result.totalAppliedDetections);
  console.log('output exists:', fs.existsSync(output), 'size:', fs.existsSync(output) ? fs.statSync(output).size : 0);
  console.log('elapsed:', elapsed, 's');
  process.exit(result.anyDetectionHit ? 0 : 1);
}

main().catch((e) => {
  console.error('SMOKE FAILED:', e);
  process.exit(1);
});

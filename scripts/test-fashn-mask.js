'use strict';
// FASHN 稀疏 mask 集成验证：双检测器并行 + 各遮挡风格经 processVideo 全链路。
// 覆盖 applyStyleWithMask 的黑色路径、非黑色（模糊）路径、reverseMask 合并路径。
const path = require('path');
const fs = require('fs');
const { processVideo } = require('../src/pipeline/video-processor');

async function main() {
  const root = path.join(__dirname, '..');
  const input = path.join(root, '测试视频.mp4');
  const logger = (m) => console.log(m);

  const detectors = [
    {
      modelPath: path.join(root, 'model', '320n.onnx'),
      modelType: 'nudenet',
      inputSize: 320,
      scoreThreshold: 0.2,
      nmsScoreThreshold: 0.25,
      nmsIoUThreshold: 0.45,
      preferredProviders: ['dml'],
    },
    {
      modelPath: path.join(root, 'model', 'fashn_human_parser.onnx'),
      modelType: 'fashn',
      inputWidth: 384,
      inputHeight: 576,
      scoreThreshold: 0.2,
      nmsScoreThreshold: 0.25,
      nmsIoUThreshold: 0.45,
      preferredProviders: ['dml'],
      dimensionOverrides: { batch_size: 1, num_channels: 3, height: 576, width: 384 },
    },
  ];

  const runs = [
    { maskStyle: 'black', reverseMask: false, out: 'scripts/_fashn_black.mp4' },
    { maskStyle: 'blur', reverseMask: false, out: 'scripts/_fashn_blur.mp4' },
    { maskStyle: 'mosaic', reverseMask: true, out: 'scripts/_fashn_reverse.mp4' },
  ];

  for (const run of runs) {
    const output = path.join(root, run.out);
    logger(`\n=== 运行: mask=${run.maskStyle} reverse=${run.reverseMask} ===`);
    const t0 = Date.now();
    const result = await processVideo({
      inputPath: input,
      outputPath: output,
      classFilter: null,
      maskStyle: run.maskStyle,
      skipWindow: 3,
      optimizeSkip: true,
      reverseMask: run.reverseMask,
      preserveAudio: true,
      ffmpegPath: path.join(root, 'ffmpeg.exe'),
      ffprobePath: path.join(root, 'ffprobe.exe'),
      detectors,
      logger,
    });
    const ok = result.anyDetectionHit && fs.existsSync(output) && fs.statSync(output).size > 0;
    logger(`mask=${run.maskStyle} reverse=${run.reverseMask} -> hit=${result.anyDetectionHit} applied=${result.totalAppliedDetections} exists=${ok} ${((Date.now() - t0) / 1000).toFixed(2)}s`);
    if (!ok) {
      console.error('FAILED run:', run);
      process.exit(1);
    }
  }

  console.log('\nFASHN mask integration: ALL PASS');
  process.exit(0);
}

main().catch((e) => {
  console.error('FAILED:', e);
  process.exit(1);
});

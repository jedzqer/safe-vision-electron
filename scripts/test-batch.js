'use strict';
// 批处理冒烟测试：input → output / clean / compressed
const path = require('path');
const fs = require('fs');
const { runBatch } = require('../src/pipeline/batch');

async function main() {
  const root = path.join(__dirname, '..');
  const workspace = path.join(root, 'scripts', 'batch_ws');
  const inputDir = path.join(workspace, 'input');

  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(inputDir, { recursive: true });
  fs.copyFileSync(path.join(root, '测试视频.mp4'), path.join(inputDir, 'a.mp4'));
  fs.copyFileSync(path.join(root, '测试视频.mp4'), path.join(inputDir, 'b.mp4'));

  const logger = (m) => console.log(m);

  const summary = await runBatch({
    inputDirectory: inputDir,
    mask: 'random',
    skipWindow: 3,
    optimizeSkip: true,
    reverseMask: false,
    preserveAudio: true,
    compressOutput: true,
    seed: 42,
    classFilter: null,
    detectors: [{
      modelPath: path.join(root, 'model', '320n.onnx'),
      modelType: 'nudenet',
      inputSize: 320,
      scoreThreshold: 0.2,
      nmsScoreThreshold: 0.25,
      nmsIoUThreshold: 0.45,
      preferredProviders: ['dml'],
    }],
    ffmpegPath: path.join(root, 'ffmpeg.exe'),
    ffprobePath: path.join(root, 'ffprobe.exe'),
    logger,
  });

  console.log('---');
  console.log('workspace:', summary.workspace);
  console.log('hitFiles:', summary.hitFiles, 'cleanFiles:', summary.cleanFiles, 'compressedFiles:', summary.compressedFiles);
  console.log('output dir:', fs.readdirSync(summary.outputDir));
  console.log('clean dir:', fs.readdirSync(summary.cleanDir));
  console.log('compressed dir:', fs.readdirSync(summary.compressedDir));
  console.log('input dir:', fs.readdirSync(inputDir));
  process.exit(0);
}

main().catch((e) => { console.error('BATCH FAILED:', e); process.exit(1); });

'use strict';
// 批处理 clean 路径：合成无人物视频 → 应移入 clean 目录
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { runBatch } = require('../src/pipeline/batch');

async function main() {
  const root = path.join(__dirname, '..');
  const workspace = path.join(root, 'scripts', 'clean_ws');
  const inputDir = path.join(workspace, 'input');

  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(inputDir, { recursive: true });

  // 合成 2 秒纯色视频（无人物 → 应无检测命中）
  const ffmpeg = path.join(root, 'ffmpeg.exe');
  const synth = path.join(inputDir, 'clean_test.mp4');
  const res = spawnSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', synth], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.error('合成视频失败:', (res.stderr || '').slice(-500));
    process.exit(1);
  }
  console.log('合成无人物视频 OK:', synth);

  const logger = (m) => console.log(m);

  const summary = await runBatch({
    inputDirectory: inputDir,
    mask: 'black',
    skipWindow: 3,
    optimizeSkip: true,
    reverseMask: false,
    preserveAudio: true,
    compressOutput: true,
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
    ffmpegPath: ffmpeg,
    ffprobePath: path.join(root, 'ffprobe.exe'),
    logger,
  });

  console.log('---');
  console.log('hitFiles:', summary.hitFiles, 'cleanFiles:', summary.cleanFiles, 'compressedFiles:', summary.compressedFiles);
  console.log('input dir 剩余:', fs.readdirSync(inputDir));
  console.log('clean dir:', fs.readdirSync(summary.cleanDir));
  const cleanOk = summary.cleanFiles === 1 && fs.readdirSync(summary.cleanDir).length === 1 && fs.readdirSync(inputDir).length === 0;
  console.log('clean 路径验证:', cleanOk ? 'PASS ✓' : 'FAIL ✗');
  process.exit(cleanOk ? 0 : 1);
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });

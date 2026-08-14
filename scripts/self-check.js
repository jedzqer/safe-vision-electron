'use strict';
// 环境自检 v2：DML 会话 + 真实推理 + ffmpeg 管道
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

async function main() {
  const ort = require('onnxruntime-node');
  console.log('onnxruntime loaded OK');
  const modelDir = path.join(__dirname, '..', 'model');

  const nudenetPath = path.join(modelDir, '320n.onnx');
  const fashnPath = path.join(modelDir, 'fashn_human_parser.onnx');
  console.log('320n.onnx exists:', fs.existsSync(nudenetPath));
  console.log('fashn exists:', fs.existsSync(fashnPath));

  // 1) NudeNet: DML 会话 + 推理
  for (const ep of [['dml'], ['cpu']]) {
    try {
      const t0 = Date.now();
      const session = await ort.InferenceSession.create(nudenetPath, { executionProviders: ep });
      const inputName = Object.keys(session.inputMetadata)[0];
      const meta = session.inputMetadata[inputName];
      console.log(`[NudeNet ${ep[0]}] session OK in ${Date.now() - t0}ms, input:`, JSON.stringify(meta.shape), meta.type);

      const size = 320;
      const data = new Float32Array(3 * size * size).fill(0.5);
      const t1 = Date.now();
      const results = await session.run({ [inputName]: { data, dims: [1, 3, size, size], type: 'float32' } });
      const output = Object.values(results)[0];
      console.log(`[NudeNet ${ep[0]}] run OK in ${Date.now() - t1}ms, output dims:`, JSON.stringify(Array.from(output.dims)));
      session.release();
      break; // 优先成功即可
    } catch (e) {
      console.log(`[NudeNet ${ep[0]}] failed:`, e.message);
    }
  }

  // 2) FASHN: 会话 + 推理，确认输出维度
  try {
    const t0 = Date.now();
    const session = await ort.InferenceSession.create(fashnPath, { executionProviders: ['cpu'] });
    const inputName = Object.keys(session.inputMetadata)[0];
    const meta = session.inputMetadata[inputName];
    console.log('[FASHN] session OK in', Date.now() - t0, 'ms, input:', JSON.stringify(meta.shape), meta.type);

    const w = 384, h = 576;
    const data = new Float32Array(3 * h * w).fill(0);
    const t1 = Date.now();
    const results = await session.run({ [inputName]: { data, dims: [1, 3, h, w], type: 'float32' } });
    const output = Object.values(results)[0];
    console.log('[FASHN] run OK in', Date.now() - t1, 'ms, output dims:', JSON.stringify(Array.from(output.dims)));
    session.release();
  } catch (e) {
    console.log('[FASHN] failed:', e.message);
  }

  // 3) ffmpeg 管道测试
  const ffmpeg = path.join(__dirname, '..', 'ffmpeg.exe');
  const testVideo = path.join(__dirname, '..', '测试视频.mp4');
  const proc = spawn(ffmpeg, ['-y', '-i', testVideo, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-vsync', '0', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let bytes = 0;
  proc.stdout.on('data', (chunk) => { bytes += chunk.length; });
  let stderrTail = '';
  proc.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString()).slice(-2000); });
  proc.on('error', (err) => console.log('ffmpeg spawn error:', err.message));
  proc.on('close', (code) => {
    console.log('ffmpeg pipe test done, exit', code, 'bytes read:', bytes);
    console.log('stderr tail:', stderrTail.split('\n').filter(Boolean).slice(-5).join(' | '));
  });
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });

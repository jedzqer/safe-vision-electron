'use strict';
// 环境自检：onnxruntime 加载 + NudeNet 会话/推理（DML 优先，回退 CPU）+ FASHN CPU 推理
// + ffmpeg 管道连通性。与 smoke-test.js 的区别：不做完整视频处理，秒级完成。
// 任何关键项失败都以非零退出码结束（避免假阳性）。
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

let failures = 0;
function report(ok, message) {
  console.log(`${ok ? '[OK]' : '[FAIL]'} ${message}`);
  if (!ok) failures++;
}

/** 创建会话并对固定输入跑一次推理，返回输出维度。 */
async function runInference(ort, modelPath, inputName, shape, executionProviders) {
  const session = await ort.InferenceSession.create(modelPath, { executionProviders });
  try {
    const data = new Float32Array(3 * shape[2] * shape[3]).fill(0.5);
    const tensor = new ort.Tensor('float32', data, shape);
    const results = await session.run({ [inputName]: tensor });
    const output = Object.values(results)[0];
    return { dims: Array.from(output.dims) };
  } finally {
    session.release();
  }
}

async function main() {
  const ort = require('onnxruntime-node');
  report(true, `onnxruntime-node ${require('onnxruntime-node/package.json').version} 加载`);

  const root = path.join(__dirname, '..');
  const modelDir = path.join(root, 'model');
  const nudenetPath = path.join(modelDir, '320n.onnx');
  const fashnPath = path.join(modelDir, 'fashn_human_parser.onnx');
  report(fs.existsSync(nudenetPath), '320n.onnx 存在');
  const fashnExists = fs.existsSync(fashnPath);
  report(fashnExists, 'fashn_human_parser.onnx 存在（可选）');

  // 1) NudeNet：优先 DML；DML 失败回退 CPU 属预期（应用内建回退），仅两者都失败才算错误
  let nudenetOk = false;
  for (const ep of [['dml'], ['cpu']]) {
    try {
      const t0 = Date.now();
      const { dims } = await runInference(ort, nudenetPath, 'images', [1, 3, 320, 320], ep);
      console.log(`[OK] NudeNet ${ep[0]} 会话+推理 OK in ${Date.now() - t0}ms，输出 dims: ${JSON.stringify(dims)}`);
      nudenetOk = true;
      break;
    } catch (e) {
      console.log(`[WARN] NudeNet ${ep[0]} 失败: ${e.message}`);
    }
  }
  report(nudenetOk, 'NudeNet 推理可用');

  // 2) FASHN：CPU 推理（DML 在本机已知回退，直接验证 CPU 路径）
  if (fashnExists) {
    try {
      const t0 = Date.now();
      const { dims } = await runInference(ort, fashnPath, 'pixel_values', [1, 3, 576, 384], ['cpu']);
      console.log(`[OK] FASHN CPU 会话+推理 OK in ${Date.now() - t0}ms，输出 dims: ${JSON.stringify(dims)}`);
    } catch (e) {
      report(false, `FASHN CPU 推理失败: ${e.message}`);
    }
  }

  // 3) ffmpeg 管道：读测试视频前 30 帧原始 RGB24，检查退出码
  const ffmpeg = path.join(root, 'ffmpeg.exe');
  const testVideo = path.join(root, '测试视频.mp4');
  if (fs.existsSync(testVideo)) {
    const proc = spawn(ffmpeg, ['-y', '-i', testVideo, '-frames:v', '30', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-vsync', '0', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let bytes = 0;
    let stderrTail = '';
    proc.stdout.on('data', (chunk) => { bytes += chunk.length; });
    proc.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString()).slice(-2000); });
    const exitCode = await new Promise((resolve) => {
      proc.on('error', (err) => { console.log('[WARN] ffmpeg spawn error:', err.message); resolve(1); });
      proc.on('close', resolve);
    });
    report(exitCode === 0 && bytes > 0, `ffmpeg 管道 OK（exit=${exitCode}, bytes=${bytes}）`);
    if (exitCode !== 0) {
      console.log('  stderr tail:', stderrTail.split('\n').filter(Boolean).slice(-5).join(' | '));
    }
  } else {
    console.log('[WARN] 测试视频不存在，跳过 ffmpeg 管道测试');
  }

  if (failures > 0) {
    console.error(`环境自检失败项: ${failures}`);
    process.exit(1);
  }
  console.log('环境自检: ALL PASS');
  process.exit(0);
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });

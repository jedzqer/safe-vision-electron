'use strict';
const path = require('path');
const fs = require('fs');
const ort = require('onnxruntime-node');

async function main() {
  const nudenetPath = path.join(__dirname, '..', 'model', '320n.onnx');
  const session = await ort.InferenceSession.create(nudenetPath, { executionProviders: ['dml'] });

  console.log('inputMetadata:', JSON.stringify(session.inputMetadata, (k, v) => (typeof v === 'bigint' ? Number(v) : v)));
  console.log('outputMetadata:', JSON.stringify(session.outputMetadata, (k, v) => (typeof v === 'bigint' ? Number(v) : v)));

  const size = 320;
  const data = new Float32Array(3 * size * size).fill(0.5);

  // 方式 A：直接用具名 key + 普通对象
  try {
    const r = await session.run({ images: { data, dims: [1, 3, size, size], type: 'float32' } });
    console.log('A plain-object OK, outputs:', Object.keys(r), 'dims:', JSON.stringify(Array.from(Object.values(r)[0].dims)));
  } catch (e) {
    console.log('A plain-object failed:', e.message);
  }

  // 方式 B：ort.Tensor 实例
  try {
    const tensor = new ort.Tensor('float32', data, [1, 3, size, size]);
    const r = await session.run({ images: tensor });
    console.log('B Tensor OK, outputs:', Object.keys(r), 'dims:', JSON.stringify(Array.from(Object.values(r)[0].dims)));
  } catch (e) {
    console.log('B Tensor failed:', e.message);
  }

  session.release();
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });

// 图标 ICO 打包器：把 assets/icons/icon-{16..256}.png 打包为 assets/icon.ico（PNG 压缩条目，Vista+ 支持）
// 用法: node scripts/build-ico.js
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const sizes = [16, 24, 32, 48, 64, 128, 256];
const blobs = sizes.map((s) => {
  const p = path.join(root, 'assets', 'icons', `icon-${s}.png`);
  if (!fs.existsSync(p)) throw new Error(`缺少 ${p}，请先运行 scripts/render-icons.ps1`);
  return fs.readFileSync(p);
});

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(sizes.length, 4);

let offset = 6 + 16 * sizes.length;
const entries = [];
const parts = [header];
sizes.forEach((s, i) => {
  const e = Buffer.alloc(16);
  e.writeUInt8(s === 256 ? 0 : s, 0); // width (0 = 256)
  e.writeUInt8(s === 256 ? 0 : s, 1); // height
  e.writeUInt8(0, 2);                  // palette
  e.writeUInt8(0, 3);                  // reserved
  e.writeUInt16LE(1, 4);               // planes
  e.writeUInt16LE(32, 6);              // bpp
  e.writeUInt32LE(blobs[i].length, 8);
  e.writeUInt32LE(offset, 12);
  entries.push(e);
  parts.push(e); // 先写全部目录项
  offset += blobs[i].length;
});
sizes.forEach((s, i) => parts.push(blobs[i])); // 目录之后再写全部图像数据

const out = path.join(root, 'assets', 'icon.ico');
fs.writeFileSync(out, Buffer.concat(parts));
console.log(`written ${out} (${sizes.length} images, ${Buffer.concat(parts).length} bytes)`);

// 自检：重读输出，逐条目录项校验 offset/size 在文件边界内
const check = fs.readFileSync(out);
if (check.readUInt16LE(2) !== 1) throw new Error('自检失败：ICO type 不为 1');
const n = check.readUInt16LE(4);
if (n !== sizes.length) throw new Error(`自检失败：目录项数 ${n} != ${sizes.length}`);
for (let i = 0; i < n; i++) {
  const o = 6 + i * 16;
  const size = check.readUInt32LE(o + 8);
  const off = check.readUInt32LE(o + 12);
  if (off < 6 + 16 * n || off + size > check.length) {
    throw new Error(`自检失败：第 ${i} 项目录项越界 (offset=${off} size=${size}, 文件 ${check.length} 字节)`);
  }
}
console.log(`self-check ok: ${n} entries in bounds`);

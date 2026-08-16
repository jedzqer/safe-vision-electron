'use strict';

/**
 * 图像预处理：把原始 RGB24 帧转为模型输入 blob（NCHW float32）。
 */

// ---- 通用双线性缩放（边缘 clamp） ----

/**
 * 在 RGB24 源帧上做双线性采样。
 * @param {Buffer} src RGB24 像素
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} sx 源坐标（可越界，自动 clamp）
 * @param {number} sy 源坐标
 * @returns {[number, number, number]} r,g,b (0-255)
 */
function sampleBilinear(src, srcW, srcH, sx, sy) {
  const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
  const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
  const x1 = Math.min(srcW - 1, x0 + 1);
  const y1 = Math.min(srcH - 1, y0 + 1);
  const fx = sx - x0;
  const fy = sy - y0;

  const p00 = x0 * 3 + y0 * srcW * 3;
  const p10 = x1 * 3 + y0 * srcW * 3;
  const p01 = x0 * 3 + y1 * srcW * 3;
  const p11 = x1 * 3 + y1 * srcW * 3;

  const r = (src[p00] * (1 - fx) + src[p10] * fx) * (1 - fy) + (src[p01] * (1 - fx) + src[p11] * fx) * fy;
  const g = (src[p00 + 1] * (1 - fx) + src[p10 + 1] * fx) * (1 - fy) + (src[p01 + 1] * (1 - fx) + src[p11 + 1] * fx) * fy;
  const b = (src[p00 + 2] * (1 - fx) + src[p10 + 2] * fx) * (1 - fy) + (src[p01 + 2] * (1 - fx) + src[p11 + 2] * fx) * fy;

  return [r, g, b];
}

/**
 * 双线性缩放整帧到目标尺寸。
 * @returns {Buffer} RGB24 目标帧
 */
function resizeBilinear(src, srcW, srcH, dstW, dstH) {
  const out = Buffer.alloc(dstW * dstH * 3);
  for (let y = 0; y < dstH; y++) {
    const sy = ((y + 0.5) * srcH) / dstH - 0.5;
    for (let x = 0; x < dstW; x++) {
      const sx = ((x + 0.5) * srcW) / dstW - 0.5;
      const [r, g, b] = sampleBilinear(src, srcW, srcH, sx, sy);
      const o = (y * dstW + x) * 3;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
    }
  }
  return out;
}

// ---- 快速缩放：行列映射查表 + 展开循环（替代逐像素 sampleBilinear 函数调用） ----

const resizeTableCache = new Map();

/**
 * 预计算目标像素到源像素的映射表（同一视频所有帧共享，缓存按源/目标尺寸与缩放系数）。
 * @param {number} scaleX 目标像素 → 源像素 x 的系数（sx = (x+0.5)*scaleX - 0.5）
 * @param {number} scaleY 目标像素 → 源像素 y 的系数
 */
function getResizeTables(srcW, srcH, dstW, dstH, scaleX, scaleY) {
  const key = `${srcW}x${srcH}>${dstW}x${dstH}|${scaleX}x${scaleY}`;
  let t = resizeTableCache.get(key);
  if (t) return t;

  // 与原 sampleBilinear 一致：x0/x1 由 floor 后 clamp 得到，
  // 而 fx = sx - x0 使用未 clamp 的 sx（边缘允许轻微外插，保持逐位一致）。
  const x0s = new Int32Array(dstW);
  const x1s = new Int32Array(dstW);
  const fx = new Float32Array(dstW);
  for (let x = 0; x < dstW; x++) {
    const sx = (x + 0.5) * scaleX - 0.5;
    const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
    const x1 = Math.min(srcW - 1, x0 + 1);
    x0s[x] = x0;
    x1s[x] = x1;
    fx[x] = sx - x0;
  }

  const y0s = new Int32Array(dstH);
  const y1s = new Int32Array(dstH);
  const fy = new Float32Array(dstH);
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    y0s[y] = y0;
    y1s[y] = y1;
    fy[y] = sy - y0;
  }

  t = { x0s, x1s, fx, y0s, y1s, fy };
  resizeTableCache.set(key, t);
  return t;
}

/**
 * 双线性缩放并归一化写入 NCHW float32 blob。
 * @param {Buffer|Uint8Array} src RGB24 源
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} dstW
 * @param {number} dstH
 * @param {number} scaleX 目标像素 → 源像素 x 的系数
 * @param {number} scaleY 目标像素 → 源像素 y 的系数
 * @param {number[]} chScale 每通道乘数（长度 3）
 * @param {number[]} chOffset 每通道加数（长度 3）
 * @returns {Float32Array} blob = 像素值 * chScale[c] + chOffset[c]
 */
function bilinearToBlob(src, srcW, srcH, dstW, dstH, scaleX, scaleY, chScale, chOffset) {
  const t = getResizeTables(srcW, srcH, dstW, dstH, scaleX, scaleY);
  const { x0s, x1s, fx, y0s, y1s, fy } = t;
  const stride = dstW * dstH;
  const out = new Float32Array(3 * stride);
  const s0 = chScale[0], s1 = chScale[1], s2 = chScale[2];
  const o0 = chOffset[0], o1 = chOffset[1], o2 = chOffset[2];

  for (let y = 0; y < dstH; y++) {
    const r00 = y0s[y] * srcW * 3;
    const r10 = y1s[y] * srcW * 3;
    const fyy = fy[y];
    const fy0 = 1 - fyy;
    const rowBase = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const a = x0s[x] * 3;
      const b = x1s[x] * 3;
      const fxx = fx[x];
      const fx0 = 1 - fxx;
      const p00 = r00 + a;
      const p10 = r10 + a;
      const p01 = r00 + b;
      const p11 = r10 + b;

      const v0 = (src[p00] * fx0 + src[p01] * fxx) * fy0 + (src[p10] * fx0 + src[p11] * fxx) * fyy;
      const v1 = (src[p00 + 1] * fx0 + src[p01 + 1] * fxx) * fy0 + (src[p10 + 1] * fx0 + src[p11 + 1] * fxx) * fyy;
      const v2 = (src[p00 + 2] * fx0 + src[p01 + 2] * fxx) * fy0 + (src[p10 + 2] * fx0 + src[p11 + 2] * fxx) * fyy;

      const off = rowBase + x;
      out[off] = v0 * s0 + o0;
      out[stride + off] = v1 * s1 + o1;
      out[2 * stride + off] = v2 * s2 + o2;
    }
  }
  return out;
}

// ---- NudeNet 预处理（letterbox 式补齐 → 拉伸到 320×320） ----

/**
 * 1) 以 max(w,h) 建正方形画布，原图绘制在左上角（右侧/底部留白 xPad/yPad）
 * 2) 拉伸到 targetSize×targetSize
 * 3) 输出 NCHW blob，RGB/255
 * @returns {{ blob: Float32Array, xPad: number, yPad: number, origW: number, origH: number }}
 */
function nudenetPrepare(src, srcW, srcH, targetSize) {
  const maxSize = Math.max(srcW, srcH);
  const xPad = maxSize - srcW;
  const yPad = maxSize - srcH;
  // letterbox：以 maxSize 统一缩放（保纵横比），画布留白处采样被 clamp 到源边缘
  const scale = maxSize / targetSize;
  const inv255 = 1 / 255;

  const blob = bilinearToBlob(src, srcW, srcH, targetSize, targetSize, scale, scale, [inv255, inv255, inv255], [0, 0, 0]);

  return { blob, xPad, yPad, origW: srcW, origH: srcH };
}

// ---- FASHN 预处理（拉伸到 384×576 + ImageNet 归一化） ----

const FASHN_MEAN = [0.485, 0.456, 0.406];
const FASHN_STD = [0.229, 0.224, 0.225];

/**
 * @returns {{ blob: Float32Array, origW: number, origH: number }}
 */
function fashnPrepare(src, srcW, srcH, targetW, targetH) {
  // 拉伸（各轴独立缩放）
  const scaleX = srcW / targetW;
  const scaleY = srcH / targetH;
  const scale = [1 / (255 * FASHN_STD[0]), 1 / (255 * FASHN_STD[1]), 1 / (255 * FASHN_STD[2])];
  const offset = [-FASHN_MEAN[0] / FASHN_STD[0], -FASHN_MEAN[1] / FASHN_STD[1], -FASHN_MEAN[2] / FASHN_STD[2]];

  const blob = bilinearToBlob(src, srcW, srcH, targetW, targetH, scaleX, scaleY, scale, offset);

  return { blob, origW: srcW, origH: srcH };
}

module.exports = {
  resizeBilinear,
  nudenetPrepare,
  fashnPrepare,
};

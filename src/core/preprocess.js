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
  const scale = maxSize / targetSize;

  const blob = new Float32Array(3 * targetSize * targetSize);
  const stride = targetSize * targetSize;
  const srcData = src instanceof Uint8Array ? src : src;

  for (let y = 0; y < targetSize; y++) {
    const py = (y + 0.5) * scale - 0.5; // 画布坐标
    for (let x = 0; x < targetSize; x++) {
      const px = (x + 0.5) * scale - 0.5;
      const [r, g, b] = sampleBilinear(srcData, srcW, srcH, px, py);
      const offset = y * targetSize + x;
      blob[offset] = r / 255;
      blob[stride + offset] = g / 255;
      blob[2 * stride + offset] = b / 255;
    }
  }

  return { blob, xPad, yPad, origW: srcW, origH: srcH };
}

// ---- FASHN 预处理（拉伸到 384×576 + ImageNet 归一化） ----

const FASHN_MEAN = [0.485, 0.456, 0.406];
const FASHN_STD = [0.229, 0.224, 0.225];

/**
 * @returns {{ blob: Float32Array, origW: number, origH: number }}
 */
function fashnPrepare(src, srcW, srcH, targetW, targetH) {
  const blob = new Float32Array(3 * targetH * targetW);
  const stride = targetH * targetW;
  const srcData = src instanceof Uint8Array ? src : src;

  for (let y = 0; y < targetH; y++) {
    const sy = ((y + 0.5) * srcH) / targetH - 0.5;
    for (let x = 0; x < targetW; x++) {
      const sx = ((x + 0.5) * srcW) / targetW - 0.5;
      const [r, g, b] = sampleBilinear(srcData, srcW, srcH, sx, sy);
      const offset = y * targetW + x;
      blob[offset] = (r / 255 - FASHN_MEAN[0]) / FASHN_STD[0];
      blob[stride + offset] = (g / 255 - FASHN_MEAN[1]) / FASHN_STD[1];
      blob[2 * stride + offset] = (b / 255 - FASHN_MEAN[2]) / FASHN_STD[2];
    }
  }

  return { blob, origW: srcW, origH: srcH };
}

module.exports = {
  resizeBilinear,
  nudenetPrepare,
  fashnPrepare,
};

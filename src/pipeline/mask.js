'use strict';

/**
 * 遮挡效果（纯 JS 像素操作）。
 * 帧格式：RGB24 Buffer（width*height*3 字节）。
 */

const { clampRect } = require('../core/types');

// 遮挡风格常量
const MaskStyle = {
  Black: 'black',
  Mosaic: 'mosaic',
  Blur: 'blur',
  Sketch: 'sketch',
};

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * 在帧上应用全部检测的遮挡。
 * @param {Buffer} frame RGB24
 * @param {number} width
 * @param {number} height
 * @param {Array} detections [{className,score,box,maskSegments?,maskWidth?,maskHeight?}]
 * @param {object} options { maskStyle, mosaicBlockSize=15, blurRadius=12, reverseMask=false }
 */
function applyMask(frame, width, height, detections, options) {
  if (!detections || detections.length === 0) {
    return;
  }

  const style = options.maskStyle || MaskStyle.Black;

  if (!options.reverseMask) {
    for (const det of detections) {
      if (det.maskSegments) {
        applyStyleWithMask(frame, width, height, det, style, options);
      } else {
        const rect = clampRect(det.box, width, height);
        if (rect.width <= 0 || rect.height <= 0) continue;
        applyStyle(frame, width, height, rect, style, options);
      }
    }
    return;
  }

  // 反向遮挡：先全帧应用效果，再把检测区域恢复为原图
  const original = Buffer.from(frame);
  applyStyle(frame, width, height, { x: 0, y: 0, width, height }, style, options);

  const hasSegmentationMask = detections.some((d) => d.maskSegments);
  if (hasSegmentationMask) {
    const combinedMask = new Uint8Array(width * height);
    for (const det of detections) {
      const segments = det.maskSegments;
      if (!segments) continue;
      const h = Math.min(segments.length, height);
      for (let y = 0; y < h; y++) {
        const row = segments[y];
        if (!row) continue;
        const rowBase = y * width;
        for (let s = 0; s < row.length; s++) {
          const x0 = row[s][0];
          const x1 = Math.min(row[s][1], width);
          for (let x = x0; x < x1; x++) {
            combinedMask[rowBase + x] = 255;
          }
        }
      }
    }

    for (let i = 0; i < width * height; i++) {
      if (combinedMask[i] !== 0) {
        const o = i * 3;
        frame[o] = original[o];
        frame[o + 1] = original[o + 1];
        frame[o + 2] = original[o + 2];
      }
    }

    for (const det of detections) {
      if (det.maskSegments) continue;
      const rect = clampRect(det.box, width, height);
      if (rect.width <= 0 || rect.height <= 0) continue;
      copyRegion(original, frame, width, rect);
    }
  } else {
    for (const det of detections) {
      const rect = clampRect(det.box, width, height);
      if (rect.width <= 0 || rect.height <= 0) continue;
      copyRegion(original, frame, width, rect);
    }
  }
}

/** 把 src 中 rect 区域复制到 dst（同尺寸同布局）。 */
function copyRegion(src, dst, frameWidth, rect) {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    const rowStart = (y * frameWidth + rect.x) * 3;
    const len = rect.width * 3;
    src.copy(dst, rowStart, rowStart, rowStart + len);
  }
}

/** 在 rect 区域内应用指定风格（就地修改 frame）。 */
function applyStyle(frame, width, height, rect, style, options) {
  switch (style) {
    case MaskStyle.Black:
      fillBlack(frame, width, rect);
      break;
    case MaskStyle.Mosaic:
      applyMosaic(frame, width, rect, options.mosaicBlockSize != null ? options.mosaicBlockSize : 15);
      break;
    case MaskStyle.Blur:
      applyBlur(frame, width, height, rect, options.blurRadius != null ? options.blurRadius : 12);
      break;
    case MaskStyle.Sketch:
      applySketch(frame, width, rect);
      break;
    default:
      fillBlack(frame, width, rect);
      break;
  }
}

function fillBlack(frame, width, rect) {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    const rowStart = (y * width + rect.x) * 3;
    for (let x = 0; x < rect.width; x++) {
      const o = rowStart + x * 3;
      frame[o] = 0;
      frame[o + 1] = 0;
      frame[o + 2] = 0;
    }
  }
}

/** 马赛克：块色取块左上角像素。 */
function applyMosaic(frame, width, rect, blockSize) {
  const safeBlock = Math.max(2, blockSize | 0);
  for (let by = rect.y; by < rect.y + rect.height; by += safeBlock) {
    for (let bx = rect.x; bx < rect.x + rect.width; bx += safeBlock) {
      const srcO = (by * width + bx) * 3;
      const r = frame[srcO];
      const g = frame[srcO + 1];
      const b = frame[srcO + 2];

      const xEnd = Math.min(rect.x + rect.width, bx + safeBlock);
      const yEnd = Math.min(rect.y + rect.height, by + safeBlock);
      for (let y = by; y < yEnd; y++) {
        const rowStart = y * width;
        for (let x = bx; x < xEnd; x++) {
          const o = (rowStart + x) * 3;
          frame[o] = r;
          frame[o + 1] = g;
          frame[o + 2] = b;
        }
      }
    }
  }
}

/** 提取 rect 区域为独立 RGB24 小图。 */
function extractRegion(frame, width, rect) {
  const rw = rect.width;
  const rh = rect.height;
  const region = Buffer.alloc(rw * rh * 3);
  for (let y = 0; y < rh; y++) {
    const srcRow = (rect.y + y) * width + rect.x;
    const dstRow = y * rw;
    frame.copy(region, dstRow * 3, srcRow * 3, (srcRow + rw) * 3);
  }
  return region;
}

/** 把 region 写回 frame 的 rect 区域。 */
function writeRegion(frame, width, rect, region) {
  const rw = rect.width;
  const rh = rect.height;
  for (let y = 0; y < rh; y++) {
    const srcRow = y * rw;
    const dstRow = (rect.y + y) * width + rect.x;
    region.copy(frame, dstRow * 3, srcRow * 3, (srcRow + rw) * 3);
  }
}

/**
 * 高斯模糊近似：3 次可分离盒式模糊。
 */
function applyBlur(frame, width, height, rect, blurRadius) {
  if (rect.width < 2 || rect.height < 2) {
    fillBlack(frame, width, rect);
    return;
  }

  const maxRadius = Math.min(rect.width, rect.height) / 2;
  const sigma = Math.max(1, Math.min(blurRadius, maxRadius));
  const boxRadius = Math.max(1, Math.round(sigma * 0.8));

  const region = extractRegion(frame, width, rect);
  boxBlur3(region, rect.width, rect.height, boxRadius);
  writeRegion(frame, width, rect, region);
}

/** 三次盒式模糊（可分离，滑动窗口求和）。 */
function boxBlur3(rgb, w, h, radius) {
  const passes = 3;
  for (let pass = 0; pass < passes; pass++) {
    boxBlurPass(rgb, w, h, radius);
  }
}

function boxBlurPass(rgb, w, h, radius) {
  const n = w * h;
  const tmp = new Float32Array(n * 3);
  const size = w;
  // 水平方向
  for (let y = 0; y < h; y++) {
    const rowBase = y * w;
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      const first = rowBase * 3 + c;
      for (let k = -radius; k <= radius; k++) {
        const x = k < 0 ? 0 : k >= w ? w - 1 : k;
        sum += rgb[first + x * 3];
      }
      const denom = 2 * radius + 1;
      for (let x = 0; x < w; x++) {
        tmp[(rowBase + x) * 3 + c] = sum / denom;
        const addX = x + radius + 1 < w ? x + radius + 1 : w - 1;
        const subX = x - radius < 0 ? 0 : x - radius;
        sum += rgb[(rowBase + addX) * 3 + c] - rgb[(rowBase + subX) * 3 + c];
      }
    }
  }
  // 垂直方向（从 tmp 写回 rgb）
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const y = k < 0 ? 0 : k >= h ? h - 1 : k;
        sum += tmp[(y * w + x) * 3 + c];
      }
      const denom = 2 * radius + 1;
      for (let y = 0; y < h; y++) {
        rgb[(y * w + x) * 3 + c] = clamp255(Math.round(sum / denom));
        const addY = y + radius + 1 < h ? y + radius + 1 : h - 1;
        const subY = y - radius < 0 ? 0 : y - radius;
        sum += tmp[(addY * w + x) * 3 + c] - tmp[(subY * w + x) * 3 + c];
      }
    }
  }
}

/** 素描：灰度 → Sobel 边缘 → 对比度 1.1。 */
function applySketch(frame, width, rect) {
  const region = extractRegion(frame, width, rect);
  const rw = rect.width;
  const rh = rect.height;
  const n = rw * rh;

  // 灰度（BT.709）
  const gray = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    gray[i] = clamp255(Math.round(0.2126 * region[o] + 0.7152 * region[o + 1] + 0.0722 * region[o + 2]));
  }

  // Sobel 边缘
  const edge = new Uint8Array(n);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < rw - 1 ? x + 1 : rw - 1;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < rh - 1 ? y + 1 : rh - 1;
      const tl = gray[y0 * rw + x0];
      const tc = gray[y0 * rw + x];
      const tr = gray[y0 * rw + x1];
      const ml = gray[y * rw + x0];
      const mr = gray[y * rw + x1];
      const bl = gray[y1 * rw + x0];
      const bc = gray[y1 * rw + x];
      const br = gray[y1 * rw + x1];

      const gx = tr + 2 * mr + br - (tl + 2 * ml + bl);
      const gy = bl + 2 * bc + br - (tl + 2 * tc + tr);
      edge[y * rw + x] = clamp255(Math.round(Math.sqrt(gx * gx + gy * gy)));
    }
  }

  // 对比度 1.1
  for (let i = 0; i < n; i++) {
    const v = edge[i] / 255;
    const out = clamp255(Math.round(((v - 0.5) * 1.1 + 0.5) * 255));
    const o = i * 3;
    region[o] = out;
    region[o + 1] = out;
    region[o + 2] = out;
  }

  writeRegion(frame, width, rect, region);
}

/** 带分割 mask（稀疏线段表）的遮挡。 */
function applyStyleWithMask(frame, width, height, det, style, options) {
  const segments = det.maskSegments;
  const maskW = det.maskWidth || width;
  const maskH = det.maskHeight || height;

  if (style === MaskStyle.Black) {
    const h = Math.min(segments.length, height);
    for (let y = 0; y < h; y++) {
      const row = segments[y];
      if (!row) continue;
      const rowBase = y * width;
      for (let s = 0; s < row.length; s++) {
        const x0 = row[s][0];
        const x1 = Math.min(row[s][1], width);
        for (let x = x0; x < x1; x++) {
          const o = (rowBase + x) * 3;
          frame[o] = 0;
          frame[o + 1] = 0;
          frame[o + 2] = 0;
        }
      }
    }
    return;
  }

  const rect = clampRect(det.box, width, height);
  if (rect.width <= 0 || rect.height <= 0) {
    return;
  }

  // 提取区域 → 对区域整体应用效果 → 仅 mask 命中处写回
  const region = extractRegion(frame, width, rect);
  applyStyle(region, rect.width, rect.height, { x: 0, y: 0, width: rect.width, height: rect.height }, style, options);

  const h = Math.min(segments.length, height);
  for (let y = rect.y; y < rect.y + rect.height && y < h; y++) {
    const row = segments[y];
    if (!row) continue;
    const effectRow = (y - rect.y) * rect.width;
    const frameRow = y * width;
    for (let s = 0; s < row.length; s++) {
      const x0 = Math.max(rect.x, row[s][0]);
      const x1 = Math.min(rect.x + rect.width, row[s][1], maskW);
      for (let x = x0; x < x1; x++) {
        const fo = (frameRow + x) * 3;
        const eo = (effectRow + (x - rect.x)) * 3;
        frame[fo] = region[eo];
        frame[fo + 1] = region[eo + 1];
        frame[fo + 2] = region[eo + 2];
      }
    }
  }
}

module.exports = { applyMask, MaskStyle };

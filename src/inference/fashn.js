'use strict';

/**
 * FASHN Human Parser（model/fashn_human_parser.onnx）分割后处理。
 * 按实际输出维度自适应（H/W 从输出 shape 读取），避免硬编码尺寸导致的宽高互换问题。
 */
const { createBox, createDetection } = require('../core/types');

/**
 * @param {Float32Array} output 输出数据（[1, C, H, W]）
 * @param {number[]} dims 输出维度
 * @param {number} origW 原帧宽
 * @param {number} origH 原帧高
 * @param {number} scoreThreshold
 * @param {string[]} labels FASHN_LABELS
 */
function processSegmentation(output, dims, origW, origH, scoreThreshold, labels) {
  if (dims.length < 4) {
    return [];
  }

  const numClasses = dims[1];
  const logitH = dims[2];
  const logitW = dims[3];
  const totalPixels = logitH * logitW;

  // 逐像素 argmax + softmax 概率
  const classMap = new Int32Array(totalPixels);
  const maxProbs = new Float32Array(totalPixels);

  for (let i = 0; i < totalPixels; i++) {
    let bestClass = 0;
    let maxVal = -Infinity;
    for (let c = 0; c < numClasses; c++) {
      const val = output[c * totalPixels + i];
      if (val > maxVal) {
        maxVal = val;
        bestClass = c;
      }
    }

    // softmax（数值稳定）
    let maxLogit = -Infinity;
    for (let c = 0; c < numClasses; c++) {
      const v = output[c * totalPixels + i];
      if (v > maxLogit) maxLogit = v;
    }
    let sumExp = 0;
    for (let c = 0; c < numClasses; c++) {
      sumExp += Math.exp(output[c * totalPixels + i] - maxLogit);
    }
    const prob = Math.exp(output[bestClass * totalPixels + i] - maxLogit) / sumExp;

    classMap[i] = bestClass;
    maxProbs[i] = prob;
  }

  const segScaleX = origW / logitW;
  const segScaleY = origH / logitH;

  const detections = [];
  for (let classId = 0; classId < numClasses; classId++) {
    if (classId >= labels.length) break;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let maxClassProb = 0;
    let pixelCount = 0;

    for (let i = 0; i < totalPixels; i++) {
      if (classMap[i] !== classId) continue;
      const prob = maxProbs[i];
      if (prob < scoreThreshold) continue;

      pixelCount++;
      const lx = i % logitW;
      const ly = (i / logitW) | 0;
      const ox = lx * segScaleX;
      const oy = ly * segScaleY;

      if (ox < minX) minX = ox;
      if (oy < minY) minY = oy;
      if (ox > maxX) maxX = ox;
      if (oy > maxY) maxY = oy;
      if (prob > maxClassProb) maxClassProb = prob;
    }

    if (pixelCount > 0) {
      const bx = Math.max(0, Math.floor(minX));
      const by = Math.max(0, Math.floor(minY));
      const bw = Math.min(origW - bx, Math.ceil(maxX - minX));
      const bh = Math.min(origH - by, Math.ceil(maxY - minY));

      if (bw > 0 && bh > 0) {
        const mask = new Uint8Array(origW * origH);
        for (let i = 0; i < totalPixels; i++) {
          if (classMap[i] !== classId || maxProbs[i] < scoreThreshold) continue;

          const lx = i % logitW;
          const ly = (i / logitW) | 0;
          const startX = Math.max(0, Math.floor(lx * segScaleX));
          const startY = Math.max(0, Math.floor(ly * segScaleY));
          const endX = Math.min(origW, Math.floor((lx + 1) * segScaleX));
          const endY = Math.min(origH, Math.floor((ly + 1) * segScaleY));

          for (let y = startY; y < endY; y++) {
            const rowOffset = y * origW;
            for (let x = startX; x < endX; x++) {
              mask[rowOffset + x] = 255;
            }
          }
        }

        detections.push(
          createDetection(labels[classId], maxClassProb, createBox(bx, by, bw, bh), mask, origW, origH)
        );
      }
    }
  }

  return detections;
}

module.exports = { processSegmentation };

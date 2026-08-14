'use strict';

/**
 * 检测结果类型。
 * mask 为 Uint8Array（0/255，全帧尺寸），仅 FASHN 分割模型产生。
 */

function createBox(x, y, width, height) {
  return { x, y, width, height };
}

function createDetection(className, score, box, mask = null, maskWidth = 0, maskHeight = 0) {
  return { className, score, box, mask, maskWidth, maskHeight };
}

function clampRect(box, maxWidth, maxHeight) {
  const x = Math.max(0, Math.min(box.x, Math.max(0, maxWidth - 1)));
  const y = Math.max(0, Math.min(box.y, Math.max(0, maxHeight - 1)));
  const width = Math.min(box.width, maxWidth - x);
  const height = Math.min(box.height, maxHeight - y);
  return { x, y, width, height };
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const intersectionWidth = Math.max(0, x2 - x1);
  const intersectionHeight = Math.max(0, y2 - y1);
  const intersection = intersectionWidth * intersectionHeight;
  const areaA = a.width * a.height;
  const areaB = b.width * b.height;
  const union = areaA + areaB - intersection;
  return union <= 0 ? 0 : intersection / union;
}

module.exports = {
  createBox,
  createDetection,
  clampRect,
  iou,
};

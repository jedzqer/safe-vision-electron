'use strict';

/**
 * NudeNet（model/320n.onnx）YOLO 后处理 + NMS。
 */
const { NUDENET_LABELS } = require('../core/labels');
const { createBox, createDetection, iou } = require('../core/types');

const EXPECTED_CHANNELS = 4 + NUDENET_LABELS.length; // 22

/**
 * @param {Float32Array} output 推理输出数据
 * @param {number[]} dims 输出维度
 * @param {{xPad:number,yPad:number,origW:number,origH:number}} meta 预处理元数据
 * @param {number} modelWidth 输入尺寸（320）
 * @param {number} modelHeight
 * @param {number} scoreThreshold 0.2
 * @param {number} nmsScoreThreshold 0.25
 * @param {number} nmsIouThreshold 0.45
 */
function processOutput(output, dims, meta, modelWidth, modelHeight, scoreThreshold, nmsScoreThreshold, nmsIouThreshold) {
  if (dims.length !== 3 || dims[0] !== 1) {
    return [];
  }

  // Ultralytics end2end 导出格式: [1, max_det, 6] = [x1,y1,x2,y2,conf,class_id]，已含 NMS
  if (dims.length === 3 && dims[2] === 6) {
    return processEnd2End(output, dims, meta, modelWidth, modelHeight, scoreThreshold);
  }

  let channels = dims[1];
  let rows = dims[2];
  let channelsLast = false;

  if (channels !== EXPECTED_CHANNELS && rows === EXPECTED_CHANNELS) {
    channels = dims[2];
    rows = dims[1];
    channelsLast = true;
  }

  const rawDetections = [];

  for (let i = 0; i < rows; i++) {
    const x = readCell(output, channelsLast, channels, rows, 0, i);
    const y = readCell(output, channelsLast, channels, rows, 1, i);
    const w = readCell(output, channelsLast, channels, rows, 2, i);
    const h = readCell(output, channelsLast, channels, rows, 3, i);

    let maxScore = 0;
    let classId = -1;
    for (let c = 4; c < channels; c++) {
      const score = readCell(output, channelsLast, channels, rows, c, i);
      if (score > maxScore) {
        maxScore = score;
        classId = c - 4;
      }
    }

    if (maxScore < scoreThreshold || classId < 0 || classId >= NUDENET_LABELS.length) {
      continue;
    }

    const xTopLeft = x - w / 2;
    const yTopLeft = y - h / 2;

    let scaledX = (xTopLeft * (meta.origW + meta.xPad)) / modelWidth;
    let scaledY = (yTopLeft * (meta.origH + meta.yPad)) / modelHeight;
    let scaledW = (w * (meta.origW + meta.xPad)) / modelWidth;
    let scaledH = (h * (meta.origH + meta.yPad)) / modelHeight;

    scaledX = Math.max(0, Math.min(scaledX, meta.origW));
    scaledY = Math.max(0, Math.min(scaledY, meta.origH));
    scaledW = Math.min(scaledW, meta.origW - scaledX);
    scaledH = Math.min(scaledH, meta.origH - scaledY);

    const box = createBox(Math.floor(scaledX), Math.floor(scaledY), Math.floor(scaledW), Math.floor(scaledH));
    rawDetections.push(createDetection(NUDENET_LABELS[classId], maxScore, box));
  }

  return applyNms(rawDetections, nmsScoreThreshold, nmsIouThreshold);
}

function processEnd2End(output, dims, meta, modelWidth, modelHeight, scoreThreshold) {
  const detections = [];
  const numDets = dims[1];
  const stride = 6;

  const scaleX = (meta.origW + meta.xPad) / modelWidth;
  const scaleY = (meta.origH + meta.yPad) / modelHeight;

  for (let i = 0; i < numDets; i++) {
    const base = i * stride;
    const score = output[base + 4];
    const classId = output[base + 5] | 0;

    if (score < scoreThreshold || classId < 0 || classId >= NUDENET_LABELS.length) {
      continue;
    }

    let x1 = Math.max(0, Math.min(output[base] * scaleX, meta.origW));
    let y1 = Math.max(0, Math.min(output[base + 1] * scaleY, meta.origH));
    let x2 = Math.max(0, Math.min(output[base + 2] * scaleX, meta.origW));
    let y2 = Math.max(0, Math.min(output[base + 3] * scaleY, meta.origH));

    const w = x2 - x1;
    const h = y2 - y1;
    if (w <= 0 || h <= 0) {
      continue;
    }

    detections.push(createDetection(NUDENET_LABELS[classId], score, createBox(Math.floor(x1), Math.floor(y1), Math.floor(w), Math.floor(h))));
  }

  return detections;
}

function readCell(output, channelsLast, channels, rows, channel, row) {
  if (channelsLast) {
    return output[row * channels + channel];
  }
  return output[channel * rows + row];
}

function applyNms(detections, scoreThreshold, iouThreshold) {
  let filtered = detections
    .filter((d) => d.score >= scoreThreshold)
    .sort((a, b) => b.score - a.score);

  const results = [];
  while (filtered.length > 0) {
    const current = filtered[0];
    results.push(current);
    filtered = filtered.slice(1).filter((d) => iou(current.box, d.box) < iouThreshold);
  }

  return results;
}

module.exports = { processOutput };

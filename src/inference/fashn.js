'use strict';

/**
 * FASHN Human Parser（model/fashn_human_parser.onnx）分割后处理。
 * 按实际输出维度自适应（H/W 从输出 shape 读取），避免硬编码尺寸导致的宽高互换问题。
 *
 * 优化：
 * - 逐像素扫描共 3 遍：argmax（即 maxLogit）→ softmax 只对最优类求概率 → 稀疏线段构建；
 *   相比逐类全扫描（C 遍 softmax + 每类独立 bounding box 扫描）大幅减少访存。
 * - mask 从全帧 Uint8Array 改为稀疏线段表 maskSegments（按行 [x0,x1) 段，全帧像素坐标），
 *   构建与遮挡应用都只触碰命中像素，不再整帧扫描。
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
  const classLimit = Math.min(numClasses, labels.length);

  const segScaleX = origW / logitW;
  const segScaleY = origH / logitH;

  // 第 1 遍：argmax（同时得到每像素最大 logit）
  const classMap = new Int32Array(totalPixels);
  const maxLogitArr = new Float32Array(totalPixels);
  for (let i = 0; i < totalPixels; i++) {
    let bestClass = 0;
    let maxVal = -Infinity;
    for (let c = 0, base = 0; c < numClasses; c++, base += totalPixels) {
      const val = output[base + i];
      if (val > maxVal) {
        maxVal = val;
        bestClass = c;
      }
    }
    classMap[i] = bestClass;
    maxLogitArr[i] = maxVal;
  }

  // 第 2 遍：softmax 只对最优类求概率，过阈值像素标记 keep 并累计逐类统计
  const keep = new Uint8Array(totalPixels);
  const classStats = [];
  for (let c = 0; c < classLimit; c++) {
    classStats.push({ minX: Infinity, maxX: -1, minY: Infinity, maxY: -1, count: 0, maxProb: 0 });
  }

  for (let i = 0; i < totalPixels; i++) {
    const bestClass = classMap[i];
    if (bestClass >= classLimit) continue;
    const maxLogit = maxLogitArr[i];

    let sumExp = 0;
    for (let c = 0, base = 0; c < numClasses; c++, base += totalPixels) {
      sumExp += Math.exp(output[base + i] - maxLogit);
    }
    const prob = Math.exp(output[bestClass * totalPixels + i] - maxLogit) / sumExp;
    if (prob < scoreThreshold) continue;

    keep[i] = 1;
    const st = classStats[bestClass];
    st.count++;
    if (prob > st.maxProb) st.maxProb = prob;

    const lx = i % logitW;
    const ly = (i / logitW) | 0;
    const ox = lx * segScaleX;
    const oy = ly * segScaleY;
    if (ox < st.minX) st.minX = ox;
    if (oy < st.minY) st.minY = oy;
    if (ox > st.maxX) st.maxX = ox;
    if (oy > st.maxY) st.maxY = oy;
  }

  // 第 3 遍：一次性扫描全部像素，构建所有类的稀疏线段表（全帧像素坐标）
  const segmentsByClass = buildSegmentsAll(keep, classMap, logitW, logitH, origW, origH, segScaleX, segScaleY, classLimit);

  const detections = [];
  for (let c = 0; c < classLimit; c++) {
    const st = classStats[c];
    const segments = segmentsByClass ? segmentsByClass[c] : null;
    if (st.count === 0 || !segments) continue;

    const bx = Math.max(0, Math.floor(st.minX));
    const by = Math.max(0, Math.floor(st.minY));
    const bw = Math.min(origW - bx, Math.ceil(st.maxX - st.minX));
    const bh = Math.min(origH - by, Math.ceil(st.maxY - st.minY));

    if (bw > 0 && bh > 0) {
      detections.push(
        createDetection(labels[c], st.maxProb, createBox(bx, by, bw, bh), segments, origW, origH)
      );
    }
  }

  return detections;
}

/**
 * 单遍扫描所有像素，构建全部类的行线段表。
 * 每行维护各活跃类的连续段，非命中像素或异类像素会关闭对应段。
 * @returns {Array|null} segmentsByClass：长度为 classLimit 的数组，
 *   每项为长度为 origH 的数组（null 表示该类无命中），
 *   行项为 [[x0,x1), ...]（有序、已合并、x1 不含，全帧像素坐标）。
 */
function buildSegmentsAll(keep, classMap, logitW, logitH, origW, origH, segScaleX, segScaleY, classLimit) {
  const segmentsByClass = [];
  for (let c = 0; c < classLimit; c++) {
    segmentsByClass.push(null);
  }
  let anyClass = false;

  for (let ly = 0; ly < logitH; ly++) {
    const rowBase = ly * logitW;
    const bandStartY = Math.max(0, Math.floor(ly * segScaleY));
    const bandEndY = Math.min(origH, Math.max(bandStartY + 1, Math.ceil((ly + 1) * segScaleY)));

    // 本 logit 行内各类的活跃段状态
    const runStart = new Int32Array(classLimit).fill(-1);
    const runEnd = new Int32Array(classLimit);
    const rowSegsByClass = new Array(classLimit);
    let active = [];

    const closeRun = (a) => {
      const segs = rowSegsByClass[a] || (rowSegsByClass[a] = []);
      segs.push([runStart[a], runEnd[a]]);
      runStart[a] = -1;
    };

    for (let lx = 0; lx < logitW; lx++) {
      const i = rowBase + lx;
      if (keep[i] !== 0) {
        const c = classMap[i];
        if (c >= classLimit) continue;
        const startX = Math.max(0, Math.floor(lx * segScaleX));
        const endX = Math.min(origW, Math.max(startX + 1, Math.ceil((lx + 1) * segScaleX)));

        // 异类命中像素会关闭其它所有活跃段
        if (active.length > 0) {
          const next = [];
          for (let k = 0; k < active.length; k++) {
            const a = active[k];
            if (a === c) {
              next.push(a);
            } else {
              closeRun(a);
            }
          }
          active = next;
        }

        if (runStart[c] < 0) {
          runStart[c] = startX;
          runEnd[c] = endX;
          active.push(c);
        } else if (startX <= runEnd[c]) {
          if (endX > runEnd[c]) runEnd[c] = endX;
        } else {
          // 同类但出现空隙：关闭旧段，另起新段（active 中移除后重新加入）
          closeRun(c);
          active = active.filter((a) => a !== c);
          runStart[c] = startX;
          runEnd[c] = endX;
          active.push(c);
        }
      } else if (active.length > 0) {
        // 非命中像素关闭所有活跃段
        for (let k = 0; k < active.length; k++) {
          closeRun(active[k]);
        }
        active = [];
      }
    }
    // 行末收尾
    for (let k = 0; k < active.length; k++) {
      closeRun(active[k]);
    }

    // 复制到该 logit 行对应的全帧行带
    for (let c = 0; c < classLimit; c++) {
      const segs = rowSegsByClass[c];
      if (!segs) continue;
      anyClass = true;
      let target = segmentsByClass[c];
      if (!target) {
        target = segmentsByClass[c] = new Array(origH);
      }
      for (let y = bandStartY; y < bandEndY; y++) {
        target[y] = segs;
      }
    }
  }

  return anyClass ? segmentsByClass : null;
}

module.exports = { processSegmentation };

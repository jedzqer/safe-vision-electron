'use strict';

/**
 * 核心视频处理管线。
 * 读取视频帧 → 按跳帧窗口分组 → 中间帧推理 → 组内全部帧应用遮挡 → 管道写入编码器。
 */
const fs = require('fs');
const path = require('path');
const { probeVideo, streamFrames, startWriter, writeFrame, closeWriter, canCopyAudio } = require('./ffmpeg');
const { applyMask } = require('./mask');
const { Detector } = require('../inference/detectors');
const { iou } = require('../core/types');

const SIMILARITY_THRESHOLD = 0.3;

class AbortError extends Error {
  constructor() {
    super('处理已取消');
    this.name = 'AbortError';
    this.cancelled = true;
  }
}

/**
 * 处理单个视频。
 * @param {object} options
 * @param {string} options.inputPath
 * @param {string} [options.outputPath]
 * @param {string[]} [options.classFilter]
 * @param {string} options.maskStyle black|mosaic|blur|sketch
 * @param {number} [options.mosaicBlockSize=15]
 * @param {number} [options.blurRadius=12]
 * @param {boolean} [options.reverseMask=false]
 * @param {number} [options.skipWindow=1]
 * @param {boolean} [options.optimizeSkip=false]
 * @param {boolean} [options.preserveAudio=true]
 * @param {string} options.ffmpegPath
 * @param {string} options.ffprobePath
 * @param {Array} options.detectors [{modelPath,modelType,inputSize,inputWidth,inputHeight,scoreThreshold,nmsScoreThreshold,nmsIoUThreshold,preferredProviders}]
 * @param {(msg:string)=>void} [options.logger]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{results:Array, totalAppliedDetections:number, anyDetectionHit:boolean, outputPath:string}>}
 */
async function processVideo(options) {
  const logger = options.logger || (() => {});
  const signal = options.signal;

  throwIfAborted(signal);

  const { width, height, fps } = await probeVideo(options.inputPath, {
    ffprobePath: options.ffprobePath || 'ffprobe',
    ffmpegPath: options.ffmpegPath || 'ffmpeg',
    logger,
  });
  const outputPath = resolveOutputPath(options.inputPath, options.outputPath);
  const allowedClasses = buildClassFilter(options.classFilter);
  const skipWindow = ensureOddSkip(options.skipWindow);

  // 初始化检测器
  const detectorObjs = [];
  for (const cfg of options.detectors || []) {
    throwIfAborted(signal);
    detectorObjs.push(await new Detector(cfg, logger).init());
  }

  let writer = null;
  try {
    logger(`[INFO] 视频尺寸: ${width}x${height}, fps: ${Number(fps.toFixed(3))}`);
    logger(
      `[INFO] 检测器数量: ${detectorObjs.length}, skip_window=${skipWindow}, optimize_skip=${options.optimizeSkip}, reverse_mask=${options.reverseMask}, preserve_audio=${options.preserveAudio !== false}`
    );

    // 音频仅在编码安全时可流复制（省一次重编码）；否则仍重编码为 AAC
    const audioCopy = options.preserveAudio !== false && (await canCopyAudio(options.inputPath, { ffprobePath: options.ffprobePath || 'ffprobe' }));

    writer = startWriter(outputPath, width, height, fps, options.inputPath, {
      ffmpegPath: options.ffmpegPath || 'ffmpeg',
      preserveAudio: options.preserveAudio !== false,
      audioCopy,
    });
    let writerError = '';
    writer.stderr.on('data', (c) => {
      writerError = (writerError + c.toString()).slice(-16000);
    });
    const writerExit = new Promise((resolve, reject) => {
      writer.once('error', reject);
      writer.once('close', (code) => resolve(code));
    });

    const results = [];
    const state = {
      groupIndex: 0,
      previousAnchor: null,
      pendingGroup: null,
      anyDetectionHit: false,
      totalAppliedDetections: 0,
      frameCount: 0,
    };

    const overallStart = Date.now();
    let currentGroup = [];

    for await (const frame of streamFrames(options.inputPath, options.ffmpegPath || 'ffmpeg', {
      width,
      height,
      signal,
      logger,
    })) {
      throwIfAborted(signal);
      state.frameCount++;
      currentGroup.push(frame);
      if (currentGroup.length === skipWindow) {
        await processReadyGroup(currentGroup, options, detectorObjs, allowedClasses, writer, results, state);
        currentGroup = [];
      }
    }

    if (currentGroup.length > 0) {
      await processReadyGroup(currentGroup, options, detectorObjs, allowedClasses, writer, results, state);
    }

    await flushPendingGroup(options, detectorObjs, allowedClasses, writer, results, state);

    // 关闭编码器输入
    logger('[ENCODE] 帧读取与处理完成，开始关闭编码输入...');
    await closeWriter(writer);
    logger('[ENCODE] 编码输入已关闭，等待 ffmpeg 退出...');
    const code = await writerExit;
    if (code !== 0) {
      throw new Error(`视频编码失败（退出码 ${code}）: ${writerError.trimEnd().slice(-2000)}`);
    }
    logger(`[FFMPEG] 编码完成。输出: ${writerError.trimEnd().slice(-1500)}`);

    if (!state.anyDetectionHit && fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
      logger(`[INFO] 未检测到命中目标，已删除输出文件: ${outputPath}`);
    }

    const totalMs = Date.now() - overallStart;
    logger(
      `[INFO] 处理完成，总帧数: ${results.length}，总应用检测框: ${state.totalAppliedDetections}，总耗时: ${(totalMs / 1000).toFixed(2)}s`
    );

    return {
      results,
      totalAppliedDetections: state.totalAppliedDetections,
      anyDetectionHit: state.anyDetectionHit,
      outputPath,
    };
  } finally {
    for (const d of detectorObjs) {
      d.release();
    }
    if (writer && !writer.killed) {
      try {
        writer.kill();
      } catch {
        // ignore
      }
    }
  }
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw new AbortError();
  }
}

function resolveOutputPath(inputPath, outputPath) {
  if (outputPath && String(outputPath).trim()) {
    return outputPath;
  }
  const dir = path.dirname(inputPath);
  const name = path.basename(inputPath, path.extname(inputPath));
  return path.join(dir, `${name}_masked.mp4`);
}

function buildClassFilter(classFilter) {
  if (!classFilter || classFilter.length === 0) {
    return null;
  }
  return new Set(classFilter.map((c) => c.toLowerCase()));
}

function filterDetections(detections, allowedClasses) {
  if (!allowedClasses || allowedClasses.size === 0) {
    return detections;
  }
  return detections.filter((d) => allowedClasses.has(d.className.toLowerCase()));
}

function ensureOddSkip(skipWindow) {
  const safe = Math.max(1, skipWindow | 0);
  return safe % 2 === 0 ? safe + 1 : safe;
}

/**
 * 处理一组就绪帧（含 optimizeSkip 的锚点/挂起逻辑）。
 */
async function processReadyGroup(groupFrames, options, detectorObjs, allowedClasses, writer, results, state) {
  state.groupIndex++;

  if (!options.optimizeSkip || options.skipWindow <= 1) {
    const current = await detectGroup(groupFrames, detectorObjs, allowedClasses);
    await processGroupFrames(groupFrames, current.detections, options, writer, results, state);
    state.previousAnchor = current;
    return;
  }

  const isAnchorGroup = state.groupIndex % 2 === 1;
  if (isAnchorGroup) {
    const current = await detectGroup(groupFrames, detectorObjs, allowedClasses);

    if (state.pendingGroup && state.previousAnchor) {
      const similarity = calculateSimilarity(state.previousAnchor.detections, current.detections);

      let pendingDetections;
      if (similarity >= SIMILARITY_THRESHOLD) {
        pendingDetections = state.previousAnchor.detections;
      } else {
        const detectedPending = await detectGroup(state.pendingGroup.frames, detectorObjs, allowedClasses);
        pendingDetections = detectedPending.detections;
      }

      await processGroupFrames(state.pendingGroup.frames, pendingDetections, options, writer, results, state);
      state.pendingGroup = null;
    }

    await processGroupFrames(groupFrames, current.detections, options, writer, results, state);
    state.previousAnchor = current;
    return;
  }

  state.pendingGroup = { groupIndex: state.groupIndex, frames: groupFrames };
}

/** 收尾：处理最后一个挂起组。 */
async function flushPendingGroup(options, detectorObjs, allowedClasses, writer, results, state) {
  if (!state.pendingGroup) {
    return;
  }

  let finalDetections;
  if (state.previousAnchor) {
    finalDetections = state.previousAnchor.detections;
  } else {
    const detectedPending = await detectGroup(state.pendingGroup.frames, detectorObjs, allowedClasses);
    finalDetections = detectedPending.detections;
  }

  await processGroupFrames(state.pendingGroup.frames, finalDetections, options, writer, results, state);
  state.pendingGroup = null;
}

/**
 * 检测一组帧：只取中间帧送入各检测器（并行），汇总并过滤类别。
 * @returns {Promise<{anchorFrameIndex:number, detections:Array}>}
 */
async function detectGroup(groupFrames, detectorObjs, allowedClasses) {
  const middleFrame = groupFrames[Math.floor(groupFrames.length / 2)];
  const allResults = await Promise.all(
    detectorObjs.map((detector) =>
      detector.detect({
        buffer: middleFrame.buffer,
        width: middleFrame.width,
        height: middleFrame.height,
      })
    )
  );
  const allDetections = [];
  for (const dets of allResults) {
    allDetections.push(...dets);
  }
  return {
    anchorFrameIndex: middleFrame.index,
    detections: filterDetections(allDetections, allowedClasses),
  };
}

/**
 * 组内全部帧：应用遮挡 → 写入编码器 → 记录结果。
 */
async function processGroupFrames(groupFrames, detections, options, writer, results, state) {
  const maskOptions = {
    maskStyle: options.maskStyle,
    mosaicBlockSize: options.mosaicBlockSize,
    blurRadius: options.blurRadius,
    reverseMask: options.reverseMask,
  };

  for (const frame of groupFrames) {
    if (detections.length > 0) {
      applyMask(frame.buffer, frame.width, frame.height, detections, maskOptions);
      state.anyDetectionHit = true;
      state.totalAppliedDetections += detections.length;
    }
    await writeFrame(writer, frame.buffer);

    // 结果只保留轻量信息（丢弃大 mask）
    results.push({
      frameIndex: frame.index,
      frameId: `frame_${frame.index}`,
      detections: detections.map((d) => ({
        className: d.className,
        score: d.score,
        box: { x: d.box.x, y: d.box.y, width: d.box.width, height: d.box.height },
      })),
    });
  }
}

/** 检测集合相似度（IoU 双向平均）。 */
function calculateSimilarity(first, second) {
  if (first.length === 0 && second.length === 0) return 1;
  if (first.length === 0 || second.length === 0) return 0;

  const scores = [];
  addDirectionalSimilarity(scores, first, second);
  addDirectionalSimilarity(scores, second, first);
  if (scores.length === 0) return 0;
  return scores.reduce((a, b) => a + b, 0) / scores.length;
}

function addDirectionalSimilarity(scores, source, target) {
  for (const det of source) {
    let best = 0;
    for (const other of target) {
      if (other.className.toLowerCase() !== det.className.toLowerCase()) continue;
      best = Math.max(best, iou(det.box, other.box));
    }
    scores.push(best);
  }
}

module.exports = { processVideo, AbortError, MaskStyle: require('./mask').MaskStyle };

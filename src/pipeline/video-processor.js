'use strict';

/**
 * 核心视频处理管线（软件流水线）。
 * 解码预取泵独立读帧（有界队列）→ 按跳帧窗口分组 → 中间帧推理 →
 * 组内全部帧应用遮挡 → 批量写入编码器。
 * 推理下一组与编码上一组重叠，总耗时逼近 max(解码, 推理, 编码)。
 */
const fs = require('fs');
const path = require('path');
const {
  probeVideo,
  startFramePrefetcher,
  startWriter,
  writeFrames,
  closeWriter,
  canCopyAudio,
} = require('./ffmpeg');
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

  const { width, height, fps, frames } = await probeVideo(options.inputPath, {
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
  let prefetcher = null;
  try {
    logger(`[INFO] 视频尺寸: ${width}x${height}, fps: ${Number(fps.toFixed(3))}`);
    logger(
      `[INFO] 检测器数量: ${detectorObjs.length}, skip_window=${skipWindow}, optimize_skip=${options.optimizeSkip}, reverse_mask=${options.reverseMask}, preserve_audio=${options.preserveAudio !== false}`
    );
    logger('[INFO] 流水线: 解码预取泵 + 推理/编码重叠');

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
      anyDetectionHit: false,
      totalAppliedDetections: 0,
      frameCount: 0,
    };
    // 各阶段耗时统计（解码 / 推理 / 编码相互重叠，三者之和 ≥ 总耗时）
    const timing = { decode: 0, inference: 0, encode: 0 };

    const overallStart = Date.now();

    // 软件流水线：解码预取泵独立读帧，主循环把「推理下一组」与「编码上一组」重叠
    prefetcher = startFramePrefetcher(options.inputPath, options.ffmpegPath || 'ffmpeg', {
      width,
      height,
      signal,
      logger,
      maxBufferedFrames: 2 * skipWindow,
      expectedFrames: frames,
    });

    if (options.optimizeSkip && skipWindow > 1) {
      await runPipelinedGroupsOptimize(prefetcher, options, detectorObjs, allowedClasses, writer, results, state, timing, signal, skipWindow);
    } else {
      await runPipelinedGroups(prefetcher, options, detectorObjs, allowedClasses, writer, results, state, timing, signal, skipWindow);
    }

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
      `[INFO] 处理完成，总帧数: ${results.length}，总应用检测框: ${state.totalAppliedDetections}，总耗时: ${(totalMs / 1000).toFixed(2)}s` +
        `（解码 ${(timing.decode / 1000).toFixed(2)}s / 推理 ${(timing.inference / 1000).toFixed(2)}s / 编码 ${(timing.encode / 1000).toFixed(2)}s）`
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
    if (prefetcher) {
      try {
        await prefetcher.stop();
      } catch {
        // ignore
      }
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
 * 计时包装：累计 promise 的等待耗时（解码 / 推理 / 编码各阶段相互重叠）。
 */
function timedPromise(promise, timing, key) {
  const start = Date.now();
  return promise.then(
    (value) => {
      timing[key] += Date.now() - start;
      return value;
    },
    (error) => {
      timing[key] += Date.now() - start;
      throw error;
    }
  );
}

/**
 * 标记 promise 为已处理（防止并发早退路径下的 unhandled rejection）。
 * 返回原 promise，await 它仍能拿到真实结果/错误。
 */
function guard(p) {
  p.catch(() => {});
  return p;
}

/**
 * 两段式流水线（无 optimizeSkip / skipWindow<=1）：
 * 读下一组 → 启动推理 → 编码上一组（与推理并行）→ 收推理结果。
 */
async function runPipelinedGroups(prefetcher, options, detectorObjs, allowedClasses, writer, results, state, timing, signal, skipWindow) {
  const readGroup = (n) => timedPromise(prefetcher.readGroup(n), timing, 'decode');
  const detect = (frames) =>
    timedPromise(detectGroup(frames, detectorObjs, allowedClasses).then((r) => r.detections), timing, 'inference');
  const write = (frames, detections) => timedPromise(writeGroup(frames, detections, options, writer, results, state), timing, 'encode');

  let group = await readGroup(skipWindow);
  if (group === null) {
    return;
  }
  state.groupIndex++;
  state.frameCount += group.length;

  let pDet = guard(detect(group)); // 首组推理立即启动（guard：早退路径防未处理 rejection）
  let current = group;

  for (;;) {
    const next = await readGroup(skipWindow); // 队列已预读，几乎立即返回（此间上一组推理在跑）
    if (next === null) break;
    throwIfAborted(signal);
    state.groupIndex++;
    state.frameCount += next.length;
    const dets = await pDet; // 收上一组推理结果（推理串行：同一检测器会话不可并发 run）
    const pDetNext = guard(detect(next)); // 启动下一组推理（与编码上一组并行）
    await write(current, dets); // 编码上一组
    current = next;
    pDet = pDetNext;
  }

  // 收尾：写入最后一组
  const dets = await pDet;
  await write(current, dets);
}

/**
 * 含 optimizeSkip 的流水线：奇数组为锚点，偶数组挂起；
 * 锚点推理立即启动，编码上一锚点与检测当前锚点 / 挂起组并行。
 */
async function runPipelinedGroupsOptimize(prefetcher, options, detectorObjs, allowedClasses, writer, results, state, timing, signal, skipWindow) {
  const readGroup = (n) => timedPromise(prefetcher.readGroup(n), timing, 'decode');
  const detect = (frames) =>
    timedPromise(detectGroup(frames, detectorObjs, allowedClasses).then((r) => r.detections), timing, 'inference');
  const write = (frames, detections) => timedPromise(writeGroup(frames, detections, options, writer, results, state), timing, 'encode');

  let group = await readGroup(skipWindow);
  if (group === null) {
    return;
  }

  state.groupIndex = 1;
  state.frameCount += group.length;
  let anchor = group; // 上一锚点组（写入推迟到下一锚点/收尾，以便与推理重叠）
  let pDetAnchor = guard(detect(anchor)); // 锚点推理立即启动
  let pending = null; // 挂起组（偶数组）

  for (;;) {
    const g = await readGroup(skipWindow);
    if (g === null) break;
    throwIfAborted(signal);
    state.frameCount += g.length;
    state.groupIndex++;

    if (state.groupIndex % 2 === 1) {
      // 锚点组：编码上一锚点与检测当前锚点并行；检测本身严格串行
      // （同一检测器会话不可并发 run，FASHN 的 DML→CPU 回退窗口同理）
      const detsAnchor = await pDetAnchor; // 上一锚点推理（读取期间已在跑）
      const writePrev = guard(write(anchor, detsAnchor)); // 编码上一锚点（不 await，与推理并行）
      const pDetNext = guard(detect(g)); // 当前锚点推理：与编码上一锚点并行
      const detsNext = await pDetNext;

      if (pending) {
        const similarity = calculateSimilarity(detsAnchor, detsNext);
        const pDetPending = guard(
          similarity >= SIMILARITY_THRESHOLD ? Promise.resolve(detsAnchor) : detect(pending.frames)
        );
        await writePrev; // 顺序：上一锚点先于挂起组
        const detsPending = await pDetPending; // 挂起组检测与编码上一锚点并行
        await write(pending.frames, detsPending);
        pending = null;
      } else {
        await writePrev;
      }

      anchor = g;
      pDetAnchor = pDetNext;
    } else {
      // 偶数组：仅挂起，等待下一锚点决定复用或重检测
      pending = { frames: g };
    }
  }

  // 收尾：写入最后一个锚点 + 挂起组（若有）
  if (anchor) {
    const detsAnchor = await pDetAnchor;
    await write(anchor, detsAnchor);
    if (pending) {
      // 与原 flushPendingGroup 一致：复用上一锚点检测结果
      await write(pending.frames, detsAnchor);
    }
  } else if (pending) {
    // 防御分支（首组恒为锚点，正常不会到达）
    const detsPending = await detect(pending.frames);
    await write(pending.frames, detsPending);
  }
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
 * 组内全部帧：应用遮挡 → 记录结果 → 批量写入编码器（writeFrames 背压）。
 */
async function writeGroup(groupFrames, detections, options, writer, results, state) {
  const maskOptions = {
    maskStyle: options.maskStyle,
    mosaicBlockSize: options.mosaicBlockSize,
    blurRadius: options.blurRadius,
    reverseMask: options.reverseMask,
  };

  const buffers = new Array(groupFrames.length);
  for (let i = 0; i < groupFrames.length; i++) {
    const frame = groupFrames[i];
    if (detections.length > 0) {
      applyMask(frame.buffer, frame.width, frame.height, detections, maskOptions);
      state.anyDetectionHit = true;
      state.totalAppliedDetections += detections.length;
    }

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
    buffers[i] = frame.buffer;
  }

  await writeFrames(writer, buffers, { signal: options.signal });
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

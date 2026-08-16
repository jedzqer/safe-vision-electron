'use strict';

/**
 * 批处理逻辑。
 * input → output / clean / compressed 目录结构；random 遮挡模式；时间戳文件名。
 */
const fs = require('fs');
const path = require('path');
const { processVideo } = require('./video-processor');
const { compressVideo } = require('./ffmpeg');
const { createAbortError } = require('../core/errors');

const SUPPORTED_EXTENSIONS = ['.mp4', '.avi', '.mov', '.mkv', '.flv', '.wmv'];
const MASK_STYLES = ['black', 'mosaic', 'blur', 'sketch'];

function isSupportedVideo(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_EXTENSIONS.includes(ext);
}

function timestamp() {
  const d = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_` +
    `${pad(d.getMilliseconds(), 3)}`
  );
}

/**
 * 解析 workspace：输入目录名为 input 时取父目录，否则取输入目录本身。
 */
function resolveWorkspaceDir(inputDir, workspaceDir) {
  if (workspaceDir && String(workspaceDir).trim()) {
    const resolved = path.resolve(workspaceDir);
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }
  if (path.basename(inputDir).toLowerCase() === 'input' && path.dirname(inputDir) !== inputDir) {
    const parent = path.dirname(inputDir);
    fs.mkdirSync(parent, { recursive: true });
    return parent;
  }
  fs.mkdirSync(inputDir, { recursive: true });
  return inputDir;
}

function resolveMaskStyle(value, allowRandom, random) {
  if (!value || !String(value).trim()) {
    return 'black';
  }
  const normalized = String(value).trim().toLowerCase();
  if (allowRandom && normalized === 'random') {
    return MASK_STYLES[random() * MASK_STYLES.length | 0];
  }
  if (MASK_STYLES.includes(normalized)) {
    return normalized;
  }
  throw new Error(`不支持的 mask: ${value}`);
}

/**
 * 执行批处理。
 * @param {object} options
 * @param {string} options.inputDirectory
 * @param {string} [options.workspaceDirectory]
 * @param {string} options.mask black|mosaic|blur|sketch|random
 * @param {number} [options.skipWindow=3]
 * @param {boolean} [options.optimizeSkip=true]
 * @param {boolean} [options.reverseMask=false]
 * @param {boolean} [options.preserveAudio=true]
 * @param {boolean} [options.compressOutput=true]
 * @param {number} [options.seed] random 模式固定种子
 * @param {string[]} [options.classFilter]
 * @param {object} [options.detectors] 检测器配置（同 processVideo）
 * @param {string} options.ffmpegPath
 * @param {string} options.ffprobePath
 * @param {(msg:string)=>void} [options.logger]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{workspace:string, hitFiles:number, cleanFiles:number, compressedFiles:number, files:Array}>}
 */
async function runBatch(options) {
  const logger = options.logger || (() => {});
  const signal = options.signal;

  const inputDir = path.resolve(options.inputDirectory);
  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    throw new Error(`输入目录不存在：${inputDir}`);
  }

  const workspace = resolveWorkspaceDir(inputDir, options.workspaceDirectory);
  // 注意：fs.mkdirSync 的返回值在 Windows 上可能带 \\?\ 前缀，统一 path.resolve 归一后再使用
  const outputDir = path.resolve(workspace, 'output');
  const cleanDir = path.resolve(workspace, 'clean');
  const compressedDir = path.resolve(workspace, 'compressed');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(cleanDir, { recursive: true });
  fs.mkdirSync(compressedDir, { recursive: true });

  const seed = options.seed;
  const random = seed !== undefined && seed !== null ? makeSeededRandom(seed) : Math.random;

  const files = fs
    .readdirSync(inputDir)
    .filter((name) => isSupportedVideo(name))
    .map((name) => path.join(inputDir, name))
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

  if (files.length === 0) {
    throw new Error(`未在目录中找到可处理视频: ${inputDir}`);
  }

  logger(`批处理开始，共 ${files.length} 个文件。workspace=${workspace}`);

  let hitFiles = 0;
  let cleanFiles = 0;
  let compressedFiles = 0;
  const fileSummaries = [];

  for (let i = 0; i < files.length; i++) {
    if (signal && signal.aborted) {
      throw createAbortError('批处理已取消');
    }

    const input = files[i];
    const maskStyle = resolveMaskStyle(options.mask, true, random);
    const outputPath = buildBatchOutputPath(outputDir, input);

    logger(`[${i + 1}/${files.length}] 处理: ${path.basename(input)}，mask=${maskStyle}`);

    const result = await processVideo({
      inputPath: input,
      outputPath,
      classFilter: options.classFilter,
      maskStyle,
      skipWindow: options.skipWindow != null ? options.skipWindow : 3,
      optimizeSkip: options.optimizeSkip != null ? options.optimizeSkip : true,
      reverseMask: !!options.reverseMask,
      preserveAudio: options.preserveAudio !== false,
      ffmpegPath: options.ffmpegPath,
      ffprobePath: options.ffprobePath,
      detectors: options.detectors || [],
      logger,
      signal,
    });

    if (!result.anyDetectionHit) {
      const cleanPath = buildBatchCleanPath(cleanDir, input);
      fs.renameSync(input, cleanPath);
      cleanFiles++;
      logger(`    未命中，已移动原文件到 clean: ${cleanPath}`);
      fileSummaries.push({ input, status: 'clean', cleanPath });
      continue;
    }

    hitFiles++;
    fileSummaries.push({ input, status: 'hit', outputPath });

    if (options.compressOutput) {
      const compressedPath = path.join(compressedDir, path.basename(outputPath));
      await compressVideo(outputPath, compressedPath, {
        ffmpegPath: options.ffmpegPath,
        preserveAudio: options.preserveAudio !== false,
        logger,
      });
      compressedFiles++;
      logger(`    压缩完成: ${compressedPath}`);
    }
  }

  logger(`批处理完成。命中文件=${hitFiles}，clean=${cleanFiles}，compressed=${compressedFiles}`);

  return {
    workspace,
    outputDir,
    cleanDir,
    compressedDir,
    hitFiles,
    cleanFiles,
    compressedFiles,
    files: fileSummaries,
  };
}

function buildBatchOutputPath(outputDir, inputPath) {
  const ts = timestamp();
  const baseName = path.basename(inputPath, path.extname(inputPath));
  return path.join(outputDir, `${ts}_${baseName}.mp4`);
}

function buildBatchCleanPath(cleanDir, inputPath) {
  const ts = timestamp();
  const fileName = path.basename(inputPath);
  let candidate = path.join(cleanDir, `${ts}_${fileName}`);
  // 避免时间戳冲突
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(cleanDir, `${ts}_${counter++}_${fileName}`);
  }
  return candidate;
}

/** 简单可复现随机数（mulberry32）。 */
function makeSeededRandom(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { runBatch, resolveMaskStyle, isSupportedVideo, makeSeededRandom };

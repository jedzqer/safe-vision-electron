'use strict';

/**
 * ONNX 会话管理：优先 DirectML（GPU），失败自动回退 CPU。
 */
const { nudenetPrepare, fashnPrepare } = require('../core/preprocess');
const { processOutput } = require('./nudenet');
const { processSegmentation } = require('./fashn');
const { MODEL_TYPES, FASHN_LABELS } = require('../core/labels');

let ort = null;
let ortLoadError = null;

function loadOrt() {
  if (ort) return ort;
  try {
    ort = require('onnxruntime-node');
  } catch (e) {
    ortLoadError = e;
    throw new Error(`无法加载 onnxruntime-node: ${e.message}`);
  }
  return ort;
}

/**
 * 会话缓存：按 modelPath + 提供方 + 维度覆盖 复用 ONNX 会话。
 * 批处理逐文件处理时避免每个视频重复创建会话（DML 初始化可达秒级）。
 */
const sessionCache = new Map();

function sessionCacheKey(modelPath, opts = {}) {
  const providers = (opts.preferredProviders || []).map((p) => String(p).toLowerCase()).join(',');
  const dims = opts.dimensionOverrides ? JSON.stringify(opts.dimensionOverrides) : '';
  return `${modelPath}||${providers}||${dims}`;
}

/**
 * @param {string} modelPath
 * @param {object} opts { preferredProviders?: string[], dimensionOverrides?: object }
 * @returns {{ session: any, provider: string, logger: (m:string)=>void }}
 */
async function createSession(modelPath, opts = {}) {
  const logger = opts.logger || (() => {});
  const key = sessionCacheKey(modelPath, opts);
  const cached = sessionCache.get(key);
  if (cached) {
    return cached;
  }

  const ortMod = loadOrt();
  const preferred = (opts.preferredProviders || []).map((p) => p.toLowerCase());

  const baseOptions = {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  };
  if (opts.dimensionOverrides) {
    baseOptions.freeDimensionOverrides = opts.dimensionOverrides;
  }

  let result = null;
  const tryDml = preferred.includes('dml') || preferred.includes('dmlexecutionprovider');
  if (tryDml) {
    try {
      const session = await ortMod.InferenceSession.create(modelPath, {
        ...baseOptions,
        executionProviders: ['dml'],
      });
      logger(`[INFER] 已使用 DirectML 加载模型: ${modelPath}`);
      result = { session, provider: 'DirectML' };
    } catch (e) {
      logger(`[INFER] DirectML 初始化失败，将回退 CPU。原因: ${e.message}`);
    }
  }

  if (!result) {
    const session = await ortMod.InferenceSession.create(modelPath, baseOptions);
    logger(`[INFER] 已使用 CPU 加载模型: ${modelPath}`);
    result = { session, provider: 'CPU' };
  }

  sessionCache.set(key, result);
  return result;
}

/**
 * 检测器包装：持有会话，对外提供 detect(frame) 接口。
 */
class Detector {
  constructor(cfg, logger) {
    this.cfg = cfg;
    this.logger = logger || (() => {});
    this.session = null;
    this.provider = 'CPU';
    this.inputName = null;
  }

  async init() {
    this.ort = loadOrt();
    const { session, provider } = await createSession(this.cfg.modelPath, {
      preferredProviders: this.cfg.preferredProviders,
      dimensionOverrides: this.cfg.dimensionOverrides,
      logger: this.logger,
    });
    this.session = session;
    this.provider = provider;
    // 会话由缓存持有，release() 不销毁共享会话
    // onnxruntime-node 1.27+: inputMetadata 为数组 [{name,isTensor,type,shape}]
    this.inputName = Array.isArray(session.inputMetadata)
      ? session.inputMetadata[0].name
      : Object.keys(session.inputMetadata)[0];
    return this;
  }

  get modelType() {
    return this.cfg.modelType;
  }

  /**
   * @param {{ buffer: Uint8Array, width: number, height: number }} frame
   */
  async detect(frame) {
    if (this.modelType === MODEL_TYPES.FashnHumanParser) {
      return this.detectFashn(frame);
    }
    return this.detectNudenet(frame);
  }

  async detectNudenet(frame) {
    const size = this.cfg.inputSize || 320;
    const meta = nudenetPrepare(frame.buffer, frame.width, frame.height, size);

    const inputTensor = new Float32Array(meta.blob);
    const inputShape = [1, 3, size, size];

    const results = await this.runWithFallback(inputTensor, inputShape);
    const output = Object.values(results)[0];
    const data = output.data instanceof Float32Array ? output.data : new Float32Array(output.data);
    const dims = Array.from(output.dims);

    return processOutput(
      data,
      dims,
      meta,
      size,
      size,
      this.cfg.scoreThreshold,
      this.cfg.nmsScoreThreshold,
      this.cfg.nmsIoUThreshold
    );
  }

  async detectFashn(frame) {
    const w = this.cfg.inputWidth || 384;
    const h = this.cfg.inputHeight || 576;
    const meta = fashnPrepare(frame.buffer, frame.width, frame.height, w, h);

    const inputTensor = new Float32Array(meta.blob);
    const inputShape = [1, 3, h, w];

    const results = await this.runWithFallback(inputTensor, inputShape);
    const output = Object.values(results)[0];
    const data = output.data instanceof Float32Array ? output.data : new Float32Array(output.data);
    const dims = Array.from(output.dims);

    return processSegmentation(data, dims, frame.width, frame.height, this.cfg.scoreThreshold, FASHN_LABELS);
  }

  /**
   * 推理并处理 DirectML 运行时失败 → 一次性回退 CPU。
   */
  async runWithFallback(inputTensor, inputShape) {
    const tensor = new this.ort.Tensor('float32', inputTensor, inputShape);
    try {
      return await this.session.run({ [this.inputName]: tensor });
    } catch (e) {
      if (this.provider === 'DirectML' && !this._dmlFailed) {
        this._dmlFailed = true;
        this.logger(`[INFER] DirectML 推理失败，回退 CPU。节点: ${e.message}`);
        try {
          this.session.release();
        } catch {
          // ignore
        }
        const created = await createSession(this.cfg.modelPath, {
          preferredProviders: [],
          dimensionOverrides: this.cfg.dimensionOverrides,
          logger: this.logger,
        });
        this.session = created.session;
        this.provider = 'CPU';
        // 让后续视频直接复用 CPU 会话，避免每个文件重试 DML
        sessionCache.set(
          sessionCacheKey(this.cfg.modelPath, {
            preferredProviders: this.cfg.preferredProviders,
            dimensionOverrides: this.cfg.dimensionOverrides,
          }),
          created
        );
        this.logger(`[INFER] 已回退 CPU 执行，模型: ${this.cfg.modelPath}`);
        return await this.session.run({ [this.inputName]: new this.ort.Tensor('float32', inputTensor, inputShape) });
      }
      throw e;
    }
  }

  release() {
    // 共享会话归缓存所有，不销毁；仅清引用
    this.session = null;
  }
}

module.exports = { loadOrt, createSession, Detector, ortLoadError };

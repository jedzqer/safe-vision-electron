'use strict';

/**
 * Safe Vision — Electron 主进程。
 * 窗口管理、IPC、视频处理编排（单视频 / 批处理）。
 */
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const { processVideo } = require('./src/pipeline/video-processor');
const { runBatch } = require('./src/pipeline/batch');
const {
  MODEL_TYPES,
  isNudeNetLabel,
  isFashnLabel,
  NUDENET_LABELS,
  FASHN_LABELS,
  NUDENET_CATALOG,
  FASHN_CATALOG,
  NUDENET_DEFAULT_SELECTED,
  FASHN_DEFAULT_SELECTED,
} = require('./src/core/labels');

let mainWindow = null;
let currentAbort = null;
let busy = false;

// ---------- 资源定位 ----------

function appRoot() {
  return app.getAppPath();
}

// 打包后资源位于 app.asar 内：fs.* 可透明读取，但 child_process.spawn
// 与原生模块（onnxruntime 直读模型文件）都需要真实文件路径，
// 因此把 app.asar 内路径映射到 app.asar.unpacked 的实际文件。
function toRealPath(p) {
  const sep = path.sep;
  const marker = sep + 'app.asar' + sep;
  const i = p.indexOf(marker);
  if (i === -1) return p;
  const real = p.slice(0, i) + sep + 'app.asar.unpacked' + p.slice(i + marker.length - 1);
  return fs.existsSync(real) ? real : p;
}

function locateFile(relativePath) {
  // 从应用目录开始向上逐级查找（打包后 app.asar 内的路径会映射到 app.asar.unpacked）
  let dir = appRoot();
  while (true) {
    const candidate = path.join(dir, relativePath);
    if (fs.existsSync(candidate)) return toRealPath(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 最后兜底：当前工作目录
  const cwdCandidate = path.join(process.cwd(), relativePath);
  return fs.existsSync(cwdCandidate) ? toRealPath(cwdCandidate) : null;
}

function locateTool(relativeName) {
  const found = locateFile(relativeName);
  return found || (relativeName === 'ffmpeg.exe' ? 'ffmpeg' : 'ffprobe');
}

function logFilePath() {
  const dir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return path.join(dir, `log_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.txt`);
}

function appendToLogFile(message) {
  try {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const line = `[${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}] ${message}\n`;
    fs.appendFileSync(logFilePath(), line);
  } catch {
    // 日志写入失败静默忽略
  }
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function makeLogger() {
  return (message) => {
    sendToRenderer('job:log', { timestamp: Date.now(), message });
    appendToLogFile(message);
  };
}

// ---------- 检测器配置 ----------

function resolveModelTypes(selectedLabels) {
  const types = new Set();
  for (const value of selectedLabels) {
    if (isNudeNetLabel(value)) types.add('nudenet');
    if (isFashnLabel(value)) types.add('fashn');
  }
  if (types.size === 0) {
    types.add('nudenet');
  }
  return [...types];
}

function buildDetectorConfigs(selectedLabels, logger) {
  const types = resolveModelTypes(selectedLabels);
  const configs = [];
  for (const type of types) {
    const relative = type === 'fashn' ? path.join('model', 'fashn_human_parser.onnx') : path.join('model', '320n.onnx');
    const modelPath = locateFile(relative);
    if (!modelPath) {
      throw new Error(`无法定位模型文件: ${relative}（请确认模型文件已放置在应用目录下）`);
    }
    if (type === 'fashn') {
      configs.push({
        modelPath,
        modelType: MODEL_TYPES.FashnHumanParser,
        inputWidth: 384,
        inputHeight: 576,
        scoreThreshold: 0.2,
        nmsScoreThreshold: 0.25,
        nmsIoUThreshold: 0.45,
        preferredProviders: ['dml'],
        dimensionOverrides: { batch_size: 1, num_channels: 3, height: 576, width: 384 },
      });
    } else {
      configs.push({
        modelPath,
        modelType: MODEL_TYPES.NudeNet,
        inputSize: 320,
        scoreThreshold: 0.2,
        nmsScoreThreshold: 0.25,
        nmsIoUThreshold: 0.45,
        preferredProviders: ['dml'],
      });
    }
  }
  logger(`[CONFIG] 模型类型: ${types.join(',')}，路径: ${configs.map((c) => c.modelPath).join(' | ')}`);
  return configs;
}

function buildClassFilter(selectedLabels) {
  const total = NUDENET_LABELS.length + FASHN_LABELS.length;
  if (selectedLabels.length === 0 || selectedLabels.length >= total) {
    return null;
  }
  return selectedLabels;
}

// ---------- 窗口 ----------

// 应用图标：Windows 优先 .ico（多尺寸），其他平台用 PNG
function appIconPath() {
  const name = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  return locateFile(path.join('assets', name)) || locateFile(path.join('assets', 'icon.png'));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 920,
    minWidth: 980,
    minHeight: 700,
    frame: false, // 无边框：标题栏与窗口管理交由内置 UI 处理
    title: 'Safe Vision — 视频内容检测与遮挡',
    icon: appIconPath(),
    backgroundColor: '#edf3f0',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // 最大化状态变化时通知渲染进程（用于切换「最大化 / 还原」按钮图标）
  mainWindow.on('maximize', () => sendToRenderer('window:maximize-changed', true));
  mainWindow.on('unmaximize', () => sendToRenderer('window:maximize-changed', false));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------- IPC ----------

function registerIpc() {
  // ---------- 窗口管理（内置标题栏） ----------
  ipcMain.on('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

  ipcMain.on('window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.on('window:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });

  // ---------- 系统资源 ----------
  ipcMain.handle('shell:openPath', async (_e, p) => {
    try {
      if (!p) return { ok: false, error: '路径为空' };
      const error = await shell.openPath(String(p));
      return { ok: !error, error: error || null };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('shell:showItem', (_e, p) => {
    try {
      if (!p) return { ok: false, error: '路径为空' };
      shell.showItemInFolder(String(p));
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('dialog:openFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择视频文件',
      properties: ['openFile'],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'avi', 'mov', 'mkv', 'flv', 'wmv'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('dialog:openDirectory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择输入目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('dialog:saveFile', async (_e, defaultPath) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存输出文件',
      defaultPath,
      filters: [{ name: 'MP4 视频', extensions: ['mp4'] }],
    });
    if (result.canceled || !result.filePath) {
      return null;
    }
    return result.filePath;
  });

  ipcMain.handle('fs:stat', (_e, p) => {
    try {
      const stat = fs.statSync(p);
      return { exists: true, isFile: stat.isFile(), isDirectory: stat.isDirectory() };
    } catch {
      return { exists: false, isFile: false, isDirectory: false };
    }
  });

  ipcMain.handle('video:suggestOutput', (_e, inputPath) => {
    if (!inputPath || !String(inputPath).trim()) {
      return path.join(process.cwd(), 'demo_masked.mp4');
    }
    const dir = path.dirname(inputPath);
    const ext = path.extname(inputPath);
    const stem = path.basename(inputPath, ext);
    return path.join(dir, `${stem}_masked${ext || '.mp4'}`);
  });

  ipcMain.handle('app:info', () => {
    return {
      ffmpegPath: locateTool('ffmpeg.exe'),
      ffprobePath: locateTool('ffprobe.exe'),
      models: {
        nudenet: !!locateFile(path.join('model', '320n.onnx')),
        fashn: !!locateFile(path.join('model', 'fashn_human_parser.onnx')),
      },
      // 标签目录单一数据源：渲染层不再内嵌副本，避免两处维护漂移
      labels: {
        nudenet: NUDENET_CATALOG.map((l) => ({ value: l.value, display: l.display, modelType: MODEL_TYPES.NudeNet })),
        fashn: FASHN_CATALOG.map((l) => ({ value: l.value, display: l.display, modelType: MODEL_TYPES.FashnHumanParser })),
        nudenetDefaults: [...NUDENET_DEFAULT_SELECTED],
        fashnDefaults: [...FASHN_DEFAULT_SELECTED],
      },
      versions: {
        electron: process.versions.electron,
        node: process.versions.node,
        chrome: process.versions.chrome,
      },
      logDirectory: path.join(app.getPath('userData'), 'logs'),
      appRoot: appRoot(),
    };
  });

  ipcMain.handle('video:process', async (_e, config) => {
    if (busy) {
      throw new Error('已有任务正在处理中');
    }
    busy = true;
    const abortController = new AbortController();
    currentAbort = abortController;
    const logger = makeLogger();

    try {
      if (config.mode === 'batch') {
        logger(`[BATCH] 批处理开始：${config.inputDirectory}`);
        sendToRenderer('job:status', {
          title: '处理中',
          summary: '批处理中，请等待目录扫描、推理和压缩流程完成。',
        });
        const summary = await runBatch({
          inputDirectory: config.inputDirectory,
          workspaceDirectory: config.workspaceDirectory,
          mask: config.mask,
          skipWindow: config.skipWindow,
          optimizeSkip: config.optimizeSkip,
          reverseMask: config.reverseMask,
          preserveAudio: config.preserveAudio,
          compressOutput: config.compressOutput,
          seed: config.seed,
          classFilter: buildClassFilter(config.selectedLabels || []),
          detectors: buildDetectorConfigs(config.selectedLabels || [], logger),
          ffmpegPath: locateTool('ffmpeg.exe'),
          ffprobePath: locateTool('ffprobe.exe'),
          logger,
          signal: abortController.signal,
        });
        const text = `批处理完成。命中文件=${summary.hitFiles}，clean=${summary.cleanFiles}，compressed=${summary.compressedFiles}`;
        logger(`[BATCH] ${text}`);
        return { mode: 'batch', ok: true, ...summary, text };
      }

      logger(`[SINGLE] 单视频处理开始：${config.inputPath}`);
      sendToRenderer('job:status', {
        title: '处理中',
        summary: '单视频处理中，请等待 ffmpeg 与推理链路完成。',
      });
      const result = await processVideo({
        inputPath: config.inputPath,
        outputPath: config.outputPath,
        classFilter: buildClassFilter(config.selectedLabels || []),
        maskStyle: config.mask,
        skipWindow: config.skipWindow,
        optimizeSkip: config.optimizeSkip,
        reverseMask: config.reverseMask,
        preserveAudio: config.preserveAudio,
        ffmpegPath: locateTool('ffmpeg.exe'),
        ffprobePath: locateTool('ffprobe.exe'),
        detectors: buildDetectorConfigs(config.selectedLabels || [], logger),
        logger,
        signal: abortController.signal,
      });
      const text = result.anyDetectionHit
        ? `处理完成，共应用检测框 ${result.totalAppliedDetections}。输出：${result.outputPath}`
        : '未检测到命中目标，输出文件已按规则删除。';
      logger(`[SINGLE] ${text}`);
      return {
        mode: 'single',
        ok: true,
        anyDetectionHit: result.anyDetectionHit,
        totalAppliedDetections: result.totalAppliedDetections,
        outputPath: result.outputPath,
        text,
      };
    } catch (err) {
      const cancelled = err && (err.name === 'AbortError' || err.cancelled);
      if (!cancelled) {
        logger(`[ERROR] ${err.message}`);
        appendToLogFile(err.stack || String(err));
      }
      throw err;
    } finally {
      busy = false;
      currentAbort = null;
    }
  });

  ipcMain.handle('video:cancel', () => {
    if (currentAbort) {
      currentAbort.abort();
      return true;
    }
    return false;
  });
}

// ---------- 应用生命周期 ----------

const gotLock = app.requestSingleInstanceLock();
const smokeTest = process.argv.includes('--smoke-test');

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      // Windows 任务栏分组 / 通知使用统一的 AppUserModelID（与打包配置 appId 一致）
      app.setAppUserModelId('com.safevision.app');
    }
    registerIpc();
    createWindow();

    if (smokeTest) {
      // 无头自检：加载后通过渲染进程实际调用 IPC 处理测试视频，验证全链路
      mainWindow.webContents.on('console-message', (_e, level, message) => {
        if (level >= 2) console.error(`[renderer:${level}] ${message}`);
      });
      mainWindow.webContents.on('did-finish-load', () => {
        console.log('[SMOKE] renderer loaded OK');
        const testVideo = locateFile('测试视频.mp4');
        const testOutput = path.join(app.getPath('temp'), 'safe-vision-smoke-output.mp4');
        const script = `
          (async () => {
            const result = await window.api.process({
              mode: 'single',
              inputPath: ${JSON.stringify(testVideo)},
              outputPath: ${JSON.stringify(testOutput)},
              mask: 'mosaic',
              skipWindow: 3,
              optimizeSkip: true,
              reverseMask: false,
              preserveAudio: true,
              selectedLabels: ['FACE_FEMALE', 'FEMALE_GENITALIA_EXPOSED', 'FEMALE_BREAST_EXPOSED']
            });
            return JSON.stringify({ ok: result.ok, anyDetectionHit: result.anyDetectionHit, total: result.totalAppliedDetections, text: result.text });
          })()
        `;
        mainWindow.webContents
          .executeJavaScript(script, true)
          .then((result) => {
            console.log('[SMOKE] IPC pipeline result:', result);
            const parsed = JSON.parse(result);
            const outputOk = fs.existsSync(testOutput);
            console.log('[SMOKE] output file exists:', outputOk);
            if (parsed.ok && outputOk) {
              console.log('[SMOKE] PASS');
              app.exit(0);
            } else {
              console.error('[SMOKE] FAIL');
              app.exit(1);
            }
          })
          .catch((err) => {
            console.error('[SMOKE] IPC error:', err);
            app.exit(1);
          });
      });
      mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
        console.error(`[SMOKE] renderer failed to load: ${code} ${desc}`);
        app.exit(1);
      });
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

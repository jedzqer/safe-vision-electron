'use strict';

/**
 * Safe Vision — 渲染进程逻辑。
 * 状态机 + IPC 调用。
 * 内置标题栏（窗口管理）、悬浮标签系统（工作台 / 结果预览 / 设置）、统一日志。
 */

const NUDENET_CATALOG = [
  { value: 'FEMALE_GENITALIA_COVERED', display: '女性生殖器（遮挡）', modelType: 'nudenet' },
  { value: 'FACE_FEMALE', display: '女性面部', modelType: 'nudenet' },
  { value: 'BUTTOCKS_EXPOSED', display: '臀部（裸露）', modelType: 'nudenet' },
  { value: 'FEMALE_BREAST_EXPOSED', display: '女性胸部（裸露）', modelType: 'nudenet' },
  { value: 'FEMALE_GENITALIA_EXPOSED', display: '女性生殖器（裸露）', modelType: 'nudenet' },
  { value: 'MALE_BREAST_EXPOSED', display: '男性胸部（裸露）', modelType: 'nudenet' },
  { value: 'ANUS_EXPOSED', display: '肛门（裸露）', modelType: 'nudenet' },
  { value: 'FEET_EXPOSED', display: '脚部（裸露）', modelType: 'nudenet' },
  { value: 'BELLY_COVERED', display: '腹部（遮挡）', modelType: 'nudenet' },
  { value: 'FEET_COVERED', display: '脚部（遮挡）', modelType: 'nudenet' },
  { value: 'ARMPITS_COVERED', display: '腋下（遮挡）', modelType: 'nudenet' },
  { value: 'ARMPITS_EXPOSED', display: '腋下（裸露）', modelType: 'nudenet' },
  { value: 'FACE_MALE', display: '男性面部', modelType: 'nudenet' },
  { value: 'BELLY_EXPOSED', display: '腹部（裸露）', modelType: 'nudenet' },
  { value: 'MALE_GENITALIA_EXPOSED', display: '男性生殖器（裸露）', modelType: 'nudenet' },
  { value: 'ANUS_COVERED', display: '肛门（遮挡）', modelType: 'nudenet' },
  { value: 'FEMALE_BREAST_COVERED', display: '女性胸部（遮挡）', modelType: 'nudenet' },
  { value: 'BUTTOCKS_COVERED', display: '臀部（遮挡）', modelType: 'nudenet' },
];

const FASHN_CATALOG = [
  { value: 'background', display: '背景', modelType: 'fashn' },
  { value: 'face', display: '面部', modelType: 'fashn' },
  { value: 'hair', display: '头发', modelType: 'fashn' },
  { value: 'top', display: '上衣', modelType: 'fashn' },
  { value: 'dress', display: '连衣裙', modelType: 'fashn' },
  { value: 'skirt', display: '裙子', modelType: 'fashn' },
  { value: 'pants', display: '裤子', modelType: 'fashn' },
  { value: 'belt', display: '腰带', modelType: 'fashn' },
  { value: 'bag', display: '包', modelType: 'fashn' },
  { value: 'hat', display: '帽子', modelType: 'fashn' },
  { value: 'scarf', display: '围巾', modelType: 'fashn' },
  { value: 'glasses', display: '眼镜', modelType: 'fashn' },
  { value: 'arms', display: '手臂', modelType: 'fashn' },
  { value: 'hands', display: '手', modelType: 'fashn' },
  { value: 'legs', display: '腿', modelType: 'fashn' },
  { value: 'feet', display: '脚', modelType: 'fashn' },
  { value: 'torso', display: '躯干', modelType: 'fashn' },
  { value: 'jewelry', display: '首饰', modelType: 'fashn' },
];

const NUDENET_DEFAULTS = new Set(['FACE_FEMALE', 'FEMALE_GENITALIA_EXPOSED', 'FEMALE_BREAST_EXPOSED']);
const FASHN_DEFAULTS = new Set(['face', 'torso', 'arms', 'hands', 'legs', 'feet']);

const MASK_CHOICES = {
  single: [
    { value: 'black', title: '纯黑遮挡', description: '输出最直接，适合稳妥处理。' },
    { value: 'mosaic', title: '马赛克', description: '块状像素化，观感较轻。' },
    { value: 'blur', title: '高斯模糊', description: '平滑过渡，自然不突兀。' },
    { value: 'sketch', title: '素描边缘', description: '边缘化处理，风格化呈现。' },
  ],
  batch: [
    { value: 'random', title: '随机遮挡', description: '每个文件随机选择一种效果。' },
    { value: 'black', title: '纯黑遮挡', description: '输出最直接，适合稳妥处理。' },
    { value: 'mosaic', title: '马赛克', description: '块状像素化，观感较轻。' },
    { value: 'blur', title: '高斯模糊', description: '平滑过渡，自然不突兀。' },
    { value: 'sketch', title: '素描边缘', description: '边缘化处理，风格化呈现。' },
  ],
};

const SKIP_WINDOW_CHOICES = [1, 3, 5, 7];

// ---------- DOM 引用 ----------
const $ = (id) => document.getElementById(id);

const els = {
  // 标题栏 / 标签 / 窗口控制
  titlebar: $('titlebar'),
  tabs: document.querySelectorAll('.tab'),
  winMin: $('win-min'),
  winMax: $('win-max'),
  winMaxIcon: $('win-max-icon'),
  winClose: $('win-close'),

  // 工作台
  panelTitle: $('panel-title'),
  panelDesc: $('panel-desc'),
  dropzone: $('dropzone'),
  dropzoneTitle: $('dropzone-title'),
  dropzoneText: $('dropzone-text'),
  fieldUnified: $('field-unified'),
  inputUnified: $('input-unified'),
  btnBrowseUnified: $('btn-browse-unified'),
  fieldSingleInput: $('field-single-input'),
  inputSingleInput: $('input-single-input'),
  fieldSingleOutput: $('field-single-output'),
  inputSingleOutput: $('input-single-output'),
  btnSuggestOutput: $('btn-suggest-output'),
  fieldBatchInput: $('field-batch-input'),
  inputBatchInput: $('input-batch-input'),
  fieldBatchWorkspace: $('field-batch-workspace'),
  inputBatchWorkspace: $('input-batch-workspace'),
  maskGrid: $('mask-grid'),
  skipSegment: $('skip-window-segment'),
  toggleOptimize: $('toggle-optimize'),
  toggleReverse: $('toggle-reverse'),
  toggleAudio: $('toggle-audio'),
  toggleCompressWrap: $('toggle-compress-wrap'),
  toggleCompress: $('toggle-compress'),
  btnRun: $('btn-run'),
  btnCancel: $('btn-cancel'),
  btnReset: $('btn-reset'),
  labelsDefault: $('labels-default'),
  labelsAll: $('labels-all'),
  labelsClear: $('labels-clear'),
  labelsCount: $('labels-count'),
  classGridNudenet: $('class-grid-nudenet'),
  classGridFashn: $('class-grid-fashn'),

  // 结果预览
  statusTitleEl: $('status-title'),
  statusTimeEl: $('status-time'),
  statusSummaryEl: $('status-summary'),
  statusActive: $('status-active'),
  errorRow: $('error-row'),
  btnCopyError: $('btn-copy-error'),
  previewDesc: $('preview-desc'),
  videoPreview: $('video-preview'),
  videoEmpty: $('video-empty'),
  previewPath: $('preview-path'),
  btnOpenOutput: $('btn-open-output'),
  btnOpenOutputDir: $('btn-open-output-dir'),

  // 设置（统一日志 / 运行环境）
  logView: $('log-view'),
  btnLogClear: $('btn-log-clear'),
  btnOpenLogDir: $('btn-open-log-dir'),
  logDirText: $('log-dir-text'),
  appInfoLine: $('app-info-line'),
};

// ---------- 状态 ----------
const state = {
  activeTab: 'workbench', // 'workbench' | 'preview' | 'settings'
  mode: null, // null | 'single' | 'batch'
  single: {
    inputPath: '',
    outputPath: '',
    mask: 'mosaic',
    skipWindow: 3,
    optimizeSkip: true,
    reverseMask: false,
    preserveAudio: true,
  },
  batch: {
    inputDirectory: '',
    workspaceDirectory: '',
    mask: 'random',
    skipWindow: 3,
    optimizeSkip: true,
    reverseMask: false,
    preserveAudio: true,
    compressOutput: true,
  },
  labels: [],
  busy: false,
  cancelled: false,
  statusTitle: '待处理',
  statusSummary: '填写参数后即可直接从桌面端调用本地处理链路。',
  activeSummary: '等待开始执行。',
  logs: [], // 新日志在前
  info: null,
  lastOutput: null, // 最近一次成功的输出文件（用于预览）
  lastSummary: null,
};

// ---------- 工具 ----------
function nowTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function maskTitle(value) {
  const all = [...MASK_CHOICES.single, ...MASK_CHOICES.batch];
  const found = all.find((m) => m.value === value);
  return found ? found.title : value;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toFileUrl(p) {
  const norm = String(p).replace(/\\/g, '/');
  return 'file:///' + norm.replace(/^\/+/, '');
}

// ---------- 标签系统 ----------
function switchTab(name) {
  state.activeTab = name;
  els.tabs.forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.tab-page').forEach((page) => {
    page.classList.toggle('hidden', page.id !== `tab-${name}`);
  });
}

// ---------- 窗口管理 ----------
function updateMaxButton(maximized) {
  if (maximized) {
    els.winMax.title = '还原';
    els.winMax.setAttribute('aria-label', '还原');
    els.winMaxIcon.outerHTML =
      '<svg id="win-max-icon" width="12" height="12" viewBox="0 0 12 12">' +
      '<rect x="1.5" y="3" width="7.5" height="7.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/>' +
      '<path d="M3.5 3 V1.5 H10.5 V8.5 H9" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
      '</svg>';
  } else {
    els.winMax.title = '最大化';
    els.winMax.setAttribute('aria-label', '最大化');
    els.winMaxIcon.outerHTML =
      '<svg id="win-max-icon" width="12" height="12" viewBox="0 0 12 12">' +
      '<rect x="1.5" y="1.5" width="9" height="9" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/>' +
      '</svg>';
  }
  els.winMaxIcon = document.getElementById('win-max-icon');
}

function setupWindowControls() {
  els.winMin.addEventListener('click', () => window.api.windowControl.minimize());
  els.winMax.addEventListener('click', () => window.api.windowControl.toggleMaximize());
  els.winClose.addEventListener('click', () => window.api.windowControl.close());

  // 双击标题栏空白区域：最大化 / 还原（与 Windows 行为一致）
  els.titlebar.addEventListener('dblclick', (e) => {
    if (e.target.closest('.window-controls, .tabs')) return;
    window.api.windowControl.toggleMaximize();
  });

  window.api.onMaximizeChange((maximized) => updateMaxButton(maximized));
}

// ---------- 状态更新 ----------
function setStatus(title, summary, activeSummary) {
  state.statusTitle = title;
  state.statusSummary = summary;
  state.statusTime = nowTime();
  if (activeSummary !== undefined) {
    state.activeSummary = activeSummary;
  }
  renderStatus();
}

function addLog(message) {
  state.logs.unshift({ timestamp: Date.now(), time: nowTime(), message });
  if (state.logs.length > 2000) {
    state.logs.length = 2000;
  }
  renderLogs();
}

function currentDraft() {
  return state.mode === 'batch' ? state.batch : state.single;
}

// ---------- 渲染 ----------
function renderStatus() {
  els.statusTitleEl.textContent = state.statusTitle;
  els.statusTimeEl.textContent = state.statusTime || '';
  els.statusSummaryEl.textContent = state.statusSummary;
  els.statusActive.textContent = state.activeSummary;
  els.errorRow.classList.toggle('hidden', state.statusTitle !== '处理失败');
}

function renderLogs() {
  els.logView.innerHTML = '';
  for (const entry of state.logs) {
    const div = document.createElement('div');
    div.textContent = `[${entry.time}] ${entry.message}`;
    els.logView.appendChild(div);
  }
  els.logView.scrollTop = 0;
}

function renderPreview() {
  const p = state.lastOutput;
  if (p) {
    els.videoPreview.src = toFileUrl(p);
    els.previewDesc.textContent = '输出视频：可播放预览，也可在资源管理器中定位文件。';
    els.videoEmpty.classList.add('hidden');
    els.videoPreview.classList.remove('hidden');
    els.previewPath.textContent = `输出文件: ${p}`;
    els.btnOpenOutput.disabled = false;
    els.btnOpenOutputDir.disabled = false;
  } else {
    els.videoPreview.removeAttribute('src');
    els.videoPreview.load();
    els.videoPreview.classList.add('hidden');
    els.videoEmpty.classList.remove('hidden');
    els.previewDesc.textContent = state.lastSummary || '尚无预览内容。完成单视频处理后会自动加载输出文件。';
    els.previewPath.textContent = '';
    els.btnOpenOutput.disabled = true;
    els.btnOpenOutputDir.disabled = true;
  }
}

function renderMode() {
  const single = state.mode === 'single';
  const batch = state.mode === 'batch';

  els.fieldUnified.classList.toggle('hidden', single || batch);
  els.fieldSingleInput.classList.toggle('hidden', !single);
  els.fieldSingleOutput.classList.toggle('hidden', !single);
  els.fieldBatchInput.classList.toggle('hidden', !batch);
  els.fieldBatchWorkspace.classList.toggle('hidden', !batch);
  els.toggleCompressWrap.classList.toggle('hidden', !batch);

  els.inputSingleInput.value = state.single.inputPath;
  els.inputSingleOutput.value = state.single.outputPath;
  els.inputBatchInput.value = state.batch.inputDirectory;
  els.inputBatchWorkspace.value = state.batch.workspaceDirectory;

  if (state.mode === null) {
    els.panelTitle.textContent = 'Safe Vision 工作台';
    els.panelDesc.textContent = '拖入视频文件自动切换为单视频处理，拖入文件夹自动切换为批处理。';
    els.dropzoneTitle.textContent = '将视频文件或文件夹拖入窗口';
    els.dropzoneText.textContent = '文件 → 单视频处理　　文件夹 → 批处理';
    els.btnRun.textContent = '开始处理';
  } else if (single) {
    els.panelTitle.textContent = '单视频处理';
    els.panelDesc.textContent = '当前为单视频处理模式。拖入文件夹可切换至批处理。';
    els.dropzoneTitle.textContent = '当前输入文件';
    els.dropzoneText.textContent = state.single.inputPath || '（未设置）';
    els.btnRun.textContent = '开始处理';
  } else {
    els.panelTitle.textContent = '批处理';
    els.panelDesc.textContent = '当前为批处理模式。拖入单个视频文件可切换至单视频处理。';
    els.dropzoneTitle.textContent = '当前输入目录';
    els.dropzoneText.textContent = state.batch.inputDirectory || '（未设置）';
    els.btnRun.textContent = '开始批处理';
  }

  renderMaskGrid();
  renderSkipWindow();
  renderToggles();
  renderRunButton();
}

function renderMaskGrid() {
  const choices = state.mode === 'batch' ? MASK_CHOICES.batch : MASK_CHOICES.single;
  const current = currentDraft().mask;
  els.maskGrid.innerHTML = '';
  for (const choice of choices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'selection-card' + (choice.value === current ? ' active' : '');
    btn.disabled = state.busy;
    const strong = document.createElement('strong');
    strong.textContent = choice.title;
    const span = document.createElement('span');
    span.textContent = choice.description;
    btn.appendChild(strong);
    btn.appendChild(span);
    btn.addEventListener('click', () => {
      currentDraft().mask = choice.value;
      renderMaskGrid();
    });
    els.maskGrid.appendChild(btn);
  }
}

function renderSkipWindow() {
  const current = currentDraft().skipWindow;
  els.skipSegment.innerHTML = '';
  for (const value of SKIP_WINDOW_CHOICES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = value === current ? 'active' : '';
    btn.disabled = state.busy;
    btn.textContent = String(value);
    btn.addEventListener('click', () => {
      currentDraft().skipWindow = value;
      renderSkipWindow();
    });
    els.skipSegment.appendChild(btn);
  }
}

function renderToggles() {
  const d = currentDraft();
  els.toggleOptimize.checked = d.optimizeSkip;
  els.toggleReverse.checked = d.reverseMask;
  els.toggleAudio.checked = d.preserveAudio;
  if (state.mode === 'batch') {
    els.toggleCompress.checked = state.batch.compressOutput;
  }
}

function renderLabels() {
  els.classGridNudenet.innerHTML = '';
  els.classGridFashn.innerHTML = '';
  for (const label of state.labels) {
    const container = label.modelType === 'fashn' ? els.classGridFashn : els.classGridNudenet;
    const chip = document.createElement('label');
    chip.className = 'class-chip' + (label.selected ? ' active' : '');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = label.selected;
    input.disabled = state.busy;
    input.addEventListener('change', () => {
      label.selected = input.checked;
      renderLabels();
    });
    const span = document.createElement('span');
    span.textContent = label.display;
    chip.appendChild(input);
    chip.appendChild(span);
    container.appendChild(chip);
  }
  const count = state.labels.filter((l) => l.selected).length;
  els.labelsCount.textContent = `${count} 项已选`;
}

function renderRunButton() {
  const canRun = !state.busy && state.mode !== null;
  els.btnRun.disabled = !canRun;
  els.btnReset.disabled = state.busy;
  els.btnCancel.classList.toggle('hidden', !state.busy);
  els.btnRun.classList.toggle('hidden', state.busy);
  els.labelsDefault.disabled = state.busy;
  els.labelsAll.disabled = state.busy;
  els.labelsClear.disabled = state.busy;
}

// ---------- 行为 ----------
function stripQuotes(value) {
  const trimmed = String(value || '').trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

async function setInputPath(rawPath) {
  const p = stripQuotes(rawPath);
  if (!p) {
    state.mode = null;
    state.single.inputPath = '';
    state.single.outputPath = '';
    state.batch.inputDirectory = '';
    state.batch.workspaceDirectory = '';
    renderMode();
    return;
  }

  const stat = await window.api.statPath(p);
  if (stat.exists && stat.isDirectory) {
    state.mode = 'batch';
    state.batch.inputDirectory = p;
  } else {
    state.mode = 'single';
    state.single.inputPath = p;
    await applySuggestedOutput();
  }
  renderMode();
}

async function applySuggestedOutput() {
  state.single.outputPath = await window.api.suggestOutput(state.single.inputPath);
}

function resetCurrent() {
  if (state.busy) return;
  if (state.mode === 'batch') {
    state.batch = {
      inputDirectory: '',
      workspaceDirectory: '',
      mask: 'random',
      skipWindow: 3,
      optimizeSkip: true,
      reverseMask: false,
      preserveAudio: true,
      compressOutput: true,
    };
    addLog('批处理表单已重置。');
  } else {
    state.single = {
      inputPath: '',
      outputPath: '',
      mask: 'mosaic',
      skipWindow: 3,
      optimizeSkip: true,
      reverseMask: false,
      preserveAudio: true,
    };
    addLog('单视频表单已重置。');
  }
  state.mode = null;
  setStatus('待处理', '填写参数后即可直接从桌面端调用本地处理链路。', '等待开始执行。');
  renderMode();
}

function buildConfigSummary() {
  if (state.mode === 'batch') {
    const b = state.batch;
    return [
      `输入目录: ${b.inputDirectory || '（未设置）'}`,
      b.workspaceDirectory ? `Workspace: ${b.workspaceDirectory}` : 'Workspace: 按 input 目录规则推断',
      `遮挡模式: ${maskTitle(b.mask)}`,
      `跳帧窗口: ${b.skipWindow}`,
      b.optimizeSkip ? '自适应跳帧: 开' : '自适应跳帧: 关',
      b.reverseMask ? '反向遮挡: 开' : '反向遮挡: 关',
      b.preserveAudio ? '保留音轨: 开' : '保留音轨: 关',
      `压缩输出: ${b.compressOutput ? '开' : '关'}`,
    ].join('\n');
  }
  const s = state.single;
  return [
    `输入: ${s.inputPath || '（未设置）'}`,
    `输出: ${s.outputPath || '（未设置）'}`,
    `遮挡模式: ${maskTitle(s.mask)}`,
    `跳帧窗口: ${s.skipWindow}`,
    s.optimizeSkip ? '自适应跳帧: 开' : '自适应跳帧: 关',
    s.reverseMask ? '反向遮挡: 开' : '反向遮挡: 关',
    s.preserveAudio ? '保留音轨: 开' : '保留音轨: 关',
  ].join('\n');
}

function buildConfig() {
  const selectedLabels = state.labels.filter((l) => l.selected).map((l) => l.value);
  if (state.mode === 'batch') {
    const b = state.batch;
    return {
      mode: 'batch',
      inputDirectory: b.inputDirectory,
      workspaceDirectory: b.workspaceDirectory || undefined,
      mask: b.mask,
      skipWindow: b.skipWindow,
      optimizeSkip: b.optimizeSkip,
      reverseMask: b.reverseMask,
      preserveAudio: b.preserveAudio,
      compressOutput: b.compressOutput,
      selectedLabels,
    };
  }
  const s = state.single;
  return {
    mode: 'single',
    inputPath: s.inputPath,
    outputPath: s.outputPath || undefined,
    mask: s.mask,
    skipWindow: s.skipWindow,
    optimizeSkip: s.optimizeSkip,
    reverseMask: s.reverseMask,
    preserveAudio: s.preserveAudio,
    selectedLabels,
  };
}

async function runCurrent() {
  if (state.busy || state.mode === null) return;

  const draft = currentDraft();
  const target = state.mode === 'single' ? draft.inputPath : draft.inputDirectory;
  if (!target || !String(target).trim()) {
    setStatus('待处理', state.mode === 'single' ? '请先设置输入文件。' : '请先设置输入目录。', '缺少输入路径。');
    return;
  }

  const config = buildConfig();
  const summary = buildConfigSummary();
  state.busy = true;
  state.cancelled = false;
  setStatus(
    '处理中',
    state.mode === 'single' ? '单视频处理中，请等待 ffmpeg 与推理链路完成。' : '批处理中，请等待目录扫描、推理和压缩流程完成。',
    summary
  );
  renderMode();
  switchTab('preview'); // 开始处理后自动跳转到结果预览页

  try {
    const result = await window.api.process(config);
    if (state.cancelled) return;
    setStatus('处理完成', result.text, result.text);
    if (result.mode === 'single' && result.outputPath && result.anyDetectionHit) {
      state.lastOutput = result.outputPath;
      state.lastSummary = result.text;
    } else {
      state.lastOutput = null;
      state.lastSummary = result.mode === 'batch'
        ? '批处理完成。请在输出目录（clean / compressed）中查看结果。'
        : result.text;
    }
    renderPreview();
  } catch (err) {
    const cancelled = err && (err.cancelled || /取消/i.test(err.message || ''));
    if (cancelled) {
      setStatus('已取消', '处理已被取消。', '任务已中止。');
    } else {
      const message = (err && err.message) || String(err);
      const stack = (err && err.stack) || message;
      setStatus('处理失败', message, stack);
      // 统一日志：错误细节只出现在设置页日志中
      addLog(`[ERROR] ${message}`);
    }
  } finally {
    state.busy = false;
    renderMode();
  }
}

async function cancelRun() {
  state.cancelled = true;
  try {
    await window.api.cancel();
  } catch {
    // ignore
  }
}

async function copyError() {
  const text = `[${state.statusTitle}] ${state.statusSummary}\n\n${state.activeSummary}`;
  try {
    await navigator.clipboard.writeText(text);
    els.btnCopyError.textContent = '已复制 ✓';
    setTimeout(() => {
      els.btnCopyError.textContent = '复制错误信息';
    }, 1500);
  } catch {
    // ignore
  }
}

// ---------- 标签工具 ----------
function applyDefaultLabels() {
  for (const label of state.labels) {
    const defaults = label.modelType === 'fashn' ? FASHN_DEFAULTS : NUDENET_DEFAULTS;
    label.selected = defaults.has(label.value);
  }
  renderLabels();
  addLog('已恢复默认标签。');
}

function selectAllLabels() {
  for (const label of state.labels) {
    label.selected = true;
  }
  renderLabels();
}

function clearLabels() {
  for (const label of state.labels) {
    label.selected = false;
  }
  renderLabels();
}

// ---------- 拖拽 ----------
function setupDragAndDrop() {
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.dropzone.classList.add('dragover');
  });
  window.addEventListener('dragleave', (e) => {
    if (e.target === window || e.relatedTarget === null) {
      els.dropzone.classList.remove('dragover');
    }
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('dragover');
    if (state.busy) return;
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    try {
      const p = window.api.getPathForFile(files[0]);
      if (p) {
        await setInputPath(p);
      }
    } catch {
      // 忽略无法读取路径的文件
    }
  });
}

// ---------- 事件绑定 ----------
function setupEvents() {
  // 标签切换
  els.tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  // 工作台
  els.inputUnified.addEventListener('input', (e) => {
    setInputPath(e.target.value);
  });
  els.btnBrowseUnified.addEventListener('click', () => openAnyDialog());

  els.inputSingleInput.addEventListener('input', (e) => {
    state.single.inputPath = e.target.value;
    renderMode();
  });
  els.inputSingleOutput.addEventListener('input', (e) => {
    state.single.outputPath = e.target.value;
  });
  els.btnSuggestOutput.addEventListener('click', async () => {
    await applySuggestedOutput();
    renderMode();
    addLog(`已生成默认输出路径：${state.single.outputPath}`);
  });

  els.inputBatchInput.addEventListener('input', (e) => {
    state.batch.inputDirectory = e.target.value;
    renderMode();
  });
  els.inputBatchWorkspace.addEventListener('input', (e) => {
    state.batch.workspaceDirectory = e.target.value;
  });

  document.querySelectorAll('[data-browse]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.browse;
      if (kind === 'single-input') {
        window.api.openFileDialog().then((p) => {
          if (p) {
            state.single.inputPath = p;
            applySuggestedOutput().then(() => renderMode());
          }
        });
      } else if (kind === 'single-output') {
        window.api.saveDialog(state.single.outputPath || 'demo_masked.mp4').then((p) => {
          if (p) {
            state.single.outputPath = p;
            renderMode();
          }
        });
      } else if (kind === 'batch-input') {
        window.api.openDirectoryDialog().then((p) => {
          if (p) {
            state.batch.inputDirectory = p;
            renderMode();
          }
        });
      }
    });
  });

  els.toggleOptimize.addEventListener('change', (e) => {
    currentDraft().optimizeSkip = e.target.checked;
  });
  els.toggleReverse.addEventListener('change', (e) => {
    currentDraft().reverseMask = e.target.checked;
  });
  els.toggleAudio.addEventListener('change', (e) => {
    currentDraft().preserveAudio = e.target.checked;
  });
  els.toggleCompress.addEventListener('change', (e) => {
    state.batch.compressOutput = e.target.checked;
  });

  els.btnRun.addEventListener('click', runCurrent);
  els.btnCancel.addEventListener('click', cancelRun);
  els.btnReset.addEventListener('click', resetCurrent);

  els.labelsDefault.addEventListener('click', applyDefaultLabels);
  els.labelsAll.addEventListener('click', selectAllLabels);
  els.labelsClear.addEventListener('click', clearLabels);
  els.btnCopyError.addEventListener('click', copyError);

  // 结果预览
  els.btnOpenOutput.addEventListener('click', async () => {
    if (!state.lastOutput) return;
    await window.api.openPath(state.lastOutput);
  });
  els.btnOpenOutputDir.addEventListener('click', async () => {
    if (!state.lastOutput) return;
    await window.api.showItem(state.lastOutput);
  });

  // 设置（统一日志）
  els.btnLogClear.addEventListener('click', () => {
    state.logs.length = 0;
    renderLogs();
    addLog('日志显示已清空，新日志将继续记录。');
  });
  els.btnOpenLogDir.addEventListener('click', async () => {
    if (state.info && state.info.logDirectory) {
      await window.api.openPath(state.info.logDirectory);
    }
  });

  // 主进程事件
  window.api.onLog((entry) => addLog(entry.message));
  window.api.onStatus((entry) => {
    if (entry.title) {
      setStatus(entry.title, entry.summary || state.statusSummary, state.activeSummary);
    }
  });
}

function openAnyDialog() {
  // 统一浏览：优先文件（单视频），取消后尝试目录（批处理）
  window.api.openFileDialog().then((filePath) => {
    if (filePath) {
      setInputPath(filePath);
      return;
    }
    window.api.openDirectoryDialog().then((dirPath) => {
      if (dirPath) {
        setInputPath(dirPath);
      }
    });
  });
}

// ---------- 初始化 ----------
async function init() {
  state.labels = [
    ...NUDENET_CATALOG.map((l) => ({ ...l, selected: NUDENET_DEFAULTS.has(l.value) })),
    ...FASHN_CATALOG.map((l) => ({ ...l, selected: FASHN_DEFAULTS.has(l.value) })),
  ];

  setupWindowControls();
  setupEvents();
  setupDragAndDrop();

  try {
    state.info = await window.api.getInfo();
    if (state.info) {
      const modelLine = `模型: NudeNet ${state.info.models.nudenet ? '✓' : '✗'} · FASHN ${state.info.models.fashn ? '✓' : '✗'}`;
      const ffmpegLine = `ffmpeg: ${state.info.ffmpegPath}\nffprobe: ${state.info.ffprobePath}`;
      const versionLine = `运行环境: Electron ${state.info.versions.electron} · Node ${state.info.versions.node} · Chromium ${state.info.versions.chrome}`;
      const appLine = `应用目录: ${state.info.appRoot}`;
      els.logDirText.textContent = `日志文件: ${state.info.logDirectory}`;
      els.appInfoLine.textContent = `${modelLine}\n${ffmpegLine}\n${versionLine}\n${appLine}`;
    }
  } catch {
    // 信息获取失败不影响使用
  }

  switchTab('workbench');
  renderMode();
  renderLabels();
  renderStatus();
  renderPreview();
}

document.addEventListener('DOMContentLoaded', init);

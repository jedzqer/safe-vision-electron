# Safe Vision

基于 **Electron** 的本地视频敏感内容检测与遮挡处理桌面应用。

> 一体化桌面应用：不依赖命令行，全部处理在本地完成，视频不出本机。

## 功能

- **双模型本地推理**（ONNX Runtime）
  - NudeNet（`model/320n.onnx`）：18 类检测，YOLO 后处理 + NMS
  - FASHN Human Parser（`model/fashn_human_parser.onnx`）：18 类人体部位分割，逐像素 mask
- **推理后端自动切换**：优先 DirectML（GPU），初始化或运行失败自动回退 CPU
- **四种遮挡效果**：纯黑 / 马赛克 / 高斯模糊 / 素描边缘
- **反向遮挡**：默认遮挡检测区域，开启后改为遮挡其余区域（只保留目标可见）
- **跳帧窗口** `1|3|5|7` 与**自适应跳帧**（相邻帧组画面相似时复用检测结果）
- **单视频处理**：未命中时自动删除输出文件
- **批处理**：`input → output / clean / compressed` 目录结构，支持 `random` 遮挡模式（可传固定种子复现，种子为编程接口参数）、处理后可压缩（CRF 28）
- **中文桌面工作台**：拖拽文件/文件夹、路径输入、标签多选过滤、实时状态与日志（写本地日志文件）
- 输出 H.264 + AAC + faststart MP4，保留原音轨可选

## 环境要求

- Windows x64
- Node.js 18+（仅开发运行需要；打包后无需）
- 应用目录下的 `ffmpeg.exe`、`ffprobe.exe`、`model/320n.onnx`（必需）、`model/fashn_human_parser.onnx`（可选）

## 快速开始

```powershell
cd C:\Users\jed\safe-vision
npm install
npm start
```

依赖按 Electron 官方标准声明在 `package.json`：`electron` / `electron-builder` 为 devDependencies（打包工具，版本由 electron-builder 自动读取），`onnxruntime-node` 为 dependencies（运行时必需）。本地安装即可，无需全局安装。

启动后：

1. 把视频文件或文件夹**拖入窗口**（或在路径框中粘贴路径），自动切换单视频 / 批处理模式；
2. 选择遮挡效果、跳帧窗口、开关项，勾选要检测的标签；
3. 点击「开始处理」，在「执行日志」查看进度，完成后在「执行状态」查看结果。

> 提示：FASHN 分割模型体积大（约 250 MB），在部分显卡的 DirectML 后端会运行失败并自动回退 CPU（每帧约 5 秒）。若不需要人体部位分割，保持默认标签（女性面部 / 生殖器裸露 / 胸部裸露）即可只用 NudeNet，速度很快（DML 下约 4–11 秒处理 14 秒视频）。

## 批处理目录结构

```text
workspace/
├── input/          # 待处理视频
├── output/         # 检测命中后的处理结果（时间戳_原名.mp4）
├── clean/          # 未命中的原始视频（从 input 移入）
└── compressed/     # output 的压缩副本（开启「压缩输出」时）
```

Workspace 目录：指定时使用指定目录；未指定且输入目录名为 `input` 时取上级目录，否则取输入目录本身。

## 项目结构

```text
safe-vision/
├── main.js                     # Electron 主进程：窗口、IPC、任务编排
├── preload.js                  # contextBridge 预加载
├── renderer/
│   ├── index.html              # 工作台界面
│   ├── styles.css              # 界面样式
│   └── app.js                  # 渲染逻辑：状态机、拖拽、IPC 调用
├── src/
│   ├── core/
│   │   ├── labels.js           # 两套模型标签目录（中文显示名）
│   │   ├── types.js            # 检测框/检测结果/IoU
│   │   └── preprocess.js       # 双线性缩放 + NCHW blob（归一化/letterbox）
│   ├── inference/
│   │   ├── detectors.js        # ONNX 会话管理（DML→CPU 回退）+ 检测器封装
│   │   ├── nudenet.js          # YOLO 后处理 + NMS（end2end/常规两种输出）
│   │   └── fashn.js            # 分割后处理（softmax + 连通区域 bounding box + mask）
│   └── pipeline/
│       ├── ffmpeg.js           # ffprobe/ffmpeg 封装、逐帧管道、编码器、压缩
│       ├── mask.js             # 四种遮挡效果（纯 JS 像素处理）
│       ├── video-processor.js  # 核心管线（帧分组/跳帧/推理/遮挡/编码）
│       └── batch.js            # 批处理编排
├── model/                      # ONNX 模型（不入库）
├── assets/                     # 应用图标（icon.svg 源文件 / icon.ico / icon.png）
├── ffmpeg.exe / ffprobe.exe    # 二进制工具（不入库）
└── scripts/                    # 开发期自检/验证脚本（smoke-test 等）
```

## 验证

仓库自带开发期验证脚本（`scripts/`）：

```powershell
node scripts/smoke-test.js    # 端到端单视频管线（含 FASHN DML→CPU 回退探测）
node scripts/test-batch.js    # 批处理目录结构与压缩
node scripts/test-clean.js    # 批处理未命中 → clean 路径
node scripts/verify-mask.js   # 检测区域遮挡差异验证
node scripts/self-check.js    # 环境自检：模型/推理/ffmpeg 管道（秒级）
npm run smoke                 # 应用启动 + IPC 全链路（electron 为本地 devDependency）
```

## 打包发布

使用 [electron-builder](https://www.electron.build/) 生成 Windows 安装包（NSIS）与免安装绿色版。打包配置已写在 `package.json` 的 `build` 字段，应用图标使用 `assets/icon.ico`。

### 首次准备

```powershell
npm install
npm install --save-dev electron-builder   # 已配置的话可跳过
```

打包前请确认以下资源已在项目根目录就位（这些文件体积大、不入库，见 `.gitignore`，新克隆后需自行补齐；应用运行时会通过 `locateFile()` 定位）：

> ⚠️ **打包前必须先行下载好以下资源**：它们不会被 `npm install` 自动下载、也不在 git 仓库中（已 gitignore）。若缺失，打包出的应用会因找不到 ffmpeg / 模型而无法工作，请从各自官方渠道获取后放入项目根目录再打包：

- `ffmpeg.exe`、`ffprobe.exe` —— 下载 Windows x64 构建，与 `Safe Vision.exe` 同级（见下方 `asarUnpack` 说明）
- `model/320n.onnx`（必需）—— NudeNet 检测模型
- `model/fashn_human_parser.onnx`（可选）—— FASHN 人体分割模型

### 修改版本号

版本号唯一权威来源是 `package.json` 顶部的 `version` 字段（当前 `1.0.0`）。electron-builder 打包时自动读取它，用于生成安装包文件名（`SafeVision-<版本>-Setup.exe`）与安装包/应用元数据。**发版前只需修改这一处**：

```powershell
npm version patch   # 1.0.0 → 1.0.1（自动同步 package-lock.json）
npm version minor   # 1.0.0 → 1.1.0
npm version major   # 1.0.0 → 2.0.0
```

或手动编辑 `package.json` 的 `version` 字段（此时记得同步更新 `package-lock.json` 顶部的 `version`）。改完执行 `npm run dist` 即产出对应版本号的安装包。

### 打包命令

```powershell
npm run pack    # 仅打包免安装目录 release/win-unpacked/，用于快速验证
npm run dist    # 生成 NSIS 安装包与免安装版
```

产物目录 `release/`：

```text
release/
├── win-unpacked/                 # 免安装绿色版（直接运行 Safe Vision.exe）
└── SafeVision-<版本>-Setup.exe    # NSIS 安装包（可选安装目录、桌面/开始菜单快捷方式；文件名版本号取自 package.json）
```

### 打包要点

- `model/`、`ffmpeg.exe`、`ffprobe.exe` 与 `assets/` 图标通过 `asarUnpack` 从 app.asar 中拆出：`child_process.spawn` 与 onnxruntime 原生库需要真实文件路径（Electron 的 asar 重定向只作用于 `fs.*`），主进程 `locateFile()` 会自动把 `app.asar` 内路径映射到 `resources/app.asar.unpacked/`。
- `npmRebuild: false`：onnxruntime-node 是 N-API 预编译产物，无需按 Electron ABI 重新编译。
- **平台相关二进制按目标机写死**：`build.files` 中的排除规则默认只保留 onnxruntime-node 的 `win32/x64` 原生库（排除了 `darwin/**`、`linux/**`、`win32/arm64/**`，见 `package.json`）。**在其它系统 / 架构上打包时必须同步修改这些规则**，保留目标平台目录——例如 Linux x64 应排除 `darwin/**`、`win32/**`、`linux/arm64/**`；Windows ARM64 应排除 `darwin/**`、`linux/**`、`win32/x64/**`。否则打包产物中缺失本机需要的原生推理库，应用启动时无法加载 ONNX Runtime。
- 图标源文件位于 `assets/`（`icon.svg` 矢量源、`icon.ico` 多尺寸、`icon.png` 1024px 主图），由 `scripts/render-icons.ps1`（Edge/Chrome 无头渲染 SVG→PNG 各尺寸）与 `scripts/build-ico.js`（PNG→ICO 打包）生成；更换图标后重新打包即可。

### 常见问题

- **打包后提示「无法定位模型文件」/ ffmpeg 失败**：模型与工具被打在 `resources/app.asar.unpacked/` 下，路径由主进程自动解析；若手动拷贝绿色版目录，保持 `ffmpeg.exe`、`model/` 与 `Safe Vision.exe` 同级即可（主进程会向上逐级查找）。
- **NSIS 安装包构建慢**：首次运行 `npm run dist` 需要下载 NSIS 与代码签名工具（缓存在 `%LOCALAPPDATA%\electron-builder\Cache`），属正常现象；此后增量打包很快。

## 日志

处理日志同时显示在界面「执行日志」并追加写入：

```text
%APPDATA%\safe-vision\logs\log_YYYYMMDD.txt
```

## 常见问题

- **FASHN 勾选后很慢**：CPU 回退所致，属预期；如需提速请使用支持 DirectML 的显卡驱动。
- **提示「无法定位模型文件」**：请确认 `model/320n.onnx` 与应用目录同级存在。
- **提示「视频编码失败」**：多为 ffmpeg 输出路径不可写，请检查输出目录权限。

## 许可证

MIT

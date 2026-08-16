# Safe Vision — Agent Guide

Electron 视频内容检测与遮挡桌面应用。无 CLI，一体化应用。

## Build & Run

```powershell
cd C:\Users\jed\safe-vision
npm install          # 安装 electron + electron-builder（devDependencies）+ onnxruntime-node
npm start            # 启动桌面应用
npm run smoke        # 无头自检：加载渲染进程并通过 IPC 处理测试视频后退出
```

依赖按 Electron 官方标准声明在 `package.json`：`electron`、`electron-builder` 为 devDependencies（打包/开发工具，版本由 electron-builder 自动从 devDependencies 读取），`onnxruntime-node` 为 dependencies（运行时必需，打包时随安装包分发）。本地安装即可，无需全局安装。

开发期验证脚本（`scripts/`，直接 `node` 运行，不走 Electron）：

```powershell
node scripts/smoke-test.js     # 单视频端到端（NudeNet DML + FASHN 回退探测）
node scripts/test-batch.js     # 批处理目录结构与压缩
node scripts/test-clean.js     # 批处理未命中 → clean 路径
node scripts/verify-mask.js    # 检测区域遮挡差异数值验证
node scripts/test-fashn.js     # FASHN 分割 + DML→CPU 回退
node scripts/test-fashn-mask.js  # FASHN 稀疏 mask × 遮挡风格/反向 集成验证
node scripts/self-check.js     # 环境自检：模型/推理/ffmpeg 管道（秒级，失败非零退出）
```

## Prerequisites

- Windows x64，应用目录含 `ffmpeg.exe`、`ffprobe.exe`、`model/320n.onnx`、可选 `model/fashn_human_parser.onnx`
- 运行时资源定位：`main.js` 的 `locateFile()` 按「应用目录 → 工作目录 → 逐级父目录」查找

## Architecture

```
main.js (Electron 主进程: 窗口/IPC/编排)
  ├── src/pipeline/video-processor.js  核心视频处理管线
  │     ├── ffmpeg.js                  逐帧 rawvideo 管道读写、probe、压缩
  │     └── mask.js                    纯 JS 像素遮挡（黑/马赛克/模糊/素描）
  ├── src/pipeline/batch.js            批处理（input/output/clean/compressed）
  └── src/inference/
        ├── detectors.js               onnxruntime-node 会话（DML→CPU 回退）
        ├── nudenet.js                 YOLO 后处理 + NMS
        └── fashn.js                   分割后处理（mask 生成）
renderer/ (index.html + styles.css + app.js)  — 渲染层状态机 + contextBridge IPC
preload.js                             — window.api 暴露
```

## Key points

- **onnxruntime-node 1.27**：`inputMetadata` 是**数组** `[{name,...}]`，不是对象映射；feed 必须是 `ort.Tensor` 实例（普通对象会报 "Tensor.location must be a string"）。
- **DML 回退两层**：会话创建失败（init 阶段）与运行失败（run 阶段，如 FASHN Conv 0x80070057）都会一次性回退 CPU。NudeNet 在本机 DML 正常。
- **会话缓存**：`createSession` 按 modelPath+providers+维度覆盖缓存 ONNX 会话（`sessionCache`），批处理跨视频复用；DML 运行失败回退 CPU 时会同步替换缓存条目，避免后续文件重试 DML。`Detector.release()` 不销毁共享会话。
- **FASHN 分割后处理**：按输出 dims 自适应 H/W（`[1,C,H,W]`），不硬编码；mask 为**稀疏线段表** `maskSegments`（按行 `[x0,x1)` 段，全帧像素坐标，x1 不含），检测框由该类像素包围盒给出。后处理为单遍 argmax（即 maxLogit）+ 单遍 softmax（只对最优类求概率）+ 单遍线段构建。
- **NudeNet 输出**：`output0 [1,300,6]` end2end 格式（已含 NMS），走 `processEnd2End` 路径。
- **帧处理**：`-vsync 0` 原始 RGB24 管道读取（EOF 时与容器声明帧数对账，不一致告警），按帧尺寸精确切片（预分配缓冲 + 游标滑动，避免逐块 `Buffer.concat` 的 O(n²) 重拷）；组内所有帧应用同一组检测结果后写入编码器（libx264 veryfast + faststart，`-shortest`）。
- **音频**：优先流复制（`-c:a copy`，mp4 安全编码白名单经 ffprobe 探测），不安全的编码才重编码为 AAC 192k；批处理压缩同样流复制。
- **跳帧/优化**：skipWindow 强制奇数；optimizeSkip 时奇数组为锚点，偶数组挂起，与下一锚点 IoU 相似度 ≥0.3 复用结果。
- **未命中**：单视频删除输出；批处理把原文件移入 `clean/`（时间戳命名）。
- 批处理输出命名 `yyyyMMdd_HHmmss_fff_原名.mp4`；压缩 CRF 28 / preset veryfast / 音频流复制。

## Conventions

- 界面与日志全中文。
- 日志写入 `%APPDATA%\safe-vision\logs\log_YYYYMMDD.txt`，同时推送到渲染进程 `job:log` 事件。
- 取消：主进程持有 `AbortController`，IPC `video:cancel` 触发；取消错误统一 `{name:'AbortError', cancelled:true}`（`src/core/errors.js` 的 `createAbortError()`，含批处理循环取消，跨 IPC 仍可识别）。
- 模型/ffmpeg 二进制不入库（.gitignore）。

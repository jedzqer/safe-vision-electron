# Safe Vision — Agent Guide

Electron 视频内容检测与遮挡桌面应用。无 CLI，一体化应用。

## Build & Run

```powershell
cd C:\Users\jed\safe-vision
npm install          # 安装 electron + onnxruntime-node
npm start            # 启动桌面应用
npm run smoke        # 无头自检：加载渲染进程并通过 IPC 处理测试视频后退出
```

开发期验证脚本（`scripts/`，直接 `node` 运行，不走 Electron）：

```powershell
node scripts/smoke-test.js     # 单视频端到端（NudeNet DML）
node scripts/test-batch.js     # 批处理目录结构与压缩
node scripts/verify-mask.js    # 检测区域遮挡差异数值验证
node scripts/test-fashn.js     # FASHN 分割 + DML→CPU 回退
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
- **FASHN 分割后处理**：按输出 dims 自适应 H/W（`[1,C,H,W]`），不硬编码；mask 为全帧 `Uint8Array`（0/255），检测框由该类像素包围盒给出。
- **NudeNet 输出**：`output0 [1,300,6]` end2end 格式（已含 NMS），走 `processEnd2End` 路径。
- **帧处理**：`-vsync 0` 原始 RGB24 管道读取，按帧尺寸精确切片；组内所有帧应用同一组检测结果后写入编码器（libx264 + aac 192k + faststart，`-shortest`）。
- **跳帧/优化**：skipWindow 强制奇数；optimizeSkip 时奇数组为锚点，偶数组挂起，与下一锚点 IoU 相似度 ≥0.3 复用结果。
- **未命中**：单视频删除输出；批处理把原文件移入 `clean/`（时间戳命名）。
- 批处理输出命名 `yyyyMMdd_HHmmss_fff_原名.mp4`；压缩 CRF 28 / preset medium / aac 128k。

## Conventions

- 界面与日志全中文。
- 日志写入 `%APPDATA%\safe-vision\logs\log_YYYYMMDD.txt`，同时推送到渲染进程 `job:log` 事件。
- 取消：主进程持有 `AbortController`，IPC `video:cancel` 触发；取消错误统一 `{name:'AbortError', cancelled:true}`（跨 IPC 仍可识别）。
- 模型/ffmpeg 二进制不入库（.gitignore）。

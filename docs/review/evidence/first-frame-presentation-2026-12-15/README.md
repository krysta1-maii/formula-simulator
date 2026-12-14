# Windows 首帧呈现调查证据（2026-12-15）

本目录保存 2026-12-15 在 Windows 11 真机（WSL2 互操作）上对 v0.14.1 桌面端启动首帧的原始测量摘要、关键逐帧截图和 CPU 画像。完整分析与结论见 [Windows 首帧加载停滞调查报告](../../v0.14.1-first-frame-presentation-investigation-2026-12-15.md)，状态机架构设计见 [呈现生命周期状态机与零定时器回执架构设计](../../../plan/presentation-lifecycle-design.md)。

## 运行样本

三次运行均使用仓库中的 Windows 桌面端 `apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/fs01-desktop.exe`（v0.14.1，mtime `2026-12-14T09:41:38.741Z`，SHA-256 `f316ea2ae5dd9fe5a73563bf29cb66609a3d96ab3ef0b08dd5ec0d6138429459`），在 2026-12-15 00:26–00:28（Asia/Hong_Kong）连续启动。运行环境为 Windows 11（NT 10.0.26300）、AMD Ryzen 9 9950X、NVIDIA GeForce RTX 5070 Ti、WebView2 `Edg/158.0.4370.61`、WebGPU 后端（图形设置卡显示 `WebGPU` / `nvidia blackwell`）；应用持久化画质设置为 `extreme`。文中的 `latest/run-1`、`evidence-2runs/run-N` 是归档时的来源标签；之后再次运行探针会覆盖 `target/first-frame-probe/latest/`，但不影响本目录已冻结的副本。

| 样本 | 来源 | 加载层最后呈现 | 下一帧（空白 3D 区） | 首帧 3D | 无新帧窗口 |
| :--- | :--- | ---: | ---: | ---: | ---: |
| A | 两连跑第 1 次 | 1.062 s | 4.355 s | 4.919 s | 3.293 s |
| B | 两连跑第 2 次 | 1.073 s | 4.305 s | 4.853 s | 3.232 s |
| C | 单次复测 | 0.953 s | 4.204 s | 4.751 s | 3.251 s |

表中时刻均相对进程启动。机器可读汇总见 [`three-runs-summary.json`](three-runs-summary.json)。三阶段对照图见 [contact-sheet.jpg](contact-sheet.jpg)。

![A/B/C 三次运行的加载、空白与首帧 3D 对照](contact-sheet.jpg)

## 产物

- [`run-a/`](run-a/)：两连跑第 1 次。包含 `report.json`、`summary.txt` 和关键帧 `01-loader-1.06s.jpg`、`02-blank-4.36s.jpg`、`03-first-3d-4.92s.jpg`。原始帧编号分别为 `0025-001062ms.jpg`、`0026-004355ms.jpg`、`0032-004919ms.jpg`。
- [`run-b/`](run-b/)：两连跑第 2 次。包含 `report.json`、`summary.txt` 和关键帧 `01-loader-1.07s.jpg`、`02-blank-4.31s.jpg`、`03-first-3d-4.85s.jpg`。原始帧编号分别为 `0020-001073ms.jpg`、`0021-004305ms.jpg`、`0027-004853ms.jpg`。
- [`run-c/`](run-c/)：单次复测。包含 `report.json`、`summary.txt`、关键帧 `01-loader-0.95s.jpg`、`02-blank-4.20s.jpg`、`03-first-3d-4.75s.jpg`，以及本次调查的 [CPU 画像](run-c/profile.cpuprofile) 与 [最终截图](run-c/final.png)。原始帧编号分别为 `0020-000953ms.jpg`、`0021-004204ms.jpg`、`0028-004751ms.jpg`。
- [`linux-webkitgtk/`](linux-webkitgtk/)：早期在 WSL2 + Xvfb + WebKitGTK 2.52 软件渲染路径上的探索性诊断数据；仅用于跨宿主对照，不是正式门禁。

`report.json` 是探针的原始结构化输出，包含每次 CDP 轮询、每个 screencast 帧、`performance`/资源计时、`agent` 事件、CPU 画像元数据、控制台信息与 WebGPU/WebGL 能力查询。为控制仓库体积，未归档全部逐帧图片与运行 A/B 的 `.cpuprofile`；它们仍保存在发起调查的本地 `target/first-frame-probe/` 下（该目录被 Git 忽略）。

探针源码与复现方法见 [`tools/first-frame-probe/README.md`](../../../../tools/first-frame-probe/README.md)。

## 限制

- 探针启用了 WebView2 远程调试、CDP `Profiler` CPU 采样、逐帧 screencast 与高频轮询，测得的绝对启动时间可能长于无探针启动；三次一致的结论是“加载层冻结后约 3.2–3.3 s 无新帧、主线程后半段空闲”，而不是某个精确的无干扰秒数。
- 调查只覆盖本机、当前版本与当前 `extreme` 画质设置；未做画质档位对照，也未记录 GPU 侧 trace/ETW，因此不能把后半段等待进一步归因到某个具体 WebGPU/Dawn/D3D 编译阶段。
- 空白 3D 帧及其后的重绘时机可能受到探针在结尾取数/停止采样的影响；真实无探针启动中可能直接表现为“冻结的加载环 → 3D 帧”。Screencast 的零新帧窗口和主线程数据不依赖这一帧的出现时机。

## 早期 WebKitGTK 数据说明

`linux-webkitgtk/normal-first-frame.jsonl` 与 `skip-postprocessing.jsonl` 来自临时注入 `performance.mark` 的探索性诊断，相关源码改动均已回退。正常样本的标记为：`eng:pre-render` 1624 ms → `eng:post-render` 9949 ms；跳过后期处理的样本为：`eng:pre-render` 1622 ms → `eng:post-render` 7916 ms。`offscreen-webgl2-check.png` 是 WebKitGTK 2.52 的能力检查页，显示 `OffscreenCanvas` 存在但主线程与 Worker 均无法取得 `webgl2` 上下文。

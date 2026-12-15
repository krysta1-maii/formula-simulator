# FS-01 `v0.15.1` Windows 硬件 GPU 首帧验证与未插桩重标定证据（2026-12-15）

本目录归档 `v0.15.1` 在真实 Windows 物理硬件 GPU 宿主上完成的全部三项实测证据，落实 [`docs/plan/v0.15.1-remediation-plan.md`](../../../plan/v0.15.1-remediation-plan.md) §5 决策 3（方案 A）：

1. **首帧呈现探针 3 轮实测**（[`probe-summary.json`](probe-summary.json)）：改造后无丢帧异步存盘 + 离线解码 + 双通道真实亮窗时间戳（Rust `spawnToWindowRevealedMs` + Win32 `IsWindowVisible` `win32WindowVisibleMs`）。
2. **未插桩硬件 GPU 桌面端 10 轮 TTI + 全链路 E2E 实测**（[`r5-windows-hw-gpu-report.json`](r5-windows-hw-gpu-report.json)）：零 CDP、零 Profiler、零录屏、纯原生 WebGPU 硬件路径。
3. **Windows 原生硬件 GPU Chrome 工作台 2 轮实测**（[`r4-windows-hw-gpu-summary.json`](r4-windows-hw-gpu-summary.json)）：冷启 5 轮 + 热重载预算实测标定。

## 实测宿主与构建工件

| 项目 | 实测值 |
| :--- | :--- |
| **目标版本** | `v0.15.1` |
| **硬件 GPU / 驱动** | `NVIDIA GeForce RTX 5070 Ti`（Driver `32.0.16.2147`，WebGPU `nvidia blackwell`，ANGLE D3D11） |
| **桌面运行时** | Windows 11 + WebView2 Runtime `158.0.4370.61` + Windows Node `v24.22.1` |
| **浏览器运行时** | Windows Native Chrome `159.0.8154.58`（`FS_USE_HW_GPU=1`） |
| **洁净生产二进制** | `apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/fs01-desktop.exe`（`9,165,824 B`，无 `desktop-smoke` 后门，SHA-256 `1d1a1ab34b85d860b53be4f122ee31ff8da25863eeb5448c4d54cac680589a65`） |

## 1. 首帧呈现探针 3 轮终验（`bash tools/first-frame-probe/run.sh --runs=3`）

- **总判定**：**3/3 PASS**（退出码 `0`，`allPassed: true`，`errors: []`，`profilerErrors: 0`，`screencastErrors: 0`，WebGPU `nvidia blackwell`，`120–121 FPS`，`0.8 ms` 帧耗时）。
- **零丢帧与零撤罩空白**：三轮均抓获 `200–204` 帧，`dropped === 0`、`blank3dFrameCount === 0`、`unveilBoundaryMaxGapMs === 17 ms`（`<= 35 ms` 门限，无撤罩边界跳帧）。
- **真亮窗因果有序与零可见冻结**：三轮均经双通道独立验证 `hostRevealSummary.status === 'verified'`（Rust `spawnToWindowRevealedMs` 严格晚于 `spawnToFirstFrameFenceMs` `21.51–25.82 ms`，Win32 `win32WindowVisibleMs` 同样落在 `firstFrameFence` 之后）；891–900 ms 的管线编译静默窗全部发生在隐藏期，亮窗后可见冻结为 `0 ms`。
- **诚实管线延迟口径**：`appReadyToFirst3dCompositorMs` 实测为 **`25–26 ms`**（`postRevealToFirst3dMs` 为 `10.18–16.49 ms`），不再宣称失实的 `0 ms`。

| 轮次 | Rust `shell` | Rust `fence` | Rust `windowRevealed` | Win32 `IsWindowVisible` | Node `appReady` | `first3d` 合成 | `appReady -> first3d` | `dropped` | `unveilGap` | `blank3d` | 结果 |
| :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | :---: | :---: |
| Run 1 | 708.08 ms | 2461.57 ms | 2487.39 ms (+25.82) | 2562.31 ms | 2554 ms | 2580 ms | +26 ms | 0 | 17 ms | 0 | PASS |
| Run 2 | 663.38 ms | 2365.74 ms | 2387.62 ms (+21.88) | 2388.13 ms | 2387 ms | 2413 ms | +26 ms | 0 | 17 ms | 0 | PASS |
| Run 3 | 660.81 ms | 2342.48 ms | 2363.99 ms (+21.51) | 2360.15 ms | 2370 ms | 2395 ms | +25 ms | 0 | 17 ms | 0 | PASS |

## 2. 未插桩硬件 GPU 桌面端 R5 实测（10 轮 TTI + 全链路 E2E）

使用 [`tools/verify-r5-desktop.mjs`](../../../../tools/verify-r5-desktop.mjs) 的 `buildDesktopLaunchEnv({ platform: 'win32', forceSoftwareGl: false })` 与 `validateDesktopHostMilestones` 在独立临时 WebView2 用户目录下执行 **10 轮未插桩 TTI + 1 轮 E2E**（零 SwiftShader 参数、零 CDP、零 Profiler、零录屏）：

- **GPU 确认**：全部 10 轮 TTI 与 E2E 均为真硬件 WebGPU（`backend: "webgpu"`，`renderer: "nvidia blackwell"`，`softwareGpu: false`，`deferredNoHwGpu: false`，`bootFailed: false`）。
- **10 轮 TTI 统计**（单位 `ms`）：

| 里程碑 | `min` | `median` | `p95` | `max` | 备注 |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `spawnToShellReadyMs` | 474.27 | 505.20 | 549.09 | 549.09 | 全新空 `WEBVIEW2_USER_DATA_FOLDER` 进程冷启；Web 侧 `webShellReadyMs` `p95 = 249.0 ms` |
| `spawnToGpuContextReadyMs` | 1207.19 | 1252.38 | 1288.06 | 1288.06 | WebGPU 适配器与管线上下文就绪 |
| `spawnToFirstFrameFenceMs` | 2296.69 | 2361.93 | 2432.46 | 2432.46 | 首帧 GPU 栅栏提交完成 |
| `spawnToWindowRevealedMs` | 2315.94 | 2383.78 | 2456.94 | 2456.94 | 10/10 严格 `>= spawnToFirstFrameFenceMs`（差值 `19.25–24.67 ms`） |
| `spawnToAppReadyMs` | 2316.83 | 2384.52 | **2457.52** | 2457.52 | 相对 `2850 ms` 留有 `+16.0%` 余量 |

- **全链路 E2E 实测**：**PASS**（`spawnToShellReadyMs=494.17 ms` -> `spawnToGpuContextReadyMs=1249.72 ms` -> `spawnToFirstFrameFenceMs=2382.57 ms` -> `spawnToWindowRevealedMs=2407.12 ms` -> `spawnToAppReadyMs=2407.78 ms`；Rayon 原生 `16×16` 扫参 `256/256` 耗时 `135.1 ms`；Parquet 落盘 `25,467 B` 通过 `PAR1..PAR1` 魔数校验；`serviceWorkerRegistrations=0`、`consoleErrors=0`、`pageErrors=0`）。

## 3. Windows 原生硬件 GPU Chrome R4 工作台实测（2 轮独立采样）

使用 Windows Native Chrome `159.0.8154.58` + `FS_USE_HW_GPU=1` 运行 [`tools/verify-r4-workbench.mjs`](../../../../tools/verify-r4-workbench.mjs)（`backend: "webgpu"`，`gpuAdapterInfo: "nvidia blackwell"`，`deferredNoHwGpu: false`）：

| 轮次 | 冷启 `shell` median / p95 | 冷启 `fence` | 冷启 `appReady` | 热重载 `shell` | 热重载 `fence` | 热重载 `appReady` | `drawCalls` / `gpuFrameMs` | 门禁结果 |
| :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| Run 1 | 77.0 / 302.1 ms | 2076.5 ms | 2086.7 ms | 150.3 ms | 1450.6 ms | **1463.0 ms** | 55 / 0.20 ms | 13/14 |
| Run 2 | 82.3 / 284.4 ms | 2057.0 ms | 2066.5 ms | 167.2 ms | 1508.4 ms | **1516.9 ms** | 55 / 0.20 ms | 13/14 |

- **预算标定结论**：
  - `verify-r5-desktop.mjs` `APP_READY_P95_LIMIT_MS`：未插桩 RTX 5070 Ti 10 轮 `p95 = 2457.52 ms`（`max = 2457.52 ms`），以实测为据可将门限锁定为 **`2850 ms`**（实证 `+16.0%` 余量，或按 `+14%` 紧收至 `2800 ms`）。
  - `verify-r4-workbench.mjs` 硬件 GPU `warmAppBudgetMs`：实测热重载 `1463.0–1516.9 ms`（旧 `1500 ms` 无余量会在 Run 2 边界偶发失败，`v0.15.0` 的 `2500 ms` 则偏宽），建议重标定为 **`2000 ms`**（较 `2500 ms` 下调 `500 ms`，相对 `1516.9 ms` 留有 `+31.8%` 稳健余量）。
- **如实披露的非启动项观测**：上述 2 轮 Windows 原生硬件 GPU Chrome 运行中，13/14 项检查全部通过（含冷启、热重载因果序、55 draw calls、17-OBB 拾取、画质切换、31/31 自检、海报导出、持久化与零报错）；唯一未过项为 `perf/interactive-long-task-budgets`（在 `swGpu=false, ciSwGpuScale=1` 下，D3D12 WebGPU 首次拾取交互 `rigAndPicking` 触发 1 次 `213–222 ms` 长任务 vs `120 ms` 预算，`balanced -> high -> balanced` 重建管线 `graphicsPresetSwitch` 触发 1 次 `560–567 ms` 长任务 vs `220 ms` 预算）。该观测按实记录于 [`r4-windows-hw-gpu-summary.json`](r4-windows-hw-gpu-summary.json)，供后续渲染管线异步化专项跟踪。

## 复现方式

- 探针复现见 [`tools/first-frame-probe/README.md`](../../../../tools/first-frame-probe/README.md)。
- 原始逐帧 JPEG 与 `.cpuprofile` 保留在 Git 忽略的 `target/first-frame-probe/latest/`，未提交进仓库。

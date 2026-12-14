# FS-01 首帧呈现诊断探针

这个工具用于测量 Windows 桌面端从进程启动到 3D 首帧可见的完整时间线。它通过 WebView2 的远程调试端口连接桌面端，在页面加载前注入采样脚本，并采集：

- 加载层 DOM 状态、画布出现与切换时间；
- 主线程长任务、50 ms 定时器停顿、`requestAnimationFrame` 停顿与 CDP 轮询响应延迟；
- 资源加载时间、`fs01-shell-ready` / `fs01-app-ready` 标记；
- 逐帧 screencast，用于区分“加载中出现”“加载层撤下但 3D 空白”“首帧 3D 出现”；
- 渲染进程 CPU 画像与 WebGPU/WebGL 能力信息。

调查结论见 [Windows 首帧加载停滞调查报告](../../docs/review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md)；该报告使用的三次运行证据在 [docs/review/evidence/first-frame-presentation-2026-12-15/](../../docs/review/evidence/first-frame-presentation-2026-12-15/README.md)。

## 前置条件

- 本工具面向 **Windows 桌面端**。运行时需要 Windows 版 Node.js 24；默认查找 `C:\Program Files\nodejs\node.exe`，可通过环境变量 `FFP_NODE_BIN` 指定其它路径。
- 从 WSL 启动时，需要该路径在 WSL 中可见（默认即 `/mnt/c/Program Files/nodejs/node.exe`），且能通过互操作执行 Windows 程序。
- 需要已构建的 Windows 可执行文件：`apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/fs01-desktop.exe`。探针不会替你构建它。
- 启动前请关闭已经运行的 FS-01。探针会检测 `fs01-desktop.exe` 与 `FS-01*.exe`，发现运行中的实例就退出，避免两个实例共享 WebView2 用户目录。
- 探针会复制一个临时副本到 Windows 临时目录并启动，复用桌面端现有的 WebView2 数据目录与 `localStorage`（用于读取当前画质设置）。它不会清空预设或设置，但会启动并强制结束桌面端两次左右，请先保存待保存的内容。

## 用法

在仓库根目录的 WSL 终端里执行：

```bash
bash tools/first-frame-probe/run.sh
```

默认连续启动两次（首次与热启动对照）。只跑一次：

```bash
bash tools/first-frame-probe/run.sh --runs=1
```

允许 `--runs=1` 到 `--runs=4`；每次启动约 5–8 秒，跑完自动结束进程。运行期间不要操作弹出的 FS-01 窗口。

如果不经过 `run.sh`，也可以在 Windows PowerShell 中用 Windows Node 直接执行（把 UNC 路径换成你的实际仓库位置）：

```powershell
& 'C:\Program Files\nodejs\node.exe' '\\wsl.localhost\Ubuntu\home\andyk\projects\formula-simulator\tools\first-frame-probe\probe.mjs' --runs=1
```

## 产物

每次运行写入仓库中（被 Git 忽略的）`target/first-frame-probe/latest/`：

```text
target/first-frame-probe/latest/
├── summary.json
├── summary.txt
├── report.json
└── run-N/
    ├── report.json
    ├── summary.txt
    ├── final.png
    ├── profile.cpuprofile
    └── frames/
        └── 0000-000xxxms.jpg ...
```

- `report.json` 保存完整交互与逐帧时间戳；每个 `run-N/report.json` 只保存该次运行，根 `report.json` 汇总全部运行。
- `frames/` 是 CDP screencast 收到的 JPEG 帧，文件名中的数字是该帧到达 Node 时的相对毫秒数。没有新帧到达时不会有新文件，因此帧间的长空窗就是“画面没有更新”的区间。
- `profile.cpuprofile` 是 Chromium CPU 采样结果，只覆盖渲染进程主线程；GPU 进程编译等待不会出现在里面。
- `final.png` 是探针结束前的整窗截图。

需要留档时，把报告与关键帧复制到 `docs/review/evidence/` 等受版本控制的目录；`target/` 下的原始产物不会进入 Git。

## 判读注意

- 探针挂着 CDP、CPU profiler、screencast 与轮询，绝对耗时会比无探针启动更长；它适合比较阶段与定位停顿位置，不应直接当成产品启动时间。
- 探针沿用的是当前 WebView2 数据目录与当前持久化画质设置。要比较画质档位的影响，先在应用里切档，再运行本工具。
- `requestAnimationFrame` 回调恢复不等于首帧已经上屏；帧是否可见以 screencast 中出现对应画面为准。
- 探针不提供 GPU trace/ETW。若需要把 GPU 侧等待拆到管线编译、驱动编译或合成等待，需要额外的 GPU 侧采集。

## 脚本

- `run.sh`：从 WSL 查找 Windows Node 并启动探针。
- `probe.mjs`：启动/关闭桌面端、CDP 连接、逐帧采样、报告生成。
- `agent.js`：通过 `Page.addScriptToEvaluateOnNewDocument` 注入页面的采样脚本，记录 DOM 状态变化、定时器/rAF 停顿与性能标记。

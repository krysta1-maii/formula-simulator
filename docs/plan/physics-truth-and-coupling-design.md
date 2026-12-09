# 物理真值新校准基线与三维机构-车体-轮胎传导补齐设计共识

本文档承接 [`DESIGN.md`](../../DESIGN.md)（§1–§2 项目定位与简化边界）、[`docs/TODO.md`](../TODO.md) 与 [物理状态机泛函架构与第一性原理悬挂内核设计共识](physics-functional-and-suspension-foundation.md)，固化下一阶段（`v0.12+`）关于**退役 `v0.8.0` HTML 遗产对拍基线**、**建立基于 Wolfram Engine 的新三层物理校准基线**以及**打通「三维悬挂几何 ↔ 六自由度车身动力学 ↔ 理想化轮胎接地」传导接口**的设计共识。

---

## 1. 范围定位与主动收敛边界

### 1.1 核心聚焦：纯粹、自洽的三维机械动力学因果链

本项目定位于个人兴趣向的方程式车辆动力学交互实验台，核心价值在于**三维机械结构真实连接**与**动力学因果链路透明可解释**（重点支撑后续全面开放三维悬挂与转向硬点修改）。物理核集中攻克以下单一闭环：

> **三维悬挂与转向硬点几何 ↔ 六自由度刚体车身运动学/动力学 ↔ 干净受控的理想化轮胎-地面相互作用**

### 1.2 明确不追求的超纲复杂度（Non-Goals）

为防止经验子系统的黑箱非线性喧宾夺主、掩盖悬挂几何本身的力学效应，明确划出以下封顶边界：

- **不复刻特定年份 FIA 规则细则与比赛遥测**：不引入混动电功率随车速退坡规则、主动气动规则状态机或外部真实比赛 GPS 遥测拟合；
- **不将轮胎模型升维为黑箱经验系统**：不引入多参数 Pacejka 魔术公式（过峰掉抓地曲线）、胎温/磨损/胎压热力学或非簧载车轮独立弹跳自由度；保持 [`tire.rs`](../../crates/fs01-physics/src/tire.rs) 作为“光滑、单调饱和、只对法向载荷 + 纵横滑移 + 对地外倾角诚实响应”的标准测力元件；
- **不引入多维气动车高/俯仰映射表（Aero Map）**：保持固定压力中心（CoP）的平方律气动模型。

---

## 2. 全链路物理图像：`6 + 4` 自由度与每帧「U 型五步因果回路」

### 2.1 系统的真实自由度

在刚性薄圆盘车轮贴地（无非簧载独立弹跳自由度）与刚性连杆假设下，整车任意时刻的机械运动状态仅含 **`6 + 4 = 10` 个自由度**：

1. **车身刚体（6 自由度）**：质心位置 $\mathbf{r}_{\text{CG}}$、姿态四元数 $\mathbf{q}_{\text{body}}$ 及对应平动速度 $\mathbf{v}_{\text{CG}}$、车身角速度 $\boldsymbol{\omega}_{\text{body}}$；
2. **四轮自转（4 自由度）**：各轮绕自身旋转轴的角速度 $\omega_{w,1..4}$（辅以轮胎一阶滑移松弛内部状态 $\kappa_i, \sigma_{y,i}$）。

**四个悬架的轮跳位置 $q_i$ 并非独立自由度**：一旦给定车身 6-DOF 位姿、外生转向齿条横移量 $s_{\text{rack}}(t)$ 与四角路面高度 $y_{\text{road},i}(t)$，外侧 5 根定长刚性连杆将立柱相对于车身的位姿唯一约束在一维空间轨线 $\Gamma_i(q_i; s_{\text{rack}})$ 上，再由“车轮圆盘最低点贴合地面”（腾空时停于零法向力边界）唯一锁死 $q_i$。

### 2.2 单步（`2 ms`）演化的对称 U 型五步回路

侧倾中心、俯仰中心、抗点头（Anti-dive）、抗后蹲（Anti-squat）、顶起力（Jacking Force）、轮距刮擦（Tire Scrub）、跳动前束（Bump Steer）、侧倾外倾补偿（Camber Gain）、主销后倾/内倾效应与阿克曼转角差，**均无需单独编写经验公式**，全部作为下述对称回路的自然涌现结果：

```mermaid
flowchart TD
  S1["① 已知当前帧状态\n车身 6-DOF 位姿与速度 + 车轮转速 ω_w + 齿条位移 s_rack + 路面高度 y_road"]
  S2["② 下行几何闭合 (suspension.rs)\n五杆球面定长 + 倾斜车轮圆盘最低点触地\n解出摇臂角 θ_i、减震长 L_i、三维轮姿 (含前束/阿克曼/对地外倾 γ_i)、接地点 P_i 与三维机构雅可比 J_i"]
  S3["③ 下行速度运动学\n沿同一个雅可比 J_i 对时间求导\n解出减震伸缩率 dL_i/dt 与接地点完整地面滑移速度 v_slip,i (平动 + 三维角速度叉乘 + 轮跳刮擦 Scrub)"]
  S4["④ 两端极简本构元件求力\n• 车内黑盒：由 (θ_i, θ_L - θ_R, dL_i/dt) 求扭杆、非线性摇臂角差防倾杆、阻尼与限位力\n• 地面轮胎：由 (v_slip,i, ω_w, γ_i, N_i) 经 tanh 摩擦椭圆求水平抓地力 (F_x, F_z)"]
  S5["⑤ 上行虚功对偶传力 (J_i^T)\n车内弹减折算力 + 切向轮胎力经刚性叉臂雅可比耦合解出地面法向力 N_i\n在真实接地点 P_i 汇总三维合力与质心合力矩，推进车身 6-DOF 与 ω_w 至下一帧"]

  S1 --> S2 --> S3 --> S4 --> S5
```

---

## 3. 现行链路断层诊断与传导层补齐规格

对照上述 U 型回路，现行 `v0.11.1` 物理核的两端主体（[`suspension.rs`](../../crates/fs01-physics/src/suspension.rs) 五杆几何求解器与 [`dynamics.rs`](../../crates/fs01-physics/src/dynamics.rs) 六自由度刚体积分器）已基本完备；最脆弱的环节在于当年为兼容 `v0.8.0` HTML 快照而保留在中间接口上的**一维竖直近似断层**。本轮集中补齐以下三处传导缺口：

### 3.1 补齐断层一（悬挂 ↔ 车身 · 上行虚功传力）：刚性连杆三维力分流与真实摇臂角差防倾杆

1. **空间导向杆系虚功刚性传导**：
   现行 [`dynamics.rs`](../../crates/fs01-physics/src/dynamics.rs) 与 [`trim.rs`](../../crates/fs01-physics/src/trim.rs) 令车轮法向载荷 $N_i$ 仅等于弹性与阻尼元件折算力，导致刚性叉臂在动力学中“透明”（修改叉臂倾角改变侧倾中心高度或抗点头角时，车身侧倾与制动俯仰零变化）。升级后严格按虚功原理将地面切向轮胎力 $(F_{x,i}, F_{z,i})$ 及由立柱承载的反力矩 $\tau_{\text{upright},i}$ 经三维机构雅可比耦合进法向支持力：

   $$N_i = \max\!\left(0,\; F_{\text{inboard},i} - F_{x,i} \frac{\partial x_{c,i}}{\partial y_{c,i}} - F_{z,i} \frac{\partial z_{c,i}}{\partial y_{c,i}} - \tau_{\text{upright},i} \frac{\partial \phi_{u,i}}{\partial y_{c,i}}\right)$$

   由于常规悬挂几何斜率满足 $\left|\mu \frac{\partial z_c}{\partial y_c}\right| \ll 1$，单角 $N_i$ 与 $(F_{x,i}, F_{z,i})$ 的代数耦合构成强收缩映射，2～3 步标量不动点/牛顿迭代即可达机器精度；当极端硬点编辑使 $1 + \mu \frac{\partial z_c}{\partial y_c} \le 0$ 时，对应真实的**机构摩擦自锁奇异（Spragging）**，直接纳入 [`feasibility.rs`](../../crates/fs01-physics/src/feasibility.rs) 第三层原子约束拦截。
2. **非线性摇臂角差防倾杆**：
   废除 [`static_solver.rs`](../../crates/fs01-physics/src/static_solver.rs) 与 [`dynamics.rs`](../../crates/fs01-physics/src/dynamics.rs) 中以静态冻结 `torsion_ratio²` 乘垂向轮跳差计算防倾杆力的线性近似，直接由五杆与黑盒已闭式求出的左、右摇臂真实转角差计算反相力矩 $\tau_{\text{arb},L/R} = \mp K_{\text{arb}}(\theta_L - \theta_R)$ 并按各侧瞬时摇臂导数 $\frac{\partial \theta_i}{\partial y_{c,i}}$ 折算虚功力。

### 3.2 补齐断层二（车身 ↔ 悬挂/地面 · 下行速度运动学）：力与速度雅可比严格共轭

为保证无耗散机械能守恒与全耗散功率账本闭合（$\mathbf{v} = \mathbf{J}\dot{\mathbf{q}} \iff \mathbf{Q} = \mathbf{J}^\top \mathbf{F}$），速度投影必须与 §3.1 采用完全相同的三维雅可比：

1. **接地点完整三维刚体速度**：在 [`dynamics.rs`](../../crates/fs01-physics/src/dynamics.rs) 与 [`trim.rs`](../../crates/fs01-physics/src/trim.rs) 中恢复使用包含车身侧倾角速度 $\omega_x$、俯仰角速度 $\omega_z$ 与偏航角速度 $\omega_y$ 的完整三维接地点牵连速度 $\mathbf{v}_{\text{CG}} + \boldsymbol{\omega}_{\text{road}} \times (\mathbf{P}_i - \mathbf{r}_{\text{CG}})$；
2. **悬架轮跳刮擦速度（Tire Scrub）与真实减震速率**：将轮架沿空间轨线 $\Gamma_i(q_i)$ 运动引起的接地点切向相对速度（$\frac{\partial x_{c,i}}{\partial q_i}\dot{q}_i, \frac{\partial z_{c,i}}{\partial q_i}\dot{q}_i$）叠加入轮胎地面滑移速度 $\mathbf{v}_{\text{slip},i}$，并以真实机构广义速度导出减震筒伸缩速率 $\dot{L}_i$。

### 3.3 补齐断层三（三维轮姿 ↔ 轮胎地面）：倾斜圆盘触地几何与极简外倾/阿克曼接口

1. **倾斜车轮圆盘最低点触地几何**：
   在 [`suspension.rs`](../../crates/fs01-physics/src/suspension.rs) 触地闭合中，计入车轮三维姿态 $\mathbf{q}_{\text{body}}\mathbf{q}_{w,i}$ 下轮盘平面倾斜对最低接触点坐标 $\mathbf{P}_i$ 及垂向有效高度（$R_w \cos\gamma_i$）的真实几何偏移，使大主销后倾角（Caster）与主销内倾角（KPI）在转向时的车头顶起效应（Steering Jacking）真实涌现。
2. **`tire.rs` 极简封顶修补（约 15 行代码，零新增微分状态）**：
   - **接通对地外倾角 $\gamma_i$**：从路面系车轮旋转轴提取 $\sin\gamma_i$ 传入 `TireParams`，增加线性外倾推力等效侧偏偏移 $\Delta\sigma_y = k_\gamma \sin\gamma_i$ 及温和的接地印迹倾角效率二次折减因子，打通「不等长双横臂侧倾外倾补偿 / 主销后倾转向增益 / `camberShimDeg` → 弯道侧向力与重刹纵向力权衡」因果链；
   - **激活阿克曼几何轻重轮区分度**：令侧向滑移形状刚度 $c_y(F_z)$ 随法向载荷轻微平缓化（重载外轮达到饱和所需的最佳侧偏角略大于轻载内轮），使修改转向梯形硬点切换正阿克曼 / 平行 / 反阿克曼时，在低速轻载与高速大载荷转移弯道中呈现真实的物理权衡。

---

## 4. 退役 `v0.8.0` 遗产与新三层物理校准基线架构

### 4.1 彻底清退 HTML 移植期历史包袱

旧单文件实现早已封存于只读 Git 标签 `archive/v0.8.0-legacy`，主干分支不再保留阻碍力学升级的历史移植锁：

1. **删除旧黄金包与兼容适配层**：移除 `crates/fs01-parity-cli/golden/v0.8.0/`（75 份旧文件）、原 `crates/fs01-parity-cli/src/legacy_v08.rs`（2,055 行）及 [`fs01-parity-cli`](../../crates/fs01-parity-cli/src/lib.rs) 中绕过 `PhysicsInputV1` 主路径的六组旧验证子命令，同时清理 `fs01-physics` 中仅供旧测试调用的 `suspension_build(&dims, &wheels)`；
2. **`fs01-math` 去 V8/JS 化，实现纯 Rust 跨宿主确定性**：移除 [`crates/fs01-math/Cargo.toml`](../../crates/fs01-math/Cargo.toml) 在 `wasm32` 目标下的 `js-sys` 依赖及 [`scalar.rs`](../../crates/fs01-math/src/scalar.rs) 手写的 V8 `fdlibm` 模拟层，Native（`x86_64` / `aarch64`）与 `wasm32-unknown-unknown` 统一使用纯 Rust `libm` 确定性初等函数，消除 `500 Hz` 热循环跨 WASM↔JS 边界调用开销及不同宿主引擎（Chromium V8 vs Linux/macOS WebKitGTK JavaScriptCore）的尾数差异风险。

### 4.2 新三层正交物理校准基线

将“数学物理真值证明”与“工程防回归快照”彻底解耦为三层轻量门禁：

| 层级 | 校准职责 | 权威基准源（Oracle） | 日常 CI 执行方式 |
| :--- | :--- | :--- | :--- |
| **L1 · 第一性原理几何与分析力学真值** | 证明三维空间机构闭合、手写解析雅可比、虚功力-速度共轭传导与六自由度刚体动力学方程**零推导错误、零漏项** | **本机 Wolfram Engine 离线裁判**（`tools/physics-oracle/*.wls`，50 位精度球面几何与符号求导 + 35 位精度拉格朗日参考轨）+ **纯 Rust 守恒律检验** | 云端 CI 无需安装 Wolfram；`fs01-parity-cli` 纯 Rust 核对已提交的 Wolfram 真值卷，并在线执行**无耗散机械能守恒、全耗散功率账本步长加密收敛、六杆 Plücker 虚功对偶与左右镜像奇偶对称断言** |
| **L2 · 内部渐近自洽与调参因果律自检** | 证明理想化轮胎/气动/驱动接入整车后**与自身理论渐近解自洽，且全部几何与调校参数的因果偏导方向正确** | 经典理论微扰闭式解 + 物理单调性符号矩阵（同步精炼升级 [`selftest.rs`](../../crates/fs01-physics/src/selftest.rs) 30 项自检） | 纯 Rust 在线秒级执行：① 静/斜坡平衡、微脉冲自由振动周期/衰减率对齐固有频率 $\omega_n, \zeta$、微转角定弯对齐当前 `tanh` 原点斜率导出的线性自行车不足转向度公式；② 校验前束、外倾补偿、正/反阿克曼、侧倾中心高度、抗点头角及核心调校轴的因果单调性 |
| **L3 · 纯 Rust 双宿同构锁与可重签规范快照** | 保障 **Web WASM ≡ Tauri Native 逐字节一致**，并拦截日常重构中的无意数值漂移 | 基于现行 `PhysicsInputV1`（参见 [`v11_canonical_parity.rs`](../../crates/fs01-parity-cli/src/v11_canonical_parity.rs)）签发的轻量规范快照 `golden/canonical-v1/` | 日常重构要求快照 `0` 分歧且 WASM 与 Native 产出的 `FS02` 二进制流 `SHA-256` 全等；当有意升级物理公式时，只要 **L1 + L2 全绿**，即可通过 `bless` 显式重签 L3 快照 |

---

## 5. 分步施工落地顺序

1. **Step 1 · 建立 Wolfram 离线真值卷与 L1/L2 校验器**：编写 `tools/physics-oracle/` 下的 Wolfram 几何/雅可比与拉格朗日参考脚本导出静态真值表，在 `fs01-parity-cli` 落地 L1（几何/雅可比/虚功对偶/能量功率账本）与 L2（线性渐近自洽 + 几何与调校因果单调性）校验子命令；
2. **Step 2 · 清退 `v0.8.0` 遗产并统一 `fs01-math`**：删除 `golden/v0.8.0`、`legacy_v08.rs` 及旧 `suspension_build`，完成 `fs01-math` 纯 Rust `libm` 双端统一；
3. **Step 3 · 打通 U 型回路传导层**：落地倾斜圆盘触地几何、雅可比速度-虚功共轭传导、非线性摇臂角差防倾杆与 `tire.rs` 极简外倾/阿克曼接口，同步对齐 `static_solver.rs`、`trim.rs`、`feasibility.rs`（含摩擦自锁判据）与 `selftest.rs`；
4. **Step 4 · 签发规范快照与双宿同构门禁**：在 L1 + L2 全绿后生成 `golden/canonical-v1/`，补齐 Node WASM ↔ Rust Native `FS02` 逐字节全等校验，并同步刷新 `docs/ci.md`、`README.md` 与 `DESIGN.md`。

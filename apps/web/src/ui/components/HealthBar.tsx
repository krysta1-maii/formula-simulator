import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench-types';

export interface HealthBarProps {
  store: WorkbenchStore;
}

export function HealthBar(props: HealthBarProps) {
  const s = props.store;
  const t = s.telemetry;

  const [diagOpen, setDiagOpen] = createSignal(false);
  let diagWrapRef: HTMLDivElement | undefined;

  createEffect(() => {
    if (!diagOpen()) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (diagWrapRef && target instanceof Node && diagWrapRef.contains(target)) {
        return;
      }
      setDiagOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDiagOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    onCleanup(() => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    });
  });

  const hasContactAnomaly = () => t.contactBranch() !== 'HOLD';
  const hasError = () => t.solverState() === 'failed' || !t.isFinite();
  const hasWarn = () =>
    !hasError() &&
    (t.solverState() === 'degraded' ||
      t.isBottomed() ||
      t.isLifted() ||
      t.isLocked() ||
      hasContactAnomaly());

  const barClass = () =>
    hasError()
      ? 'global-health-bar is-error'
      : hasWarn()
        ? 'global-health-bar is-warn'
        : 'global-health-bar';

  const dotClass = () =>
    hasError() ? 'health-dot is-error' : hasWarn() ? 'health-dot is-warn' : 'health-dot';

  const solverLabel = () => {
    const st = t.solverState();
    if (!t.isFinite()) return '数值发散';
    if (st === 'failed') return '求解失败';
    if (st === 'degraded') return '求解降级';
    return '求解正常';
  };

  const backendLabel = () => {
    const b = s.activeBackend();
    if (b === 'webgpu') return 'WebGPU';
    if (b === 'webgl2') return 'WebGL2';
    return 'INIT';
  };

  const transportLabel = () => {
    const tr = s.transportMode();
    if (tr === 'shared') return 'SAB';
    if (tr === 'transferable') return 'Transferable';
    return '…';
  };

  const contactBranchLabel = () => {
    const branch = t.contactBranch();
    if (branch === 'TIRE') return '轮胎滑移';
    if (branch === 'SLIP') return '接触滑移';
    return '抓地保持';
  };

  const contactAnomalyLabel = () =>
    t.contactBranch() === 'TIRE' ? '轮胎滑移 · 附着极限' : '接触滑移 · 附着不足';

  return (
    <footer id="healthBar" class={barClass()} role="status" aria-label="模型健康与运行时状态栏">
      <div class="health-group">
        <span id="healthDot" class={dotClass()} aria-hidden="true" />
        <span id="healthSolverText">{solverLabel()}</span>
      </div>

      <div class="health-flags" aria-label="实时异常提示">
        <Show when={t.isBottomed()}>
          <span class="health-flag is-alert" data-health-flag="bottom" title="悬架压缩行程触及限位块">
            触底 · 行程限位
          </span>
        </Show>
        <Show when={t.isLifted()}>
          <span class="health-flag is-warn" data-health-flag="lift" title="至少一轮法向载荷归零">
            离地 · 车轮卸载
          </span>
        </Show>
        <Show when={t.isLocked()}>
          <span class="health-flag is-alert" data-health-flag="lock" title="制动导致车轮抱死滑移">
            锁死 · 车轮抱死
          </span>
        </Show>
        <Show when={hasContactAnomaly()}>
          <span class="health-flag is-warn" data-health-flag="branch" title="轮胎接触状态超出静抓地区间">
            {contactAnomalyLabel()}
          </span>
        </Show>
      </div>

      <span class="health-spacer" />

      <div class="health-diag" ref={diagWrapRef}>
        <button
          type="button"
          id="btnHealthDiag"
          class={diagOpen() ? 'health-diag-btn is-active' : 'health-diag-btn'}
          aria-expanded={diagOpen()}
          aria-controls="healthDiagDrawer"
          onClick={() => setDiagOpen((open) => !open)}
        >
          诊断
        </button>

        <div
          id="healthDiagDrawer"
          class={diagOpen() ? 'health-diag-popover is-open' : 'health-diag-popover'}
          role="region"
          aria-label="运行时诊断信息"
          aria-hidden={!diagOpen()}
        >
          <div class="health-diag-head">
            <span class="health-diag-title">运行时诊断</span>
            <span class="health-diag-rate">500 Hz</span>
          </div>
          <div class="health-diag-grid">
            <div class="health-diag-row">
              <span class="health-diag-label">渲染后端</span>
              <span class="health-chip" id="healthBackend">
                {backendLabel()}
              </span>
            </div>
            <div class="health-diag-row">
              <span class="health-diag-label">通信通道</span>
              <span class="health-chip" id="healthTransport">
                {transportLabel()}
              </span>
            </div>
            <div class="health-diag-row">
              <span class="health-diag-label">界面帧率</span>
              <span class="health-diag-val" id="healthFps">
                {Math.round(t.fps())} FPS
              </span>
            </div>
            <div class="health-diag-row">
              <span class="health-diag-label">接触状态</span>
              <span class="health-diag-val">{contactBranchLabel()}</span>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}

import type { WorkbenchStore } from '../stores/workbench';

export interface HealthBarProps {
  store: WorkbenchStore;
}

export function HealthBar(props: HealthBarProps) {
  const s = props.store;
  const t = s.telemetry;

  const hasError = () => t.solverState() === 'failed' || !t.isFinite();
  const hasWarn = () =>
    !hasError() && (t.solverState() === 'degraded' || t.isBottomed() || t.isLifted() || t.isLocked());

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

  return (
    <footer id="healthBar" class={barClass()} role="status" aria-label="模型健康与运行时状态栏">
      <div class="health-group">
        <span id="healthDot" class={dotClass()} aria-hidden="true" />
        <span id="healthSolverText">{solverLabel()}</span>
      </div>

      <div class="health-flags" aria-label="物理临界状态指示">
        <span class={t.isBottomed() ? 'health-flag is-alert' : 'health-flag'} data-health-flag="bottom">
          BOTTOM
        </span>
        <span class={t.isLifted() ? 'health-flag is-warn' : 'health-flag'} data-health-flag="lift">
          LIFT
        </span>
        <span class={t.isLocked() ? 'health-flag is-alert' : 'health-flag'} data-health-flag="lock">
          LOCK
        </span>
        <span class="health-flag" data-health-flag="branch">
          {t.contactBranch()}
        </span>
      </div>

      <span class="health-spacer" />

      <div class="health-meta">
        <span class="health-chip" id="healthBackend">
          {backendLabel()}
        </span>
        <span class="health-chip health-chip-hide-sm" id="healthTransport">
          {transportLabel()}
        </span>
        <span id="healthFps">{Math.round(t.fps())} FPS</span>
        <span class="health-chip-hide-sm">500 Hz</span>
      </div>
    </footer>
  );
}

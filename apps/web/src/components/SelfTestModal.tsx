import { For, Show, createEffect, onCleanup } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench';

export interface SelfTestModalProps {
  store: WorkbenchStore;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function SelfTestModal(props: SelfTestModalProps) {
  const s = props.store;
  let cardRef: HTMLDivElement | undefined;
  let closeBtnRef: HTMLButtonElement | undefined;
  let previousFocus: HTMLElement | null = null;
  let wasOpen = false;

  const restorePreviousFocus = () => {
    const target = previousFocus;
    previousFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
      queueMicrotask(() => target.focus());
    }
  };

  createEffect(() => {
    const open = s.selfTestOpen();
    if (open && !wasOpen) {
      wasOpen = true;
      previousFocus = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      queueMicrotask(() => closeBtnRef?.focus());
    } else if (!open && wasOpen) {
      wasOpen = false;
      restorePreviousFocus();
    }
  });

  onCleanup(() => {
    if (wasOpen) {
      wasOpen = false;
      restorePreviousFocus();
    }
  });

  const handleModalKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Tab' || !cardRef) return;
    const focusables = Array.from(cardRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (!active || active === first || !cardRef.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !cardRef.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };

  const staticItems = () => s.selfTestReport()?.tests.filter((item) => item.group === 'static') ?? [];
  const dynamicItems = () => s.selfTestReport()?.tests.filter((item) => item.group === 'dynamic') ?? [];

  return (
    <Show when={s.selfTestOpen()}>
      <div
        id="selfTestModal"
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="selfTestModalTitle"
        onKeyDown={handleModalKeyDown}
      >
        <div
          class="modal-backdrop"
          data-close-modal
          onClick={() => s.closeSelfTestModal()}
        />
        <div ref={cardRef} class="modal-card">
          <div class="modal-head">
            <div>
              <div class="modal-kicker">PHYSICS SELF-TEST SUITE · 14 STATIC + 16 DYNAMIC</div>
              <h2 id="selfTestModalTitle">FS-01 动力学模型 30 项自检</h2>
            </div>
            <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
              <button
                type="button"
                class="btn btn-ghost"
                id="btnRerunSelfTests"
                disabled={s.selfTestLoading()}
                onClick={() => void s.runSelfTests()}
              >
                {s.selfTestLoading() ? '运行中…' : '重新运行'}
              </button>
              <button
                ref={closeBtnRef}
                type="button"
                class="icon-btn"
                id="btnCloseSelfTestModal"
                aria-label="关闭自检弹窗"
                onClick={() => s.closeSelfTestModal()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
          </div>

          <div class="modal-summary-bar" id="selfTestSummary">
            <Show
              when={!s.selfTestLoading()}
              fallback={<span>正在 PhysicsWorker 后台执行 30 项静态与动态物理校验…</span>}
            >
              <Show
                when={s.selfTestReport()}
                fallback={
                  <span style={{ color: 'var(--danger)' }}>
                    {s.selfTestError() ?? '尚未获取自检报告'}
                  </span>
                }
              >
                {(report) => (
                  <>
                    <span
                      class={
                        report().allPass
                          ? 'modal-summary-badge is-pass'
                          : 'modal-summary-badge is-fail'
                      }
                    >
                      {report().passed} / {report().total} {report().allPass ? 'ALL PASS' : 'FAILED'}
                    </span>
                    <span>
                      静态 {report().staticCount} · 动态 {report().dynamicCount} · 耗时{' '}
                      {report().durationMs.toFixed(1)} ms
                    </span>
                    <span style={{ color: 'var(--faint)' }}>
                      rev {report().revisions.geometryRevision}/{report().revisions.setupRevision} ·{' '}
                      {report().physicsConfigHash.slice(0, 8)}
                    </span>
                  </>
                )}
              </Show>
            </Show>
          </div>

          <div class="modal-body">
            <Show when={s.selfTestError()}>
              {(err) => (
                <p style={{ color: 'var(--danger)', margin: '0 0 12px' }}>错误：{err()}</p>
              )}
            </Show>

            <Show when={s.selfTestReport()}>
              <div class="selftest-columns">
                <section aria-label="14 项静力自检">
                  <h3 class="selftest-group-title">
                    静力与机构自检
                    <span>
                      {staticItems().filter((i) => i.ok).length} / {staticItems().length}
                    </span>
                  </h3>
                  <ul class="selftest-list" id="selfTestStaticList">
                    <For each={staticItems()}>
                      {(item) => (
                        <li class={item.ok ? 'selftest-item' : 'selftest-item is-fail'}>
                          <span class={item.ok ? 'st-badge is-pass' : 'st-badge is-fail'}>
                            {item.ok ? 'PASS' : 'FAIL'}
                          </span>
                          <span class="st-name">{item.name}</span>
                          <span class="st-id">{item.id}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>

                <section aria-label="16 项动态自检">
                  <h3 class="selftest-group-title">
                    动态积分与轮胎/气动自检
                    <span>
                      {dynamicItems().filter((i) => i.ok).length} / {dynamicItems().length}
                    </span>
                  </h3>
                  <ul class="selftest-list" id="selfTestDynamicList">
                    <For each={dynamicItems()}>
                      {(item) => (
                        <li class={item.ok ? 'selftest-item' : 'selftest-item is-fail'}>
                          <span class={item.ok ? 'st-badge is-pass' : 'st-badge is-fail'}>
                            {item.ok ? 'PASS' : 'FAIL'}
                          </span>
                          <span class="st-name">{item.name}</span>
                          <span class="st-id">{item.id}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              </div>
            </Show>
          </div>

          <div class="modal-foot">
            <span>Formula Simulator FS-01 · Rust/WASM 500 Hz 物理内核后台验证</span>
            <span>按 Esc 或点击遮罩关闭</span>
          </div>
        </div>
      </div>
    </Show>
  );
}

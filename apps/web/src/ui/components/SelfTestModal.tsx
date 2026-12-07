import { For, Show } from 'solid-js';
import { useWorkstation } from '../../domain/workstation';
import { useFocusTrap } from '../hooks/useFocusTrap';

/**
 * 30-item Physics Kernel Self-Test Dialog styled in Option A matte charcoal.
 */
export function SelfTestModal() {
  const store = useWorkstation();
  let cardRef: HTMLDivElement | undefined;
  let closeBtnRef: HTMLButtonElement | undefined;

  const { handleKeyDown: handleModalKeyDown } = useFocusTrap({
    isOpen: () => store.selfTestOpen(),
    getContainer: () => cardRef,
    getInitialFocus: () => closeBtnRef,
  });

  const staticItems = () => store.selfTestReport()?.tests.filter((item) => item.group === 'static') ?? [];
  const dynamicItems = () => store.selfTestReport()?.tests.filter((item) => item.group === 'dynamic') ?? [];

  return (
    <Show when={store.selfTestOpen()}>
      <div
        id="selfTestModal"
        class="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby="selfTestModalTitle"
        onClick={(e) => {
          if (e.target === e.currentTarget) store.setSelfTestOpen(false);
        }}
        onKeyDown={handleModalKeyDown}
      >
        <div ref={cardRef} class="selftest-modal-card">
          <div class="modal-head">
            <div id="selfTestModalTitle" class="modal-title">
              <span>FS-01 动力学模型 30 项物理自检</span>
            </div>
            <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
              <button
                type="button"
                class="act-btn"
                id="btnRerunSelfTests"
                disabled={store.selfTestLoading()}
                onClick={() => void store.runSelfTests()}
              >
                {store.selfTestLoading() ? '运行中…' : '重新运行'}
              </button>
              <button
                ref={closeBtnRef}
                type="button"
                class="pop-close"
                id="btnCloseSelfTestModal"
                aria-label="关闭自检弹窗"
                onClick={() => store.setSelfTestOpen(false)}
              >
                ✕
              </button>
            </div>
          </div>

          <div class="selftest-summary-bar" id="selfTestSummary">
            <Show
              when={!store.selfTestLoading()}
              fallback={<span>正在 PhysicsWorker 后台执行 30 项静态与动态物理校验…</span>}
            >
              <Show
                when={store.selfTestReport()}
                fallback={
                  <span style={{ color: 'var(--crimson)' }}>
                    {store.selfTestError() ?? '尚未获取自检报告'}
                  </span>
                }
              >
                {(report) => (
                  <>
                    <span
                      class={
                        report().allPass
                          ? 'selftest-badge is-pass'
                          : 'selftest-badge is-fail'
                      }
                    >
                      {report().passed} / {report().total} {report().allPass ? '全部通过' : '未通过'}
                    </span>
                    <span>
                      静态 {report().staticCount} · 动态 {report().dynamicCount} · 耗时{' '}
                      {report().durationMs.toFixed(1)} ms
                    </span>
                    <span style={{ color: 'var(--text-muted)' }}>
                      修订 {report().revisions.geometryRevision}/{report().revisions.setupRevision} ·{' '}
                      {report().physicsConfigHash.slice(0, 8)}
                    </span>
                  </>
                )}
              </Show>
            </Show>
          </div>

          <div class="modal-body">
            <Show when={store.selfTestError()}>
              {(err) => (
                <p style={{ color: 'var(--crimson)', 'font-size': '11px' }}>错误：{err()}</p>
              )}
            </Show>

            <Show when={store.selfTestReport()}>
              <div class="selftest-columns">
                <section aria-label="14 项静力自检">
                  <h3 class="selftest-group-title">
                    <span>静力与机构自检</span>
                    <span class="mono">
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
                          <span>{item.name}</span>
                          <span class="st-id">{item.id}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>

                <section aria-label="16 项动态自检">
                  <h3 class="selftest-group-title">
                    <span>动态积分与轮胎/气动自检</span>
                    <span class="mono">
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
                          <span>{item.name}</span>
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
            <span class="modal-hint">FS-01 v0.10.0 · Rust/WASM 500 Hz 物理内核后台验证</span>
            <span class="modal-hint">按 Esc 或点击遮罩关闭</span>
          </div>
        </div>
      </div>
    </Show>
  );
}

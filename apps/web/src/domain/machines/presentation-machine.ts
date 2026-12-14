export type PresentationLifecycleState =
  | 'booting'
  | 'preparing'
  | 'presenting'
  | 'dormant'
  | 'failed'
  | 'disposed';

export type PresentationPrepareCause =
  | 'boot'
  | 'activate'
  | 'rebuild'
  | 'recover'
  | 'retry';

export type DormantContextHealth =
  | 'uninitialized'
  | 'healthy'
  | 'context-lost'
  | 'recovery-failed';

export interface PresentationReceipt {
  readonly targetId: string;
  readonly epoch: number;
  readonly frameToken: string;
}

export interface PresentationSnapshot {
  readonly state: PresentationLifecycleState;
  readonly activeTargetId: string | null;
  readonly epoch: number;
  readonly cause: PresentationPrepareCause | null;
  readonly unveiling: boolean;
  readonly dormantHealth: DormantContextHealth;
  readonly lastReceipt: PresentationReceipt | null;
  readonly failureReason: string | null;
}

export type PresentationMachineListener = (snapshot: PresentationSnapshot) => void;

export interface PresentationMachine {
  getSnapshot(): PresentationSnapshot;
  subscribe(listener: PresentationMachineListener): () => void;
  markShellMounted(options: { readonly activeTargetId: string | null }): PresentationSnapshot;
  activateTarget(targetId: string, cause?: 'boot' | 'activate' | 'recover'): PresentationSnapshot;
  beginPreparing(cause: 'rebuild' | 'recover'): PresentationSnapshot;
  beginUnveil(candidate: PresentationReceipt): PresentationSnapshot;
  cancelUnveil(epoch: number): PresentationSnapshot;
  commitReceipt(receipt: PresentationReceipt): PresentationSnapshot;
  notifyContextLost(): PresentationSnapshot;
  fail(options: {
    readonly epoch?: number;
    readonly reason: string;
    readonly targetId?: string;
  }): PresentationSnapshot;
  retry(targetId?: string): PresentationSnapshot;
  deactivateTarget(options?: { readonly engineInitialized?: boolean }): PresentationSnapshot;
  dispose(): PresentationSnapshot;
}

const DEFAULT_FAILURE_REASON = 'Presentation failed';

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function receiptsEqual(a: PresentationReceipt | null, b: PresentationReceipt | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.targetId === b.targetId && a.epoch === b.epoch && a.frameToken === b.frameToken;
}

function snapshotsEqual(a: PresentationSnapshot, b: PresentationSnapshot): boolean {
  return (
    a.state === b.state
    && a.activeTargetId === b.activeTargetId
    && a.epoch === b.epoch
    && a.cause === b.cause
    && a.unveiling === b.unveiling
    && a.dormantHealth === b.dormantHealth
    && a.failureReason === b.failureReason
    && receiptsEqual(a.lastReceipt, b.lastReceipt)
  );
}

function freezeReceipt(receipt: PresentationReceipt): PresentationReceipt {
  return Object.freeze({
    targetId: receipt.targetId,
    epoch: receipt.epoch,
    frameToken: receipt.frameToken,
  });
}

function freezeSnapshot(snapshot: PresentationSnapshot): PresentationSnapshot {
  return Object.freeze(snapshot);
}

export function createPresentationMachine(): PresentationMachine {
  let snapshot: PresentationSnapshot = freezeSnapshot({
    state: 'booting',
    activeTargetId: null,
    epoch: 0,
    cause: null,
    unveiling: false,
    dormantHealth: 'uninitialized',
    lastReceipt: null,
    failureReason: null,
  });

  const listeners = new Set<PresentationMachineListener>();

  const commit = (next: PresentationSnapshot): PresentationSnapshot => {
    if (snapshotsEqual(snapshot, next)) {
      return snapshot;
    }
    const frozen = freezeSnapshot(next);
    snapshot = frozen;
    const activeListeners = [...listeners];
    for (const listener of activeListeners) {
      if (listeners.has(listener)) {
        listener(frozen);
      }
    }
    return frozen;
  };

  return {
    getSnapshot(): PresentationSnapshot {
      return snapshot;
    },

    subscribe(listener: PresentationMachineListener): () => void {
      if (snapshot.state === 'disposed') {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    markShellMounted(options: { readonly activeTargetId: string | null }): PresentationSnapshot {
      if (snapshot.state !== 'booting') {
        return snapshot;
      }
      if (options.activeTargetId !== null) {
        return snapshot;
      }
      return commit({
        state: 'dormant',
        activeTargetId: null,
        epoch: 0,
        cause: null,
        unveiling: false,
        dormantHealth: 'uninitialized',
        lastReceipt: null,
        failureReason: null,
      });
    },

    activateTarget(
      targetId: string,
      cause?: 'boot' | 'activate' | 'recover',
    ): PresentationSnapshot {
      if (snapshot.state === 'disposed' || snapshot.state === 'failed') {
        return snapshot;
      }
      const normalizedTargetId = normalizeNonEmpty(targetId);
      if (normalizedTargetId === null) {
        return snapshot;
      }

      if (snapshot.state === 'booting') {
        return commit({
          state: 'preparing',
          activeTargetId: normalizedTargetId,
          epoch: snapshot.epoch + 1,
          cause: 'boot',
          unveiling: false,
          dormantHealth: snapshot.dormantHealth,
          lastReceipt: snapshot.lastReceipt,
          failureReason: null,
        });
      }

      if (snapshot.state === 'dormant') {
        if (snapshot.dormantHealth === 'recovery-failed') {
          return commit({
            state: 'failed',
            activeTargetId: normalizedTargetId,
            epoch: snapshot.epoch,
            cause: null,
            unveiling: false,
            dormantHealth: 'recovery-failed',
            lastReceipt: snapshot.lastReceipt,
            failureReason: snapshot.failureReason ?? DEFAULT_FAILURE_REASON,
          });
        }
        const resolvedCause: PresentationPrepareCause =
          snapshot.dormantHealth === 'uninitialized'
            ? 'boot'
            : snapshot.dormantHealth === 'context-lost'
              ? 'recover'
              : (cause ?? 'activate');
        return commit({
          state: 'preparing',
          activeTargetId: normalizedTargetId,
          epoch: snapshot.epoch + 1,
          cause: resolvedCause,
          unveiling: false,
          dormantHealth: snapshot.dormantHealth,
          lastReceipt: snapshot.lastReceipt,
          failureReason: null,
        });
      }

      if (snapshot.activeTargetId === normalizedTargetId) {
        return snapshot;
      }

      return commit({
        state: 'preparing',
        activeTargetId: normalizedTargetId,
        epoch: snapshot.epoch + 1,
        cause: cause ?? 'activate',
        unveiling: false,
        dormantHealth: snapshot.dormantHealth,
        lastReceipt: snapshot.lastReceipt,
        failureReason: null,
      });
    },

    beginPreparing(cause: 'rebuild' | 'recover'): PresentationSnapshot {
      if (snapshot.state !== 'preparing' && snapshot.state !== 'presenting') {
        return snapshot;
      }
      return commit({
        state: 'preparing',
        activeTargetId: snapshot.activeTargetId,
        epoch: snapshot.epoch + 1,
        cause,
        unveiling: false,
        dormantHealth: cause === 'recover' ? 'context-lost' : snapshot.dormantHealth,
        lastReceipt: snapshot.lastReceipt,
        failureReason: null,
      });
    },

    beginUnveil(candidate: PresentationReceipt): PresentationSnapshot {
      if (snapshot.state !== 'preparing') {
        return snapshot;
      }
      if (
        candidate.epoch !== snapshot.epoch
        || candidate.targetId !== snapshot.activeTargetId
        || normalizeNonEmpty(candidate.frameToken) === null
      ) {
        return snapshot;
      }
      if (snapshot.unveiling) {
        return snapshot;
      }
      return commit({
        ...snapshot,
        unveiling: true,
      });
    },

    cancelUnveil(epoch: number): PresentationSnapshot {
      if (snapshot.state !== 'preparing' || epoch !== snapshot.epoch || !snapshot.unveiling) {
        return snapshot;
      }
      return commit({
        ...snapshot,
        unveiling: false,
      });
    },

    commitReceipt(receipt: PresentationReceipt): PresentationSnapshot {
      if (snapshot.state !== 'preparing') {
        return snapshot;
      }
      if (
        receipt.epoch !== snapshot.epoch
        || receipt.targetId !== snapshot.activeTargetId
        || normalizeNonEmpty(receipt.frameToken) === null
      ) {
        return snapshot;
      }
      return commit({
        state: 'presenting',
        activeTargetId: snapshot.activeTargetId,
        epoch: snapshot.epoch,
        cause: null,
        unveiling: false,
        dormantHealth: 'healthy',
        lastReceipt: freezeReceipt(receipt),
        failureReason: null,
      });
    },

    notifyContextLost(): PresentationSnapshot {
      if (snapshot.state !== 'dormant') {
        return snapshot;
      }
      if (
        snapshot.dormantHealth === 'context-lost'
        || snapshot.dormantHealth === 'recovery-failed'
      ) {
        return snapshot;
      }
      return commit({
        ...snapshot,
        dormantHealth: 'context-lost',
      });
    },

    fail(options: {
      readonly epoch?: number;
      readonly reason: string;
      readonly targetId?: string;
    }): PresentationSnapshot {
      if (snapshot.state === 'disposed' || snapshot.state === 'failed') {
        return snapshot;
      }
      if (options.epoch !== undefined && options.epoch !== snapshot.epoch) {
        return snapshot;
      }
      const reason = normalizeNonEmpty(options.reason) ?? DEFAULT_FAILURE_REASON;

      if (snapshot.state === 'dormant') {
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          cause: null,
          unveiling: false,
          dormantHealth: 'recovery-failed',
          lastReceipt: snapshot.lastReceipt,
          failureReason: reason,
        });
      }

      const preservedTargetId = normalizeNonEmpty(options.targetId) ?? snapshot.activeTargetId;
      return commit({
        state: 'failed',
        activeTargetId: preservedTargetId,
        epoch: snapshot.epoch,
        cause: null,
        unveiling: false,
        dormantHealth: snapshot.dormantHealth,
        lastReceipt: snapshot.lastReceipt,
        failureReason: reason,
      });
    },

    retry(targetId?: string): PresentationSnapshot {
      if (snapshot.state !== 'failed') {
        return snapshot;
      }
      const nextTargetId = normalizeNonEmpty(targetId) ?? snapshot.activeTargetId;
      if (nextTargetId === null) {
        return snapshot;
      }
      return commit({
        state: 'preparing',
        activeTargetId: nextTargetId,
        epoch: snapshot.epoch + 1,
        cause: 'retry',
        unveiling: false,
        dormantHealth: snapshot.dormantHealth,
        lastReceipt: snapshot.lastReceipt,
        failureReason: null,
      });
    },

    deactivateTarget(options?: { readonly engineInitialized?: boolean }): PresentationSnapshot {
      if (snapshot.state === 'disposed') {
        return snapshot;
      }
      if (snapshot.state === 'dormant') {
        if (options?.engineInitialized === false && snapshot.dormantHealth !== 'uninitialized') {
          return commit({
            state: 'dormant',
            activeTargetId: null,
            epoch: snapshot.epoch,
            cause: null,
            unveiling: false,
            dormantHealth: 'uninitialized',
            lastReceipt: snapshot.lastReceipt,
            failureReason: null,
          });
        }
        return snapshot;
      }

      let nextHealth: DormantContextHealth;
      if (snapshot.state === 'presenting') {
        const engineInitialized = options?.engineInitialized ?? true;
        nextHealth = engineInitialized ? 'healthy' : 'uninitialized';
      } else if (snapshot.state === 'failed') {
        nextHealth = options?.engineInitialized === true ? 'context-lost' : 'uninitialized';
      } else if (snapshot.state === 'preparing') {
        if (options?.engineInitialized !== true) {
          nextHealth = 'uninitialized';
        } else if (snapshot.cause === 'recover') {
          nextHealth = 'context-lost';
        } else {
          nextHealth = 'healthy';
        }
      } else {
        nextHealth = options?.engineInitialized === true ? 'healthy' : 'uninitialized';
      }

      return commit({
        state: 'dormant',
        activeTargetId: null,
        epoch: snapshot.epoch,
        cause: null,
        unveiling: false,
        dormantHealth: nextHealth,
        lastReceipt: snapshot.lastReceipt,
        failureReason: null,
      });
    },

    dispose(): PresentationSnapshot {
      if (snapshot.state === 'disposed') {
        return snapshot;
      }
      const frozen = freezeSnapshot({
        state: 'disposed',
        activeTargetId: null,
        epoch: snapshot.epoch,
        cause: null,
        unveiling: false,
        dormantHealth: snapshot.dormantHealth,
        lastReceipt: snapshot.lastReceipt,
        failureReason: snapshot.failureReason,
      });
      snapshot = frozen;
      const activeListeners = [...listeners];
      listeners.clear();
      for (const listener of activeListeners) {
        listener(frozen);
      }
      return frozen;
    },
  };
}

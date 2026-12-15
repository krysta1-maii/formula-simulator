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
  | 'needs-rebuild'
  | 'context-lost'
  | 'recovery-failed';

export interface PresentationReceipt {
  readonly targetId: string;
  readonly epoch: number;
  readonly frameToken: string;
}

export interface BootingPresentationSnapshot {
  readonly state: 'booting';
  readonly activeTargetId: null;
  readonly epoch: 0;
  readonly lastReceipt: null;
}

export interface PreparingSettlingPresentationSnapshot {
  readonly state: 'preparing';
  readonly activeTargetId: string;
  readonly epoch: number;
  readonly cause: PresentationPrepareCause;
  readonly unveiling: false;
  readonly pendingUnveilReceipt: null;
  readonly lastReceipt: PresentationReceipt | null;
}

export interface PreparingUnveilingPresentationSnapshot {
  readonly state: 'preparing';
  readonly activeTargetId: string;
  readonly epoch: number;
  readonly cause: PresentationPrepareCause;
  readonly unveiling: true;
  readonly pendingUnveilReceipt: PresentationReceipt;
  readonly lastReceipt: PresentationReceipt | null;
}

export type PreparingPresentationSnapshot =
  | PreparingSettlingPresentationSnapshot
  | PreparingUnveilingPresentationSnapshot;

export interface PresentingPresentationSnapshot {
  readonly state: 'presenting';
  readonly activeTargetId: string;
  readonly epoch: number;
  readonly lastReceipt: PresentationReceipt;
}

export interface DormantHealthyPresentationSnapshot {
  readonly state: 'dormant';
  readonly activeTargetId: null;
  readonly epoch: number;
  readonly dormantHealth: 'healthy';
  readonly lastReceipt: PresentationReceipt;
}

export interface DormantRecoverablePresentationSnapshot {
  readonly state: 'dormant';
  readonly activeTargetId: null;
  readonly epoch: number;
  readonly dormantHealth: 'uninitialized' | 'needs-rebuild' | 'context-lost';
  readonly lastReceipt: PresentationReceipt | null;
}

export interface DormantRecoveryFailedPresentationSnapshot {
  readonly state: 'dormant';
  readonly activeTargetId: null;
  readonly epoch: number;
  readonly dormantHealth: 'recovery-failed';
  readonly lastReceipt: PresentationReceipt | null;
  readonly failureReason: string;
}

export type DormantPresentationSnapshot =
  | DormantHealthyPresentationSnapshot
  | DormantRecoverablePresentationSnapshot
  | DormantRecoveryFailedPresentationSnapshot;

export interface FailedPresentationSnapshot {
  readonly state: 'failed';
  readonly activeTargetId: string | null;
  readonly epoch: number;
  readonly lastReceipt: PresentationReceipt | null;
  readonly failureReason: string;
}

export interface DisposedPresentationSnapshot {
  readonly state: 'disposed';
  readonly activeTargetId: null;
  readonly epoch: number;
  readonly lastReceipt: PresentationReceipt | null;
  readonly failureReason: string | null;
}

export type PresentationSnapshot =
  | BootingPresentationSnapshot
  | PreparingPresentationSnapshot
  | PresentingPresentationSnapshot
  | DormantPresentationSnapshot
  | FailedPresentationSnapshot
  | DisposedPresentationSnapshot;

export type PresentationMachineListener = (snapshot: PresentationSnapshot) => void;

export interface PresentationMachine {
  getSnapshot(): PresentationSnapshot;
  subscribe(listener: PresentationMachineListener): () => void;
  markShellMounted(options: { readonly activeTargetId: string | null }): PresentationSnapshot;
  activateTarget(
    targetId: string,
    cause?: 'boot' | 'activate' | 'rebuild' | 'recover',
  ): PresentationSnapshot;
  beginPreparing(cause: 'rebuild' | 'recover'): PresentationSnapshot;
  beginUnveil(candidate: PresentationReceipt): PresentationSnapshot;
  cancelUnveil(epoch: number): PresentationSnapshot;
  commitReceipt(receipt: PresentationReceipt): PresentationSnapshot;
  notifyContextLost(): PresentationSnapshot;
  markDormantNeedsRebuild(): PresentationSnapshot;
  fail(options: {
    readonly epoch?: number;
    readonly reason: string;
    readonly targetId?: string;
  }): PresentationSnapshot;
  retry(targetId?: string): PresentationSnapshot;
  deactivateTarget(options?: {
    readonly engineInitialized?: boolean;
    readonly hotFrameClean?: boolean;
  }): PresentationSnapshot;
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
  if (
    a.state !== b.state
    || a.activeTargetId !== b.activeTargetId
    || a.epoch !== b.epoch
    || !receiptsEqual(a.lastReceipt, b.lastReceipt)
  ) {
    return false;
  }
  if (a.state === 'preparing' && b.state === 'preparing') {
    return (
      a.cause === b.cause
      && a.unveiling === b.unveiling
      && receiptsEqual(a.pendingUnveilReceipt, b.pendingUnveilReceipt)
    );
  }
  if (a.state === 'dormant' && b.state === 'dormant') {
    if (a.dormantHealth !== b.dormantHealth) {
      return false;
    }
    if (a.dormantHealth === 'recovery-failed' && b.dormantHealth === 'recovery-failed') {
      return a.failureReason === b.failureReason;
    }
    return true;
  }
  if (a.state === 'failed' && b.state === 'failed') {
    return a.failureReason === b.failureReason;
  }
  if (a.state === 'disposed' && b.state === 'disposed') {
    return a.failureReason === b.failureReason;
  }
  return true;
}

function freezeReceipt(receipt: PresentationReceipt): PresentationReceipt {
  return Object.freeze({
    targetId: receipt.targetId,
    epoch: receipt.epoch,
    frameToken: receipt.frameToken,
  });
}

function freezeSnapshot<T extends PresentationSnapshot>(snapshot: T): T {
  return Object.freeze(snapshot);
}

export function createPresentationMachine(): PresentationMachine {
  let snapshot: PresentationSnapshot = freezeSnapshot<BootingPresentationSnapshot>({
    state: 'booting',
    activeTargetId: null,
    epoch: 0,
    lastReceipt: null,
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
        dormantHealth: 'uninitialized',
        lastReceipt: null,
      });
    },

    activateTarget(
      targetId: string,
      cause?: 'boot' | 'activate' | 'rebuild' | 'recover',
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
          pendingUnveilReceipt: null,
          lastReceipt: null,
        });
      }

      if (snapshot.state === 'dormant') {
        if (snapshot.dormantHealth === 'recovery-failed') {
          return commit({
            state: 'failed',
            activeTargetId: normalizedTargetId,
            epoch: snapshot.epoch,
            lastReceipt: snapshot.lastReceipt,
            failureReason: snapshot.failureReason,
          });
        }
        const resolvedCause: PresentationPrepareCause =
          snapshot.dormantHealth === 'uninitialized'
            ? 'boot'
            : snapshot.dormantHealth === 'needs-rebuild'
              ? 'rebuild'
              : snapshot.dormantHealth === 'context-lost'
                ? 'recover'
                : (cause ?? 'activate');
        return commit({
          state: 'preparing',
          activeTargetId: normalizedTargetId,
          epoch: snapshot.epoch + 1,
          cause: resolvedCause,
          unveiling: false,
          pendingUnveilReceipt: null,
          lastReceipt: snapshot.lastReceipt,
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
        pendingUnveilReceipt: null,
        lastReceipt: snapshot.lastReceipt,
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
        pendingUnveilReceipt: null,
        lastReceipt: snapshot.lastReceipt,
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
        state: 'preparing',
        activeTargetId: snapshot.activeTargetId,
        epoch: snapshot.epoch,
        cause: snapshot.cause,
        unveiling: true,
        pendingUnveilReceipt: freezeReceipt(candidate),
        lastReceipt: snapshot.lastReceipt,
      });
    },

    cancelUnveil(epoch: number): PresentationSnapshot {
      if (snapshot.state !== 'preparing' || !snapshot.unveiling || epoch !== snapshot.epoch) {
        return snapshot;
      }
      return commit({
        state: 'preparing',
        activeTargetId: snapshot.activeTargetId,
        epoch: snapshot.epoch,
        cause: snapshot.cause,
        unveiling: false,
        pendingUnveilReceipt: null,
        lastReceipt: snapshot.lastReceipt,
      });
    },

    commitReceipt(receipt: PresentationReceipt): PresentationSnapshot {
      if (snapshot.state !== 'preparing' || !snapshot.unveiling) {
        return snapshot;
      }
      if (
        receipt.epoch !== snapshot.epoch
        || receipt.targetId !== snapshot.activeTargetId
        || normalizeNonEmpty(receipt.frameToken) === null
        || !receiptsEqual(snapshot.pendingUnveilReceipt, receipt)
      ) {
        return snapshot;
      }
      return commit({
        state: 'presenting',
        activeTargetId: snapshot.activeTargetId,
        epoch: snapshot.epoch,
        lastReceipt: snapshot.pendingUnveilReceipt,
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
        state: 'dormant',
        activeTargetId: null,
        epoch: snapshot.epoch,
        dormantHealth: 'context-lost',
        lastReceipt: snapshot.lastReceipt,
      });
    },

    markDormantNeedsRebuild(): PresentationSnapshot {
      if (snapshot.state !== 'dormant' || snapshot.dormantHealth !== 'healthy') {
        return snapshot;
      }
      return commit({
        state: 'dormant',
        activeTargetId: null,
        epoch: snapshot.epoch,
        dormantHealth: 'needs-rebuild',
        lastReceipt: snapshot.lastReceipt,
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
        pendingUnveilReceipt: null,
        lastReceipt: snapshot.lastReceipt,
      });
    },

    deactivateTarget(options?: {
      readonly engineInitialized?: boolean;
      readonly hotFrameClean?: boolean;
    }): PresentationSnapshot {
      if (snapshot.state === 'disposed') {
        return snapshot;
      }
      if (snapshot.state === 'dormant') {
        if (options?.engineInitialized === false && snapshot.dormantHealth !== 'uninitialized') {
          return commit({
            state: 'dormant',
            activeTargetId: null,
            epoch: snapshot.epoch,
            dormantHealth: 'uninitialized',
            lastReceipt: snapshot.lastReceipt,
          });
        }
        if (options?.hotFrameClean === false && snapshot.dormantHealth === 'healthy') {
          return commit({
            state: 'dormant',
            activeTargetId: null,
            epoch: snapshot.epoch,
            dormantHealth: 'needs-rebuild',
            lastReceipt: snapshot.lastReceipt,
          });
        }
        return snapshot;
      }

      if (snapshot.state === 'booting') {
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'uninitialized',
          lastReceipt: null,
        });
      }

      if (snapshot.state === 'presenting') {
        const engineInitialized = options?.engineInitialized ?? true;
        if (engineInitialized) {
          if (options?.hotFrameClean === false) {
            return commit({
              state: 'dormant',
              activeTargetId: null,
              epoch: snapshot.epoch,
              dormantHealth: 'needs-rebuild',
              lastReceipt: snapshot.lastReceipt,
            });
          }
          return commit({
            state: 'dormant',
            activeTargetId: null,
            epoch: snapshot.epoch,
            dormantHealth: 'healthy',
            lastReceipt: snapshot.lastReceipt,
          });
        }
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'uninitialized',
          lastReceipt: snapshot.lastReceipt,
        });
      }

      if (snapshot.state === 'failed') {
        if (options?.engineInitialized === false) {
          return commit({
            state: 'dormant',
            activeTargetId: null,
            epoch: snapshot.epoch,
            dormantHealth: 'uninitialized',
            lastReceipt: snapshot.lastReceipt,
          });
        }
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'recovery-failed',
          lastReceipt: snapshot.lastReceipt,
          failureReason: snapshot.failureReason,
        });
      }

      if (options?.engineInitialized !== true) {
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'uninitialized',
          lastReceipt: snapshot.lastReceipt,
        });
      }

      if (snapshot.cause === 'recover') {
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'context-lost',
          lastReceipt: snapshot.lastReceipt,
        });
      }

      if (
        snapshot.cause === 'activate'
        && snapshot.lastReceipt !== null
        && snapshot.lastReceipt.targetId === snapshot.activeTargetId
      ) {
        if (options?.hotFrameClean === false) {
          return commit({
            state: 'dormant',
            activeTargetId: null,
            epoch: snapshot.epoch,
            dormantHealth: 'needs-rebuild',
            lastReceipt: snapshot.lastReceipt,
          });
        }
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'healthy',
          lastReceipt: snapshot.lastReceipt,
        });
      }

      if (snapshot.cause === 'rebuild' || snapshot.cause === 'retry') {
        return commit({
          state: 'dormant',
          activeTargetId: null,
          epoch: snapshot.epoch,
          dormantHealth: 'needs-rebuild',
          lastReceipt: snapshot.lastReceipt,
        });
      }

      return commit({
        state: 'dormant',
        activeTargetId: null,
        epoch: snapshot.epoch,
        dormantHealth: 'uninitialized',
        lastReceipt: snapshot.lastReceipt,
      });
    },

    dispose(): PresentationSnapshot {
      if (snapshot.state === 'disposed') {
        return snapshot;
      }
      const failureReason =
        snapshot.state === 'failed'
          ? snapshot.failureReason
          : snapshot.state === 'dormant' && snapshot.dormantHealth === 'recovery-failed'
            ? snapshot.failureReason
            : null;
      const frozen = freezeSnapshot<DisposedPresentationSnapshot>({
        state: 'disposed',
        activeTargetId: null,
        epoch: snapshot.epoch,
        lastReceipt: snapshot.lastReceipt,
        failureReason,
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

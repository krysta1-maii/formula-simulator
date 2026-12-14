import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  createPresentationMachine,
  type DormantContextHealth,
  type PresentationLifecycleState,
  type PresentationMachine,
  type PresentationPrepareCause,
  type PresentationReceipt,
  type PresentationSnapshot,
} from '../src/domain/machines';
import type { ViewportController } from '../src/domain/workstation/types';

const HERE = dirname(fileURLToPath(import.meta.url));
const MACHINE_SOURCE_PATH = resolve(HERE, '../src/domain/machines/presentation-machine.ts');

function reachPresenting(
  machine: PresentationMachine,
  targetId = 'rig-viewport',
  frameToken = 'epoch-1:ep-1:rev-0',
): PresentationSnapshot {
  const prep = machine.activateTarget(targetId, 'boot');
  const receipt: PresentationReceipt = {
    targetId,
    epoch: prep.epoch,
    frameToken,
  };
  machine.beginUnveil(receipt);
  return machine.commitReceipt(receipt);
}

describe('presentation-machine pure domain state machine', () => {
  it('starts in booting with zero epoch, uninitialized dormantHealth, and frozen immutable snapshots', () => {
    const machine = createPresentationMachine();
    const initial = machine.getSnapshot();

    expect(initial).toEqual({
      state: 'booting',
      activeTargetId: null,
      epoch: 0,
      cause: null,
      unveiling: false,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
      failureReason: null,
    });
    expect(Object.isFrozen(initial)).toBe(true);

    const mutableReceipt: { targetId: string; epoch: number; frameToken: string } = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'tok-1',
    };
    machine.activateTarget('rig-viewport', 'boot');
    const presented = machine.commitReceipt(mutableReceipt);
    mutableReceipt.frameToken = 'mutated';

    expect(Object.isFrozen(presented)).toBe(true);
    expect(Object.isFrozen(presented.lastReceipt)).toBe(true);
    expect(presented.lastReceipt).toEqual({
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'tok-1',
    });
  });

  it('enforces pure domain isolation: zero DOM, WebGPU/WebGL, timer, or cross-machine imports', () => {
    const source = readFileSync(MACHINE_SOURCE_PATH, 'utf8');

    expect(source).not.toMatch(/\bimport\b/);
    expect(source).not.toMatch(/\bsetTimeout\b/);
    expect(source).not.toMatch(/\bsetInterval\b/);
    expect(source).not.toMatch(/\brequestAnimationFrame\b/);
    expect(source).not.toMatch(/\bwindow\b|\bdocument\b|\bHTMLElement\b|\bHTMLCanvasElement\b/);
    expect(source).not.toMatch(/\bGPUDevice\b|\bWebGL2RenderingContext\b|@fs01\/renderer/);
    expect(source).not.toMatch(/physics-machine|playback-machine|camera-machine|scene-overlays/);
  });

  it('exposes optional read-only presentation contract extensions on ViewportController', () => {
    type ExpectedPresentationFields = Pick<
      ViewportController,
      | 'presentationState'
      | 'presentationCause'
      | 'presentationUnveiling'
      | 'presenting'
      | 'retryPresentation'
    >;

    const stateValue: PresentationLifecycleState = 'preparing';
    const causeValue: PresentationPrepareCause | null = 'boot';
    const retrySpy = vi.fn();
    const partial: ExpectedPresentationFields = {
      presentationState: () => stateValue,
      presentationCause: () => causeValue,
      presentationUnveiling: () => false,
      presenting: () => false,
      retryPresentation: retrySpy,
    };

    expect(partial.presentationState?.()).toBe('preparing');
    expect(partial.presentationCause?.()).toBe('boot');
    expect(partial.presentationUnveiling?.()).toBe(false);
    expect(partial.presenting?.()).toBe(false);
    partial.retryPresentation?.();
    expect(retrySpy).toHaveBeenCalledTimes(1);
  });

  it('supports direct booting -> preparing(epoch=1, cause=boot) and keeps markShellMounted idempotent once left booting', () => {
    const machine = createPresentationMachine();
    const listener = vi.fn();
    machine.subscribe(listener);

    const prep = machine.activateTarget('rig-viewport', 'boot');
    expect(prep).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      cause: 'boot',
      unveiling: false,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
      failureReason: null,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    const afterShellRig = machine.markShellMounted({ activeTargetId: 'rig-viewport' });
    const afterShellNull = machine.markShellMounted({ activeTargetId: null });
    expect(afterShellRig).toBe(prep);
    expect(afterShellNull).toBe(prep);
    expect(listener).toHaveBeenCalledTimes(1);

    const presented = machine.commitReceipt({
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    });
    expect(machine.markShellMounted({ activeTargetId: null })).toBe(presented);
    expect(machine.markShellMounted({ activeTargetId: 'rig-viewport' })).toBe(presented);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('upgrades omitted or activate cause from booting to boot and ignores blank targetId', () => {
    const m1 = createPresentationMachine();
    const initial = m1.getSnapshot();
    expect(m1.activateTarget('   ')).toBe(initial);
    expect(m1.activateTarget('')).toBe(initial);

    const prep1 = m1.activateTarget('rig-viewport');
    expect(prep1.state).toBe('preparing');
    expect(prep1.epoch).toBe(1);
    expect(prep1.cause).toBe('boot');

    const m2 = createPresentationMachine();
    const prep2 = m2.activateTarget('rig-viewport', 'activate');
    expect(prep2.state).toBe('preparing');
    expect(prep2.epoch).toBe(1);
    expect(prep2.cause).toBe('boot');
  });

  it('handles markShellMounted in booting: null -> dormant(epoch=0, uninitialized), non-null stays booting', () => {
    const sweepMachine = createPresentationMachine();
    const sweepListener = vi.fn();
    sweepMachine.subscribe(sweepListener);

    const dormant = sweepMachine.markShellMounted({ activeTargetId: null });
    expect(dormant).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 0,
      cause: null,
      unveiling: false,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
      failureReason: null,
    });
    expect(sweepListener).toHaveBeenCalledTimes(1);
    expect(sweepMachine.markShellMounted({ activeTargetId: null })).toBe(dormant);
    expect(sweepMachine.markShellMounted({ activeTargetId: 'rig-viewport' })).toBe(dormant);
    expect(sweepListener).toHaveBeenCalledTimes(1);

    const headlessRigMachine = createPresentationMachine();
    const headlessListener = vi.fn();
    headlessRigMachine.subscribe(headlessListener);
    const before = headlessRigMachine.getSnapshot();
    const after = headlessRigMachine.markShellMounted({ activeTargetId: 'rig-viewport' });
    expect(after).toBe(before);
    expect(after.state).toBe('booting');
    expect(after.epoch).toBe(0);
    expect(headlessListener).not.toHaveBeenCalled();
  });

  it('supports hidden sweep mount deactivateTarget from booting -> dormant(epoch=0, uninitialized)', () => {
    const machine = createPresentationMachine();
    const dormant = machine.deactivateTarget({ engineInitialized: false });

    expect(dormant).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 0,
      cause: null,
      unveiling: false,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
      failureReason: null,
    });

    expect(machine.markShellMounted({ activeTargetId: null })).toBe(dormant);

    const prep = machine.activateTarget('rig-viewport', 'activate');
    expect(prep.state).toBe('preparing');
    expect(prep.epoch).toBe(1);
    expect(prep.cause).toBe('boot');
  });

  it('executes same-frame beginUnveil / cancelUnveil / commitReceipt transaction and rejects stale receipts', () => {
    const machine = createPresentationMachine();
    const listener = vi.fn();
    machine.subscribe(listener);

    expect(
      machine.beginUnveil({ targetId: 'rig-viewport', epoch: 0, frameToken: 'boot' }).state,
    ).toBe('booting');
    expect(
      machine.commitReceipt({ targetId: 'rig-viewport', epoch: 0, frameToken: 'boot' }).state,
    ).toBe('booting');
    expect(listener).not.toHaveBeenCalled();

    const prep = machine.activateTarget('rig-viewport', 'boot');
    expect(listener).toHaveBeenCalledTimes(1);

    expect(
      machine.beginUnveil({ targetId: 'rig-viewport', epoch: 2, frameToken: 'bad-epoch' }),
    ).toBe(prep);
    expect(
      machine.beginUnveil({ targetId: 'other-target', epoch: 1, frameToken: 'bad-target' }),
    ).toBe(prep);
    expect(
      machine.beginUnveil({ targetId: 'rig-viewport', epoch: 1, frameToken: '   ' }),
    ).toBe(prep);
    expect(listener).toHaveBeenCalledTimes(1);

    const candidate: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'epoch-1:ep-1:rev-0',
    };
    const unveiling = machine.beginUnveil(candidate);
    expect(unveiling.state).toBe('preparing');
    expect(unveiling.epoch).toBe(1);
    expect(unveiling.cause).toBe('boot');
    expect(unveiling.unveiling).toBe(true);
    expect(unveiling.lastReceipt).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);

    expect(machine.beginUnveil(candidate)).toBe(unveiling);
    expect(listener).toHaveBeenCalledTimes(2);

    expect(machine.cancelUnveil(99)).toBe(unveiling);
    expect(listener).toHaveBeenCalledTimes(2);

    const cancelled = machine.cancelUnveil(1);
    expect(cancelled.state).toBe('preparing');
    expect(cancelled.epoch).toBe(1);
    expect(cancelled.cause).toBe('boot');
    expect(cancelled.unveiling).toBe(false);
    expect(listener).toHaveBeenCalledTimes(3);

    expect(machine.cancelUnveil(1)).toBe(cancelled);
    expect(listener).toHaveBeenCalledTimes(3);

    const secondCandidate: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'epoch-1:ep-2:rev-0',
    };
    const unveilingAgain = machine.beginUnveil(secondCandidate);
    expect(unveilingAgain.unveiling).toBe(true);
    expect(listener).toHaveBeenCalledTimes(4);

    expect(
      machine.commitReceipt({ targetId: 'rig-viewport', epoch: 0, frameToken: 'stale' }),
    ).toBe(unveilingAgain);
    expect(
      machine.commitReceipt({ targetId: 'wrong-target', epoch: 1, frameToken: 'wrong' }),
    ).toBe(unveilingAgain);
    expect(
      machine.commitReceipt({ targetId: 'rig-viewport', epoch: 1, frameToken: '' }),
    ).toBe(unveilingAgain);

    const presented = machine.commitReceipt(secondCandidate);
    expect(presented).toEqual({
      state: 'presenting',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      cause: null,
      unveiling: false,
      dormantHealth: 'healthy',
      lastReceipt: secondCandidate,
      failureReason: null,
    });
    expect(listener).toHaveBeenCalledTimes(5);

    expect(machine.beginUnveil(secondCandidate)).toBe(presented);
    expect(machine.cancelUnveil(1)).toBe(presented);
    expect(machine.commitReceipt(secondCandidate)).toBe(presented);
    expect(listener).toHaveBeenCalledTimes(5);
  });

  it('handles beginPreparing rebuild/recover from preparing and presenting, invalidating prior epochs and unveiling', () => {
    const machine = createPresentationMachine();
    expect(machine.beginPreparing('rebuild').state).toBe('booting');

    const prep1 = machine.activateTarget('rig-viewport', 'boot');
    machine.beginUnveil({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f1' });

    const prep2 = machine.beginPreparing('rebuild');
    expect(prep2.state).toBe('preparing');
    expect(prep2.activeTargetId).toBe('rig-viewport');
    expect(prep2.epoch).toBe(2);
    expect(prep2.cause).toBe('rebuild');
    expect(prep2.unveiling).toBe(false);

    expect(
      machine.commitReceipt({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f1' }),
    ).toBe(prep2);

    const presented = machine.commitReceipt({
      targetId: 'rig-viewport',
      epoch: 2,
      frameToken: 'f2',
    });
    expect(presented.state).toBe('presenting');
    expect(presented.epoch).toBe(2);

    const recovering = machine.beginPreparing('recover');
    expect(recovering.state).toBe('preparing');
    expect(recovering.epoch).toBe(3);
    expect(recovering.cause).toBe('recover');
    expect(recovering.unveiling).toBe(false);
    expect(recovering.dormantHealth).toBe('context-lost');
    expect(recovering.lastReceipt).toEqual({
      targetId: 'rig-viewport',
      epoch: 2,
      frameToken: 'f2',
    });

    const recovered = machine.commitReceipt({
      targetId: 'rig-viewport',
      epoch: 3,
      frameToken: 'f3',
    });
    expect(recovered.state).toBe('presenting');
    expect(recovered.dormantHealth).toBe('healthy');
    expect(recovered.epoch).toBe(3);
    expect(prep1.epoch).toBe(1);
  });

  it('keeps same-target activateTarget idempotent in preparing/presenting and switches epoch on different target', () => {
    const machine = createPresentationMachine();
    const listener = vi.fn();
    machine.subscribe(listener);

    const prep = machine.activateTarget('rig-viewport', 'boot');
    expect(machine.activateTarget('rig-viewport', 'activate')).toBe(prep);
    expect(listener).toHaveBeenCalledTimes(1);

    const presented = machine.commitReceipt({
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    });
    expect(machine.activateTarget('rig-viewport', 'activate')).toBe(presented);
    expect(listener).toHaveBeenCalledTimes(2);

    const switched = machine.activateTarget('secondary-viewport', 'activate');
    expect(switched.state).toBe('preparing');
    expect(switched.activeTargetId).toBe('secondary-viewport');
    expect(switched.epoch).toBe(2);
    expect(switched.cause).toBe('activate');
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('tracks dormant context health memory and upgrades activateTarget cause automatically', () => {
    const scenarios: ReadonlyArray<{
      readonly setup: (machine: PresentationMachine) => void;
      readonly expectedHealth: DormantContextHealth;
      readonly expectedState: PresentationLifecycleState;
      readonly expectedCause: PresentationPrepareCause | null;
      readonly expectedEpochDelta: number;
      readonly expectedFailureReason: string | null;
    }> = [
      {
        setup: (m) => {
          m.markShellMounted({ activeTargetId: null });
        },
        expectedHealth: 'uninitialized',
        expectedState: 'preparing',
        expectedCause: 'boot',
        expectedEpochDelta: 1,
        expectedFailureReason: null,
      },
      {
        setup: (m) => {
          reachPresenting(m);
          m.deactivateTarget();
        },
        expectedHealth: 'healthy',
        expectedState: 'preparing',
        expectedCause: 'activate',
        expectedEpochDelta: 1,
        expectedFailureReason: null,
      },
      {
        setup: (m) => {
          reachPresenting(m);
          m.deactivateTarget({ engineInitialized: true });
          m.notifyContextLost();
        },
        expectedHealth: 'context-lost',
        expectedState: 'preparing',
        expectedCause: 'recover',
        expectedEpochDelta: 1,
        expectedFailureReason: null,
      },
      {
        setup: (m) => {
          reachPresenting(m);
          m.deactivateTarget({ engineInitialized: true });
          m.notifyContextLost();
          m.fail({ reason: 'WebGPU device lost permanently' });
        },
        expectedHealth: 'recovery-failed',
        expectedState: 'failed',
        expectedCause: null,
        expectedEpochDelta: 0,
        expectedFailureReason: 'WebGPU device lost permanently',
      },
    ];

    for (const scenario of scenarios) {
      const machine = createPresentationMachine();
      scenario.setup(machine);
      const dormant = machine.getSnapshot();
      expect(dormant.state).toBe('dormant');
      expect(dormant.dormantHealth).toBe(scenario.expectedHealth);

      const next = machine.activateTarget('rig-viewport', 'activate');
      expect(next.state).toBe(scenario.expectedState);
      expect(next.activeTargetId).toBe('rig-viewport');
      expect(next.cause).toBe(scenario.expectedCause);
      expect(next.epoch).toBe(dormant.epoch + scenario.expectedEpochDelta);
      expect(next.unveiling).toBe(false);
      expect(next.failureReason).toBe(scenario.expectedFailureReason);
    }
  });

  it('guards notifyContextLost, dormant recovery-failed retention, and dormant deactivateTarget transitions', () => {
    const machine = createPresentationMachine();
    const listener = vi.fn();
    machine.subscribe(listener);

    expect(machine.notifyContextLost().state).toBe('booting');
    reachPresenting(machine);
    expect(machine.notifyContextLost().state).toBe('presenting');

    const dormantHealthy = machine.deactivateTarget();
    expect(dormantHealthy.dormantHealth).toBe('healthy');
    expect(machine.beginPreparing('recover')).toBe(dormantHealthy);

    const callsBefore = listener.mock.calls.length;
    const dormantLost = machine.notifyContextLost();
    expect(dormantLost.dormantHealth).toBe('context-lost');
    expect(listener.mock.calls.length).toBe(callsBefore + 1);

    expect(machine.notifyContextLost()).toBe(dormantLost);
    expect(machine.deactivateTarget({ engineInitialized: true })).toBe(dormantLost);
    expect(listener.mock.calls.length).toBe(callsBefore + 1);

    const dormantFailed = machine.fail({ reason: 'Context recovery exhausted' });
    expect(dormantFailed.state).toBe('dormant');
    expect(dormantFailed.dormantHealth).toBe('recovery-failed');
    expect(dormantFailed.failureReason).toBe('Context recovery exhausted');

    expect(machine.notifyContextLost()).toBe(dormantFailed);
    expect(machine.fail({ epoch: 999, reason: 'stale' })).toBe(dormantFailed);

    const tornDown = machine.deactivateTarget({ engineInitialized: false });
    expect(tornDown.state).toBe('dormant');
    expect(tornDown.dormantHealth).toBe('uninitialized');
    expect(tornDown.failureReason).toBeNull();
  });

  it('maps deactivateTarget from preparing, presenting, and failed accurately', () => {
    const fromPrepUninit = createPresentationMachine();
    fromPrepUninit.activateTarget('rig-viewport', 'boot');
    expect(fromPrepUninit.deactivateTarget({ engineInitialized: false }).dormantHealth).toBe(
      'uninitialized',
    );

    const fromPrepHealthy = createPresentationMachine();
    fromPrepHealthy.activateTarget('rig-viewport', 'boot');
    expect(fromPrepHealthy.deactivateTarget({ engineInitialized: true }).dormantHealth).toBe(
      'healthy',
    );

    const fromPrepRecover = createPresentationMachine();
    reachPresenting(fromPrepRecover);
    fromPrepRecover.beginPreparing('recover');
    const dormantAfterRecoverAbort = fromPrepRecover.deactivateTarget({ engineInitialized: true });
    expect(dormantAfterRecoverAbort.state).toBe('dormant');
    expect(dormantAfterRecoverAbort.dormantHealth).toBe('context-lost');
    expect(fromPrepRecover.activateTarget('rig-viewport', 'activate').cause).toBe('recover');

    const fromPresentingUnmounted = createPresentationMachine();
    reachPresenting(fromPresentingUnmounted);
    expect(
      fromPresentingUnmounted.deactivateTarget({ engineInitialized: false }).dormantHealth,
    ).toBe('uninitialized');

    const fromFailedInit = createPresentationMachine();
    fromFailedInit.activateTarget('rig-viewport', 'boot');
    fromFailedInit.fail({ epoch: 1, reason: 'boom' });
    const dormantFromFailedInit = fromFailedInit.deactivateTarget({ engineInitialized: true });
    expect(dormantFromFailedInit.state).toBe('dormant');
    expect(dormantFromFailedInit.dormantHealth).toBe('context-lost');
    expect(dormantFromFailedInit.failureReason).toBeNull();

    const fromFailedUninit = createPresentationMachine();
    fromFailedUninit.activateTarget('rig-viewport', 'boot');
    fromFailedUninit.fail({ epoch: 1, reason: 'boom' });
    const dormantFromFailedUninit = fromFailedUninit.deactivateTarget({ engineInitialized: false });
    expect(dormantFromFailedUninit.state).toBe('dormant');
    expect(dormantFromFailedUninit.dormantHealth).toBe('uninitialized');
  });

  it('preserves targetId ?? activeTargetId on fail, guards epoch, and restores targetId on retry', () => {
    const bootFail = createPresentationMachine();
    const failedFromBoot = bootFail.fail({
      reason: 'Adapter probe failed',
      targetId: 'rig-viewport',
    });
    expect(failedFromBoot).toEqual({
      state: 'failed',
      activeTargetId: 'rig-viewport',
      epoch: 0,
      cause: null,
      unveiling: false,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
      failureReason: 'Adapter probe failed',
    });

    expect(bootFail.activateTarget('rig-viewport', 'boot')).toBe(failedFromBoot);
    expect(bootFail.fail({ reason: 'secondary error' })).toBe(failedFromBoot);

    const retriedFromBoot = bootFail.retry();
    expect(retriedFromBoot).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      cause: 'retry',
      unveiling: false,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
      failureReason: null,
    });

    const bootFailNoTarget = createPresentationMachine();
    const failedNoTarget = bootFailNoTarget.fail({ reason: 'Early boot error' });
    expect(failedNoTarget.activeTargetId).toBeNull();
    expect(bootFailNoTarget.retry()).toBe(failedNoTarget);
    const retriedWithExplicitTarget = bootFailNoTarget.retry('rig-viewport');
    expect(retriedWithExplicitTarget.state).toBe('preparing');
    expect(retriedWithExplicitTarget.activeTargetId).toBe('rig-viewport');
    expect(retriedWithExplicitTarget.epoch).toBe(1);
    expect(retriedWithExplicitTarget.cause).toBe('retry');

    const prepFail = createPresentationMachine();
    prepFail.activateTarget('rig-viewport', 'boot');
    const unveiling = prepFail.beginUnveil({
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    });
    expect(prepFail.fail({ epoch: 0, reason: 'stale failure' })).toBe(unveiling);
    const failedFromPrep = prepFail.fail({ epoch: 1, reason: 'PSO compilation failed' });
    expect(failedFromPrep.state).toBe('failed');
    expect(failedFromPrep.activeTargetId).toBe('rig-viewport');
    expect(failedFromPrep.unveiling).toBe(false);
    expect(failedFromPrep.failureReason).toBe('PSO compilation failed');

    const retriedOverride = prepFail.retry('override-viewport');
    expect(retriedOverride.state).toBe('preparing');
    expect(retriedOverride.activeTargetId).toBe('override-viewport');
    expect(retriedOverride.epoch).toBe(2);
    expect(retriedOverride.cause).toBe('retry');

    const presentingFail = createPresentationMachine();
    const presented = reachPresenting(presentingFail);
    expect(presentingFail.fail({ epoch: 0, reason: 'stale' })).toBe(presented);
    const failedFromPresenting = presentingFail.fail({
      epoch: 1,
      reason: 'Dual backend fallback failed',
    });
    expect(failedFromPresenting.state).toBe('failed');
    expect(failedFromPresenting.activeTargetId).toBe('rig-viewport');
    expect(failedFromPresenting.failureReason).toBe('Dual backend fallback failed');
    expect(presentingFail.retry().epoch).toBe(2);

    const nonFailed = createPresentationMachine();
    expect(nonFailed.retry('rig-viewport').state).toBe('booting');
    nonFailed.activateTarget('rig-viewport', 'boot');
    expect(nonFailed.retry().cause).toBe('boot');
  });

  it('delivers subscriber updates cleanly, handles mid-dispatch unsubscribe, and enforces disposed terminal state', () => {
    const machine = createPresentationMachine();
    const seenA: PresentationLifecycleState[] = [];
    const seenB: PresentationLifecycleState[] = [];

    let unsubB = () => {};
    const unsubA = machine.subscribe((snap) => {
      seenA.push(snap.state);
      if (snap.state === 'preparing') {
        unsubB();
      }
    });
    unsubB = machine.subscribe((snap) => {
      seenB.push(snap.state);
    });

    machine.activateTarget('rig-viewport', 'boot');
    expect(seenA).toEqual(['preparing']);
    expect(seenB).toEqual([]);

    machine.commitReceipt({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f1' });
    expect(seenA).toEqual(['preparing', 'presenting']);

    const disposed = machine.dispose();
    expect(disposed).toEqual({
      state: 'disposed',
      activeTargetId: null,
      epoch: 1,
      cause: null,
      unveiling: false,
      dormantHealth: 'healthy',
      lastReceipt: { targetId: 'rig-viewport', epoch: 1, frameToken: 'f1' },
      failureReason: null,
    });
    expect(seenA).toEqual(['preparing', 'presenting', 'disposed']);

    unsubA();
    unsubA();

    const lateListener = vi.fn();
    const unsubLate = machine.subscribe(lateListener);
    expect(machine.markShellMounted({ activeTargetId: null })).toBe(disposed);
    expect(machine.activateTarget('rig-viewport', 'boot')).toBe(disposed);
    expect(machine.beginPreparing('rebuild')).toBe(disposed);
    expect(
      machine.beginUnveil({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f2' }),
    ).toBe(disposed);
    expect(machine.cancelUnveil(1)).toBe(disposed);
    expect(
      machine.commitReceipt({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f2' }),
    ).toBe(disposed);
    expect(machine.notifyContextLost()).toBe(disposed);
    expect(machine.fail({ reason: 'after dispose', targetId: 'rig-viewport' })).toBe(disposed);
    expect(machine.retry('rig-viewport')).toBe(disposed);
    expect(machine.deactivateTarget({ engineInitialized: false })).toBe(disposed);
    expect(machine.dispose()).toBe(disposed);
    unsubLate();
    expect(lateListener).not.toHaveBeenCalled();
  });
});

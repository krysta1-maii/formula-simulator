import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  createPresentationMachine,
  type DormantContextHealth,
  type DormantPresentationSnapshot,
  type FailedPresentationSnapshot,
  type PresentationLifecycleState,
  type PresentationMachine,
  type PresentationPrepareCause,
  type PresentationReceipt,
  type PresentationSnapshot,
  type PreparingPresentationSnapshot,
  type PresentingPresentationSnapshot,
} from '../src/domain/machines';
import type {
  ViewportController,
  WorkstationStore,
} from '../src/domain/workstation/types';
import type {
  ReactiveWorkstationSourceModeAccessors,
  WorkspaceSurface,
  WorkstationSourceMode,
  deriveWorkstationPermissions,
} from '../src/domain/workstation/source-mode';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, '..');
const MACHINE_SOURCE_PATH = resolve(HERE, '../src/domain/machines/presentation-machine.ts');

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

const DISCRIMINATED_CONTRACT_PROOF: [
  AssertFalse<HasKey<PresentingPresentationSnapshot, 'cause'>>,
  AssertFalse<HasKey<PresentingPresentationSnapshot, 'unveiling'>>,
  AssertFalse<HasKey<PresentingPresentationSnapshot, 'pendingUnveilReceipt'>>,
  AssertFalse<HasKey<PresentingPresentationSnapshot, 'failureReason'>>,
  AssertFalse<HasKey<PresentingPresentationSnapshot, 'dormantHealth'>>,
  AssertFalse<IsAssignable<null, PresentingPresentationSnapshot['lastReceipt']>>,
  AssertFalse<HasKey<FailedPresentationSnapshot, 'cause'>>,
  AssertFalse<HasKey<FailedPresentationSnapshot, 'unveiling'>>,
  AssertFalse<HasKey<FailedPresentationSnapshot, 'pendingUnveilReceipt'>>,
  AssertFalse<IsAssignable<null, FailedPresentationSnapshot['failureReason']>>,
  AssertFalse<HasKey<PreparingPresentationSnapshot, 'dormantHealth'>>,
  AssertFalse<HasKey<PreparingPresentationSnapshot, 'failureReason'>>,
  AssertTrue<
    IsAssignable<
      Extract<PreparingPresentationSnapshot, { readonly unveiling: true }>['pendingUnveilReceipt'],
      PresentationReceipt
    >
  >,
  AssertFalse<
    IsAssignable<
      null,
      Extract<PreparingPresentationSnapshot, { readonly unveiling: true }>['pendingUnveilReceipt']
    >
  >,
  AssertTrue<
    IsAssignable<
      Extract<PreparingPresentationSnapshot, { readonly unveiling: false }>['pendingUnveilReceipt'],
      null
    >
  >,
  AssertFalse<
    IsAssignable<
      null,
      Extract<DormantPresentationSnapshot, { readonly dormantHealth: 'healthy' }>['lastReceipt']
    >
  >,
  AssertFalse<
    IsAssignable<
      null,
      Extract<DormantPresentationSnapshot, { readonly dormantHealth: 'recovery-failed' }>['failureReason']
    >
  >,
  AssertFalse<IsAssignable<undefined, ViewportController['presentationState']>>,
  AssertFalse<IsAssignable<undefined, ViewportController['presentationCause']>>,
  AssertFalse<IsAssignable<undefined, ViewportController['presentationUnveiling']>>,
  AssertFalse<IsAssignable<undefined, ViewportController['presenting']>>,
  AssertFalse<IsAssignable<undefined, ViewportController['retryPresentation']>>,
  AssertFalse<HasKey<WorkstationStore, 'transitionWorkspaceMode'>>,
  AssertFalse<
    IsAssignable<
      [WorkstationSourceMode, WorkspaceSurface],
      Parameters<typeof deriveWorkstationPermissions>
    >
  >,
  AssertTrue<
    IsAssignable<
      [WorkstationSourceMode, WorkspaceSurface, boolean],
      Parameters<typeof deriveWorkstationPermissions>
    >
  >,
  AssertFalse<IsAssignable<undefined, ReactiveWorkstationSourceModeAccessors['rigPresenting']>>,
] = [
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  true,
  false,
  true,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  false,
  true,
  false,
];

function compilePresentationTypeSnippet(snippet: string): readonly ts.Diagnostic[] {
  const virtualFile = join(WEB_ROOT, 'src/__class2_contract_probe__.ts');
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    jsxImportSource: 'solid-js',
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const baseHost = ts.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName) {
      if (resolve(fileName) === virtualFile) return true;
      return baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      if (resolve(fileName) === virtualFile) return snippet;
      return baseHost.readFile(fileName);
    },
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      if (resolve(fileName) === virtualFile) {
        return ts.createSourceFile(fileName, snippet, languageVersion, true, ts.ScriptKind.TS);
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
  };
  const program = ts.createProgram([virtualFile], options, host);
  const sf = program.getSourceFile(virtualFile);
  return sf ? program.getSemanticDiagnostics(sf) : [];
}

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
  it('starts in booting with zero epoch, null lastReceipt, and frozen immutable snapshots', () => {
    const machine = createPresentationMachine();
    const initial = machine.getSnapshot();

    expect(initial).toEqual({
      state: 'booting',
      activeTargetId: null,
      epoch: 0,
      lastReceipt: null,
    });
    expect(Object.isFrozen(initial)).toBe(true);

    const mutableReceipt: { targetId: string; epoch: number; frameToken: string } = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'tok-1',
    };
    machine.activateTarget('rig-viewport', 'boot');
    const unveiling = machine.beginUnveil(mutableReceipt);
    expect(unveiling.state).toBe('preparing');
    if (unveiling.state === 'preparing' && unveiling.unveiling) {
      expect(Object.isFrozen(unveiling.pendingUnveilReceipt)).toBe(true);
    }
    const presented = machine.commitReceipt({
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'tok-1',
    });
    mutableReceipt.frameToken = 'mutated';

    expect(Object.isFrozen(presented)).toBe(true);
    expect(presented.state).toBe('presenting');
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

  it('enforces compile-time discriminated union, required ViewportController members, required rigPresenting, and deleted transitionWorkspaceMode', () => {
    expect(DISCRIMINATED_CONTRACT_PROOF).toHaveLength(26);

    const validDiagnostics = compilePresentationTypeSnippet(`
      import type { PresentationSnapshot } from './domain/machines/presentation-machine';
      import type { ViewportController, WorkstationStore } from './domain/workstation/types';
      import {
        createWorkstationSourceModeMachine,
        deriveWorkstationPermissions,
      } from './domain/workstation/source-mode';

      export function readValid(snap: PresentationSnapshot, vp: ViewportController, store: WorkstationStore): string {
        if (snap.state === 'preparing') {
          const token = snap.unveiling ? snap.pendingUnveilReceipt.frameToken : snap.cause;
          return token;
        }
        if (snap.state === 'presenting') {
          return snap.lastReceipt.frameToken;
        }
        if (snap.state === 'failed') {
          return snap.failureReason;
        }
        if (snap.state === 'dormant' && snap.dormantHealth === 'recovery-failed') {
          return snap.failureReason;
        }
        store.setWorkspaceMode('rig');
        const perms = deriveWorkstationPermissions('live-single', 'rig', vp.presenting());
        const machine = createWorkstationSourceModeMachine({
          sourceKind: () => 'live-experiment',
          suspended: () => false,
          compareTrackCount: () => 0,
          surface: () => 'rig',
          rigPresenting: vp.presenting,
        });
        vp.retryPresentation();
        return String(perms.canExportPoster && machine.permissions().canExportPoster && vp.presentationState());
      }
    `);
    expect(validDiagnostics).toEqual([]);

    const unnarrowedAccessDiagnostics = compilePresentationTypeSnippet(`
      import type { PresentationSnapshot } from './domain/machines/presentation-machine';
      export function badRead(snap: PresentationSnapshot) {
        return [snap.cause, snap.unveiling, snap.pendingUnveilReceipt, snap.dormantHealth, snap.failureReason];
      }
    `);
    expect(unnarrowedAccessDiagnostics.filter((d) => d.code === 2339).length).toBe(5);

    const illegalVariantsDiagnostics = compilePresentationTypeSnippet(`
      import type { PresentationSnapshot } from './domain/machines/presentation-machine';
      export const badUnveilWithoutReceipt: PresentationSnapshot = {
        state: 'preparing',
        activeTargetId: 'rig-viewport',
        epoch: 1,
        cause: 'boot',
        unveiling: true,
        pendingUnveilReceipt: null,
        lastReceipt: null,
      };
      export const badFailedWithoutReason: PresentationSnapshot = {
        state: 'failed',
        activeTargetId: 'rig-viewport',
        epoch: 1,
        lastReceipt: null,
        failureReason: null,
      };
      export const badPresentingWithoutReceipt: PresentationSnapshot = {
        state: 'presenting',
        activeTargetId: 'rig-viewport',
        epoch: 1,
        lastReceipt: null,
      };
      export const badHealthyDormantWithoutReceipt: PresentationSnapshot = {
        state: 'dormant',
        activeTargetId: null,
        epoch: 1,
        dormantHealth: 'healthy',
        lastReceipt: null,
      };
      export const badRecoveryFailedDormantWithoutReason: PresentationSnapshot = {
        state: 'dormant',
        activeTargetId: null,
        epoch: 1,
        dormantHealth: 'recovery-failed',
        lastReceipt: null,
      };
    `);
    expect(illegalVariantsDiagnostics.filter((d) => d.code === 2322).length).toBe(5);

    const optionalContractBypassDiagnostics = compilePresentationTypeSnippet(`
      import type { ViewportController, WorkstationStore } from './domain/workstation/types';
      import {
        createWorkstationSourceModeMachine,
        deriveWorkstationPermissions,
      } from './domain/workstation/source-mode';

      export const badPerms = deriveWorkstationPermissions('live-single', 'rig');
      export const badMachine = createWorkstationSourceModeMachine({
        sourceKind: () => 'live-experiment',
        suspended: () => false,
        compareTrackCount: () => 0,
        surface: () => 'rig',
      });
      export function badStoreCall(store: WorkstationStore): void {
        store.transitionWorkspaceMode('sweep');
      }
      export const badViewportFields: Pick<
        ViewportController,
        'presentationState' | 'presentationCause' | 'presentationUnveiling' | 'presenting' | 'retryPresentation'
      > = {};
    `);
    const bypassMessages = optionalContractBypassDiagnostics.map((d) => ({
      code: d.code,
      text: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    }));
    expect(
      bypassMessages.some((d) => d.code === 2554 && d.text.includes('Expected 3 arguments, but got 2')),
    ).toBe(true);
    expect(
      bypassMessages.some((d) => d.code === 2345 && d.text.includes('rigPresenting')),
    ).toBe(true);
    expect(
      bypassMessages.some(
        (d) => (d.code === 2339 || d.code === 2551) && d.text.includes('transitionWorkspaceMode'),
      ),
    ).toBe(true);
    expect(
      bypassMessages.some((d) => d.code === 2739 && d.text.includes('presentationState')),
    ).toBe(true);
  });

  it('exposes required read-only presentation contract members on ViewportController', () => {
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
    const fields: ExpectedPresentationFields = {
      presentationState: () => stateValue,
      presentationCause: () => causeValue,
      presentationUnveiling: () => false,
      presenting: () => false,
      retryPresentation: retrySpy,
    };

    expect(fields.presentationState()).toBe('preparing');
    expect(fields.presentationCause()).toBe('boot');
    expect(fields.presentationUnveiling()).toBe(false);
    expect(fields.presenting()).toBe(false);
    fields.retryPresentation();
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
      pendingUnveilReceipt: null,
      lastReceipt: null,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    const afterShellRig = machine.markShellMounted({ activeTargetId: 'rig-viewport' });
    const afterShellNull = machine.markShellMounted({ activeTargetId: null });
    expect(afterShellRig).toBe(prep);
    expect(afterShellNull).toBe(prep);
    expect(listener).toHaveBeenCalledTimes(1);

    const receipt: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    };
    machine.beginUnveil(receipt);
    const presented = machine.commitReceipt(receipt);
    expect(machine.markShellMounted({ activeTargetId: null })).toBe(presented);
    expect(machine.markShellMounted({ activeTargetId: 'rig-viewport' })).toBe(presented);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('upgrades omitted or activate cause from booting to boot and ignores blank targetId', () => {
    const m1 = createPresentationMachine();
    const initial = m1.getSnapshot();
    expect(m1.activateTarget('   ')).toBe(initial);
    expect(m1.activateTarget('')).toBe(initial);

    const prep1 = m1.activateTarget('rig-viewport');
    expect(prep1.state).toBe('preparing');
    expect(prep1.epoch).toBe(1);
    if (prep1.state === 'preparing') {
      expect(prep1.cause).toBe('boot');
    }

    const m2 = createPresentationMachine();
    const prep2 = m2.activateTarget('rig-viewport', 'activate');
    expect(prep2.state).toBe('preparing');
    expect(prep2.epoch).toBe(1);
    if (prep2.state === 'preparing') {
      expect(prep2.cause).toBe('boot');
    }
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
      dormantHealth: 'uninitialized',
      lastReceipt: null,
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

  it('supports hidden sweep mount deactivateTarget from booting -> dormant(epoch=0, uninitialized) even when engineInitialized is true', () => {
    const machine = createPresentationMachine();
    const dormant = machine.deactivateTarget({ engineInitialized: false });

    expect(dormant).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 0,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
    });

    expect(machine.markShellMounted({ activeTargetId: null })).toBe(dormant);

    const prep = machine.activateTarget('rig-viewport', 'activate');
    expect(prep.state).toBe('preparing');
    expect(prep.epoch).toBe(1);
    if (prep.state === 'preparing') {
      expect(prep.cause).toBe('boot');
    }

    const bootMachineWithFlag = createPresentationMachine();
    const bootDeactivated = bootMachineWithFlag.deactivateTarget({ engineInitialized: true });
    expect(bootDeactivated.state).toBe('dormant');
    if (bootDeactivated.state === 'dormant') {
      expect(bootDeactivated.dormantHealth).toBe('uninitialized');
    }
  });

  it('enforces beginUnveil -> commitReceipt transaction: rejects commitReceipt without beginUnveil, after cancelUnveil, or with mismatched receipt', () => {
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

    const candidate: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'epoch-1:ep-1:rev-0',
    };

    expect(machine.commitReceipt(candidate)).toBe(prep);
    expect(machine.getSnapshot().state).toBe('preparing');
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

    const unveiling = machine.beginUnveil(candidate);
    expect(unveiling).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      cause: 'boot',
      unveiling: true,
      pendingUnveilReceipt: candidate,
      lastReceipt: null,
    });
    expect(listener).toHaveBeenCalledTimes(2);

    expect(machine.beginUnveil(candidate)).toBe(unveiling);
    expect(listener).toHaveBeenCalledTimes(2);

    expect(
      machine.commitReceipt({
        targetId: 'rig-viewport',
        epoch: 1,
        frameToken: 'epoch-1:ep-1:rev-MISMATCH',
      }),
    ).toBe(unveiling);
    expect(listener).toHaveBeenCalledTimes(2);

    expect(machine.cancelUnveil(99)).toBe(unveiling);
    expect(listener).toHaveBeenCalledTimes(2);

    const cancelled = machine.cancelUnveil(1);
    expect(cancelled).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      cause: 'boot',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: null,
    });
    expect(listener).toHaveBeenCalledTimes(3);

    expect(machine.commitReceipt(candidate)).toBe(cancelled);
    expect(machine.getSnapshot().state).toBe('preparing');
    expect(listener).toHaveBeenCalledTimes(3);

    expect(machine.cancelUnveil(1)).toBe(cancelled);
    expect(listener).toHaveBeenCalledTimes(3);

    const secondCandidate: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'epoch-1:ep-2:rev-0',
    };
    const unveilingAgain = machine.beginUnveil(secondCandidate);
    expect(unveilingAgain.state).toBe('preparing');
    if (unveilingAgain.state === 'preparing') {
      expect(unveilingAgain.unveiling).toBe(true);
      expect(unveilingAgain.pendingUnveilReceipt).toEqual(secondCandidate);
    }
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
    expect(machine.commitReceipt(candidate)).toBe(unveilingAgain);

    const presented = machine.commitReceipt(secondCandidate);
    expect(presented).toEqual({
      state: 'presenting',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      lastReceipt: secondCandidate,
    });
    expect(listener).toHaveBeenCalledTimes(5);

    expect(machine.beginUnveil(secondCandidate)).toBe(presented);
    expect(machine.cancelUnveil(1)).toBe(presented);
    expect(machine.commitReceipt(secondCandidate)).toBe(presented);
    expect(listener).toHaveBeenCalledTimes(5);
  });

  it('handles beginPreparing rebuild/recover from preparing and presenting, invalidating prior epochs and pendingUnveilReceipt', () => {
    const machine = createPresentationMachine();
    expect(machine.beginPreparing('rebuild').state).toBe('booting');

    const prep1 = machine.activateTarget('rig-viewport', 'boot');
    machine.beginUnveil({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f1' });

    const prep2 = machine.beginPreparing('rebuild');
    expect(prep2).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 2,
      cause: 'rebuild',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: null,
    });

    expect(
      machine.commitReceipt({ targetId: 'rig-viewport', epoch: 1, frameToken: 'f1' }),
    ).toBe(prep2);

    const receipt2: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 2,
      frameToken: 'f2',
    };
    machine.beginUnveil(receipt2);
    const presented = machine.commitReceipt(receipt2);
    expect(presented.state).toBe('presenting');
    expect(presented.epoch).toBe(2);

    const recovering = machine.beginPreparing('recover');
    expect(recovering).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 3,
      cause: 'recover',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: receipt2,
    });

    const receipt3: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 3,
      frameToken: 'f3',
    };
    machine.beginUnveil(receipt3);
    const recovered = machine.commitReceipt(receipt3);
    expect(recovered).toEqual({
      state: 'presenting',
      activeTargetId: 'rig-viewport',
      epoch: 3,
      lastReceipt: receipt3,
    });
    expect(prep1.epoch).toBe(1);
  });

  it('keeps same-target activateTarget idempotent in preparing/presenting and switches epoch on different target', () => {
    const machine = createPresentationMachine();
    const listener = vi.fn();
    machine.subscribe(listener);

    const prep = machine.activateTarget('rig-viewport', 'boot');
    expect(machine.activateTarget('rig-viewport', 'activate')).toBe(prep);
    expect(listener).toHaveBeenCalledTimes(1);

    const receipt1: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    };
    machine.beginUnveil(receipt1);
    const presented = machine.commitReceipt(receipt1);
    expect(machine.activateTarget('rig-viewport', 'activate')).toBe(presented);
    expect(listener).toHaveBeenCalledTimes(3);

    const switched = machine.activateTarget('secondary-viewport', 'activate');
    expect(switched).toEqual({
      state: 'preparing',
      activeTargetId: 'secondary-viewport',
      epoch: 2,
      cause: 'activate',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: receipt1,
    });
    expect(listener).toHaveBeenCalledTimes(4);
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
          m.beginPreparing('rebuild');
          m.deactivateTarget({ engineInitialized: true });
        },
        expectedHealth: 'needs-rebuild',
        expectedState: 'preparing',
        expectedCause: 'rebuild',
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
      if (dormant.state === 'dormant') {
        expect(dormant.dormantHealth).toBe(scenario.expectedHealth);
      }

      const next = machine.activateTarget('rig-viewport', 'activate');
      expect(next.state).toBe(scenario.expectedState);
      expect(next.activeTargetId).toBe('rig-viewport');
      expect(next.epoch).toBe(dormant.epoch + scenario.expectedEpochDelta);
      if (next.state === 'preparing') {
        expect(next.cause).toBe(scenario.expectedCause);
        expect(next.unveiling).toBe(false);
        expect(next.pendingUnveilReceipt).toBeNull();
      } else if (next.state === 'failed') {
        expect(next.failureReason).toBe(scenario.expectedFailureReason);
      }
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
    expect(dormantHealthy.state).toBe('dormant');
    if (dormantHealthy.state === 'dormant') {
      expect(dormantHealthy.dormantHealth).toBe('healthy');
    }
    expect(machine.beginPreparing('recover')).toBe(dormantHealthy);

    const callsBefore = listener.mock.calls.length;
    const dormantLost = machine.notifyContextLost();
    expect(dormantLost.state).toBe('dormant');
    if (dormantLost.state === 'dormant') {
      expect(dormantLost.dormantHealth).toBe('context-lost');
    }
    expect(listener.mock.calls.length).toBe(callsBefore + 1);

    expect(machine.notifyContextLost()).toBe(dormantLost);
    expect(machine.deactivateTarget({ engineInitialized: true })).toBe(dormantLost);
    expect(listener.mock.calls.length).toBe(callsBefore + 1);

    const dormantFailed = machine.fail({ reason: 'Context recovery exhausted' });
    expect(dormantFailed.state).toBe('dormant');
    if (dormantFailed.state === 'dormant' && dormantFailed.dormantHealth === 'recovery-failed') {
      expect(dormantFailed.failureReason).toBe('Context recovery exhausted');
    } else {
      throw new Error('Expected dormant recovery-failed snapshot');
    }

    expect(machine.notifyContextLost()).toBe(dormantFailed);
    expect(machine.fail({ epoch: 999, reason: 'stale' })).toBe(dormantFailed);

    const tornDown = machine.deactivateTarget({ engineInitialized: false });
    expect(tornDown).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'uninitialized',
      lastReceipt: {
        targetId: 'rig-viewport',
        epoch: 1,
        frameToken: 'epoch-1:ep-1:rev-0',
      },
    });
  });

  it('seals H2 illegal transitions: failed deactivation preserves recovery-failed & failureReason and unpresented preparing never becomes healthy', () => {
    const fromPrepBootUninit = createPresentationMachine();
    fromPrepBootUninit.activateTarget('rig-viewport', 'boot');
    const dormantBootUninit = fromPrepBootUninit.deactivateTarget({ engineInitialized: false });
    expect(dormantBootUninit.state).toBe('dormant');
    if (dormantBootUninit.state === 'dormant') {
      expect(dormantBootUninit.dormantHealth).toBe('uninitialized');
    }

    const fromPrepBootInit = createPresentationMachine();
    fromPrepBootInit.activateTarget('rig-viewport', 'boot');
    const dormantBootInit = fromPrepBootInit.deactivateTarget({ engineInitialized: true });
    expect(dormantBootInit.state).toBe('dormant');
    if (dormantBootInit.state === 'dormant') {
      expect(dormantBootInit.dormantHealth).toBe('uninitialized');
    }
    const returnFromBoot = fromPrepBootInit.activateTarget('rig-viewport', 'activate');
    expect(returnFromBoot.state).toBe('preparing');
    if (returnFromBoot.state === 'preparing') {
      expect(returnFromBoot.cause).toBe('boot');
    }

    const fromPrepRebuild = createPresentationMachine();
    reachPresenting(fromPrepRebuild);
    fromPrepRebuild.beginPreparing('rebuild');
    const dormantRebuild = fromPrepRebuild.deactivateTarget({ engineInitialized: true });
    expect(dormantRebuild.state).toBe('dormant');
    if (dormantRebuild.state === 'dormant') {
      expect(dormantRebuild.dormantHealth).toBe('needs-rebuild');
    }
    const returnFromRebuild = fromPrepRebuild.activateTarget('rig-viewport', 'activate');
    expect(returnFromRebuild.state).toBe('preparing');
    if (returnFromRebuild.state === 'preparing') {
      expect(returnFromRebuild.cause).toBe('rebuild');
    }

    const fromPrepRetry = createPresentationMachine();
    fromPrepRetry.activateTarget('rig-viewport', 'boot');
    fromPrepRetry.fail({ epoch: 1, reason: 'transient init error' });
    fromPrepRetry.retry('rig-viewport');
    const dormantRetry = fromPrepRetry.deactivateTarget({ engineInitialized: true });
    expect(dormantRetry.state).toBe('dormant');
    if (dormantRetry.state === 'dormant') {
      expect(dormantRetry.dormantHealth).toBe('needs-rebuild');
    }
    const returnFromRetry = fromPrepRetry.activateTarget('rig-viewport', 'activate');
    expect(returnFromRetry.state).toBe('preparing');
    if (returnFromRetry.state === 'preparing') {
      expect(returnFromRetry.cause).toBe('rebuild');
    }

    const fromPrepActivatePresented = createPresentationMachine();
    reachPresenting(fromPrepActivatePresented);
    fromPrepActivatePresented.deactivateTarget({ engineInitialized: true });
    fromPrepActivatePresented.activateTarget('rig-viewport', 'activate');
    const dormantHealthyAgain = fromPrepActivatePresented.deactivateTarget({ engineInitialized: true });
    expect(dormantHealthyAgain.state).toBe('dormant');
    if (dormantHealthyAgain.state === 'dormant') {
      expect(dormantHealthyAgain.dormantHealth).toBe('healthy');
    }

    const fromPrepActivateOtherTarget = createPresentationMachine();
    reachPresenting(fromPrepActivateOtherTarget, 'rig-viewport');
    fromPrepActivateOtherTarget.activateTarget('secondary-viewport', 'activate');
    const dormantOtherTarget = fromPrepActivateOtherTarget.deactivateTarget({ engineInitialized: true });
    expect(dormantOtherTarget.state).toBe('dormant');
    if (dormantOtherTarget.state === 'dormant') {
      expect(dormantOtherTarget.dormantHealth).toBe('uninitialized');
    }

    const fromPrepRecover = createPresentationMachine();
    reachPresenting(fromPrepRecover);
    fromPrepRecover.beginPreparing('recover');
    const dormantAfterRecoverAbort = fromPrepRecover.deactivateTarget({ engineInitialized: true });
    expect(dormantAfterRecoverAbort.state).toBe('dormant');
    if (dormantAfterRecoverAbort.state === 'dormant') {
      expect(dormantAfterRecoverAbort.dormantHealth).toBe('context-lost');
    }
    const returnFromRecover = fromPrepRecover.activateTarget('rig-viewport', 'activate');
    expect(returnFromRecover.state).toBe('preparing');
    if (returnFromRecover.state === 'preparing') {
      expect(returnFromRecover.cause).toBe('recover');
    }

    const fromPresentingUnmounted = createPresentationMachine();
    reachPresenting(fromPresentingUnmounted);
    const dormantFromPresentingUninit = fromPresentingUnmounted.deactivateTarget({ engineInitialized: false });
    expect(dormantFromPresentingUninit.state).toBe('dormant');
    if (dormantFromPresentingUninit.state === 'dormant') {
      expect(dormantFromPresentingUninit.dormantHealth).toBe('uninitialized');
    }

    const fromFailedInit = createPresentationMachine();
    fromFailedInit.activateTarget('rig-viewport', 'boot');
    fromFailedInit.fail({ epoch: 1, reason: 'Dual backend fallback failed' });
    const dormantFromFailedInit = fromFailedInit.deactivateTarget({ engineInitialized: true });
    expect(dormantFromFailedInit).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'recovery-failed',
      lastReceipt: null,
      failureReason: 'Dual backend fallback failed',
    });

    const returnedToRig = fromFailedInit.activateTarget('rig-viewport', 'activate');
    expect(returnedToRig).toEqual({
      state: 'failed',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      lastReceipt: null,
      failureReason: 'Dual backend fallback failed',
    });

    const fromFailedOmitted = createPresentationMachine();
    fromFailedOmitted.activateTarget('rig-viewport', 'boot');
    fromFailedOmitted.fail({ epoch: 1, reason: 'GPU lost permanently' });
    const dormantFromFailedOmitted = fromFailedOmitted.deactivateTarget();
    expect(dormantFromFailedOmitted).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'recovery-failed',
      lastReceipt: null,
      failureReason: 'GPU lost permanently',
    });

    const fromFailedUninit = createPresentationMachine();
    fromFailedUninit.activateTarget('rig-viewport', 'boot');
    fromFailedUninit.fail({ epoch: 1, reason: 'boom' });
    const dormantFromFailedUninit = fromFailedUninit.deactivateTarget({ engineInitialized: false });
    expect(dormantFromFailedUninit).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'uninitialized',
      lastReceipt: null,
    });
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
      pendingUnveilReceipt: null,
      lastReceipt: null,
    });

    const bootFailNoTarget = createPresentationMachine();
    const failedNoTarget = bootFailNoTarget.fail({ reason: 'Early boot error' });
    expect(failedNoTarget.activeTargetId).toBeNull();
    expect(bootFailNoTarget.retry()).toBe(failedNoTarget);
    const retriedWithExplicitTarget = bootFailNoTarget.retry('rig-viewport');
    expect(retriedWithExplicitTarget).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      cause: 'retry',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: null,
    });

    const prepFail = createPresentationMachine();
    prepFail.activateTarget('rig-viewport', 'boot');
    const unveiling = prepFail.beginUnveil({
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    });
    expect(prepFail.fail({ epoch: 0, reason: 'stale failure' })).toBe(unveiling);
    const failedFromPrep = prepFail.fail({ epoch: 1, reason: 'PSO compilation failed' });
    expect(failedFromPrep).toEqual({
      state: 'failed',
      activeTargetId: 'rig-viewport',
      epoch: 1,
      lastReceipt: null,
      failureReason: 'PSO compilation failed',
    });

    const retriedOverride = prepFail.retry('override-viewport');
    expect(retriedOverride).toEqual({
      state: 'preparing',
      activeTargetId: 'override-viewport',
      epoch: 2,
      cause: 'retry',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: null,
    });

    const presentingFail = createPresentationMachine();
    const presented = reachPresenting(presentingFail);
    expect(presentingFail.fail({ epoch: 0, reason: 'stale' })).toBe(presented);
    const failedFromPresenting = presentingFail.fail({
      epoch: 1,
      reason: 'Dual backend fallback failed',
    });
    expect(failedFromPresenting.state).toBe('failed');
    expect(failedFromPresenting.activeTargetId).toBe('rig-viewport');
    if (failedFromPresenting.state === 'failed') {
      expect(failedFromPresenting.failureReason).toBe('Dual backend fallback failed');
    }
    expect(presentingFail.retry().epoch).toBe(2);

    const nonFailed = createPresentationMachine();
    expect(nonFailed.retry('rig-viewport').state).toBe('booting');
    nonFailed.activateTarget('rig-viewport', 'boot');
    const stillBootPrep = nonFailed.retry();
    expect(stillBootPrep.state).toBe('preparing');
    if (stillBootPrep.state === 'preparing') {
      expect(stillBootPrep.cause).toBe('boot');
    }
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

    const receipt: PresentationReceipt = {
      targetId: 'rig-viewport',
      epoch: 1,
      frameToken: 'f1',
    };
    machine.beginUnveil(receipt);
    machine.commitReceipt(receipt);
    expect(seenA).toEqual(['preparing', 'preparing', 'presenting']);

    const disposed = machine.dispose();
    expect(disposed).toEqual({
      state: 'disposed',
      activeTargetId: null,
      epoch: 1,
      lastReceipt: receipt,
      failureReason: null,
    });
    expect(seenA).toEqual(['preparing', 'preparing', 'presenting', 'disposed']);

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
    expect(machine.markDormantNeedsRebuild()).toBe(disposed);
    expect(machine.fail({ reason: 'after dispose', targetId: 'rig-viewport' })).toBe(disposed);
    expect(machine.retry('rig-viewport')).toBe(disposed);
    expect(machine.deactivateTarget({ engineInitialized: false })).toBe(disposed);
    expect(machine.dispose()).toBe(disposed);
    unsubLate();
    expect(lateListener).not.toHaveBeenCalled();
  });

  it('supports Decision 2 Option A hot-frame dirty transitions: activateTarget rebuild, markDormantNeedsRebuild, and deactivateTarget hotFrameClean=false', () => {
    const mRebuild = createPresentationMachine();
    const presented = reachPresenting(mRebuild);
    mRebuild.deactivateTarget({ engineInitialized: true, hotFrameClean: true });
    const activatedRebuild = mRebuild.activateTarget('rig-viewport', 'rebuild');
    expect(activatedRebuild).toEqual({
      state: 'preparing',
      activeTargetId: 'rig-viewport',
      epoch: 2,
      cause: 'rebuild',
      unveiling: false,
      pendingUnveilReceipt: null,
      lastReceipt: presented.lastReceipt,
    });

    const mBootGuard = createPresentationMachine();
    const bootPrep = mBootGuard.activateTarget('rig-viewport', 'rebuild');
    expect(bootPrep.state).toBe('preparing');
    if (bootPrep.state === 'preparing') {
      expect(bootPrep.cause).toBe('boot');
    }

    const mMarkDirty = createPresentationMachine();
    const listener = vi.fn();
    mMarkDirty.subscribe(listener);
    expect(mMarkDirty.markDormantNeedsRebuild().state).toBe('booting');
    const presentedDirty = reachPresenting(mMarkDirty);
    expect(mMarkDirty.markDormantNeedsRebuild()).toBe(presentedDirty);
    const dormantHealthy = mMarkDirty.deactivateTarget({ engineInitialized: true });
    expect(dormantHealthy.state).toBe('dormant');
    if (dormantHealthy.state === 'dormant') {
      expect(dormantHealthy.dormantHealth).toBe('healthy');
    }

    const callsBeforeMark = listener.mock.calls.length;
    const dormantNeedsRebuild = mMarkDirty.markDormantNeedsRebuild();
    expect(dormantNeedsRebuild).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'needs-rebuild',
      lastReceipt: presentedDirty.lastReceipt,
    });
    expect(listener.mock.calls.length).toBe(callsBeforeMark + 1);
    expect(mMarkDirty.markDormantNeedsRebuild()).toBe(dormantNeedsRebuild);
    expect(listener.mock.calls.length).toBe(callsBeforeMark + 1);

    const reactivated = mMarkDirty.activateTarget('rig-viewport', 'activate');
    expect(reactivated.state).toBe('preparing');
    if (reactivated.state === 'preparing') {
      expect(reactivated.cause).toBe('rebuild');
    }

    const mContextLostGuard = createPresentationMachine();
    reachPresenting(mContextLostGuard);
    mContextLostGuard.deactivateTarget({ engineInitialized: true });
    const lost = mContextLostGuard.notifyContextLost();
    expect(mContextLostGuard.markDormantNeedsRebuild()).toBe(lost);
    const failedDormant = mContextLostGuard.fail({ reason: 'fatal context loss' });
    expect(mContextLostGuard.markDormantNeedsRebuild()).toBe(failedDormant);

    const mDirtyFromPresenting = createPresentationMachine();
    const p1 = reachPresenting(mDirtyFromPresenting);
    const d1 = mDirtyFromPresenting.deactivateTarget({
      engineInitialized: true,
      hotFrameClean: false,
    });
    expect(d1).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'needs-rebuild',
      lastReceipt: p1.lastReceipt,
    });

    const mDirtyFromPrepActivate = createPresentationMachine();
    const p2 = reachPresenting(mDirtyFromPrepActivate);
    mDirtyFromPrepActivate.deactivateTarget({ engineInitialized: true, hotFrameClean: true });
    mDirtyFromPrepActivate.activateTarget('rig-viewport', 'activate');
    const d2 = mDirtyFromPrepActivate.deactivateTarget({
      engineInitialized: true,
      hotFrameClean: false,
    });
    expect(d2).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 2,
      dormantHealth: 'needs-rebuild',
      lastReceipt: p2.lastReceipt,
    });

    const mDirtyFromDormantHealthy = createPresentationMachine();
    const p3 = reachPresenting(mDirtyFromDormantHealthy);
    mDirtyFromDormantHealthy.deactivateTarget({ engineInitialized: true, hotFrameClean: true });
    const d3 = mDirtyFromDormantHealthy.deactivateTarget({
      engineInitialized: true,
      hotFrameClean: false,
    });
    expect(d3).toEqual({
      state: 'dormant',
      activeTargetId: null,
      epoch: 1,
      dormantHealth: 'needs-rebuild',
      lastReceipt: p3.lastReceipt,
    });
  });
});

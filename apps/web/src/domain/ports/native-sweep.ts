import type { SweepEventSink, SweepRequestV1, SweepResultV1 } from '@fs01/protocol';
import type { FileSaveResult } from './file-sink';

/**
 * Pure domain port for an external native multi-core sweep runner (structurally
 * satisfied by `platform/desktop/native-sweep.ts`'s `TauriNativeSweepRunner`
 * without `platform` importing `domain`).
 */
export interface NativeSweepRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  startSweep(request: SweepRequestV1, sink: SweepEventSink): Promise<SweepResultV1>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<void>;
  exportParquet(runId: string, suggestedName?: string, directPath?: string): Promise<FileSaveResult>;
  dispose(): Promise<void>;
}

export type NativeSweepRunnerFactory = () => NativeSweepRunner;

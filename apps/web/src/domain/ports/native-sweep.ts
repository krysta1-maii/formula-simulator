import type { SweepEventSink, SweepRequestV1, SweepResultV1 } from '@fs01/protocol';
import type { FileSaveResult } from './file-sink';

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

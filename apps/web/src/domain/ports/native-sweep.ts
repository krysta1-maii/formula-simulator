import type { SweepEventSink, SweepRequest, SweepResult } from '@fs01/protocol';
import type { FileSaveResult } from './file-sink';

export interface NativeSweepRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  readonly supportsParquetExport?: boolean;
  startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<void>;
  exportParquet(runId: string, suggestedName?: string, directPath?: string): Promise<FileSaveResult>;
  dispose(): Promise<void>;
}

export type NativeSweepRunnerFactory = () => NativeSweepRunner;

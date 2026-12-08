declare module '@fs01/wasm-bg' {
  export function __wbg_set_wasm(exports: WebAssembly.Exports): void;
  export function init(): number;
  export function create_episode_job(requestJson: string): number;
  export function step_episode_job(
    jobId: number,
    chunkSamples: number,
    outFrames?: Float64Array | null,
    outTelemetry?: Float64Array | null,
  ): string;
  export function finish_episode_job(jobId: number): Uint8Array;
  export function cancel_episode_job(jobId: number): boolean;
}

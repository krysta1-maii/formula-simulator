declare module '*fs01_wasm_bg.js' {
  export function __wbg_set_wasm(exports: WebAssembly.Exports): void;
  export function init(): number;
  export function evaluate_feasibility_and_slices(request_json: string): string;
  export function compute_input_hash(
    input_json: string,
    step_hz?: number | null,
    seed?: number | null,
  ): string;
  export function create_episode_job(request_json: string): number;
  export function step_episode_job(
    job_id: number,
    chunk_samples: number,
    out_frames?: Float64Array | null,
    out_telemetry?: Float64Array | null,
  ): string;
  export function finish_episode_job(job_id: number): Uint8Array;
  export function cancel_episode_job(job_id: number): boolean;
  export function export_episode_replay(request_json: string): Uint8Array;
  export function decode_replay_to_episode_bundle(
    bytes: Uint8Array | number[],
    episode_epoch: number,
    file_name?: string | null,
  ): Uint8Array;
  export function run_self_tests(
    input_json: string,
    step_hz?: number | null,
    seed?: number | null,
  ): string;
  export function run_sweep(request_json: string): string;
  export function sweep_template(request_json: string, input_hash?: string | null): string;
  export function prepare_sweep_grid(request_json: string, input_hash?: string | null): number;
  export function run_sweep_cell_into(
    grid_handle: number,
    cell_index: number,
    out: Float64Array,
  ): number;
  export function dispose_sweep_grid(grid_handle: number): boolean;
  export function cancel_sweep(run_id: string): boolean;
  export function run_preset_comparison(request_json: string): Uint8Array;
}

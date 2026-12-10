#![recursion_limit = "256"]

mod bindings;
mod episode;
mod error;
mod frame;
mod sweep;
mod telemetry;

pub use episode::{
    cancel_episode_job, compute_input_hash, create_episode_job, decode_replay_to_episode_bundle,
    evaluate_feasibility_and_slices, export_episode_replay, finish_episode_job,
    run_preset_comparison, run_self_tests, step_episode_job_into, step_episode_job_with,
};
pub use error::{
    checked_opt_step_hz, checked_safe_u32, checked_safe_u64, ApiError, ApiResult, MAX_SAFE_INTEGER,
    MAX_SAFE_SEED, PROTOCOL_VERSION,
};
pub use frame::{
    write_frame, write_frame_into, write_frame_pair_words_into, write_frame_words_into,
    FrameExtensionBuffer, FramePair, FrameTransportBuffer, CORE_FRAME_BYTES,
    CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES,
    FRAME_PAIR_SCALAR_COUNT,
};
pub use sweep::{
    cancel_sweep, dispose_sweep_grid, prepare_sweep_grid, run_sweep, run_sweep_cell_into_slice,
    sweep_template,
};
pub use telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

#[must_use]
pub const fn init() -> u32 {
    PROTOCOL_VERSION
}

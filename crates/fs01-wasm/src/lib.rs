#![recursion_limit = "256"]

//! Deterministic FS-01 simulation instances and fixed-layout frame transport.
//!
//! Frame stepping writes 144 core and 30 extension binary64 scalars directly
//! into caller-owned storage. JSON is confined to initialization, configuration,
//! trim, and explicit snapshot/sweep boundaries; it is never used per frame.

mod bindings;
mod episode;
mod frame;
mod instance;
mod registry;
mod replay_codec;
mod snapshot;
mod sweep;
mod telemetry;

pub use episode::{
    cancel_episode_job, create_episode_job, decode_replay_to_episode_bundle,
    export_episode_replay, finish_episode_job, run_self_tests_for_config, step_episode_job_into,
    step_episode_job_with,
};

pub use frame::{
    write_frame, write_frame_into, write_frame_pair_words_into, FrameExtensionBuffer, FramePair,
    FrameTransportBuffer, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_BYTES,
    EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES, FRAME_PAIR_SCALAR_COUNT,
};
pub use instance::{ApiError, ApiResult};
pub use registry::{
    capture_snapshot, close_replay, configure, copy_frame, create_instance, dispose,
    drain_telemetry_samples, export_replay, init, instance_info, live_sample_count, open_replay,
    open_replay_bytes, pending_telemetry_sample_count, plan_step, read_replay_series,
    replay_sample_count, reset, reset_dynamics, run_preset_comparison, run_self_tests, seek_replay,
    set_input, static_features, step, step_backward, step_forward, sweep_apply, trim,
};
pub use sweep::{
    cancel, dispose_sweep_grid, prepare_sweep_cell, prepare_sweep_cell_detached,
    prepare_sweep_grid_detached, register_sweep_result_packed as register_sweep_result, run_sweep,
    run_sweep_cell, run_sweep_cell_detached, run_sweep_cell_into_slice, run_sweep_cell_standalone,
    sweep_template, sweep_template_detached, sweep_template_standalone,
};
pub use telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

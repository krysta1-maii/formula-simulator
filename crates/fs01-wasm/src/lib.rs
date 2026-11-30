#![recursion_limit = "256"]

//! Deterministic FS-01 simulation instances and fixed-layout frame transport.
//!
//! Frame stepping writes 144 core and 30 extension binary64 scalars directly
//! into caller-owned storage. JSON is confined to initialization, configuration,
//! trim, and explicit snapshot/sweep boundaries; it is never used per frame.

mod bindings;
mod frame;
mod instance;
mod registry;
mod snapshot;
mod sweep;

pub use frame::{
    write_frame, write_frame_into, FrameExtensionBuffer, FramePair, FrameTransportBuffer,
    CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT,
    FRAME_PAIR_BYTES,
};
pub use instance::{ApiError, ApiResult};
pub use registry::{
    capture_snapshot, close_replay, configure, copy_frame, create_instance, dispose, init,
    instance_info, open_replay, plan_step, reset, reset_dynamics, seek_replay, set_input, step,
    step_backward, step_forward, sweep_apply, trim,
};
pub use sweep::{
    cancel, dispose_sweep_grid, prepare_sweep_cell, prepare_sweep_cell_detached,
    prepare_sweep_grid_detached, register_sweep_result_packed as register_sweep_result, run_sweep,
    run_sweep_cell, run_sweep_cell_detached, run_sweep_cell_into_slice, run_sweep_cell_standalone,
    sweep_template, sweep_template_detached, sweep_template_standalone,
};

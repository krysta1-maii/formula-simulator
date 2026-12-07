#![cfg(target_arch = "wasm32")]

use js_sys::{Float64Array, Object, Reflect};
use wasm_bindgen::{prelude::*, JsCast};

#[inline(never)]
pub(crate) fn copy_f64_from_js(dst: &mut [f64], src: &Float64Array) {
    let mem: js_sys::WebAssembly::Memory = wasm_bindgen::memory().unchecked_into();
    let view = Float64Array::new_with_byte_offset_and_length(
        &mem.buffer(),
        dst.as_mut_ptr() as u32,
        dst.len() as u32,
    );
    view.set(src, 0);
}

#[inline(never)]
pub(crate) fn copy_f64_to_js_at(dst: &Float64Array, dst_offset: u32, src: &[f64]) {
    let mem: js_sys::WebAssembly::Memory = wasm_bindgen::memory().unchecked_into();
    let view = Float64Array::new_with_byte_offset_and_length(
        &mem.buffer(),
        src.as_ptr() as u32,
        src.len() as u32,
    );
    dst.set(&view, dst_offset);
}

#[inline(never)]
pub(crate) fn copy_f64_to_js(dst: &Float64Array, src: &[f64]) {
    copy_f64_to_js_at(dst, 0, src);
}

use crate::{
    frame::{CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_SCALAR_COUNT},
    instance::ApiError,
    registry,
};

#[inline(never)]
fn error_value(error: ApiError) -> JsValue {
    let object = Object::new();
    let _ = Reflect::set(
        &object,
        &JsValue::from_str("code"),
        &JsValue::from_str(error.code),
    );
    let _ = Reflect::set(
        &object,
        &JsValue::from_str("message"),
        &JsValue::from_str(&error.message),
    );
    let _ = Reflect::set(
        &object,
        &JsValue::from_str("fatal"),
        &JsValue::from_bool(error.is_fatal()),
    );
    object.into()
}

#[inline(never)]
fn invalid_frame(message: &'static str) -> JsValue {
    error_value(ApiError::new("E_BAD_MESSAGE", message))
}

#[inline(never)]
fn str_js(result: crate::instance::ApiResult<String>) -> Result<String, JsValue> {
    result.map_err(error_value)
}

#[inline(never)]
fn u32_js(result: crate::instance::ApiResult<u32>) -> Result<u32, JsValue> {
    result.map_err(error_value)
}

#[wasm_bindgen(js_name = init)]
pub fn wasm_init() -> u32 {
    registry::init()
}

#[wasm_bindgen(js_name = create_instance)]
pub fn wasm_create_instance(
    config_json: &str,
    step_hz: u32,
    seed: f64,
    record_replay: Option<bool>,
) -> Result<u32, JsValue> {
    let seed = crate::instance::checked_seed(seed).map_err(error_value)?;
    u32_js(registry::create_instance_with_replay(
        config_json,
        step_hz,
        seed,
        record_replay.unwrap_or(true),
    ))
}

#[wasm_bindgen(js_name = instance_info)]
pub fn wasm_instance_info(handle: u32) -> Result<String, JsValue> {
    str_js(registry::instance_info(handle))
}

#[wasm_bindgen(js_name = static_features)]
pub fn wasm_static_features(handle: u32) -> Result<String, JsValue> {
    str_js(registry::static_features(handle))
}

#[wasm_bindgen(js_name = run_self_tests)]
pub fn wasm_run_self_tests(
    handle: u32,
    expected_json: Option<String>,
) -> Result<String, JsValue> {
    str_js(registry::run_self_tests(handle, expected_json.as_deref()))
}

#[wasm_bindgen(js_name = pending_telemetry_sample_count)]
pub fn wasm_pending_telemetry_sample_count(handle: u32) -> Result<u32, JsValue> {
    u32_js(registry::pending_telemetry_sample_count(handle))
}

#[wasm_bindgen(js_name = live_sample_count)]
pub fn wasm_live_sample_count(handle: u32) -> Result<u32, JsValue> {
    u32_js(registry::live_sample_count(handle))
}

#[wasm_bindgen(js_name = drain_telemetry_samples)]
pub fn wasm_drain_telemetry_samples(handle: u32, out: &Float64Array) -> Result<u32, JsValue> {
    let max_samples = (out.length() as usize) / crate::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;
    if max_samples == 0 {
        return Ok(0);
    }
    u32_js(registry::with_instance_mut(handle, |instance| {
        Ok(instance.drain_telemetry_slices(max_samples, |first, second| {
            if !first.is_empty() {
                copy_f64_to_js_at(out, 0, first);
            }
            if !second.is_empty() {
                copy_f64_to_js_at(out, first.len() as u32, second);
            }
        }))
    }))
}

#[wasm_bindgen(js_name = export_replay)]
pub fn wasm_export_replay(
    handle: u32,
    options_json: Option<String>,
) -> Result<Vec<u8>, JsValue> {
    registry::export_replay(handle, options_json.as_deref()).map_err(error_value)
}

#[wasm_bindgen(js_name = open_replay_bytes)]
pub fn wasm_open_replay_bytes(
    handle: u32,
    request_json: &str,
    bytes: &[u8],
) -> Result<String, JsValue> {
    str_js(registry::open_replay_bytes(handle, request_json, bytes))
}

#[wasm_bindgen(js_name = replay_sample_count)]
pub fn wasm_replay_sample_count(handle: u32, replay_session_id: &str) -> Result<u32, JsValue> {
    u32_js(registry::replay_sample_count(handle, replay_session_id))
}

#[wasm_bindgen(js_name = read_replay_series)]
pub fn wasm_read_replay_series(
    handle: u32,
    replay_session_id: &str,
    out_words: &Float64Array,
) -> Result<String, JsValue> {
    let sample_count = u32_js(registry::replay_sample_count(handle, replay_session_id))? as usize;
    let expected_words = sample_count * crate::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;
    if out_words.length() as usize != expected_words {
        return Err(invalid_frame(
            "read_replay_series view must contain exactly sampleCount * 84 f64 slots",
        ));
    }
    let mut buf = vec![0.0_f64; expected_words];
    let meta = str_js(registry::read_replay_series(handle, replay_session_id, &mut buf))?;
    if !buf.is_empty() {
        copy_f64_to_js(out_words, &buf);
    }
    Ok(meta)
}

#[wasm_bindgen(js_name = trim)]
pub fn wasm_trim(handle: u32) -> Result<String, JsValue> {
    str_js(registry::trim(handle))
}

#[wasm_bindgen(js_name = configure)]
pub fn wasm_configure(
    handle: u32,
    patch_json: &str,
    expected_geometry_revision: f64,
    expected_setup_revision: f64,
) -> Result<String, JsValue> {
    str_js(registry::configure(
        handle,
        patch_json,
        expected_geometry_revision,
        expected_setup_revision,
    ))
}

#[wasm_bindgen(js_name = set_input)]
pub fn wasm_set_input(handle: u32, patch_json: &str) -> Result<String, JsValue> {
    str_js(registry::set_input(handle, patch_json))
}

#[wasm_bindgen(js_name = step)]
pub fn wasm_step(handle: u32, substeps: u32) -> Result<u32, JsValue> {
    u32_js(registry::step(handle, substeps))
}

#[wasm_bindgen(js_name = plan_step)]
pub fn wasm_plan_step(handle: u32, frame_dt_seconds: f64) -> Result<u32, JsValue> {
    u32_js(registry::plan_step(handle, frame_dt_seconds))
}

/// Copies one already committed pair into caller-owned, preallocated views.
/// No JSON, JS object conversion, structured clone, or Rust heap allocation is
/// performed on this path.
#[wasm_bindgen(js_name = export_frame)]
pub fn wasm_export_frame(
    handle: u32,
    core: &Float64Array,
    extension: &Float64Array,
) -> Result<f64, JsValue> {
    if core.length() != CORE_FRAME_SCALAR_COUNT as u32 {
        return Err(invalid_frame(
            "core view must contain exactly 144 f64 slots",
        ));
    }
    if extension.length() != EXTENSION_FRAME_SCALAR_COUNT as u32 {
        return Err(invalid_frame(
            "extension view must contain exactly 30 f64 slots",
        ));
    }
    registry::with_instance(handle, |instance| {
        copy_f64_to_js(core, instance.frame_core());
        copy_f64_to_js(extension, instance.frame_ext());
        Ok(instance.frame_core()[0])
    })
    .map_err(error_value)
}

#[wasm_bindgen(js_name = core_frame_ptr)]
pub fn wasm_core_frame_ptr(handle: u32) -> Result<u32, JsValue> {
    u32_js(registry::with_instance(handle, |instance| {
        Ok(instance.frame_core().as_ptr() as u32)
    }))
}

#[wasm_bindgen(js_name = extension_frame_ptr)]
pub fn wasm_extension_frame_ptr(handle: u32) -> Result<u32, JsValue> {
    u32_js(registry::with_instance(handle, |instance| {
        Ok(instance.frame_ext().as_ptr() as u32)
    }))
}

#[wasm_bindgen(js_name = capture_snapshot)]
pub fn wasm_capture_snapshot(handle: u32) -> Result<String, JsValue> {
    str_js(registry::capture_snapshot(handle))
}

#[wasm_bindgen(js_name = open_replay)]
pub fn wasm_open_replay(handle: u32, request_json: &str) -> Result<String, JsValue> {
    str_js(registry::open_replay(handle, request_json))
}

#[wasm_bindgen(js_name = seek_replay)]
pub fn wasm_seek_replay(
    handle: u32,
    replay_session_id: &str,
    sample_index: u32,
) -> Result<String, JsValue> {
    str_js(registry::seek_replay(handle, replay_session_id, sample_index))
}

#[wasm_bindgen(js_name = close_replay)]
pub fn wasm_close_replay(handle: u32, replay_session_id: &str) -> Result<String, JsValue> {
    str_js(registry::close_replay(handle, replay_session_id))
}

#[wasm_bindgen(js_name = step_forward)]
pub fn wasm_step_forward(handle: u32, replay_session_id: &str) -> Result<String, JsValue> {
    str_js(registry::step_forward(handle, replay_session_id))
}

#[wasm_bindgen(js_name = step_backward)]
pub fn wasm_step_backward(handle: u32, replay_session_id: &str) -> Result<String, JsValue> {
    str_js(registry::step_backward(handle, replay_session_id))
}

#[wasm_bindgen(js_name = sweep_apply)]
pub fn wasm_sweep_apply(handle: u32, request_json: &str) -> Result<String, JsValue> {
    str_js(registry::sweep_apply(handle, request_json))
}

#[wasm_bindgen(js_name = reset)]
pub fn wasm_reset(handle: u32) -> Result<String, JsValue> {
    str_js(registry::reset(handle))
}

#[wasm_bindgen(js_name = resetDynamics)]
pub fn wasm_reset_dynamics(handle: u32) -> Result<String, JsValue> {
    str_js(registry::reset_dynamics(handle))
}

#[wasm_bindgen(js_name = run_sweep)]
pub fn wasm_run_sweep(handle: u32, request_json: &str) -> Result<String, JsValue> {
    str_js(crate::sweep::run_sweep(handle, request_json))
}

#[wasm_bindgen(js_name = run_sweep_cell)]
pub fn wasm_run_sweep_cell(
    handle: u32,
    request_json: &str,
    cell_index: u32,
) -> Result<String, JsValue> {
    str_js(crate::sweep::run_sweep_cell(handle, request_json, cell_index))
}

#[wasm_bindgen(js_name = sweep_template)]
pub fn wasm_sweep_template(handle: u32, request_json: &str) -> Result<String, JsValue> {
    str_js(crate::sweep::sweep_template(handle, request_json))
}

#[wasm_bindgen(js_name = sweep_template_standalone)]
pub fn wasm_sweep_template_standalone(handle: u32, request_json: &str) -> Result<String, JsValue> {
    str_js(crate::sweep::sweep_template_standalone(handle, request_json))
}

#[wasm_bindgen(js_name = run_sweep_cell_standalone)]
pub fn wasm_run_sweep_cell_standalone(
    handle: u32,
    request_json: &str,
    cell_index: u32,
) -> Result<String, JsValue> {
    str_js(crate::sweep::run_sweep_cell_standalone(
        handle,
        request_json,
        cell_index,
    ))
}

#[wasm_bindgen(js_name = sweep_template_detached)]
pub fn wasm_sweep_template_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> Result<String, JsValue> {
    str_js(crate::sweep::sweep_template_detached(
        request_json,
        physics_hash,
        experiment_hash,
    ))
}

#[wasm_bindgen(js_name = run_sweep_cell_detached)]
pub fn wasm_run_sweep_cell_detached(
    request_json: &str,
    cell_index: u32,
    physics_hash: &str,
    experiment_hash: &str,
) -> Result<String, JsValue> {
    str_js(crate::sweep::run_sweep_cell_detached(
        request_json,
        cell_index,
        physics_hash,
        experiment_hash,
    ))
}

#[wasm_bindgen(js_name = register_sweep_result)]
pub fn wasm_register_sweep_result(
    handle: u32,
    request_json: &str,
    run_id: &str,
    status_code: u32,
    completed_count: u32,
    packed_words: &Float64Array,
) -> Result<bool, JsValue> {
    let len = crate::sweep::check_packed_sweep_len(packed_words.length() as usize)
        .map_err(error_value)?;
    let mut words = vec![0.0_f64; len];
    copy_f64_from_js(&mut words, packed_words);
    crate::sweep::register_sweep_result_packed(
        handle,
        request_json,
        run_id,
        status_code,
        completed_count,
        &words,
    )
    .map_err(error_value)
}

#[wasm_bindgen(js_name = prepare_sweep_cell)]
pub fn wasm_prepare_sweep_cell(handle: u32, request_json: &str) -> Result<bool, JsValue> {
    crate::sweep::prepare_sweep_cell(handle, request_json).map_err(error_value)
}

#[wasm_bindgen(js_name = prepare_sweep_cell_detached)]
pub fn wasm_prepare_sweep_cell_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> Result<bool, JsValue> {
    crate::sweep::prepare_sweep_cell_detached(request_json, physics_hash, experiment_hash)
        .map_err(error_value)
}

#[wasm_bindgen(js_name = prepare_sweep_grid_detached)]
pub fn wasm_prepare_sweep_grid_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> Result<u32, JsValue> {
    crate::sweep::prepare_sweep_grid_detached(request_json, physics_hash, experiment_hash)
        .map_err(error_value)
}

#[wasm_bindgen(js_name = run_sweep_cell_into)]
pub fn wasm_run_sweep_cell_into(
    grid_handle: u32,
    cell_index: u32,
    out: &Float64Array,
) -> Result<u32, JsValue> {
    let mut buf = [0.0_f64; 16];
    let len = (out.length() as usize).min(buf.len());
    let written = crate::sweep::run_sweep_cell_into_slice(grid_handle, cell_index, &mut buf[..len])
        .map_err(error_value)?;
    copy_f64_to_js(out, &buf[..written as usize]);
    Ok(written)
}

#[wasm_bindgen(js_name = dispose_sweep_grid)]
pub fn wasm_dispose_sweep_grid(grid_handle: u32) -> bool {
    crate::sweep::dispose_sweep_grid(grid_handle)
}

#[wasm_bindgen(js_name = run_preset_comparison)]
pub fn wasm_run_preset_comparison(request_json: &str) -> Result<Vec<u8>, JsValue> {
    registry::run_preset_comparison(request_json).map_err(error_value)
}

#[wasm_bindgen(js_name = create_episode_job)]
pub fn wasm_create_episode_job(request_json: &str) -> Result<u32, JsValue> {
    u32_js(crate::episode::create_episode_job(request_json))
}

#[wasm_bindgen(js_name = step_episode_job)]
pub fn wasm_step_episode_job(
    job_id: u32,
    chunk_samples: u32,
    out_frames: Option<Float64Array>,
    out_telemetry: Option<Float64Array>,
) -> Result<String, JsValue> {
    let frame_stride = crate::frame::FRAME_PAIR_SCALAR_COUNT;
    let tel_stride = crate::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;
    let frames_cap = out_frames
        .as_ref()
        .map_or(usize::MAX, |a| (a.length() as usize) / frame_stride);
    let tel_cap = out_telemetry
        .as_ref()
        .map_or(usize::MAX, |a| (a.length() as usize) / tel_stride);
    if out_frames.is_some() && frames_cap == 0 && chunk_samples > 0 {
        return Err(invalid_frame(
            "step_episode_job out_frames must hold at least 174 f64 slots",
        ));
    }
    if out_telemetry.is_some() && tel_cap == 0 && chunk_samples > 0 {
        return Err(invalid_frame(
            "step_episode_job out_telemetry must hold at least 84 f64 slots",
        ));
    }
    let effective = (chunk_samples as usize).min(frames_cap).min(tel_cap);
    str_js(crate::episode::step_episode_job_with(
        job_id,
        effective,
        |frames, telemetry| {
            if let Some(dst) = out_frames.as_ref() {
                if !frames.is_empty() {
                    copy_f64_to_js(dst, frames);
                }
            }
            if let Some(dst) = out_telemetry.as_ref() {
                if !telemetry.is_empty() {
                    copy_f64_to_js(dst, telemetry);
                }
            }
        },
    ))
}

#[wasm_bindgen(js_name = finish_episode_job)]
pub fn wasm_finish_episode_job(job_id: u32) -> Result<Vec<u8>, JsValue> {
    crate::episode::finish_episode_job(job_id).map_err(error_value)
}

#[wasm_bindgen(js_name = cancel_episode_job)]
pub fn wasm_cancel_episode_job(job_id: u32) -> bool {
    crate::episode::cancel_episode_job(job_id)
}

#[wasm_bindgen(js_name = decode_replay_to_episode_bundle)]
pub fn wasm_decode_replay_to_episode_bundle(
    bytes: &[u8],
    episode_epoch: f64,
    file_name: Option<String>,
) -> Result<Vec<u8>, JsValue> {
    let epoch = crate::instance::checked_seed(episode_epoch).map_err(error_value)?;
    crate::episode::decode_replay_to_episode_bundle(bytes, epoch, file_name.as_deref())
        .map_err(error_value)
}

#[wasm_bindgen(js_name = run_self_tests_for_config)]
pub fn wasm_run_self_tests_for_config(
    config_json: &str,
    expected_json: Option<String>,
) -> Result<String, JsValue> {
    str_js(crate::episode::run_self_tests_for_config(
        config_json,
        expected_json.as_deref(),
    ))
}

#[wasm_bindgen(js_name = cancel)]
pub fn wasm_cancel(run_id: &str) -> Result<bool, JsValue> {
    crate::sweep::cancel(run_id).map_err(error_value)
}

#[wasm_bindgen(js_name = dispose)]
pub fn wasm_dispose(handle: u32) -> bool {
    registry::dispose(handle)
}

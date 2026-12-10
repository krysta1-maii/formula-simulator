#![cfg(target_arch = "wasm32")]

use js_sys::{Float64Array, Object, Reflect};
use wasm_bindgen::{prelude::*, JsCast};

use crate::{
    episode,
    error::{
        checked_opt_step_hz, checked_safe_u32, checked_safe_u64, ApiError, ApiResult,
        PROTOCOL_VERSION,
    },
    frame::FRAME_PAIR_SCALAR_COUNT,
    sweep,
    telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
};

#[inline(never)]
fn copy_f64_to_js_at(dst: &Float64Array, dst_offset: u32, src: &[f64]) {
    let mem: js_sys::WebAssembly::Memory = wasm_bindgen::memory().unchecked_into();
    let view = Float64Array::new_with_byte_offset_and_length(
        &mem.buffer(),
        src.as_ptr() as u32,
        src.len() as u32,
    );
    dst.set(&view, dst_offset);
}

#[inline(never)]
fn copy_f64_to_js(dst: &Float64Array, src: &[f64]) {
    copy_f64_to_js_at(dst, 0, src);
}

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
fn invalid_view(message: &'static str) -> JsValue {
    error_value(ApiError::msg("E_BAD_MESSAGE", message))
}

#[inline(never)]
fn str_js(result: ApiResult<String>) -> Result<String, JsValue> {
    result.map_err(error_value)
}

#[inline(never)]
fn u32_js(result: ApiResult<u32>) -> Result<u32, JsValue> {
    result.map_err(error_value)
}

#[inline(never)]
fn bytes_js(result: ApiResult<Vec<u8>>) -> Result<Vec<u8>, JsValue> {
    result.map_err(error_value)
}

#[wasm_bindgen(js_name = init)]
pub fn wasm_init() -> u32 {
    PROTOCOL_VERSION
}

#[wasm_bindgen(js_name = evaluate_feasibility_and_slices)]
pub fn wasm_evaluate_feasibility_and_slices(request_json: &str) -> Result<String, JsValue> {
    str_js(episode::evaluate_feasibility_and_slices(request_json))
}

#[wasm_bindgen(js_name = compute_input_hash)]
pub fn wasm_compute_input_hash(
    input_json: &str,
    step_hz: Option<f64>,
    seed: Option<f64>,
) -> Result<String, JsValue> {
    let step_hz_u32 = checked_opt_step_hz(step_hz).map_err(error_value)?;
    let seed_u64 = match seed {
        Some(v) => checked_safe_u64(v, "seed").map_err(error_value)?,
        None => 0,
    };
    str_js(episode::compute_input_hash(
        input_json,
        step_hz_u32,
        seed_u64,
    ))
}

#[wasm_bindgen(js_name = create_episode_job)]
pub fn wasm_create_episode_job(request_json: &str) -> Result<u32, JsValue> {
    u32_js(episode::create_episode_job(request_json))
}

#[wasm_bindgen(js_name = step_episode_job)]
pub fn wasm_step_episode_job(
    job_id: u32,
    chunk_samples: f64,
    out_frames: Option<Float64Array>,
    out_telemetry: Option<Float64Array>,
) -> Result<String, JsValue> {
    let chunk_samples_u32 = checked_safe_u32(chunk_samples, "chunkSamples").map_err(error_value)?;
    let frames_cap = out_frames
        .as_ref()
        .map_or(usize::MAX, |a| (a.length() as usize) / FRAME_PAIR_SCALAR_COUNT);
    let tel_cap = out_telemetry
        .as_ref()
        .map_or(usize::MAX, |a| (a.length() as usize) / TELEMETRY_SAMPLE_SCALAR_COUNT);
    if out_frames.is_some() && frames_cap == 0 && chunk_samples_u32 > 0 {
        return Err(invalid_view(
            "step_episode_job out_frames must hold at least 174 f64 slots",
        ));
    }
    if out_telemetry.is_some() && tel_cap == 0 && chunk_samples_u32 > 0 {
        return Err(invalid_view(
            "step_episode_job out_telemetry must hold at least 84 f64 slots",
        ));
    }
    let effective = (chunk_samples_u32 as usize).min(frames_cap).min(tel_cap);
    str_js(episode::step_episode_job_selected(
        job_id,
        effective,
        out_frames.is_some(),
        out_telemetry.is_some(),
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
    bytes_js(episode::finish_episode_job(job_id))
}

#[wasm_bindgen(js_name = cancel_episode_job)]
pub fn wasm_cancel_episode_job(job_id: u32) -> bool {
    episode::cancel_episode_job(job_id)
}

#[wasm_bindgen(js_name = export_episode_replay)]
pub fn wasm_export_episode_replay(request_json: &str) -> Result<Vec<u8>, JsValue> {
    bytes_js(episode::export_episode_replay(request_json))
}

#[wasm_bindgen(js_name = decode_replay_to_episode_bundle)]
pub fn wasm_decode_replay_to_episode_bundle(
    bytes: &[u8],
    episode_epoch: f64,
    file_name: Option<String>,
) -> Result<Vec<u8>, JsValue> {
    let epoch = checked_safe_u64(episode_epoch, "episodeEpoch").map_err(error_value)?;
    bytes_js(episode::decode_replay_to_episode_bundle(
        bytes,
        epoch,
        file_name.as_deref(),
    ))
}

#[wasm_bindgen(js_name = run_self_tests)]
pub fn wasm_run_self_tests(
    input_json: &str,
    step_hz: Option<f64>,
    seed: Option<f64>,
) -> Result<String, JsValue> {
    let step_hz_u32 = checked_opt_step_hz(step_hz).map_err(error_value)?;
    let seed_u64 = match seed {
        Some(v) => checked_safe_u64(v, "seed").map_err(error_value)?,
        None => 0,
    };
    str_js(episode::run_self_tests(
        input_json,
        step_hz_u32,
        seed_u64,
    ))
}

#[wasm_bindgen(js_name = run_sweep)]
pub fn wasm_run_sweep(request_json: &str) -> Result<String, JsValue> {
    str_js(sweep::run_sweep(request_json))
}

#[wasm_bindgen(js_name = sweep_template)]
pub fn wasm_sweep_template(
    request_json: &str,
    input_hash: Option<String>,
) -> Result<String, JsValue> {
    str_js(sweep::sweep_template(request_json, input_hash.as_deref()))
}

#[wasm_bindgen(js_name = prepare_sweep_grid)]
pub fn wasm_prepare_sweep_grid(
    request_json: &str,
    input_hash: Option<String>,
) -> Result<u32, JsValue> {
    u32_js(sweep::prepare_sweep_grid(
        request_json,
        input_hash.as_deref(),
    ))
}

#[wasm_bindgen(js_name = run_sweep_cell_into)]
pub fn wasm_run_sweep_cell_into(
    grid_handle: u32,
    cell_index: u32,
    out: &Float64Array,
) -> Result<u32, JsValue> {
    let mut buf = [0.0_f64; 16];
    let len = (out.length() as usize).min(buf.len());
    let written =
        sweep::run_sweep_cell_into_slice(grid_handle, cell_index, &mut buf[..len])
            .map_err(error_value)?;
    copy_f64_to_js(out, &buf[..written as usize]);
    Ok(written)
}

#[wasm_bindgen(js_name = dispose_sweep_grid)]
pub fn wasm_dispose_sweep_grid(grid_handle: u32) -> bool {
    sweep::dispose_sweep_grid(grid_handle)
}

#[wasm_bindgen(js_name = cancel_sweep)]
pub fn wasm_cancel_sweep(run_id: &str) -> Result<bool, JsValue> {
    sweep::cancel_sweep(run_id).map_err(error_value)
}

#[wasm_bindgen(js_name = run_preset_comparison)]
pub fn wasm_run_preset_comparison(request_json: &str) -> Result<Vec<u8>, JsValue> {
    bytes_js(episode::run_preset_comparison(request_json))
}

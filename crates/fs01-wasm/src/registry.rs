use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};

use crate::{
    frame::{CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_SCALAR_COUNT},
    instance::{ApiError, ApiResult, SimInstance, PROTOCOL_VERSION},
};

#[derive(Default)]
struct Registry {
    initialized: bool,
    instances: Vec<(u32, Box<SimInstance>)>,
}

thread_local! {
    static REGISTRY: RefCell<Registry> = const {
        RefCell::new(Registry {
            initialized: false,
            instances: Vec::new(),
        })
    };
}

#[cold]
#[inline(never)]
fn borrow_err() -> ApiError {
    ApiError::msg("E_INTERNAL", "registry borrow conflict")
}

#[inline(never)]
fn with_registry_dyn(f: &mut dyn FnMut(&Registry)) -> ApiResult<()> {
    REGISTRY.with(|registry| {
        let guard = registry.try_borrow().map_err(|_| borrow_err())?;
        f(&guard);
        Ok(())
    })
}

#[inline(never)]
fn with_registry_mut_dyn(f: &mut dyn FnMut(&mut Registry)) -> ApiResult<()> {
    REGISTRY.with(|registry| {
        let mut guard = registry.try_borrow_mut().map_err(|_| borrow_err())?;
        f(&mut guard);
        Ok(())
    })
}

fn with_registry<R>(mut f: impl FnMut(&Registry) -> ApiResult<R>) -> ApiResult<R> {
    let mut out: Option<ApiResult<R>> = None;
    with_registry_dyn(&mut |registry| {
        out = Some(f(registry));
    })?;
    out.unwrap_or_else(|| Err(borrow_err()))
}

fn with_registry_mut<R>(mut f: impl FnMut(&mut Registry) -> ApiResult<R>) -> ApiResult<R> {
    let mut out: Option<ApiResult<R>> = None;
    with_registry_mut_dyn(&mut |registry| {
        out = Some(f(registry));
    })?;
    out.unwrap_or_else(|| Err(borrow_err()))
}

#[inline(never)]
fn call_ref_str(handle: u32, f: fn(&SimInstance, u32) -> String) -> ApiResult<String> {
    with_instance(handle, |instance| Ok(f(instance, handle)))
}

#[inline(never)]
fn call_mut_str0(handle: u32, f: fn(&mut SimInstance) -> ApiResult<String>) -> ApiResult<String> {
    with_instance_mut(handle, f)
}

#[inline(never)]
fn call_mut_str1(
    handle: u32,
    arg: &str,
    f: fn(&mut SimInstance, &str) -> ApiResult<String>,
) -> ApiResult<String> {
    with_instance_mut(handle, |instance| f(instance, arg))
}

#[inline(never)]
fn find_instance(instances: &[(u32, Box<SimInstance>)], handle: u32) -> ApiResult<&SimInstance> {
    instances
        .iter()
        .find(|(id, _)| *id == handle)
        .map(|(_, inst)| inst.as_ref())
        .ok_or_else(|| ApiError::new("E_DISPOSED", "instance is not live"))
}

#[inline(never)]
fn find_instance_mut(
    instances: &mut [(u32, Box<SimInstance>)],
    handle: u32,
) -> ApiResult<&mut SimInstance> {
    instances
        .iter_mut()
        .find(|(id, _)| *id == handle)
        .map(|(_, inst)| inst.as_mut())
        .ok_or_else(|| ApiError::new("E_DISPOSED", "instance is not live"))
}

pub fn init() -> u32 {
    let _ = with_registry_mut(|registry| {
        registry.initialized = true;
        Ok(())
    });
    PROTOCOL_VERSION
}

fn ensure_initialized(registry: &mut Registry) {
    registry.initialized = true;
}

fn allocate_handle() -> u32 {
    static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);
    loop {
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
        if handle != 0 {
            return handle;
        }
    }
}

pub fn create_instance(config_json: &str, step_hz: u32, seed: u64) -> ApiResult<u32> {
    create_instance_with_replay(config_json, step_hz, seed, true)
}

#[inline(never)]
pub fn create_instance_with_replay(
    config_json: &str,
    step_hz: u32,
    seed: u64,
    record_replay: bool,
) -> ApiResult<u32> {
    let mut instance = Some(Box::new(SimInstance::from_json_with_replay(
        config_json,
        step_hz,
        seed,
        record_replay,
    )?));
    with_registry_mut(|registry| {
        ensure_initialized(registry);
        let mut handle = allocate_handle();
        while registry.instances.iter().any(|(id, _)| *id == handle) {
            handle = allocate_handle();
        }
        if let Some(inst) = instance.take() {
            registry.instances.push((handle, inst));
        }
        Ok(handle)
    })
}

#[inline(never)]
fn with_instance_dyn(handle: u32, f: &mut dyn FnMut(&SimInstance) -> ApiResult<()>) -> ApiResult<()> {
    let mut err: Option<ApiError> = None;
    with_registry_dyn(&mut |registry| match find_instance(&registry.instances, handle) {
        Ok(inst) => {
            if let Err(e) = f(inst) {
                err = Some(e);
            }
        }
        Err(e) => err = Some(e),
    })?;
    match err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

#[inline(never)]
fn with_instance_mut_dyn(
    handle: u32,
    f: &mut dyn FnMut(&mut SimInstance) -> ApiResult<()>,
) -> ApiResult<()> {
    let mut err: Option<ApiError> = None;
    with_registry_mut_dyn(
        &mut |registry| match find_instance_mut(&mut registry.instances, handle) {
            Ok(inst) => {
                if let Err(e) = f(inst) {
                    err = Some(e);
                }
            }
            Err(e) => err = Some(e),
        },
    )?;
    match err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

pub(crate) fn with_instance<T>(
    handle: u32,
    mut operation: impl FnMut(&SimInstance) -> ApiResult<T>,
) -> ApiResult<T> {
    let mut out: Option<T> = None;
    with_instance_dyn(handle, &mut |inst| {
        out = Some(operation(inst)?);
        Ok(())
    })?;
    out.ok_or_else(borrow_err)
}

pub(crate) fn with_instance_mut<T>(
    handle: u32,
    mut operation: impl FnMut(&mut SimInstance) -> ApiResult<T>,
) -> ApiResult<T> {
    let mut out: Option<T> = None;
    with_instance_mut_dyn(handle, &mut |inst| {
        out = Some(operation(inst)?);
        Ok(())
    })?;
    out.ok_or_else(borrow_err)
}

pub fn instance_info(handle: u32) -> ApiResult<String> {
    call_ref_str(handle, SimInstance::info_json)
}

fn static_features_with_handle(instance: &SimInstance, _handle: u32) -> String {
    instance.static_features_json()
}

pub fn static_features(handle: u32) -> ApiResult<String> {
    call_ref_str(handle, static_features_with_handle)
}

#[inline(never)]
fn call_ref_u32(handle: u32, f: fn(&SimInstance) -> u32) -> ApiResult<u32> {
    with_instance(handle, |instance| Ok(f(instance)))
}

#[inline(never)]
fn call_ref_str_opt(
    handle: u32,
    arg: Option<&str>,
    f: fn(&SimInstance, Option<&str>) -> ApiResult<String>,
) -> ApiResult<String> {
    with_instance(handle, |instance| f(instance, arg))
}

#[inline(never)]
pub fn run_self_tests(handle: u32, expected_json: Option<&str>) -> ApiResult<String> {
    call_ref_str_opt(handle, expected_json, SimInstance::run_self_tests)
}

pub fn pending_telemetry_sample_count(handle: u32) -> ApiResult<u32> {
    call_ref_u32(handle, SimInstance::pending_telemetry_sample_count)
}

pub fn live_sample_count(handle: u32) -> ApiResult<u32> {
    call_ref_u32(handle, SimInstance::live_sample_count)
}

#[inline(never)]
pub fn drain_telemetry_samples(handle: u32, out: &mut [f64]) -> ApiResult<u32> {
    with_instance_mut(handle, |instance| instance.drain_telemetry_samples(out))
}

#[inline(never)]
pub fn export_replay(handle: u32, options_json: Option<&str>) -> ApiResult<Vec<u8>> {
    with_instance(handle, |instance| instance.export_replay(options_json))
}

#[inline(never)]
pub fn open_replay_bytes(handle: u32, request_json: &str, bytes: &[u8]) -> ApiResult<String> {
    with_instance_mut(handle, |instance| instance.open_replay_bytes(request_json, bytes))
}

#[inline(never)]
pub fn replay_sample_count(handle: u32, replay_session_id: &str) -> ApiResult<u32> {
    with_instance(handle, |instance| instance.replay_sample_count(replay_session_id))
}

#[inline(never)]
pub fn read_replay_series(
    handle: u32,
    replay_session_id: &str,
    out_words: &mut [f64],
) -> ApiResult<String> {
    with_instance_mut(handle, |instance| {
        instance.read_replay_series(replay_session_id, out_words)
    })
}

#[inline(never)]
pub fn configure(
    handle: u32,
    patch_json: &str,
    expected_geometry_revision: f64,
    expected_setup_revision: f64,
) -> ApiResult<String> {
    with_instance_mut(handle, |instance| {
        instance.configure(
            patch_json,
            expected_geometry_revision,
            expected_setup_revision,
        )
    })
}

pub fn set_input(handle: u32, patch_json: &str) -> ApiResult<String> {
    call_mut_str1(handle, patch_json, SimInstance::set_input)
}

#[inline(never)]
pub fn step(handle: u32, substeps: u32) -> ApiResult<u32> {
    with_instance_mut(handle, |instance| instance.step(substeps))
}

#[inline(never)]
pub fn plan_step(handle: u32, frame_dt_seconds: f64) -> ApiResult<u32> {
    with_instance_mut(handle, |instance| instance.plan_step(frame_dt_seconds))
}

fn trim_with_handle(instance: &SimInstance, _handle: u32) -> String {
    instance.trim_json()
}

pub fn trim(handle: u32) -> ApiResult<String> {
    call_ref_str(handle, trim_with_handle)
}

pub fn capture_snapshot(handle: u32) -> ApiResult<String> {
    call_mut_str0(handle, SimInstance::capture_snapshot_json)
}

pub fn sweep_apply(handle: u32, request_json: &str) -> ApiResult<String> {
    call_mut_str1(handle, request_json, SimInstance::sweep_apply)
}

pub fn reset(handle: u32) -> ApiResult<String> {
    call_mut_str0(handle, SimInstance::reset)
}

pub fn reset_dynamics(handle: u32) -> ApiResult<String> {
    call_mut_str0(handle, SimInstance::reset_dynamics)
}

pub fn open_replay(handle: u32, request_json: &str) -> ApiResult<String> {
    call_mut_str1(handle, request_json, SimInstance::open_replay)
}

#[inline(never)]
pub fn seek_replay(handle: u32, replay_session_id: &str, sample_index: u32) -> ApiResult<String> {
    with_instance_mut(handle, |instance| {
        instance.seek_replay(replay_session_id, sample_index)
    })
}

pub fn close_replay(handle: u32, replay_session_id: &str) -> ApiResult<String> {
    call_mut_str1(handle, replay_session_id, SimInstance::close_replay)
}

pub fn step_forward(handle: u32, replay_session_id: &str) -> ApiResult<String> {
    call_mut_str1(handle, replay_session_id, SimInstance::step_forward)
}

pub fn step_backward(handle: u32, replay_session_id: &str) -> ApiResult<String> {
    call_mut_str1(handle, replay_session_id, SimInstance::step_backward)
}

#[inline(never)]
pub fn run_preset_comparison(request_json: &str) -> ApiResult<Vec<u8>> {
    let val = fs01_physics::json_lite::parse(request_json)
        .map_err(|e| ApiError::new("E_BAD_MESSAGE", e.message))?;
    let req = fs01_physics::preset_compare::parse_preset_comparison_request_lite(&val)
        .map_err(|e| ApiError::new(e.code, e.message))?;
    let res = fs01_physics::preset_compare::run_preset_comparison(&req)
        .map_err(|e| ApiError::new(e.code, e.message))?;
    Ok(fs01_physics::preset_compare::encode_preset_comparison_binary(&res))
}

pub fn copy_frame(
    handle: u32,
    core: &mut [f64; CORE_FRAME_SCALAR_COUNT],
    extension: &mut [f64; EXTENSION_FRAME_SCALAR_COUNT],
) -> ApiResult<()> {
    with_instance(handle, |instance| {
        *core = *instance.frame_core();
        *extension = *instance.frame_ext();
        Ok(())
    })
}

#[inline(never)]
pub(crate) fn sole_live_handle() -> Option<u32> {
    with_registry(|registry| {
        Ok(if registry.instances.len() == 1 {
            registry.instances.first().map(|(id, _)| *id)
        } else {
            None
        })
    })
    .unwrap_or(None)
}

#[inline(never)]
pub fn dispose(handle: u32) -> bool {
    crate::sweep::dispose_session(handle);
    with_registry_mut(|registry| {
        Ok(
            if let Some(pos) = registry.instances.iter().position(|(id, _)| *id == handle) {
                registry.instances.swap_remove(pos);
                true
            } else {
                false
            },
        )
    })
    .unwrap_or(false)
}

#[cfg(test)]
pub(crate) fn reset_for_test() {
    let _ = with_registry_mut(|registry| {
        *registry = Registry::default();
        Ok(())
    });
}

#[cfg(test)]
mod tests {
    use fs01_physics::replay::RevisionToken;
    use serde_json::{json, Value};

    use super::*;

    #[test]
    fn native_public_api_runs_real_configuration_step_trim_and_snapshot() {
        reset_for_test();
        assert_eq!(init(), 5);
        let handle = create_instance("{}", 500, 17).expect("default instance");
        let info: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
        assert_eq!(info["handle"], handle);
        assert_eq!(info["stepHz"], 500);
        assert_eq!(info["seed"], 17);

        let mut core = [0.0; CORE_FRAME_SCALAR_COUNT];
        let mut extension = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        copy_frame(handle, &mut core, &mut extension).unwrap();
        assert_eq!(core[0], 1.0);
        assert_eq!(core[1], 0.0);
        assert_eq!(core.len(), 144);
        assert_eq!(extension.len(), 30);

        assert_eq!(step(handle, 5).unwrap(), 5);
        copy_frame(handle, &mut core, &mut extension).unwrap();
        assert_eq!(core[0], 2.0);
        assert_eq!(core[1], 0.01);

        let input: Value =
            serde_json::from_str(&set_input(handle, r#"{"throttle":0.4,"steerDeg":2.0}"#).unwrap())
                .unwrap();
        assert_eq!(input["input"]["throttle"], 0.4);
        assert_eq!(input["ack"]["inputEventSeq"], 1);
        assert_eq!(input["ack"]["effectiveStep"], 5);

        let before_stale = capture_snapshot(handle).unwrap();
        let stale = configure(handle, r#"{"setup":{"fuelMass":20.0}}"#, 0.0, 99.0)
            .expect_err("stale revision must be rejected");
        assert_eq!(stale.code, "E_STALE_REVISION");
        assert_eq!(capture_snapshot(handle).unwrap(), before_stale);

        let configured: Value = serde_json::from_str(
            &configure(
                handle,
                r#"{"spec":{"wheelbase":3.5},"setup":{"fuelMass":20.0}}"#,
                0.0,
                0.0,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(configured["config"]["spec"]["wheelbase"], 3.5);
        assert_eq!(configured["ack"]["revisions"]["geometryRevision"], 1);
        assert_eq!(configured["ack"]["revisions"]["setupRevision"], 1);
        assert_eq!(configured["ack"]["effectiveStep"], 0);
        assert_eq!(configured["ack"]["inputEventSeq"], 0);

        let trim: Value = serde_json::from_str(&trim(handle).unwrap()).unwrap();
        assert_eq!(trim["result"]["regime"], "static");
        assert!(trim["result"]["x0"]["wheelOmega"].as_array().is_some());

        let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        assert_eq!(snapshot["replay"]["stepCount"], 0);
        assert_eq!(snapshot["replay"]["currentInput"]["throttle"], 0.4);
        assert_eq!(snapshot["frame"]["core"].as_array().unwrap().len(), 144);
        assert_eq!(snapshot["frame"]["extension"].as_array().unwrap().len(), 30);
        assert_eq!(
            snapshot["frame"]["coreBytes"].as_array().unwrap().len(),
            1152
        );
        assert_eq!(
            snapshot["frame"]["extensionBytes"]
                .as_array()
                .unwrap()
                .len(),
            240
        );
        assert_eq!(
            snapshot["frame"]["frameSeq"].as_f64(),
            snapshot["frame"]["core"][0].as_f64()
        );

        assert!(dispose(handle));
        assert!(!dispose(handle));
        assert_eq!(step(handle, 1).unwrap_err().code, "E_DISPOSED");
    }

    #[test]
    fn wall_clock_planning_executes_bounded_fixed_steps() {
        reset_for_test();
        init();
        let handle = create_instance("{}", 500, 0).unwrap();
        // This deliberately follows Sim::advance floating-point subtraction,
        // rather than rounding 0.022 / 0.002 up to an extra substep.
        assert_eq!(plan_step(handle, 0.022).unwrap(), 10);
        let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        assert_eq!(snapshot["replay"]["stepCount"], 10);
        assert!((snapshot["frame"]["core"][1].as_f64().unwrap() - 0.02).abs() < 1e-15);
        assert_eq!(plan_step(handle, 0.0).unwrap(), 0);
    }

    #[test]
    fn compute_trim_does_not_mutate_the_complete_checkpoint() {
        reset_for_test();
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        let before = instance.replay_snapshot().unwrap();
        let _ = instance.trim_json();
        let after = instance.replay_snapshot().unwrap();
        assert!(before.bitwise_eq(&after));
        assert_eq!(instance.revisions(), RevisionToken::default());
        assert_eq!(instance.sim().step_count, 0);
    }

    #[test]
    fn full_safe_integer_seeds_survive_identity_snapshot_and_reconfigure() {
        let mut zero_hash = String::new();
        for seed in [1_u64 << 32, crate::instance::MAX_SAFE_SEED] {
            reset_for_test();
            init();
            let handle = create_instance("{}", 500, seed).unwrap();
            let info: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
            assert_eq!(info["seed"].as_u64(), Some(seed));
            let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
            assert_eq!(snapshot["replay"]["seed"].as_u64(), Some(seed));
            assert_eq!(
                snapshot["replay"]["experimentConfigHash"],
                info["ack"]["experimentConfigHash"]
            );
            with_instance_mut(handle, |instance| {
                let replay_snap = instance.replay_snapshot()?;
                assert_eq!(replay_snap.identity.seed, seed);
                assert_eq!(
                    replay_snap.identity.experiment_config_hash,
                    instance.sweep_identity().experiment_config_hash
                );
                Ok(())
            })
            .unwrap();
            if zero_hash.is_empty() {
                let zero = create_instance("{}", 500, 0).unwrap();
                let zero_info: Value = serde_json::from_str(&instance_info(zero).unwrap()).unwrap();
                zero_hash = zero_info["ack"]["experimentConfigHash"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                assert!(sole_live_handle().is_none());
                dispose(zero);
            }
            assert_ne!(info["ack"]["experimentConfigHash"], zero_hash);

            let changed: Value = serde_json::from_str(
                &configure(handle, r#"{"setup":{"fuelMass":10.0}}"#, 0.0, 0.0).unwrap(),
            )
            .unwrap();
            assert_eq!(changed["ack"]["effectiveStep"], 0);
            let after: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
            assert_eq!(after["seed"].as_u64(), Some(seed));
            let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
            assert_eq!(snapshot["replay"]["seed"].as_u64(), Some(seed));
        }
        let error = SimInstance::from_json("{}", 500, crate::instance::MAX_SAFE_SEED + 1)
            .err()
            .expect("seed above safe integer range");
        assert_eq!(error.code, "E_BAD_CONFIG");
    }

    #[test]
    fn live_ring_replay_steps_and_close_preserve_live_checkpoint() {
        reset_for_test();
        init();
        let handle = create_instance("{}", 500, 0).unwrap();
        step(handle, 10).unwrap();
        set_input(handle, r#"{"throttle":0.4,"steerDeg":2.0}"#).unwrap();
        let before: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        let mut before_core = [0.0; CORE_FRAME_SCALAR_COUNT];
        let mut before_extension = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        copy_frame(handle, &mut before_core, &mut before_extension).unwrap();
        let opened: Value = serde_json::from_str(
            &open_replay(
                handle,
                r#"{"source":"live-ring","sessionId":"session-a","replaySessionId":"replay-a","initialSampleIndex":null}"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(opened["sampleCount"], 3);
        assert_eq!(opened["sampleIndex"], 2);
        assert!((opened["t"].as_f64().unwrap() - 0.02).abs() < 1e-15);

        let backward: Value =
            serde_json::from_str(&step_backward(handle, "replay-a").unwrap()).unwrap();
        assert_eq!(backward["sampleIndex"], 1);
        assert!((backward["t"].as_f64().unwrap() - 0.01).abs() < 1e-15);
        let forward: Value =
            serde_json::from_str(&step_forward(handle, "replay-a").unwrap()).unwrap();
        assert_eq!(forward["sampleIndex"], 2);
        let sought: Value =
            serde_json::from_str(&seek_replay(handle, "replay-a", 0).unwrap()).unwrap();
        assert_eq!(sought["t"], 0.0);
        assert_eq!(step(handle, 1).unwrap_err().code, "E_BUSY");
        assert_eq!(
            step_backward(handle, "replay-a").unwrap_err().code,
            "E_BAD_SEQUENCE"
        );

        let mut core = [0.0; CORE_FRAME_SCALAR_COUNT];
        let mut extension = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        copy_frame(handle, &mut core, &mut extension).unwrap();
        assert_ne!(core[4] as u64 & (1 << 9), 0);

        let closed: Value =
            serde_json::from_str(&close_replay(handle, "replay-a").unwrap()).unwrap();
        assert_eq!(closed["bitwiseIdentical"], true);
        let after: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        assert_eq!(after["replay"], before["replay"]);
        copy_frame(handle, &mut core, &mut extension).unwrap();
        assert_eq!(core[4] as u64 & (1 << 9), 0);
        assert!(core[0] > before_core[0]);
        for index in 1..CORE_FRAME_SCALAR_COUNT {
            assert_eq!(
                core[index].to_bits(),
                before_core[index].to_bits(),
                "core[{index}]"
            );
        }
        for index in 0..EXTENSION_FRAME_SCALAR_COUNT {
            assert_eq!(
                extension[index].to_bits(),
                before_extension[index].to_bits(),
                "extension[{index}]"
            );
        }
        assert_eq!(open_replay(handle, r#"{"source":"fs01replay","sessionId":"session-a","replaySessionId":"file-a","initialSampleIndex":null}"#).unwrap_err().code, "E_REPLAY_INCOMPATIBLE");
    }

    #[test]
    fn failed_open_and_seek_never_pause_or_change_live() {
        reset_for_test();
        init();
        let handle = create_instance("{}", 500, 0).unwrap();
        step(handle, 5).unwrap();
        let before = capture_snapshot(handle).unwrap();
        let error = open_replay(
            handle,
            r#"{"source":"live-ring","sessionId":"s","replaySessionId":"bad-open","initialSampleIndex":999}"#,
        )
        .unwrap_err();
        assert_eq!(error.code, "E_BAD_SEQUENCE");
        assert_eq!(capture_snapshot(handle).unwrap(), before);
        assert_eq!(plan_step(handle, 0.002).unwrap(), 1);

        open_replay(
            handle,
            r#"{"source":"live-ring","sessionId":"s","replaySessionId":"good-open","initialSampleIndex":null}"#,
        )
        .unwrap();
        assert_eq!(
            seek_replay(handle, "good-open", 999).unwrap_err().code,
            "E_BAD_SEQUENCE"
        );
        let closed: Value =
            serde_json::from_str(&close_replay(handle, "good-open").unwrap()).unwrap();
        assert_eq!(closed["bitwiseIdentical"], true);
        assert_eq!(plan_step(handle, 0.002).unwrap(), 1);
    }

    #[test]
    fn disabled_recording_keeps_physics_and_reset_timeline_without_live_ring() {
        reset_for_test();
        init();
        let handle = create_instance_with_replay("{}", 500, 0, false).unwrap();
        let info: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
        assert_eq!(info["recordReplay"], false);
        assert_eq!(step(handle, 5).unwrap(), 5);
        set_input(handle, r#"{"throttle":0.4}"#).unwrap();
        assert_eq!(
            open_replay(
                handle,
                r#"{"source":"live-ring","sessionId":"s","replaySessionId":"r","initialSampleIndex":null}"#,
            )
            .unwrap_err()
            .code,
            "E_UNSUPPORTED"
        );
        let dynamic: Value = serde_json::from_str(&reset_dynamics(handle).unwrap()).unwrap();
        assert_eq!(dynamic["command"], "resetDynamics");
        assert_eq!(dynamic["inputEventSeq"], 2);
        assert_eq!(dynamic["effectiveStep"], 0);
        let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        assert_eq!(snapshot["replay"]["currentInput"]["throttle"], 0.4);
        let full: Value = serde_json::from_str(&reset(handle).unwrap()).unwrap();
        assert_eq!(full["command"], "reset");
        assert_eq!(full["inputEventSeq"], 3);
        let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        assert_eq!(snapshot["replay"]["currentInput"]["throttle"], 0.0);
        assert_eq!(plan_step(handle, 0.002).unwrap(), 1);
    }

    #[test]
    fn recorded_resets_append_segments_without_changing_experiment_identity() {
        reset_for_test();
        init();
        let handle = create_instance("{}", 500, 0).unwrap();
        step(handle, 5).unwrap();
        set_input(handle, r#"{"throttle":0.4}"#).unwrap();
        let before: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
        let dynamic: Value = serde_json::from_str(&reset_dynamics(handle).unwrap()).unwrap();
        assert_eq!(dynamic["inputEventSeq"], 2);
        assert_eq!(dynamic["revisions"], before["ack"]["revisions"]);
        assert_eq!(
            dynamic["experimentConfigHash"],
            before["ack"]["experimentConfigHash"]
        );
        step(handle, 5).unwrap();
        let full: Value = serde_json::from_str(&reset(handle).unwrap()).unwrap();
        assert_eq!(full["inputEventSeq"], 3);
        assert_eq!(full["effectiveStep"], 0);
        let snapshot: Value = serde_json::from_str(&capture_snapshot(handle).unwrap()).unwrap();
        assert_eq!(snapshot["replay"]["currentInput"]["throttle"], 0.0);
        assert_eq!(
            snapshot["replay"]["brakeDiscTempC"],
            json!([20.0, 20.0, 20.0, 20.0])
        );
    }

    #[test]
    fn preset_comparison_registry_returns_aligned_84_f64_binary() {
        let req = r#"{
            "presets": [
                {"id": "soft", "label": "Soft", "config": {"setup": {"wheelRateF": 100}}},
                {"id": "stiff", "label": "Stiff", "config": {"setup": {"wheelRateF": 240}}}
            ],
            "condition": {"venue": "rig", "regime": "cruise", "speedKph": 150, "speedHold": true},
            "input": {
                "program": {
                    "version": 1,
                    "domain": "time_t",
                    "startTime": 0.0,
                    "span": 0.4,
                    "tailDurationS": 0.1,
                    "road": null,
                    "grip": null,
                    "aero": null,
                    "driver": null
                }
            },
            "stepHz": 500
        }"#;
        let bytes = run_preset_comparison(req).expect("binary preset comparison");
        assert_eq!(&bytes[0..4], b"FS01");
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 84);
    }
}

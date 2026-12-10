pub mod episode_host;
pub mod error;
pub mod file_io;
pub mod preset_compare_host;
pub mod sweep_host;
pub mod webview_recovery;

use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::webview::PageLoadEvent;
#[cfg(feature = "desktop-smoke")]
use tauri::AppHandle;
use tauri::{Manager, RunEvent, State, WindowEvent};

use crate::episode_host::EpisodeHostState;
#[cfg(feature = "desktop-smoke")]
use crate::error::DesktopError;
use crate::preset_compare_host::PresetCompareHostState;
use crate::sweep_host::SweepHostState;
use crate::webview_recovery::WebviewRecoveryState;

pub struct ProcessMetrics {
    pub started_at: Instant,
    pub milestones: Mutex<MilestoneRecord>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneRecord {
    pub spawn_to_shell_ready_ms: Option<f64>,
    pub spawn_to_app_ready_ms: Option<f64>,
    pub web_shell_ready_ms: Option<f64>,
    pub web_app_ready_ms: Option<f64>,
    pub transport: Option<String>,
    pub backend: Option<String>,
    pub deferred_no_hw_gpu: bool,
    pub gpu_adapter_info: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MilestonePayload {
    pub milestone: String,
    pub web_elapsed_ms: Option<f64>,
    pub transport: Option<String>,
    pub backend: Option<String>,
    pub deferred_no_hw_gpu: Option<bool>,
    pub gpu_adapter_info: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostInfo {
    pub version: &'static str,
    pub runtime_mode: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
    pub cpu_threads: usize,
    pub smoke_mode: Option<String>,
    pub smoke_report_path: Option<String>,
    pub smoke_temp_dir: Option<String>,
    pub allow_direct_io: bool,
}

#[tauri::command]
fn fs01_host_info() -> DesktopHostInfo {
    #[cfg(feature = "desktop-smoke")]
    let (smoke_mode, smoke_report_path, smoke_temp_dir, allow_direct_io) = (
        std::env::var("FS01_SMOKE_MODE").ok().filter(|s| !s.is_empty()),
        std::env::var("FS01_SMOKE_REPORT_PATH")
            .ok()
            .filter(|s| !s.is_empty()),
        std::env::var("FS01_SMOKE_TEMP_DIR")
            .ok()
            .filter(|s| !s.is_empty()),
        std::env::var("FS01_TEST_ALLOW_DIRECT_IO").as_deref() == Ok("1"),
    );

    #[cfg(not(feature = "desktop-smoke"))]
    let (smoke_mode, smoke_report_path, smoke_temp_dir, allow_direct_io) = (None, None, None, false);

    DesktopHostInfo {
        version: env!("CARGO_PKG_VERSION"),
        runtime_mode: "tauri-hybrid",
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        cpu_threads: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1),
        smoke_mode,
        smoke_report_path,
        smoke_temp_dir,
        allow_direct_io,
    }
}

#[tauri::command]
fn fs01_report_milestone(
    payload: MilestonePayload,
    metrics: State<'_, Arc<ProcessMetrics>>,
) -> MilestoneRecord {
    let wall_ms = metrics.started_at.elapsed().as_secs_f64() * 1000.0;
    let mut guard = metrics.milestones.lock().unwrap_or_else(|e| e.into_inner());
    match payload.milestone.as_str() {
        "fs01-shell-ready" => {
            if guard.spawn_to_shell_ready_ms.is_none() {
                guard.spawn_to_shell_ready_ms = Some(wall_ms);
            }
            guard.web_shell_ready_ms = payload.web_elapsed_ms;
        }
        "fs01-app-ready" => {
            if guard.spawn_to_app_ready_ms.is_none() {
                guard.spawn_to_app_ready_ms = Some(wall_ms);
            }
            guard.web_app_ready_ms = payload.web_elapsed_ms;
        }
        _ => {}
    }
    if payload.transport.is_some() {
        guard.transport = payload.transport;
    }
    if payload.backend.is_some() {
        guard.backend = payload.backend;
    }
    if let Some(deferred) = payload.deferred_no_hw_gpu {
        guard.deferred_no_hw_gpu = deferred;
    }
    if std::env::var("LIBGL_ALWAYS_SOFTWARE").as_deref() == Ok("1")
        || std::env::var("FS01_HEADLESS_XVFB").as_deref() == Ok("1")
    {
        guard.deferred_no_hw_gpu = true;
    }
    if payload.gpu_adapter_info.is_some() {
        guard.gpu_adapter_info = payload.gpu_adapter_info;
    }
    guard.clone()
}

#[cfg(feature = "desktop-smoke")]
#[tauri::command]
fn fs01_finish_smoke(
    app: AppHandle,
    report_json: String,
    exit_code: i32,
    metrics: State<'_, Arc<ProcessMetrics>>,
) -> Result<(), DesktopError> {
    if std::env::var("FS01_SMOKE_MODE").ok().filter(|s| !s.is_empty()).is_none() {
        return Err(DesktopError::unsupported(
            "fs01_finish_smoke is only enabled when FS01_SMOKE_MODE is set",
        ));
    }

    let snapshot = metrics
        .milestones
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let mut report_val: serde_json::Value = serde_json::from_str(&report_json)
        .unwrap_or_else(|_| serde_json::json!({ "raw": report_json }));
    if let Some(obj) = report_val.as_object_mut() {
        obj.insert(
            String::from("hostMilestones"),
            serde_json::to_value(&snapshot).unwrap_or(serde_json::Value::Null),
        );
    }

    let pretty = serde_json::to_string_pretty(&report_val)
        .map_err(|e| DesktopError::internal(format!("serialize smoke report failed: {e}")))?;

    if let Ok(path) = std::env::var("FS01_SMOKE_REPORT_PATH") {
        if !path.is_empty() {
            let target = std::path::PathBuf::from(path);
            if let Some(parent) = target.parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
            std::fs::write(&target, &pretty)
                .map_err(|e| DesktopError::io(format!("write smoke report failed: {e}")))?;
        }
    }

    println!("FS01_SMOKE_RESULT {}", report_val);
    app.exit(exit_code);
    Ok(())
}

pub fn run_with_start_time(started_at: Instant) {
    let sweep_state = Arc::new(SweepHostState::default());
    let episode_state = Arc::new(EpisodeHostState::default());
    let preset_compare_state = Arc::new(PresetCompareHostState::default());
    let recovery_state = Arc::new(WebviewRecoveryState::default());
    let metrics = Arc::new(ProcessMetrics {
        started_at,
        milestones: Mutex::new(MilestoneRecord::default()),
    });

    let sweep_for_events = Arc::clone(&sweep_state);
    let episode_for_events = Arc::clone(&episode_state);
    let preset_compare_for_events = Arc::clone(&preset_compare_state);
    let sweep_for_page_load = Arc::clone(&sweep_state);
    let episode_for_page_load = Arc::clone(&episode_state);
    let preset_compare_for_page_load = Arc::clone(&preset_compare_state);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(sweep_state)
        .manage(episode_state)
        .manage(preset_compare_state)
        .manage(recovery_state)
        .manage(metrics)
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                webview_recovery::install(app.handle(), &window);
            }
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Started) {
                sweep_for_page_load.reset_session();
                episode_for_page_load.reset_session();
                preset_compare_for_page_load.reset_session();
            }
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                if window.label() == "main" =>
            {
                sweep_for_events.cancel_all();
                episode_for_events.cancel_all();
                preset_compare_for_events.cancel_all();
            }
            _ => {}
        });

    #[cfg(feature = "desktop-smoke")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        fs01_host_info,
        fs01_report_milestone,
        fs01_finish_smoke,
        sweep_host::fs01_sweep_start,
        sweep_host::fs01_sweep_cancel,
        sweep_host::fs01_sweep_release,
        sweep_host::fs01_sweep_export_parquet,
        preset_compare_host::fs01_run_preset_comparison,
        preset_compare_host::fs01_cancel_preset_comparison,
        episode_host::fs01_evaluate_feasibility_and_slices,
        episode_host::fs01_solve_episode_bundle,
        episode_host::fs01_cancel_episode_bundle,
        episode_host::fs01_export_episode_replay,
        episode_host::fs01_decode_episode_replay,
        file_io::fs01_open_replay_file,
        file_io::fs01_open_setup_json,
        file_io::fs01_save_binary_file,
    ]);

    #[cfg(not(feature = "desktop-smoke"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        fs01_host_info,
        fs01_report_milestone,
        sweep_host::fs01_sweep_start,
        sweep_host::fs01_sweep_cancel,
        sweep_host::fs01_sweep_release,
        sweep_host::fs01_sweep_export_parquet,
        preset_compare_host::fs01_run_preset_comparison,
        preset_compare_host::fs01_cancel_preset_comparison,
        episode_host::fs01_evaluate_feasibility_and_slices,
        episode_host::fs01_solve_episode_bundle,
        episode_host::fs01_cancel_episode_bundle,
        episode_host::fs01_export_episode_replay,
        episode_host::fs01_decode_episode_replay,
        file_io::fs01_open_replay_file,
        file_io::fs01_open_setup_json,
        file_io::fs01_save_binary_file,
    ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building FS-01 desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() && webview_recovery::is_preventing_exit(app_handle) {
                api.prevent_exit();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_info_hides_smoke_flags_in_default_production_build() {
        let info = fs01_host_info();
        assert_eq!(info.runtime_mode, "tauri-hybrid");
        #[cfg(not(feature = "desktop-smoke"))]
        {
            assert!(info.smoke_mode.is_none());
            assert!(info.smoke_report_path.is_none());
            assert!(info.smoke_temp_dir.is_none());
            assert!(!info.allow_direct_io);
        }
    }
}

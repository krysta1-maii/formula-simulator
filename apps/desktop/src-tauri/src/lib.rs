pub mod episode_host;
pub mod error;
pub mod feasibility_host;
pub mod file_io;
pub mod sweep_host;
pub mod webview_recovery;

#[cfg(feature = "desktop-smoke")]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::webview::PageLoadEvent;
#[cfg(feature = "desktop-smoke")]
use tauri::{App, WebviewWindowBuilder};
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent};

use crate::episode_host::EpisodeHostState;
#[cfg(feature = "desktop-smoke")]
use crate::error::DesktopError;
use crate::feasibility_host::FeasibilityHostState;
use crate::sweep_host::SweepHostState;
use crate::webview_recovery::WebviewRecoveryState;

pub struct ProcessMetrics {
    pub started_at: Instant,
    pub milestones: Mutex<MilestoneRecord>,
}

#[derive(Default)]
pub struct StartupWindowReveal {
    revealed: AtomicBool,
}

impl StartupWindowReveal {
    pub fn try_claim(&self, shutting_down: bool) -> bool {
        if shutting_down {
            return false;
        }
        self.revealed
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
}

fn begin_host_shutdown(app: &AppHandle) {
    if let Some(sweep) = app.try_state::<Arc<SweepHostState>>() {
        sweep.begin_shutdown();
    }
    if let Some(episode) = app.try_state::<Arc<EpisodeHostState>>() {
        episode.begin_shutdown();
    }
    if let Some(feasibility) = app.try_state::<Arc<FeasibilityHostState>>() {
        feasibility.begin_shutdown();
    }
}

fn reveal_main_window_once(app: &AppHandle) {
    let shutting_down = app
        .try_state::<Arc<WebviewRecoveryState>>()
        .is_some_and(|state| state.is_shutting_down());
    let claimed = app
        .try_state::<Arc<StartupWindowReveal>>()
        .is_some_and(|reveal| reveal.try_claim(shutting_down));
    if !claimed {
        return;
    }
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let still_shutting_down = app_handle
            .try_state::<Arc<WebviewRecoveryState>>()
            .is_some_and(|state| state.is_shutting_down());
        if still_shutting_down {
            return;
        }
        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.set_focus();
            #[cfg(feature = "desktop-smoke")]
            smoke_log("startup reveal main window shown");
        }
    });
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

#[cfg(feature = "desktop-smoke")]
const WRY_DEFAULT_WINDOWS_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

#[cfg(feature = "desktop-smoke")]
pub(crate) fn smoke_mode_active() -> bool {
    std::env::var("FS01_SMOKE_MODE")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
}

#[cfg(feature = "desktop-smoke")]
pub(crate) fn smoke_log(msg: &str) {
    if smoke_mode_active() {
        eprintln!("[fs01-smoke] {msg}");
        let _ = std::io::Write::flush(&mut std::io::stderr());
    }
}

#[cfg(feature = "desktop-smoke")]
pub(crate) fn smoke_webview_data_dir() -> Option<PathBuf> {
    if !smoke_mode_active() {
        return None;
    }
    std::env::var("WEBVIEW2_USER_DATA_FOLDER")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

#[cfg(feature = "desktop-smoke")]
fn merge_smoke_browser_args(extra: &str) -> String {
    let trimmed = extra.trim();
    if trimmed.is_empty() {
        return String::from(WRY_DEFAULT_WINDOWS_ARGS);
    }
    if trimmed.contains("msSmartScreenProtection") {
        trimmed.to_owned()
    } else {
        format!("{WRY_DEFAULT_WINDOWS_ARGS} {trimmed}")
    }
}

#[cfg(feature = "desktop-smoke")]
fn apply_smoke_window_config(context: &mut tauri::Context<tauri::Wry>) {
    if !smoke_mode_active() {
        return;
    }
    let mode = std::env::var("FS01_SMOKE_MODE").unwrap_or_default();
    smoke_log(&format!(
        "startup mode={mode} os={} arch={} frontend_dist={:?}",
        std::env::consts::OS,
        std::env::consts::ARCH,
        context.config().build.frontend_dist
    ));

    if !cfg!(windows) {
        return;
    }

    let extra_args = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(|raw| merge_smoke_browser_args(&raw));
    let data_dir = smoke_webview_data_dir();

    if let Some(main_win) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|w| w.label == "main")
    {
        if let Some(args) = extra_args {
            smoke_log(&format!("config additional_browser_args={args}"));
            main_win.additional_browser_args = Some(args);
        }
        if let Some(dir) = data_dir {
            smoke_log(&format!(
                "config defer_main_window data_directory={}",
                dir.display()
            ));
            main_win.create = false;
        }
    }
}

#[cfg(feature = "desktop-smoke")]
fn ensure_smoke_main_window(app: &mut App) -> tauri::Result<()> {
    if app.get_webview_window("main").is_some() || !smoke_mode_active() {
        return Ok(());
    }
    let Some(main_config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .or_else(|| app.config().app.windows.first())
        .cloned()
    else {
        return Ok(());
    };
    let builder = WebviewWindowBuilder::from_config(app.handle(), &main_config)?;
    let builder = if let Some(data_dir) = smoke_webview_data_dir() {
        let _ = std::fs::create_dir_all(&data_dir);
        smoke_log(&format!(
            "setup creating main window with data_directory={}",
            data_dir.display()
        ));
        builder.data_directory(data_dir)
    } else {
        builder
    };
    let _window = builder.build()?;
    Ok(())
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

    #[cfg(feature = "desktop-smoke")]
    smoke_log(&format!(
        "ipc fs01_host_info smoke_mode={smoke_mode:?} allow_direct_io={allow_direct_io}"
    ));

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
    app: AppHandle,
    payload: MilestonePayload,
    metrics: State<'_, Arc<ProcessMetrics>>,
) -> MilestoneRecord {
    let wall_ms = metrics.started_at.elapsed().as_secs_f64() * 1000.0;
    let should_reveal = matches!(
        payload.milestone.as_str(),
        "fs01-shell-ready" | "fs01-app-ready"
    );
    let record = {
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
        #[cfg(feature = "desktop-smoke")]
        smoke_log(&format!(
            "milestone {} wall_ms={wall_ms:.1} backend={:?} transport={:?}",
            payload.milestone, guard.backend, guard.transport
        ));
        guard.clone()
    };
    if should_reveal {
        reveal_main_window_once(&app);
    }
    record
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
            let target = PathBuf::from(path);
            if let Some(parent) = target.parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
            std::fs::write(&target, &pretty)
                .map_err(|e| DesktopError::io(format!("write smoke report failed: {e}")))?;
        }
    }

    smoke_log(&format!(
        "finish_smoke exit_code={exit_code} report_bytes={}",
        pretty.len()
    ));
    println!("FS01_SMOKE_RESULT {}", report_val);
    let _ = std::io::Write::flush(&mut std::io::stdout());
    let _ = std::io::Write::flush(&mut std::io::stderr());
    webview_recovery::begin_shutdown(&app);
    begin_host_shutdown(&app);
    app.exit(exit_code);
    Ok(())
}

pub fn run_with_start_time(started_at: Instant) {
    let sweep_state = Arc::new(SweepHostState::default());
    let episode_state = Arc::new(EpisodeHostState::default());
    let feasibility_state = Arc::new(FeasibilityHostState::default());
    let recovery_state = Arc::new(WebviewRecoveryState::default());
    let startup_reveal_state = Arc::new(StartupWindowReveal::default());
    let metrics = Arc::new(ProcessMetrics {
        started_at,
        milestones: Mutex::new(MilestoneRecord::default()),
    });

    let sweep_for_events = Arc::clone(&sweep_state);
    let episode_for_events = Arc::clone(&episode_state);
    let feasibility_for_events = Arc::clone(&feasibility_state);
    let sweep_for_page_load = Arc::clone(&sweep_state);
    let episode_for_page_load = Arc::clone(&episode_state);
    let feasibility_for_page_load = Arc::clone(&feasibility_state);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(sweep_state)
        .manage(episode_state)
        .manage(feasibility_state)
        .manage(recovery_state)
        .manage(startup_reveal_state)
        .manage(metrics)
        .setup(|app| {
            #[cfg(feature = "desktop-smoke")]
            ensure_smoke_main_window(app)?;
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(feature = "desktop-smoke")]
                match window.url() {
                    Ok(url) => smoke_log(&format!("setup main window ready url={url}")),
                    Err(err) => smoke_log(&format!("setup main window ready url_err={err}")),
                }
                webview_recovery::install(app.handle(), &window);
            } else {
                #[cfg(feature = "desktop-smoke")]
                smoke_log("setup main window missing");
            }
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if webview.label() == "main" {
                #[cfg(feature = "desktop-smoke")]
                {
                    let stage = match payload.event() {
                        PageLoadEvent::Started => "started",
                        PageLoadEvent::Finished => "finished",
                    };
                    smoke_log(&format!("page-load {stage} url={}", payload.url()));
                }
                if matches!(payload.event(), PageLoadEvent::Started) {
                    sweep_for_page_load.reset_session();
                    episode_for_page_load.reset_session();
                    feasibility_for_page_load.reset_session();
                } else if matches!(payload.event(), PageLoadEvent::Finished) {
                    reveal_main_window_once(webview.app_handle());
                }
            }
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                #[cfg(feature = "desktop-smoke")]
                smoke_log("window close-requested");
                webview_recovery::begin_shutdown(window.app_handle());
                sweep_for_events.begin_shutdown();
                episode_for_events.begin_shutdown();
                feasibility_for_events.begin_shutdown();
            }
            WindowEvent::Destroyed if window.label() == "main" => {
                #[cfg(feature = "desktop-smoke")]
                smoke_log("window destroyed");
                if webview_recovery::is_preventing_exit(window.app_handle()) {
                    sweep_for_events.cancel_all();
                    episode_for_events.cancel_all();
                    feasibility_for_events.cancel_all();
                } else {
                    sweep_for_events.begin_shutdown();
                    episode_for_events.begin_shutdown();
                    feasibility_for_events.begin_shutdown();
                }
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
        episode_host::fs01_solve_episode_bundle,
        episode_host::fs01_cancel_episode_bundle,
        episode_host::fs01_export_episode_replay,
        episode_host::fs01_decode_episode_replay,
        episode_host::fs01_run_self_tests,
        feasibility_host::fs01_evaluate_plant_feasibility,
        feasibility_host::fs01_cancel_plant_feasibility,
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
        episode_host::fs01_solve_episode_bundle,
        episode_host::fs01_cancel_episode_bundle,
        episode_host::fs01_export_episode_replay,
        episode_host::fs01_decode_episode_replay,
        episode_host::fs01_run_self_tests,
        feasibility_host::fs01_evaluate_plant_feasibility,
        feasibility_host::fs01_cancel_plant_feasibility,
        file_io::fs01_open_replay_file,
        file_io::fs01_open_setup_json,
        file_io::fs01_save_binary_file,
    ]);

    #[cfg(feature = "desktop-smoke")]
    let mut context = tauri::generate_context!();
    #[cfg(feature = "desktop-smoke")]
    apply_smoke_window_config(&mut context);
    #[cfg(not(feature = "desktop-smoke"))]
    let context = tauri::generate_context!();

    let app = builder
        .build(context)
        .expect("error while building FS-01 desktop application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            if code.is_none() && webview_recovery::is_preventing_exit(app_handle) {
                api.prevent_exit();
            } else {
                begin_host_shutdown(app_handle);
            }
        }
        RunEvent::Exit => {
            begin_host_shutdown(app_handle);
        }
        _ => {}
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

    #[cfg(feature = "desktop-smoke")]
    #[test]
    fn merge_smoke_browser_args_preserves_wry_defaults() {
        let merged = merge_smoke_browser_args("--use-angle=swiftshader --enable-unsafe-swiftshader");
        assert!(merged.contains(WRY_DEFAULT_WINDOWS_ARGS));
        assert!(merged.contains("--use-angle=swiftshader"));
        assert!(merged.contains("--enable-unsafe-swiftshader"));

        let already_has = format!("{WRY_DEFAULT_WINDOWS_ARGS} --no-first-run");
        assert_eq!(merge_smoke_browser_args(&already_has), already_has);
        assert_eq!(merge_smoke_browser_args("   "), WRY_DEFAULT_WINDOWS_ARGS);
    }

    #[test]
    fn startup_window_reveal_claims_once_and_is_idempotent() {
        let reveal = StartupWindowReveal::default();
        assert!(reveal.try_claim(false));
        assert!(!reveal.try_claim(false));
        assert!(!reveal.try_claim(false));
    }

    #[test]
    fn startup_window_reveal_skips_while_shutting_down() {
        let reveal = StartupWindowReveal::default();
        assert!(!reveal.try_claim(true));
        assert!(!reveal.try_claim(true));
        assert!(reveal.try_claim(false));
        assert!(!reveal.try_claim(true));
    }

    #[test]
    fn tauri_conf_main_window_starts_hidden_for_clean_reveal() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json must be valid JSON");
        let main_window = conf["app"]["windows"]
            .as_array()
            .expect("tauri.conf.json must define app.windows")
            .iter()
            .find(|win| win["label"].as_str() == Some("main"))
            .expect("tauri.conf.json must define the main window");
        assert_eq!(main_window["visible"].as_bool(), Some(false));
        assert_eq!(main_window["backgroundColor"].as_str(), Some("#111214"));
    }
}

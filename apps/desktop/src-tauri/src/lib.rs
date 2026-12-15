pub mod episode_host;
pub mod error;
pub mod feasibility_host;
pub mod file_io;
pub mod sweep_host;
pub mod webview_recovery;

#[cfg(feature = "desktop-smoke")]
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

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

const STARTUP_REVEAL_WATCHDOG_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RevealLatchState {
    Hidden,
    InProgress,
    Revealed,
    Disarmed,
}

struct RevealInner {
    latch: RevealLatchState,
    watchdog_active: bool,
}

pub struct StartupWindowReveal {
    state: Mutex<RevealInner>,
    cvar: Condvar,
}

impl Default for StartupWindowReveal {
    fn default() -> Self {
        Self {
            state: Mutex::new(RevealInner {
                latch: RevealLatchState::Hidden,
                watchdog_active: false,
            }),
            cvar: Condvar::new(),
        }
    }
}

impl StartupWindowReveal {
    pub fn state(&self) -> RevealLatchState {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).latch
    }

    pub fn is_revealed(&self) -> bool {
        self.state() == RevealLatchState::Revealed
    }

    pub fn try_begin_reveal(&self, shutting_down: bool) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if shutting_down {
            if guard.latch != RevealLatchState::Revealed {
                guard.latch = RevealLatchState::Disarmed;
                self.cvar.notify_all();
            }
            return false;
        }
        if guard.latch == RevealLatchState::Hidden {
            guard.latch = RevealLatchState::InProgress;
            true
        } else {
            false
        }
    }

    pub fn complete_reveal(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.latch == RevealLatchState::InProgress {
            guard.latch = RevealLatchState::Revealed;
            self.cvar.notify_all();
            true
        } else {
            false
        }
    }

    pub fn abort_reveal(&self, shutting_down: bool) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if shutting_down {
            if guard.latch != RevealLatchState::Revealed {
                guard.latch = RevealLatchState::Disarmed;
                self.cvar.notify_all();
            }
        } else if guard.latch == RevealLatchState::InProgress {
            guard.latch = RevealLatchState::Hidden;
        }
    }

    pub fn disarm(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.latch != RevealLatchState::Revealed {
            guard.latch = RevealLatchState::Disarmed;
        }
        self.cvar.notify_all();
    }

    pub fn reset_for_hidden_rebuild(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.latch != RevealLatchState::Disarmed {
            guard.latch = RevealLatchState::Hidden;
        }
    }

    fn try_arm_watchdog(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.watchdog_active
            || matches!(
                guard.latch,
                RevealLatchState::Revealed | RevealLatchState::Disarmed
            )
        {
            return false;
        }
        guard.watchdog_active = true;
        true
    }
}

fn should_continue_watchdog_wait(latch: RevealLatchState) -> bool {
    matches!(latch, RevealLatchState::Hidden | RevealLatchState::InProgress)
}

fn is_watchdog_timed_out_state(latch: RevealLatchState) -> bool {
    !matches!(
        latch,
        RevealLatchState::Revealed | RevealLatchState::Disarmed
    )
}

fn should_execute_main_thread_reveal(recovery: Option<&WebviewRecoveryState>) -> bool {
    !recovery.is_some_and(WebviewRecoveryState::is_shutting_down)
}

fn try_claim_startup_reveal(
    reveal: &StartupWindowReveal,
    recovery: Option<&WebviewRecoveryState>,
) -> bool {
    reveal.try_begin_reveal(!should_execute_main_thread_reveal(recovery))
}

fn record_window_revealed_ms(metrics: &ProcessMetrics) {
    let revealed_ms = metrics.started_at.elapsed().as_secs_f64() * 1000.0;
    let mut guard = metrics.milestones.lock().unwrap_or_else(|e| e.into_inner());
    if guard.spawn_to_window_revealed_ms.is_none() {
        guard.spawn_to_window_revealed_ms = Some(revealed_ms);
    }
}

fn execute_main_thread_reveal<F>(
    reveal: &StartupWindowReveal,
    shutting_down: bool,
    metrics: Option<&ProcessMetrics>,
    show_window: F,
) -> bool
where
    F: FnOnce() -> Result<(), ()>,
{
    if shutting_down {
        reveal.abort_reveal(true);
        return false;
    }
    if show_window().is_ok() {
        if reveal.complete_reveal() {
            if let Some(metrics) = metrics {
                record_window_revealed_ms(metrics);
            }
            return true;
        }
        return false;
    }
    reveal.abort_reveal(false);
    false
}

fn begin_host_shutdown(app: &AppHandle) {
    if let Some(reveal) = app.try_state::<Arc<StartupWindowReveal>>() {
        reveal.disarm();
    }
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

fn dispatch_claimed_main_thread_reveal(app: &AppHandle, reveal: &Arc<StartupWindowReveal>) {
    let app_handle = app.clone();
    let reveal_for_main = Arc::clone(reveal);
    let dispatch_res = app.run_on_main_thread(move || {
        let recovery = app_handle.try_state::<Arc<WebviewRecoveryState>>();
        let shutting_down =
            !should_execute_main_thread_reveal(recovery.as_deref().map(Arc::as_ref));
        let metrics = app_handle.try_state::<Arc<ProcessMetrics>>();
        let revealed = execute_main_thread_reveal(
            reveal_for_main.as_ref(),
            shutting_down,
            metrics.as_deref().map(Arc::as_ref),
            || {
                let Some(window) = app_handle.get_webview_window("main") else {
                    return Err(());
                };
                window.show().map_err(|_| ())?;
                let _ = window.set_focus();
                Ok(())
            },
        );
        #[cfg(feature = "desktop-smoke")]
        if revealed {
            smoke_log("startup reveal main window shown");
        }
        #[cfg(not(feature = "desktop-smoke"))]
        let _ = revealed;
    });
    if dispatch_res.is_err() {
        let recovery = app.try_state::<Arc<WebviewRecoveryState>>();
        let shutting_down =
            !should_execute_main_thread_reveal(recovery.as_deref().map(Arc::as_ref));
        reveal.abort_reveal(shutting_down);
    }
}

fn reveal_main_window_once(app: &AppHandle) {
    let Some(reveal) = app
        .try_state::<Arc<StartupWindowReveal>>()
        .map(|state| Arc::clone(state.inner()))
    else {
        return;
    };
    let recovery = app.try_state::<Arc<WebviewRecoveryState>>();
    if !try_claim_startup_reveal(reveal.as_ref(), recovery.as_deref().map(Arc::as_ref)) {
        return;
    }
    dispatch_claimed_main_thread_reveal(app, &reveal);
}

pub(crate) fn spawn_startup_reveal_watchdog(app_handle: AppHandle) {
    let Some(reveal) = app_handle
        .try_state::<Arc<StartupWindowReveal>>()
        .map(|state| Arc::clone(state.inner()))
    else {
        return;
    };
    if !reveal.try_arm_watchdog() {
        return;
    }
    let reveal_for_thread = Arc::clone(&reveal);
    let spawn_res = std::thread::Builder::new()
        .name(String::from("fs01-reveal-watchdog"))
        .spawn(move || {
            let timed_out = {
                let guard = reveal_for_thread
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let (mut guard, _) = reveal_for_thread
                    .cvar
                    .wait_timeout_while(guard, STARTUP_REVEAL_WATCHDOG_TIMEOUT, |inner| {
                        should_continue_watchdog_wait(inner.latch)
                    })
                    .unwrap_or_else(|e| e.into_inner());
                guard.watchdog_active = false;
                is_watchdog_timed_out_state(guard.latch)
            };
            if !timed_out {
                return;
            }
            let recovery = app_handle.try_state::<Arc<WebviewRecoveryState>>();
            if recovery
                .as_deref()
                .map(Arc::as_ref)
                .is_some_and(WebviewRecoveryState::is_shutting_down)
            {
                reveal_for_thread.disarm();
                return;
            }
            if !try_claim_startup_reveal(
                reveal_for_thread.as_ref(),
                recovery.as_deref().map(Arc::as_ref),
            ) {
                return;
            }
            if let Some(metrics) = app_handle.try_state::<Arc<ProcessMetrics>>() {
                let mut guard = metrics.milestones.lock().unwrap_or_else(|e| e.into_inner());
                guard.boot_failed = true;
            }
            eprintln!(
                "[FS-01] startup reveal watchdog triggered after {}s without causal reveal; forcing main window visible",
                STARTUP_REVEAL_WATCHDOG_TIMEOUT.as_secs()
            );
            #[cfg(feature = "desktop-smoke")]
            smoke_log("startup reveal watchdog triggered; forcing main window visible");
            dispatch_claimed_main_thread_reveal(&app_handle, &reveal_for_thread);
        });
    if spawn_res.is_err() {
        let mut guard = reveal.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.watchdog_active = false;
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneRecord {
    pub spawn_to_shell_ready_ms: Option<f64>,
    pub spawn_to_gpu_context_ready_ms: Option<f64>,
    pub spawn_to_first_frame_fence_ms: Option<f64>,
    pub spawn_to_app_ready_ms: Option<f64>,
    pub spawn_to_window_revealed_ms: Option<f64>,
    pub web_shell_ready_ms: Option<f64>,
    pub web_first_frame_fence_ms: Option<f64>,
    pub web_app_ready_ms: Option<f64>,
    pub boot_failed: bool,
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

fn env_forces_software_gpu_with<F>(get_var: F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    if get_var("LIBGL_ALWAYS_SOFTWARE").as_deref() == Some("1")
        || get_var("FS01_HEADLESS_XVFB").as_deref() == Some("1")
    {
        return true;
    }
    if let Some(driver) = get_var("GALLIUM_DRIVER") {
        let normalized = driver.trim().to_ascii_lowercase();
        if matches!(normalized.as_str(), "llvmpipe" | "softpipe") {
            return true;
        }
    }
    false
}

fn env_forces_software_gpu() -> bool {
    env_forces_software_gpu_with(|key| std::env::var(key).ok())
}

pub fn should_reveal_main_window(milestone: &str, record: &MilestoneRecord) -> bool {
    matches!(
        milestone,
        "fs01-first-frame-fence" | "fs01-app-ready" | "fs01-boot-failed"
    ) || (record.deferred_no_hw_gpu && record.spawn_to_shell_ready_ms.is_some())
}

fn record_milestone(
    record: &mut MilestoneRecord,
    payload: &MilestonePayload,
    wall_ms: f64,
    env_software_gpu: bool,
) {
    match payload.milestone.as_str() {
        "fs01-shell-ready" => {
            if record.spawn_to_shell_ready_ms.is_none() {
                record.spawn_to_shell_ready_ms = Some(wall_ms);
            }
            if record.web_shell_ready_ms.is_none() {
                record.web_shell_ready_ms = payload.web_elapsed_ms;
            }
        }
        "fs01-gpu-context-ready" => {
            if record.spawn_to_gpu_context_ready_ms.is_none() {
                record.spawn_to_gpu_context_ready_ms = Some(wall_ms);
            }
        }
        "fs01-first-frame-fence" => {
            if record.spawn_to_first_frame_fence_ms.is_none() {
                record.spawn_to_first_frame_fence_ms = Some(wall_ms);
            }
            if record.web_first_frame_fence_ms.is_none() {
                record.web_first_frame_fence_ms = payload.web_elapsed_ms;
            }
        }
        "fs01-app-ready" => {
            if record.spawn_to_app_ready_ms.is_none() {
                record.spawn_to_app_ready_ms = Some(wall_ms);
            }
            if record.web_app_ready_ms.is_none() {
                record.web_app_ready_ms = payload.web_elapsed_ms;
            }
        }
        "fs01-boot-failed" => {
            record.boot_failed = true;
        }
        _ => {}
    }
    if let Some(transport) = &payload.transport {
        record.transport = Some(transport.clone());
    }
    if let Some(backend) = &payload.backend {
        record.backend = Some(backend.clone());
    }
    record.deferred_no_hw_gpu |= payload.deferred_no_hw_gpu.unwrap_or(false) || env_software_gpu;
    if let Some(gpu_adapter_info) = &payload.gpu_adapter_info {
        record.gpu_adapter_info = Some(gpu_adapter_info.clone());
    }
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
    let env_software_gpu = env_forces_software_gpu();
    let record = {
        let mut guard = metrics.milestones.lock().unwrap_or_else(|e| e.into_inner());
        record_milestone(&mut guard, &payload, wall_ms, env_software_gpu);
        #[cfg(feature = "desktop-smoke")]
        smoke_log(&format!(
            "milestone {} wall_ms={wall_ms:.1} backend={:?} transport={:?} deferred_no_hw_gpu={} boot_failed={}",
            payload.milestone,
            guard.backend,
            guard.transport,
            guard.deferred_no_hw_gpu,
            guard.boot_failed
        ));
        guard.clone()
    };
    if should_reveal_main_window(payload.milestone.as_str(), &record) {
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
    let startup_reveal_for_events = Arc::clone(&startup_reveal_state);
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
            spawn_startup_reveal_watchdog(app.handle().clone());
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
                }
            }
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                #[cfg(feature = "desktop-smoke")]
                smoke_log("window close-requested");
                startup_reveal_for_events.disarm();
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
                    startup_reveal_for_events.disarm();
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

    fn wait_reveal_watchdog_for_test(reveal: &StartupWindowReveal, timeout: Duration) -> bool {
        let guard = reveal.state.lock().unwrap_or_else(|e| e.into_inner());
        let (guard, _) = reveal
            .cvar
            .wait_timeout_while(guard, timeout, |inner| {
                should_continue_watchdog_wait(inner.latch)
            })
            .unwrap_or_else(|e| e.into_inner());
        is_watchdog_timed_out_state(guard.latch)
    }

    #[test]
    fn startup_window_reveal_claims_once_and_latches_only_after_show_ok() {
        let reveal = StartupWindowReveal::default();
        let metrics = ProcessMetrics {
            started_at: Instant::now(),
            milestones: Mutex::new(MilestoneRecord::default()),
        };

        assert_eq!(reveal.state(), RevealLatchState::Hidden);
        assert!(reveal.try_begin_reveal(false));
        assert_eq!(reveal.state(), RevealLatchState::InProgress);
        assert!(!reveal.try_begin_reveal(false));

        assert!(execute_main_thread_reveal(
            &reveal,
            false,
            Some(&metrics),
            || Ok(())
        ));
        assert!(reveal.is_revealed());
        assert_eq!(reveal.state(), RevealLatchState::Revealed);
        assert!(!reveal.try_begin_reveal(false));
        assert!(!reveal.complete_reveal());

        let first_ts = metrics
            .milestones
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .spawn_to_window_revealed_ms;
        assert!(first_ts.is_some_and(|v| v.is_finite() && v >= 0.0));
    }

    #[test]
    fn startup_window_reveal_rolls_back_on_show_error_or_missing_window() {
        let reveal = StartupWindowReveal::default();
        let metrics = ProcessMetrics {
            started_at: Instant::now(),
            milestones: Mutex::new(MilestoneRecord::default()),
        };

        assert!(reveal.try_begin_reveal(false));
        assert!(!execute_main_thread_reveal(
            &reveal,
            false,
            Some(&metrics),
            || Err(())
        ));
        assert_eq!(reveal.state(), RevealLatchState::Hidden);
        assert!(!reveal.is_revealed());
        assert!(metrics
            .milestones
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .spawn_to_window_revealed_ms
            .is_none());

        assert!(reveal.try_begin_reveal(false));
        assert!(execute_main_thread_reveal(
            &reveal,
            false,
            Some(&metrics),
            || Ok(())
        ));
        assert!(reveal.is_revealed());
        assert!(metrics
            .milestones
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .spawn_to_window_revealed_ms
            .is_some());
    }

    #[test]
    fn startup_window_reveal_skips_and_disarms_while_shutting_down() {
        let reveal = StartupWindowReveal::default();
        assert!(!reveal.try_begin_reveal(true));
        assert_eq!(reveal.state(), RevealLatchState::Disarmed);
        assert!(!reveal.try_begin_reveal(false));
        assert!(!reveal.is_revealed());

        let reveal_inflight = StartupWindowReveal::default();
        assert!(reveal_inflight.try_begin_reveal(false));
        assert!(!execute_main_thread_reveal(
            &reveal_inflight,
            true,
            None,
            || Ok(())
        ));
        assert_eq!(reveal_inflight.state(), RevealLatchState::Disarmed);
        assert!(!reveal_inflight.try_begin_reveal(false));
    }

    #[test]
    fn startup_window_reveal_reset_for_hidden_rebuild_rearms_unshut_latch() {
        let reveal = StartupWindowReveal::default();
        assert!(reveal.try_begin_reveal(false));
        assert!(reveal.complete_reveal());
        assert!(reveal.is_revealed());

        reveal.reset_for_hidden_rebuild();
        assert_eq!(reveal.state(), RevealLatchState::Hidden);
        assert!(reveal.try_begin_reveal(false));
        assert!(reveal.complete_reveal());
        assert!(reveal.is_revealed());

        let disarmed = StartupWindowReveal::default();
        disarmed.disarm();
        assert_eq!(disarmed.state(), RevealLatchState::Disarmed);
        disarmed.reset_for_hidden_rebuild();
        assert_eq!(disarmed.state(), RevealLatchState::Disarmed);
    }

    #[test]
    fn startup_reveal_watchdog_wakes_immediately_on_reveal_and_shutdown_disarm() {
        let reveal_ok = Arc::new(StartupWindowReveal::default());
        let reveal_ok_bg = Arc::clone(&reveal_ok);
        let t0 = Instant::now();
        let waiter = std::thread::spawn(move || {
            wait_reveal_watchdog_for_test(&reveal_ok_bg, Duration::from_secs(5))
        });
        assert!(reveal_ok.try_begin_reveal(false));
        assert!(reveal_ok.complete_reveal());
        let timed_out = waiter.join().expect("watchdog waiter thread must join");
        assert!(!timed_out);
        assert!(t0.elapsed() < Duration::from_secs(1));

        let reveal_shutdown = Arc::new(StartupWindowReveal::default());
        let reveal_shutdown_bg = Arc::clone(&reveal_shutdown);
        let t1 = Instant::now();
        let waiter2 = std::thread::spawn(move || {
            wait_reveal_watchdog_for_test(&reveal_shutdown_bg, Duration::from_secs(5))
        });
        reveal_shutdown.disarm();
        let timed_out2 = waiter2.join().expect("shutdown waiter thread must join");
        assert!(!timed_out2);
        assert!(t1.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn startup_reveal_watchdog_times_out_when_unrevealed_and_forces_reveal() {
        let reveal = StartupWindowReveal::default();
        let metrics = ProcessMetrics {
            started_at: Instant::now(),
            milestones: Mutex::new(MilestoneRecord::default()),
        };
        let timed_out = wait_reveal_watchdog_for_test(&reveal, Duration::from_millis(20));
        assert!(timed_out);
        assert_eq!(reveal.state(), RevealLatchState::Hidden);

        assert!(try_claim_startup_reveal(&reveal, None));
        {
            let mut guard = metrics.milestones.lock().unwrap_or_else(|e| e.into_inner());
            guard.boot_failed = true;
        }
        assert!(execute_main_thread_reveal(
            &reveal,
            false,
            Some(&metrics),
            || Ok(())
        ));
        let snapshot = metrics
            .milestones
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        assert!(snapshot.boot_failed);
        assert!(snapshot.spawn_to_window_revealed_ms.is_some());
    }

    #[test]
    fn env_forces_software_gpu_detects_gallium_llvmpipe_and_softpipe() {
        assert!(!env_forces_software_gpu_with(|_| None));
        assert!(env_forces_software_gpu_with(|k| {
            (k == "LIBGL_ALWAYS_SOFTWARE").then(|| String::from("1"))
        }));
        assert!(env_forces_software_gpu_with(|k| {
            (k == "FS01_HEADLESS_XVFB").then(|| String::from("1"))
        }));
        assert!(env_forces_software_gpu_with(|k| {
            (k == "GALLIUM_DRIVER").then(|| String::from("llvmpipe"))
        }));
        assert!(env_forces_software_gpu_with(|k| {
            (k == "GALLIUM_DRIVER").then(|| String::from("  SoftPipe "))
        }));
        assert!(!env_forces_software_gpu_with(|k| {
            (k == "GALLIUM_DRIVER").then(|| String::from("radeonsi"))
        }));
        assert!(!env_forces_software_gpu_with(|k| {
            (k == "GALLIUM_DRIVER").then(|| String::from("iris"))
        }));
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

    fn make_milestone_payload(milestone: &str) -> MilestonePayload {
        MilestonePayload {
            milestone: String::from(milestone),
            web_elapsed_ms: None,
            transport: None,
            backend: None,
            deferred_no_hw_gpu: None,
            gpu_adapter_info: None,
        }
    }

    #[test]
    fn causal_reveal_holds_hardware_gpu_until_first_frame_fence() {
        let mut record = MilestoneRecord::default();
        let mut shell = make_milestone_payload("fs01-shell-ready");
        shell.web_elapsed_ms = Some(120.5);
        shell.transport = Some(String::from("tauri-ipc"));
        shell.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut record, &shell, 210.0, false);
        assert!(!should_reveal_main_window(shell.milestone.as_str(), &record));

        let mut gpu = make_milestone_payload("fs01-gpu-context-ready");
        gpu.backend = Some(String::from("webgpu"));
        gpu.deferred_no_hw_gpu = Some(false);
        gpu.gpu_adapter_info = Some(String::from("NVIDIA GeForce RTX 5070 Ti"));
        record_milestone(&mut record, &gpu, 315.0, false);
        assert!(!should_reveal_main_window(gpu.milestone.as_str(), &record));
        assert_eq!(record.spawn_to_gpu_context_ready_ms, Some(315.0));

        let mut fence = make_milestone_payload("fs01-first-frame-fence");
        fence.web_elapsed_ms = Some(890.0);
        fence.backend = Some(String::from("webgpu"));
        fence.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut record, &fence, 980.0, false);
        assert!(should_reveal_main_window(fence.milestone.as_str(), &record));
        assert_eq!(record.spawn_to_first_frame_fence_ms, Some(980.0));
        assert_eq!(record.web_first_frame_fence_ms, Some(890.0));

        let mut app_ready = make_milestone_payload("fs01-app-ready");
        app_ready.web_elapsed_ms = Some(912.0);
        record_milestone(&mut record, &app_ready, 1005.0, false);
        assert!(should_reveal_main_window(app_ready.milestone.as_str(), &record));
        assert_eq!(record.spawn_to_app_ready_ms, Some(1005.0));
        assert_eq!(record.web_app_ready_ms, Some(912.0));
        assert!(!record.boot_failed);
    }

    #[test]
    fn causal_reveal_opens_on_app_ready_for_sweep_cold_boot_without_3d_fence() {
        let mut record = MilestoneRecord::default();
        let mut shell = make_milestone_payload("fs01-shell-ready");
        shell.web_elapsed_ms = Some(95.0);
        shell.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut record, &shell, 180.0, false);
        assert!(!should_reveal_main_window(shell.milestone.as_str(), &record));

        let mut app_ready = make_milestone_payload("fs01-app-ready");
        app_ready.web_elapsed_ms = Some(260.0);
        record_milestone(&mut record, &app_ready, 345.0, false);
        assert!(record.spawn_to_first_frame_fence_ms.is_none());
        assert!(should_reveal_main_window(app_ready.milestone.as_str(), &record));
    }

    #[test]
    fn causal_reveal_opens_on_boot_failed_with_or_without_shell_ready() {
        let mut early_record = MilestoneRecord::default();
        let early_fail = make_milestone_payload("fs01-boot-failed");
        record_milestone(&mut early_record, &early_fail, 85.0, false);
        assert!(early_record.boot_failed);
        assert!(early_record.spawn_to_shell_ready_ms.is_none());
        assert!(should_reveal_main_window(early_fail.milestone.as_str(), &early_record));

        let mut post_shell = MilestoneRecord::default();
        let shell = make_milestone_payload("fs01-shell-ready");
        record_milestone(&mut post_shell, &shell, 190.0, false);
        assert!(!should_reveal_main_window(shell.milestone.as_str(), &post_shell));
        let post_fail = make_milestone_payload("fs01-boot-failed");
        record_milestone(&mut post_shell, &post_fail, 420.0, false);
        assert!(post_shell.boot_failed);
        assert!(should_reveal_main_window(post_fail.milestone.as_str(), &post_shell));
    }

    #[test]
    fn causal_reveal_opens_immediately_for_software_gpu_from_env_shell_or_gpu_context() {
        let mut env_record = MilestoneRecord::default();
        let mut env_shell = make_milestone_payload("fs01-shell-ready");
        env_shell.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut env_record, &env_shell, 200.0, true);
        assert!(env_record.deferred_no_hw_gpu);
        assert!(should_reveal_main_window(env_shell.milestone.as_str(), &env_record));

        let mut shell_sw_record = MilestoneRecord::default();
        let mut shell_sw = make_milestone_payload("fs01-shell-ready");
        shell_sw.deferred_no_hw_gpu = Some(true);
        record_milestone(&mut shell_sw_record, &shell_sw, 215.0, false);
        assert!(shell_sw_record.deferred_no_hw_gpu);
        assert!(should_reveal_main_window(shell_sw.milestone.as_str(), &shell_sw_record));

        let mut gpu_sw_record = MilestoneRecord::default();
        let mut hw_shell = make_milestone_payload("fs01-shell-ready");
        hw_shell.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut gpu_sw_record, &hw_shell, 220.0, false);
        assert!(!should_reveal_main_window(hw_shell.milestone.as_str(), &gpu_sw_record));

        let mut gpu_sw = make_milestone_payload("fs01-gpu-context-ready");
        gpu_sw.backend = Some(String::from("webgl2"));
        gpu_sw.deferred_no_hw_gpu = Some(true);
        gpu_sw.gpu_adapter_info = Some(String::from("Google SwiftShader"));
        record_milestone(&mut gpu_sw_record, &gpu_sw, 360.0, false);
        assert!(gpu_sw_record.deferred_no_hw_gpu);
        assert_eq!(gpu_sw_record.spawn_to_gpu_context_ready_ms, Some(360.0));
        assert!(should_reveal_main_window(gpu_sw.milestone.as_str(), &gpu_sw_record));
    }

    #[test]
    fn causal_reveal_rejects_non_reveal_cases_and_software_gpu_before_shell_ready() {
        let mut record = MilestoneRecord::default();
        let mut early_sw_gpu = make_milestone_payload("fs01-gpu-context-ready");
        early_sw_gpu.deferred_no_hw_gpu = Some(true);
        record_milestone(&mut record, &early_sw_gpu, 150.0, false);
        assert!(record.deferred_no_hw_gpu);
        assert!(record.spawn_to_shell_ready_ms.is_none());
        assert!(!should_reveal_main_window(early_sw_gpu.milestone.as_str(), &record));
        assert!(!should_reveal_main_window("smoke-step-1", &record));
        assert!(!should_reveal_main_window("unknown-milestone", &record));

        let mut late_shell = make_milestone_payload("fs01-shell-ready");
        late_shell.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut record, &late_shell, 240.0, false);
        assert!(record.deferred_no_hw_gpu);
        assert!(should_reveal_main_window(late_shell.milestone.as_str(), &record));

        let mut hw_record = MilestoneRecord::default();
        let hw_shell = make_milestone_payload("fs01-shell-ready");
        record_milestone(&mut hw_record, &hw_shell, 200.0, false);
        assert!(!should_reveal_main_window("fs01-shell-ready", &hw_record));
        assert!(!should_reveal_main_window("fs01-gpu-context-ready", &hw_record));
        assert!(!should_reveal_main_window("smoke-step-2", &hw_record));
        assert!(!should_reveal_main_window("fs01-unrecognized", &hw_record));
    }

    #[test]
    fn milestone_record_latches_first_timestamps_and_serializes_camel_case() {
        let mut record = MilestoneRecord::default();

        let mut shell1 = make_milestone_payload("fs01-shell-ready");
        shell1.web_elapsed_ms = Some(100.0);
        shell1.transport = Some(String::from("tauri-ipc"));
        record_milestone(&mut record, &shell1, 200.0, false);

        let mut shell2 = make_milestone_payload("fs01-shell-ready");
        shell2.web_elapsed_ms = Some(999.0);
        record_milestone(&mut record, &shell2, 999.0, false);

        let mut gpu1 = make_milestone_payload("fs01-gpu-context-ready");
        gpu1.backend = Some(String::from("webgpu"));
        gpu1.deferred_no_hw_gpu = Some(true);
        gpu1.gpu_adapter_info = Some(String::from("llvmpipe"));
        record_milestone(&mut record, &gpu1, 300.0, false);

        let mut gpu2 = make_milestone_payload("fs01-gpu-context-ready");
        gpu2.deferred_no_hw_gpu = Some(false);
        record_milestone(&mut record, &gpu2, 888.0, false);

        let mut fence1 = make_milestone_payload("fs01-first-frame-fence");
        fence1.web_elapsed_ms = Some(450.0);
        record_milestone(&mut record, &fence1, 550.0, false);

        let mut fence2 = make_milestone_payload("fs01-first-frame-fence");
        fence2.web_elapsed_ms = Some(777.0);
        record_milestone(&mut record, &fence2, 777.0, false);

        let mut ready1 = make_milestone_payload("fs01-app-ready");
        ready1.web_elapsed_ms = Some(480.0);
        record_milestone(&mut record, &ready1, 580.0, false);

        let mut ready2 = make_milestone_payload("fs01-app-ready");
        ready2.web_elapsed_ms = Some(666.0);
        record_milestone(&mut record, &ready2, 666.0, false);

        assert_eq!(record.spawn_to_shell_ready_ms, Some(200.0));
        assert_eq!(record.web_shell_ready_ms, Some(100.0));
        assert_eq!(record.spawn_to_gpu_context_ready_ms, Some(300.0));
        assert_eq!(record.spawn_to_first_frame_fence_ms, Some(550.0));
        assert_eq!(record.web_first_frame_fence_ms, Some(450.0));
        assert_eq!(record.spawn_to_app_ready_ms, Some(580.0));
        assert_eq!(record.web_app_ready_ms, Some(480.0));
        assert!(record.deferred_no_hw_gpu);
        assert!(!record.boot_failed);

        let json = serde_json::to_value(&record).expect("MilestoneRecord must serialize to JSON");
        assert_eq!(json["spawnToShellReadyMs"].as_f64(), Some(200.0));
        assert_eq!(json["spawnToGpuContextReadyMs"].as_f64(), Some(300.0));
        assert_eq!(json["spawnToFirstFrameFenceMs"].as_f64(), Some(550.0));
        assert_eq!(json["spawnToAppReadyMs"].as_f64(), Some(580.0));
        assert!(json["spawnToWindowRevealedMs"].is_null());
        record.spawn_to_window_revealed_ms = Some(562.5);
        let json_with_reveal =
            serde_json::to_value(&record).expect("MilestoneRecord with reveal must serialize");
        assert_eq!(json_with_reveal["spawnToWindowRevealedMs"].as_f64(), Some(562.5));
        assert_eq!(json["webShellReadyMs"].as_f64(), Some(100.0));
        assert_eq!(json["webFirstFrameFenceMs"].as_f64(), Some(450.0));
        assert_eq!(json["webAppReadyMs"].as_f64(), Some(480.0));
        assert_eq!(json["bootFailed"].as_bool(), Some(false));
        assert_eq!(json["deferredNoHwGpu"].as_bool(), Some(true));
        assert_eq!(json["backend"].as_str(), Some("webgpu"));
        assert_eq!(json["transport"].as_str(), Some("tauri-ipc"));
        assert_eq!(json["gpuAdapterInfo"].as_str(), Some("llvmpipe"));
    }

    #[test]
    fn startup_window_reveal_mutually_excludes_recovery_shutdown_latch() {
        let recovery = WebviewRecoveryState::default();
        let reveal_before_shutdown = StartupWindowReveal::default();
        assert!(should_execute_main_thread_reveal(Some(&recovery)));
        assert!(try_claim_startup_reveal(&reveal_before_shutdown, Some(&recovery)));
        assert!(!try_claim_startup_reveal(&reveal_before_shutdown, Some(&recovery)));

        let _ = recovery.begin_shutdown();
        assert!(recovery.is_shutting_down());
        assert!(!should_execute_main_thread_reveal(Some(&recovery)));

        let reveal_after_shutdown = StartupWindowReveal::default();
        assert!(!try_claim_startup_reveal(&reveal_after_shutdown, Some(&recovery)));
        assert!(!try_claim_startup_reveal(&reveal_after_shutdown, Some(&recovery)));
    }
}

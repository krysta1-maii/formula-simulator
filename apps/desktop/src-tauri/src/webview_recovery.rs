use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessFailureKind {
    BrowserProcessExited,
    RenderProcessExited,
    FrameRenderProcessExited,
    GpuProcessExited,
    Unresponsive,
    Other(i32),
}

impl ProcessFailureKind {
    pub fn label(self) -> String {
        match self {
            Self::BrowserProcessExited => String::from("BrowserProcessExited"),
            Self::RenderProcessExited => String::from("RenderProcessExited"),
            Self::FrameRenderProcessExited => String::from("FrameRenderProcessExited"),
            Self::GpuProcessExited => String::from("GpuProcessExited"),
            Self::Unresponsive => String::from("Unresponsive"),
            Self::Other(raw) => format!("Other({raw})"),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessFailureDetails {
    pub kind: ProcessFailureKind,
    pub reason_code: Option<i32>,
    pub exit_code: Option<i32>,
    pub browser_pid: Option<u32>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryAction {
    RebuildWindow {
        attempt: usize,
        max_attempts: usize,
    },
    ReloadWebview {
        attempt: usize,
        max_attempts: usize,
    },
    PromptUserAfterExhaustion {
        attempts: usize,
        exit_code: Option<i32>,
        reason_code: Option<i32>,
    },
    LogOnly,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RecoveryPolicy {
    pub max_browser_rebuilds: usize,
    pub max_render_reloads: usize,
    pub window: Duration,
}

impl Default for RecoveryPolicy {
    fn default() -> Self {
        Self {
            max_browser_rebuilds: 3,
            max_render_reloads: 3,
            window: Duration::from_secs(60),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryPhase {
    Idle,
    Recovering { generation: u64 },
    PromptingUser,
}

#[derive(Debug)]
pub struct RecoveryTracker {
    policy: RecoveryPolicy,
    phase: RecoveryPhase,
    generation: u64,
    browser_failures: VecDeque<Instant>,
    render_failures: VecDeque<Instant>,
    last_browser_failure: Option<ProcessFailureDetails>,
    browser_failure_recorded_for_generation: Option<u64>,
}

impl Default for RecoveryTracker {
    fn default() -> Self {
        Self::new(RecoveryPolicy::default())
    }
}

impl RecoveryTracker {
    pub fn new(policy: RecoveryPolicy) -> Self {
        Self {
            policy,
            phase: RecoveryPhase::Idle,
            generation: 0,
            browser_failures: VecDeque::new(),
            render_failures: VecDeque::new(),
            last_browser_failure: None,
            browser_failure_recorded_for_generation: None,
        }
    }

    pub fn register_window(&mut self) -> u64 {
        self.generation = self.generation.saturating_add(1);
        self.phase = RecoveryPhase::Idle;
        self.browser_failure_recorded_for_generation = None;
        self.generation
    }

    pub fn current_generation(&self) -> u64 {
        self.generation
    }

    pub fn phase(&self) -> RecoveryPhase {
        self.phase
    }

    pub fn last_browser_failure(&self) -> Option<&ProcessFailureDetails> {
        self.last_browser_failure.as_ref()
    }

    pub fn on_process_failed(
        &mut self,
        generation: u64,
        details: ProcessFailureDetails,
        now: Instant,
    ) -> RecoveryAction {
        if generation != self.generation {
            return RecoveryAction::LogOnly;
        }
        match details.kind {
            ProcessFailureKind::BrowserProcessExited => {
                self.record_browser_failure(generation, details, now)
            }
            ProcessFailureKind::RenderProcessExited
            | ProcessFailureKind::FrameRenderProcessExited => {
                self.record_render_failure(details, now)
            }
            ProcessFailureKind::GpuProcessExited
            | ProcessFailureKind::Unresponsive
            | ProcessFailureKind::Other(_) => RecoveryAction::LogOnly,
        }
    }

    pub fn on_browser_process_exited(
        &mut self,
        generation: u64,
        browser_pid: u32,
        now: Instant,
    ) -> RecoveryAction {
        let details = ProcessFailureDetails {
            kind: ProcessFailureKind::BrowserProcessExited,
            reason_code: None,
            exit_code: None,
            browser_pid: Some(browser_pid),
        };
        self.record_browser_failure(generation, details, now)
    }

    pub fn on_recovery_failed(&mut self, generation: u64) -> RecoveryAction {
        if generation != self.generation {
            return RecoveryAction::LogOnly;
        }
        self.phase = RecoveryPhase::PromptingUser;
        let attempts = self.browser_failures.len().max(1);
        let exit_code = self.last_browser_failure.as_ref().and_then(|d| d.exit_code);
        let reason_code = self
            .last_browser_failure
            .as_ref()
            .and_then(|d| d.reason_code);
        RecoveryAction::PromptUserAfterExhaustion {
            attempts,
            exit_code,
            reason_code,
        }
    }

    pub fn on_user_retry(&mut self) {
        self.browser_failures.clear();
        self.render_failures.clear();
        self.last_browser_failure = None;
        self.browser_failure_recorded_for_generation = None;
        self.phase = RecoveryPhase::Recovering {
            generation: self.generation,
        };
    }

    pub fn finish_exit(&mut self) {
        self.phase = RecoveryPhase::Idle;
    }

    pub fn is_preventing_exit(&self) -> bool {
        !matches!(self.phase, RecoveryPhase::Idle)
    }

    fn record_browser_failure(
        &mut self,
        generation: u64,
        details: ProcessFailureDetails,
        now: Instant,
    ) -> RecoveryAction {
        if generation != self.generation {
            return RecoveryAction::LogOnly;
        }
        if self.browser_failure_recorded_for_generation == Some(generation) {
            self.update_last_browser_failure(details);
            return RecoveryAction::LogOnly;
        }
        if !matches!(self.phase, RecoveryPhase::Idle) {
            self.update_last_browser_failure(details);
            return RecoveryAction::LogOnly;
        }

        self.browser_failure_recorded_for_generation = Some(generation);
        self.update_last_browser_failure(details);
        prune_old(&mut self.browser_failures, now, self.policy.window);
        self.browser_failures.push_back(now);
        let attempts = self.browser_failures.len();
        if attempts <= self.policy.max_browser_rebuilds {
            self.phase = RecoveryPhase::Recovering { generation };
            RecoveryAction::RebuildWindow {
                attempt: attempts,
                max_attempts: self.policy.max_browser_rebuilds,
            }
        } else {
            self.phase = RecoveryPhase::PromptingUser;
            let exit_code = self.last_browser_failure.as_ref().and_then(|d| d.exit_code);
            let reason_code = self
                .last_browser_failure
                .as_ref()
                .and_then(|d| d.reason_code);
            RecoveryAction::PromptUserAfterExhaustion {
                attempts,
                exit_code,
                reason_code,
            }
        }
    }

    fn record_render_failure(
        &mut self,
        details: ProcessFailureDetails,
        now: Instant,
    ) -> RecoveryAction {
        if !matches!(self.phase, RecoveryPhase::Idle) {
            return RecoveryAction::LogOnly;
        }
        prune_old(&mut self.render_failures, now, self.policy.window);
        self.render_failures.push_back(now);
        let attempts = self.render_failures.len();
        if attempts <= self.policy.max_render_reloads {
            RecoveryAction::ReloadWebview {
                attempt: attempts,
                max_attempts: self.policy.max_render_reloads,
            }
        } else {
            self.phase = RecoveryPhase::PromptingUser;
            RecoveryAction::PromptUserAfterExhaustion {
                attempts,
                exit_code: details.exit_code,
                reason_code: details.reason_code,
            }
        }
    }

    fn update_last_browser_failure(&mut self, incoming: ProcessFailureDetails) {
        match &mut self.last_browser_failure {
            Some(existing) => {
                existing.kind = incoming.kind;
                if incoming.exit_code.is_some() {
                    existing.exit_code = incoming.exit_code;
                }
                if incoming.reason_code.is_some() {
                    existing.reason_code = incoming.reason_code;
                }
                if incoming.browser_pid.is_some() {
                    existing.browser_pid = incoming.browser_pid;
                }
            }
            None => {
                self.last_browser_failure = Some(incoming);
            }
        }
    }
}

fn prune_old(entries: &mut VecDeque<Instant>, now: Instant, window: Duration) {
    while let Some(&front) = entries.front() {
        if now.saturating_duration_since(front) >= window {
            entries.pop_front();
        } else {
            break;
        }
    }
}

pub fn format_exit_code_hex(exit_code: i32) -> String {
    format!("0x{:08X}", exit_code as u32)
}

pub fn format_failure_log(details: &ProcessFailureDetails) -> String {
    let exit = details
        .exit_code
        .map(format_exit_code_hex)
        .unwrap_or_else(|| String::from("none"));
    let reason = details
        .reason_code
        .map(|code| code.to_string())
        .unwrap_or_else(|| String::from("none"));
    let pid = details
        .browser_pid
        .map(|id| id.to_string())
        .unwrap_or_else(|| String::from("none"));
    format!(
        "[FS-01] WebView2 process failure: kind={} exit_code={} reason_code={} browser_pid={}",
        details.kind.label(),
        exit,
        reason,
        pid
    )
}

pub fn format_exhausted_dialog(
    attempts: usize,
    exit_code: Option<i32>,
    reason_code: Option<i32>,
) -> String {
    let mut lines = vec![format!(
        "WebView2 浏览器或渲染进程在短时间内连续异常退出（已重试 {attempts} 次），无法自动恢复界面。"
    )];
    let mut diagnostics = Vec::new();
    if let Some(code) = exit_code {
        diagnostics.push(format!("退出码：{}", format_exit_code_hex(code)));
    }
    if let Some(reason) = reason_code {
        diagnostics.push(format!("原因码：{reason}"));
    }
    if !diagnostics.is_empty() {
        lines.push(diagnostics.join("，"));
    }
    lines.push(String::from(
        "若您安装了 RTSS (RivaTuner Statistics Server) / MSI Afterburner 等叠加层或 Hook 注入软件，请将 msedgewebview2.exe 添加至应用列表并将 Application detection level 设为 None 后重试。",
    ));
    lines.join("\n\n")
}

#[derive(Default)]
pub struct WebviewRecoveryState {
    tracker: Mutex<RecoveryTracker>,
}

impl WebviewRecoveryState {
    pub fn register_window(&self) -> u64 {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.register_window()
    }

    pub fn current_generation(&self) -> u64 {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.current_generation()
    }

    pub fn on_process_failed(
        &self,
        generation: u64,
        details: ProcessFailureDetails,
        now: Instant,
    ) -> RecoveryAction {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.on_process_failed(generation, details, now)
    }

    pub fn on_browser_process_exited(
        &self,
        generation: u64,
        browser_pid: u32,
        now: Instant,
    ) -> RecoveryAction {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.on_browser_process_exited(generation, browser_pid, now)
    }

    pub fn on_recovery_failed(&self, generation: u64) -> RecoveryAction {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.on_recovery_failed(generation)
    }

    pub fn on_user_retry(&self) {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.on_user_retry();
    }

    pub fn finish_exit(&self) {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.finish_exit();
    }

    pub fn is_preventing_exit(&self) -> bool {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.is_preventing_exit()
    }
}

#[cfg(windows)]
mod windows_impl {
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WebviewWindowBuilder};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND, COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED,
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_REASON, ICoreWebView2BrowserProcessExitedEventArgs,
        ICoreWebView2Controller, ICoreWebView2Environment, ICoreWebView2Environment5,
        ICoreWebView2ProcessFailedEventArgs, ICoreWebView2ProcessFailedEventArgs2,
    };
    use webview2_com::{BrowserProcessExitedEventHandler, ProcessFailedEventHandler};
    use windows_core::Interface;

    use super::{
        format_exhausted_dialog, format_failure_log, ProcessFailureDetails, ProcessFailureKind,
        RecoveryAction, WebviewRecoveryState,
    };

    const MAIN_WINDOW_LABEL: &str = "main";
    const DESTROY_POLL_INTERVAL: Duration = Duration::from_millis(25);
    const DESTROY_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
    const BROWSER_EXIT_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
    const REBUILD_RETRY_DELAY: Duration = Duration::from_millis(300);

    struct WindowSnapshot {
        visible: bool,
        maximized: bool,
        fullscreen: bool,
        minimized: bool,
        outer_position: Option<PhysicalPosition<i32>>,
        inner_size: Option<PhysicalSize<u32>>,
    }

    impl Default for WindowSnapshot {
        fn default() -> Self {
            Self {
                visible: true,
                maximized: false,
                fullscreen: false,
                minimized: false,
                outer_position: None,
                inner_size: None,
            }
        }
    }

    fn capture_snapshot(window: &WebviewWindow) -> WindowSnapshot {
        WindowSnapshot {
            visible: window.is_visible().unwrap_or(true),
            maximized: window.is_maximized().unwrap_or(false),
            fullscreen: window.is_fullscreen().unwrap_or(false),
            minimized: window.is_minimized().unwrap_or(false),
            outer_position: window.outer_position().ok(),
            inner_size: window.inner_size().ok(),
        }
    }

    fn apply_snapshot(window: &WebviewWindow, snapshot: &WindowSnapshot) {
        if !snapshot.maximized && !snapshot.fullscreen && !snapshot.minimized {
            if let Some(size) = snapshot.inner_size {
                if size.width > 0 && size.height > 0 {
                    let _ = window.set_size(size);
                }
            }
            if let Some(position) = snapshot.outer_position {
                let _ = window.set_position(position);
            }
        }
        if snapshot.fullscreen {
            let _ = window.set_fullscreen(true);
        } else if snapshot.maximized {
            let _ = window.maximize();
        }
        if snapshot.visible {
            let _ = window.show();
        }
        if snapshot.minimized {
            let _ = window.minimize();
        } else if snapshot.visible {
            let _ = window.set_focus();
        }
    }

    fn map_process_failed_kind(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> ProcessFailureKind {
        if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
            ProcessFailureKind::BrowserProcessExited
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
            ProcessFailureKind::RenderProcessExited
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED {
            ProcessFailureKind::FrameRenderProcessExited
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED {
            ProcessFailureKind::GpuProcessExited
        } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
            ProcessFailureKind::Unresponsive
        } else {
            ProcessFailureKind::Other(kind.0)
        }
    }

    #[allow(unsafe_code)]
    fn extract_process_failed_details(
        args: Option<&ICoreWebView2ProcessFailedEventArgs>,
    ) -> ProcessFailureDetails {
        let mut kind = ProcessFailureKind::Other(-1);
        let mut reason_code = None;
        let mut exit_code = None;

        if let Some(args) = args {
            let mut raw_kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if unsafe { args.ProcessFailedKind(&mut raw_kind) }.is_ok() {
                kind = map_process_failed_kind(raw_kind);
            }
            if let Ok(args2) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                let mut raw_reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                if unsafe { args2.Reason(&mut raw_reason) }.is_ok() {
                    reason_code = Some(raw_reason.0);
                }
                let mut raw_exit = 0i32;
                if unsafe { args2.ExitCode(&mut raw_exit) }.is_ok() {
                    exit_code = Some(raw_exit);
                }
            }
        }

        ProcessFailureDetails {
            kind,
            reason_code,
            exit_code,
            browser_pid: None,
        }
    }

    #[allow(unsafe_code)]
    fn extract_browser_exit_info(
        args: Option<&ICoreWebView2BrowserProcessExitedEventArgs>,
    ) -> (COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND, u32) {
        let mut exit_kind = COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND::default();
        let mut pid = 0u32;
        if let Some(args) = args {
            let _ = unsafe { args.BrowserProcessExitKind(&mut exit_kind) };
            let _ = unsafe { args.BrowserProcessId(&mut pid) };
        }
        (exit_kind, pid)
    }

    fn signal_browser_exited(signal: &Arc<(Mutex<bool>, Condvar)>) {
        let (lock, cvar) = &**signal;
        let mut exited = lock.lock().unwrap_or_else(|e| e.into_inner());
        *exited = true;
        cvar.notify_all();
    }

    fn wait_for_browser_exited(signal: &Arc<(Mutex<bool>, Condvar)>, timeout: Duration) {
        let (lock, cvar) = &**signal;
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if !*guard {
            let _ = cvar.wait_timeout_while(guard, timeout, |exited| !*exited);
        }
    }

    #[allow(unsafe_code)]
    fn attach_webview2_handlers(
        app: AppHandle,
        generation: u64,
        controller: ICoreWebView2Controller,
        environment: ICoreWebView2Environment,
        browser_exited_signal: Arc<(Mutex<bool>, Condvar)>,
    ) -> windows_core::Result<()> {
        let webview = unsafe { controller.CoreWebView2()? };

        let app_for_pf = app.clone();
        let signal_for_pf = Arc::clone(&browser_exited_signal);
        let pf_handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
            let details = extract_process_failed_details(args.as_ref());
            eprintln!("{}", format_failure_log(&details));
            let action = {
                let state = app_for_pf.state::<Arc<WebviewRecoveryState>>();
                state.on_process_failed(generation, details, Instant::now())
            };
            dispatch_recovery_action(
                app_for_pf.clone(),
                generation,
                action,
                Arc::clone(&signal_for_pf),
            );
            Ok(())
        }));
        let mut pf_token = 0i64;
        unsafe { webview.add_ProcessFailed(&pf_handler, &mut pf_token)? };

        if let Ok(env5) = environment.cast::<ICoreWebView2Environment5>() {
            let app_for_bpe = app;
            let signal_for_bpe = browser_exited_signal;
            let bpe_handler =
                BrowserProcessExitedEventHandler::create(Box::new(move |_env, args| {
                    signal_browser_exited(&signal_for_bpe);
                    let (exit_kind, browser_pid) = extract_browser_exit_info(args.as_ref());
                    if exit_kind == COREWEBVIEW2_BROWSER_PROCESS_EXIT_KIND_FAILED {
                        let details = ProcessFailureDetails {
                            kind: ProcessFailureKind::BrowserProcessExited,
                            reason_code: None,
                            exit_code: None,
                            browser_pid: Some(browser_pid),
                        };
                        eprintln!("{}", format_failure_log(&details));
                        let action = {
                            let state = app_for_bpe.state::<Arc<WebviewRecoveryState>>();
                            state.on_browser_process_exited(generation, browser_pid, Instant::now())
                        };
                        dispatch_recovery_action(
                            app_for_bpe.clone(),
                            generation,
                            action,
                            Arc::clone(&signal_for_bpe),
                        );
                    }
                    Ok(())
                }));
            let mut bpe_token = 0i64;
            let _ = unsafe { env5.add_BrowserProcessExited(&bpe_handler, &mut bpe_token) };
        }

        Ok(())
    }

    fn dispatch_recovery_action(
        app: AppHandle,
        generation: u64,
        action: RecoveryAction,
        browser_exited_signal: Arc<(Mutex<bool>, Condvar)>,
    ) {
        match action {
            RecoveryAction::LogOnly => {}
            RecoveryAction::ReloadWebview {
                attempt,
                max_attempts,
            } => {
                eprintln!(
                    "[FS-01] WebView2 reload scheduled ({attempt}/{max_attempts}) for generation={generation}"
                );
                std::thread::spawn(move || {
                    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                        if let Err(err) = window.reload() {
                            eprintln!("[FS-01] WebView2 reload failed: {err}");
                        }
                    }
                });
            }
            RecoveryAction::RebuildWindow {
                attempt,
                max_attempts,
            } => {
                eprintln!(
                    "[FS-01] WebView2 main window rebuild scheduled ({attempt}/{max_attempts}) for generation={generation}"
                );
                std::thread::spawn(move || {
                    rebuild_main_window(app, generation, browser_exited_signal);
                });
            }
            RecoveryAction::PromptUserAfterExhaustion {
                attempts,
                exit_code,
                reason_code,
            } => {
                std::thread::spawn(move || {
                    show_exhausted_dialog(app, attempts, exit_code, reason_code);
                });
            }
        }
    }

    fn build_replacement_window(app: &AppHandle) -> Result<WebviewWindow, String> {
        let main_config = app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == MAIN_WINDOW_LABEL)
            .or_else(|| app.config().app.windows.first())
            .cloned()
            .ok_or_else(|| String::from("missing main window config"))?;

        WebviewWindowBuilder::from_config(app, &main_config)
            .map_err(|e| e.to_string())?
            .visible(false)
            .build()
            .map_err(|e| e.to_string())
    }

    fn rebuild_main_window(
        app: AppHandle,
        generation: u64,
        browser_exited_signal: Arc<(Mutex<bool>, Condvar)>,
    ) {
        let snapshot = app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .map(|win| capture_snapshot(&win))
            .unwrap_or_default();

        if let Some(old_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = old_window.destroy();
        }

        let wait_deadline = Instant::now() + DESTROY_WAIT_TIMEOUT;
        while app.get_webview_window(MAIN_WINDOW_LABEL).is_some()
            && Instant::now() < wait_deadline
        {
            std::thread::sleep(DESTROY_POLL_INTERVAL);
        }

        wait_for_browser_exited(&browser_exited_signal, BROWSER_EXIT_WAIT_TIMEOUT);

        let build_result = match build_replacement_window(&app) {
            Ok(window) => Ok(window),
            Err(first_err) => {
                eprintln!(
                    "[FS-01] WebView2 rebuild attempt 1 failed ({first_err}); retrying once"
                );
                std::thread::sleep(REBUILD_RETRY_DELAY);
                build_replacement_window(&app)
            }
        };

        match build_result {
            Ok(new_window) => {
                install(&app, &new_window);
                apply_snapshot(&new_window, &snapshot);
            }
            Err(err) => {
                eprintln!("[FS-01] WebView2 window rebuild failed: {err}");
                let fallback = {
                    let state = app.state::<Arc<WebviewRecoveryState>>();
                    state.on_recovery_failed(generation)
                };
                if let RecoveryAction::PromptUserAfterExhaustion {
                    attempts,
                    exit_code,
                    reason_code,
                } = fallback
                {
                    show_exhausted_dialog(app, attempts, exit_code, reason_code);
                }
            }
        }
    }

    fn show_exhausted_dialog(
        app: AppHandle,
        attempts: usize,
        exit_code: Option<i32>,
        reason_code: Option<i32>,
    ) {
        let retry = app
            .dialog()
            .message(format_exhausted_dialog(attempts, exit_code, reason_code))
            .title("FS-01 · 视图进程异常退出")
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::OkCancelCustom(
                String::from("重新加载窗口"),
                String::from("退出程序"),
            ))
            .blocking_show();

        if retry {
            let next_generation = {
                let state = app.state::<Arc<WebviewRecoveryState>>();
                state.on_user_retry();
                state.current_generation()
            };
            let already_exited = Arc::new((Mutex::new(true), Condvar::new()));
            rebuild_main_window(app, next_generation, already_exited);
        } else {
            {
                let state = app.state::<Arc<WebviewRecoveryState>>();
                state.finish_exit();
            }
            app.exit(1);
        }
    }

    pub fn install(app: &AppHandle, window: &WebviewWindow) {
        let generation = {
            let state = app.state::<Arc<WebviewRecoveryState>>();
            state.register_window()
        };
        let browser_exited_signal = Arc::new((Mutex::new(false), Condvar::new()));
        let app_handle = app.clone();
        if let Err(err) = window.with_webview(move |platform_webview| {
            let controller = platform_webview.controller();
            let environment = platform_webview.environment();
            if let Err(com_err) = attach_webview2_handlers(
                app_handle,
                generation,
                controller,
                environment,
                browser_exited_signal,
            ) {
                eprintln!("[FS-01] Failed to attach WebView2 recovery handlers: {com_err}");
            }
        }) {
            eprintln!("[FS-01] Failed to schedule WebView2 recovery install: {err}");
        }
    }

    pub fn is_preventing_exit(app: &AppHandle) -> bool {
        app.try_state::<Arc<WebviewRecoveryState>>()
            .is_some_and(|state| state.is_preventing_exit())
    }
}

#[cfg(windows)]
pub use windows_impl::{install, is_preventing_exit};

#[cfg(not(windows))]
pub fn install(_app: &tauri::AppHandle, _window: &tauri::WebviewWindow) {}

#[cfg(not(windows))]
pub fn is_preventing_exit(_app: &tauri::AppHandle) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn browser_failure(exit_code: Option<i32>, reason_code: Option<i32>) -> ProcessFailureDetails {
        ProcessFailureDetails {
            kind: ProcessFailureKind::BrowserProcessExited,
            reason_code,
            exit_code,
            browser_pid: None,
        }
    }

    fn render_failure(kind: ProcessFailureKind) -> ProcessFailureDetails {
        ProcessFailureDetails {
            kind,
            reason_code: Some(2),
            exit_code: Some(-1073741819),
            browser_pid: None,
        }
    }

    #[test]
    fn browser_rebuilds_up_to_cap_then_prompts_user() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        for expected in 1..=3 {
            let g = tracker.register_window();
            assert!(!tracker.is_preventing_exit());
            let action = tracker.on_process_failed(
                g,
                browser_failure(Some(-1073741819), Some(1)),
                t0 + Duration::from_secs(expected as u64),
            );
            assert_eq!(
                action,
                RecoveryAction::RebuildWindow {
                    attempt: expected,
                    max_attempts: 3,
                }
            );
            assert!(tracker.is_preventing_exit());
            assert_eq!(tracker.phase(), RecoveryPhase::Recovering { generation: g });
        }

        let g4 = tracker.register_window();
        let action4 = tracker.on_process_failed(
            g4,
            browser_failure(Some(-1073741819), Some(1)),
            t0 + Duration::from_secs(10),
        );
        assert_eq!(
            action4,
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 4,
                exit_code: Some(-1073741819),
                reason_code: Some(1),
            }
        );
        assert_eq!(tracker.phase(), RecoveryPhase::PromptingUser);
        assert!(tracker.is_preventing_exit());
    }

    #[test]
    fn deduplicates_process_failed_then_browser_process_exited() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = tracker.register_window();

        let first = tracker.on_process_failed(g, browser_failure(Some(-1073741819), Some(1)), t0);
        assert_eq!(
            first,
            RecoveryAction::RebuildWindow {
                attempt: 1,
                max_attempts: 3,
            }
        );

        let second = tracker.on_browser_process_exited(g, 32992, t0 + Duration::from_millis(20));
        assert_eq!(second, RecoveryAction::LogOnly);
        assert_eq!(
            tracker.last_browser_failure().and_then(|d| d.browser_pid),
            Some(32992)
        );
        assert_eq!(
            tracker.last_browser_failure().and_then(|d| d.exit_code),
            Some(-1073741819)
        );
    }

    #[test]
    fn deduplicates_browser_process_exited_then_process_failed() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = tracker.register_window();

        let first = tracker.on_browser_process_exited(g, 42468, t0);
        assert_eq!(
            first,
            RecoveryAction::RebuildWindow {
                attempt: 1,
                max_attempts: 3,
            }
        );

        let second = tracker.on_process_failed(
            g,
            browser_failure(Some(-1073741819), Some(3)),
            t0 + Duration::from_millis(15),
        );
        assert_eq!(second, RecoveryAction::LogOnly);
        let recorded = tracker.last_browser_failure().expect("recorded failure");
        assert_eq!(recorded.browser_pid, Some(42468));
        assert_eq!(recorded.exit_code, Some(-1073741819));
        assert_eq!(recorded.reason_code, Some(3));
    }

    #[test]
    fn stale_generation_events_are_ignored() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g1 = tracker.register_window();
        let g2 = tracker.register_window();
        assert_ne!(g1, g2);

        assert_eq!(
            tracker.on_process_failed(g1, browser_failure(Some(-1073741819), Some(1)), t0),
            RecoveryAction::LogOnly
        );
        assert_eq!(
            tracker.on_browser_process_exited(g1, 9999, t0),
            RecoveryAction::LogOnly
        );
        assert_eq!(tracker.on_recovery_failed(g1), RecoveryAction::LogOnly);
        assert!(!tracker.is_preventing_exit());
    }

    #[test]
    fn sliding_window_expires_failures_after_60_seconds() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        for idx in 0..3 {
            let g = tracker.register_window();
            let action = tracker.on_process_failed(
                g,
                browser_failure(Some(-1073741819), None),
                t0 + Duration::from_secs(idx),
            );
            assert!(matches!(action, RecoveryAction::RebuildWindow { .. }));
        }

        let g4 = tracker.register_window();
        let expired = tracker.on_process_failed(
            g4,
            browser_failure(Some(-1073741819), None),
            t0 + Duration::from_secs(65),
        );
        assert_eq!(
            expired,
            RecoveryAction::RebuildWindow {
                attempt: 1,
                max_attempts: 3,
            }
        );
    }

    #[test]
    fn render_and_frame_render_failures_reload_up_to_cap_then_prompt() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = tracker.register_window();

        assert_eq!(
            tracker.on_process_failed(
                g,
                render_failure(ProcessFailureKind::RenderProcessExited),
                t0,
            ),
            RecoveryAction::ReloadWebview {
                attempt: 1,
                max_attempts: 3,
            }
        );
        assert_eq!(
            tracker.on_process_failed(
                g,
                render_failure(ProcessFailureKind::FrameRenderProcessExited),
                t0 + Duration::from_secs(1),
            ),
            RecoveryAction::ReloadWebview {
                attempt: 2,
                max_attempts: 3,
            }
        );
        assert_eq!(
            tracker.on_process_failed(
                g,
                render_failure(ProcessFailureKind::RenderProcessExited),
                t0 + Duration::from_secs(2),
            ),
            RecoveryAction::ReloadWebview {
                attempt: 3,
                max_attempts: 3,
            }
        );
        assert!(!tracker.is_preventing_exit());

        assert_eq!(
            tracker.on_process_failed(
                g,
                render_failure(ProcessFailureKind::RenderProcessExited),
                t0 + Duration::from_secs(3),
            ),
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 4,
                exit_code: Some(-1073741819),
                reason_code: Some(2),
            }
        );
        assert!(tracker.is_preventing_exit());
    }

    #[test]
    fn gpu_unresponsive_and_other_failures_are_log_only() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = tracker.register_window();

        for kind in [
            ProcessFailureKind::GpuProcessExited,
            ProcessFailureKind::Unresponsive,
            ProcessFailureKind::Other(42),
        ] {
            let action = tracker.on_process_failed(
                g,
                ProcessFailureDetails {
                    kind,
                    reason_code: None,
                    exit_code: None,
                    browser_pid: None,
                },
                t0,
            );
            assert_eq!(action, RecoveryAction::LogOnly);
            assert!(!tracker.is_preventing_exit());
        }
    }

    #[test]
    fn user_retry_resets_budget_and_finish_exit_allows_shutdown() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        for idx in 0..4 {
            let g = tracker.register_window();
            let _ = tracker.on_process_failed(
                g,
                browser_failure(Some(-1073741819), Some(1)),
                t0 + Duration::from_secs(idx),
            );
        }
        assert_eq!(tracker.phase(), RecoveryPhase::PromptingUser);
        assert!(tracker.is_preventing_exit());

        tracker.on_user_retry();
        assert!(matches!(tracker.phase(), RecoveryPhase::Recovering { .. }));
        assert!(tracker.is_preventing_exit());

        let g_fresh = tracker.register_window();
        assert!(!tracker.is_preventing_exit());
        assert_eq!(
            tracker.on_process_failed(
                g_fresh,
                browser_failure(Some(-1073741819), Some(1)),
                t0 + Duration::from_secs(10),
            ),
            RecoveryAction::RebuildWindow {
                attempt: 1,
                max_attempts: 3,
            }
        );

        tracker.finish_exit();
        assert_eq!(tracker.phase(), RecoveryPhase::Idle);
        assert!(!tracker.is_preventing_exit());
    }

    #[test]
    fn recovery_failure_transitions_to_prompting_user_without_wedging() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = tracker.register_window();

        let _ = tracker.on_process_failed(g, browser_failure(Some(-1073741819), Some(5)), t0);
        assert_eq!(tracker.phase(), RecoveryPhase::Recovering { generation: g });

        let fallback = tracker.on_recovery_failed(g);
        assert_eq!(
            fallback,
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 1,
                exit_code: Some(-1073741819),
                reason_code: Some(5),
            }
        );
        assert_eq!(tracker.phase(), RecoveryPhase::PromptingUser);
        assert!(tracker.is_preventing_exit());
    }

    #[test]
    fn exhaustion_via_browser_process_exited_preserves_prior_diagnostics_until_retry() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        let g1 = tracker.register_window();
        let _ = tracker.on_process_failed(g1, browser_failure(Some(-1073741819), Some(1)), t0);

        let g2 = tracker.register_window();
        let _ = tracker.on_process_failed(
            g2,
            browser_failure(Some(-1073741819), Some(2)),
            t0 + Duration::from_secs(1),
        );

        let g3 = tracker.register_window();
        let _ = tracker.on_process_failed(
            g3,
            browser_failure(Some(-1073741795), Some(3)),
            t0 + Duration::from_secs(2),
        );

        let g4 = tracker.register_window();
        let exhausted = tracker.on_browser_process_exited(g4, 51234, t0 + Duration::from_secs(3));
        assert_eq!(
            exhausted,
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 4,
                exit_code: Some(-1073741795),
                reason_code: Some(3),
            }
        );
        let recorded = tracker.last_browser_failure().expect("recorded failure");
        assert_eq!(recorded.browser_pid, Some(51234));
        assert_eq!(recorded.exit_code, Some(-1073741795));
        assert_eq!(recorded.reason_code, Some(3));

        tracker.on_user_retry();
        assert!(tracker.last_browser_failure().is_none());

        for idx in 0..3 {
            let g = tracker.register_window();
            let action = tracker.on_browser_process_exited(
                g,
                60000 + idx as u32,
                t0 + Duration::from_secs(10 + idx),
            );
            assert!(matches!(action, RecoveryAction::RebuildWindow { .. }));
        }
        let g_fresh_exhaust = tracker.register_window();
        let fresh_exhausted = tracker.on_browser_process_exited(
            g_fresh_exhaust,
            60003,
            t0 + Duration::from_secs(14),
        );
        assert_eq!(
            fresh_exhausted,
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 4,
                exit_code: None,
                reason_code: None,
            }
        );
    }

    #[test]
    fn formats_hex_exit_code_and_diagnostics() {
        let details = ProcessFailureDetails {
            kind: ProcessFailureKind::BrowserProcessExited,
            reason_code: Some(1),
            exit_code: Some(-1073741819),
            browser_pid: Some(32992),
        };
        let log = format_failure_log(&details);
        assert!(log.contains("BrowserProcessExited"));
        assert!(log.contains("0xC0000005"));
        assert!(log.contains("reason_code=1"));
        assert!(log.contains("browser_pid=32992"));

        let dialog = format_exhausted_dialog(4, Some(-1073741819), Some(1));
        assert!(dialog.contains("4"));
        assert!(dialog.contains("0xC0000005"));
        assert!(dialog.contains("RTSS"));
        assert!(dialog.contains("msedgewebview2.exe"));
        assert!(dialog.contains("Application detection level"));
        assert!(dialog.contains("None"));
    }
}

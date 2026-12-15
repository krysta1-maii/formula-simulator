use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use tauri::Manager;

pub type BrowserExitedSignal = Arc<(Mutex<bool>, Condvar)>;

pub fn new_browser_exited_signal() -> BrowserExitedSignal {
    Arc::new((Mutex::new(false), Condvar::new()))
}

pub fn signal_browser_exited(signal: &BrowserExitedSignal) {
    let (lock, cvar) = &**signal;
    let mut exited = lock.lock().unwrap_or_else(|e| e.into_inner());
    *exited = true;
    cvar.notify_all();
}

pub fn is_browser_exited_signaled(signal: &BrowserExitedSignal) -> bool {
    let (lock, _) = &**signal;
    *lock.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ComHandlerTokens {
    pub process_failed_token: i64,
    pub browser_process_exited_token: i64,
}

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
    pub render_reload_debounce: Duration,
    pub unresponsive_threshold: usize,
}

impl Default for RecoveryPolicy {
    fn default() -> Self {
        Self {
            max_browser_rebuilds: 3,
            max_render_reloads: 3,
            window: Duration::from_secs(60),
            render_reload_debounce: Duration::from_millis(500),
            unresponsive_threshold: 2,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryPhase {
    Idle,
    AttachingHandlers { generation: u64 },
    Recovering { generation: u64 },
    PromptingUser,
    ShuttingDown,
}

#[derive(Debug)]
pub struct RecoveryTracker {
    policy: RecoveryPolicy,
    phase: RecoveryPhase,
    generation: u64,
    browser_failures: VecDeque<Instant>,
    render_failures: VecDeque<Instant>,
    unresponsive_events: VecDeque<Instant>,
    last_render_reload_at: Option<Instant>,
    last_browser_failure: Option<ProcessFailureDetails>,
    clear_diagnostics_on_next_attach: bool,
    browser_failure_recorded_for_generation: Option<u64>,
    browser_signals: BTreeMap<u64, BrowserExitedSignal>,
    com_tokens: BTreeMap<u64, ComHandlerTokens>,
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
            unresponsive_events: VecDeque::new(),
            last_render_reload_at: None,
            last_browser_failure: None,
            clear_diagnostics_on_next_attach: false,
            browser_failure_recorded_for_generation: None,
            browser_signals: BTreeMap::new(),
            com_tokens: BTreeMap::new(),
        }
    }

    pub fn begin_window_attach(&mut self) -> Option<(u64, BrowserExitedSignal)> {
        if matches!(self.phase, RecoveryPhase::ShuttingDown) {
            return None;
        }
        self.generation = self.generation.saturating_add(1);
        let generation = self.generation;
        self.phase = RecoveryPhase::AttachingHandlers { generation };
        self.browser_failure_recorded_for_generation = None;
        self.last_render_reload_at = None;
        self.unresponsive_events.clear();
        let signal = new_browser_exited_signal();
        self.browser_signals.insert(generation, Arc::clone(&signal));
        Some((generation, signal))
    }

    pub fn confirm_handlers_attached(
        &mut self,
        generation: u64,
        tokens: ComHandlerTokens,
    ) -> Result<Vec<(u64, ComHandlerTokens)>, ComHandlerTokens> {
        if matches!(self.phase, RecoveryPhase::ShuttingDown)
            || generation != self.generation
            || !matches!(self.phase, RecoveryPhase::AttachingHandlers { generation: g } if g == generation)
        {
            return Err(tokens);
        }
        let retired = self.take_com_tokens_up_to(generation.saturating_sub(1));
        self.com_tokens.insert(generation, tokens);
        self.browser_signals.retain(|&gen_id, _| gen_id >= generation);
        if self.clear_diagnostics_on_next_attach {
            self.last_browser_failure = None;
            self.clear_diagnostics_on_next_attach = false;
        }
        self.phase = RecoveryPhase::Idle;
        Ok(retired)
    }

    pub fn take_com_tokens_up_to(&mut self, max_generation: u64) -> Vec<(u64, ComHandlerTokens)> {
        let keys: Vec<u64> = self
            .com_tokens
            .range(..=max_generation)
            .map(|(&gen_id, _)| gen_id)
            .collect();
        let mut out = Vec::with_capacity(keys.len());
        for key in keys {
            if let Some(tokens) = self.com_tokens.remove(&key) {
                out.push((key, tokens));
            }
        }
        out
    }

    pub fn active_com_tokens(&self, generation: u64) -> Option<ComHandlerTokens> {
        self.com_tokens.get(&generation).copied()
    }

    pub fn browser_exited_signal(&self, generation: u64) -> Option<BrowserExitedSignal> {
        self.browser_signals.get(&generation).cloned()
    }

    pub fn mark_browser_exited(&mut self, generation: u64) {
        if let Some(signal) = self.browser_signals.get(&generation) {
            signal_browser_exited(signal);
        }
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

    pub fn can_execute_reload(&self, generation: u64) -> bool {
        generation == self.generation && matches!(self.phase, RecoveryPhase::Idle)
    }

    pub fn on_reload_failed(&mut self, generation: u64, now: Instant) -> RecoveryAction {
        if generation != self.generation || !matches!(self.phase, RecoveryPhase::Idle) {
            return RecoveryAction::LogOnly;
        }
        self.unresponsive_events.clear();
        let details = self
            .last_browser_failure
            .clone()
            .unwrap_or(ProcessFailureDetails {
                kind: ProcessFailureKind::RenderProcessExited,
                reason_code: None,
                exit_code: None,
                browser_pid: None,
            });
        self.record_browser_failure(generation, details, now)
    }

    pub fn on_process_failed(
        &mut self,
        generation: u64,
        details: ProcessFailureDetails,
        now: Instant,
    ) -> RecoveryAction {
        if matches!(self.phase, RecoveryPhase::ShuttingDown) || generation != self.generation {
            return RecoveryAction::LogOnly;
        }
        match details.kind {
            ProcessFailureKind::BrowserProcessExited => {
                self.unresponsive_events.clear();
                self.record_browser_failure(generation, details, now)
            }
            ProcessFailureKind::RenderProcessExited
            | ProcessFailureKind::FrameRenderProcessExited => {
                if !matches!(self.phase, RecoveryPhase::Idle) {
                    self.update_last_browser_failure(details);
                    return RecoveryAction::LogOnly;
                }
                self.unresponsive_events.clear();
                self.update_last_browser_failure(details.clone());
                if self.is_within_render_debounce(now) {
                    return RecoveryAction::LogOnly;
                }
                self.record_render_failure(details, now)
            }
            ProcessFailureKind::Unresponsive => {
                if !matches!(self.phase, RecoveryPhase::Idle) || self.is_within_render_debounce(now) {
                    return RecoveryAction::LogOnly;
                }
                prune_old(&mut self.unresponsive_events, now, self.policy.window);
                self.unresponsive_events.push_back(now);
                if self.unresponsive_events.len() < self.policy.unresponsive_threshold.max(1) {
                    return RecoveryAction::LogOnly;
                }
                self.unresponsive_events.clear();
                self.update_last_browser_failure(details.clone());
                self.record_render_failure(details, now)
            }
            ProcessFailureKind::GpuProcessExited | ProcessFailureKind::Other(_) => {
                RecoveryAction::LogOnly
            }
        }
    }

    pub fn on_browser_process_exited(
        &mut self,
        generation: u64,
        browser_pid: u32,
        now: Instant,
    ) -> RecoveryAction {
        self.mark_browser_exited(generation);
        if matches!(self.phase, RecoveryPhase::ShuttingDown) {
            return RecoveryAction::LogOnly;
        }
        self.unresponsive_events.clear();
        let details = ProcessFailureDetails {
            kind: ProcessFailureKind::BrowserProcessExited,
            reason_code: None,
            exit_code: None,
            browser_pid: Some(browser_pid),
        };
        self.record_browser_failure(generation, details, now)
    }

    pub fn on_recovery_failed(&mut self, generation: u64) -> RecoveryAction {
        if matches!(self.phase, RecoveryPhase::ShuttingDown) || generation != self.generation {
            return RecoveryAction::LogOnly;
        }
        self.phase = RecoveryPhase::PromptingUser;
        let attempts = self
            .browser_failures
            .len()
            .max(self.render_failures.len())
            .max(1);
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

    pub fn on_user_retry(&mut self) -> Option<(u64, BrowserExitedSignal)> {
        if matches!(self.phase, RecoveryPhase::ShuttingDown) {
            return None;
        }
        self.browser_failures.clear();
        self.render_failures.clear();
        self.unresponsive_events.clear();
        self.last_render_reload_at = None;
        self.browser_failure_recorded_for_generation = None;
        self.clear_diagnostics_on_next_attach = true;
        let generation = self.generation;
        self.phase = RecoveryPhase::Recovering { generation };
        let signal = self
            .browser_signals
            .entry(generation)
            .or_insert_with(new_browser_exited_signal)
            .clone();
        Some((generation, signal))
    }

    pub fn begin_shutdown(&mut self) -> Vec<(u64, ComHandlerTokens)> {
        self.phase = RecoveryPhase::ShuttingDown;
        for signal in self.browser_signals.values() {
            signal_browser_exited(signal);
        }
        let max_gen = self.generation;
        self.take_com_tokens_up_to(max_gen)
    }

    pub fn finish_exit(&mut self) {
        let _ = self.begin_shutdown();
    }

    pub fn is_shutting_down(&self) -> bool {
        matches!(self.phase, RecoveryPhase::ShuttingDown)
    }

    pub fn is_preventing_exit(&self) -> bool {
        matches!(
            self.phase,
            RecoveryPhase::AttachingHandlers { .. }
                | RecoveryPhase::Recovering { .. }
                | RecoveryPhase::PromptingUser
        )
    }

    fn is_within_render_debounce(&self, now: Instant) -> bool {
        self.last_render_reload_at.is_some_and(|prev| {
            now.saturating_duration_since(prev) < self.policy.render_reload_debounce
        })
    }

    fn record_browser_failure(
        &mut self,
        generation: u64,
        details: ProcessFailureDetails,
        now: Instant,
    ) -> RecoveryAction {
        if matches!(self.phase, RecoveryPhase::ShuttingDown) || generation != self.generation {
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
            self.last_render_reload_at = Some(now);
            RecoveryAction::ReloadWebview {
                attempt: attempts,
                max_attempts: self.policy.max_render_reloads,
            }
        } else {
            self.phase = RecoveryPhase::PromptingUser;
            let exit_code = details
                .exit_code
                .or_else(|| self.last_browser_failure.as_ref().and_then(|d| d.exit_code));
            let reason_code = details
                .reason_code
                .or_else(|| self.last_browser_failure.as_ref().and_then(|d| d.reason_code));
            RecoveryAction::PromptUserAfterExhaustion {
                attempts,
                exit_code,
                reason_code,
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
    pub fn begin_window_attach(&self) -> Option<(u64, BrowserExitedSignal)> {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.begin_window_attach()
    }

    pub fn confirm_handlers_attached(
        &self,
        generation: u64,
        tokens: ComHandlerTokens,
    ) -> Result<Vec<(u64, ComHandlerTokens)>, ComHandlerTokens> {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.confirm_handlers_attached(generation, tokens)
    }

    pub fn take_com_tokens_up_to(&self, max_generation: u64) -> Vec<(u64, ComHandlerTokens)> {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.take_com_tokens_up_to(max_generation)
    }

    pub fn browser_exited_signal(&self, generation: u64) -> Option<BrowserExitedSignal> {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.browser_exited_signal(generation)
    }

    pub fn mark_browser_exited(&self, generation: u64) {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.mark_browser_exited(generation);
    }

    pub fn current_generation(&self) -> u64 {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.current_generation()
    }

    pub fn can_execute_reload(&self, generation: u64) -> bool {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.can_execute_reload(generation)
    }

    pub fn on_reload_failed(&self, generation: u64, now: Instant) -> RecoveryAction {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.on_reload_failed(generation, now)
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

    pub fn on_user_retry(&self) -> Option<(u64, BrowserExitedSignal)> {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.on_user_retry()
    }

    pub fn begin_shutdown(&self) -> Vec<(u64, ComHandlerTokens)> {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.begin_shutdown()
    }

    pub fn finish_exit(&self) {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.finish_exit();
    }

    pub fn is_shutting_down(&self) -> bool {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.is_shutting_down()
    }

    pub fn is_preventing_exit(&self) -> bool {
        let guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.is_preventing_exit()
    }
}

#[cfg(windows)]
mod windows_impl {
    use std::cell::RefCell;
    use std::sync::Arc;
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
        COREWEBVIEW2_PROCESS_FAILED_REASON, ICoreWebView2,
        ICoreWebView2BrowserProcessExitedEventArgs, ICoreWebView2Controller,
        ICoreWebView2Environment, ICoreWebView2Environment5, ICoreWebView2ProcessFailedEventArgs,
        ICoreWebView2ProcessFailedEventArgs2,
    };
    use webview2_com::{BrowserProcessExitedEventHandler, ProcessFailedEventHandler};
    use windows_core::Interface;

    use super::{
        format_exhausted_dialog, format_failure_log, new_browser_exited_signal,
        BrowserExitedSignal, ComHandlerTokens, ProcessFailureDetails, ProcessFailureKind,
        RecoveryAction, WebviewRecoveryState,
    };

    const MAIN_WINDOW_LABEL: &str = "main";
    const DESTROY_POLL_INTERVAL: Duration = Duration::from_millis(25);
    const DESTROY_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
    const BROWSER_EXIT_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
    const REBUILD_RETRY_DELAY: Duration = Duration::from_millis(300);

    struct MainThreadComBinding {
        generation: u64,
        webview: ICoreWebView2,
        env5: ICoreWebView2Environment5,
    }

    thread_local! {
        static MAIN_THREAD_COM_BINDINGS: RefCell<Vec<MainThreadComBinding>> = const { RefCell::new(Vec::new()) };
    }

    enum RecoveryStep {
        Rebuild {
            generation: u64,
            browser_exited_signal: BrowserExitedSignal,
        },
        Prompt {
            attempts: usize,
            exit_code: Option<i32>,
            reason_code: Option<i32>,
        },
    }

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

    #[allow(unsafe_code)]
    fn remove_com_tokens_direct(
        webview: &ICoreWebView2,
        env5: &ICoreWebView2Environment5,
        tokens: ComHandlerTokens,
    ) {
        let _ = unsafe { webview.remove_ProcessFailed(tokens.process_failed_token) };
        let _ = unsafe { env5.remove_BrowserProcessExited(tokens.browser_process_exited_token) };
    }

    fn unregister_com_tokens_on_main_thread(retired: &[(u64, ComHandlerTokens)]) {
        if retired.is_empty() {
            return;
        }
        MAIN_THREAD_COM_BINDINGS.with(|cell| {
            let mut bindings = cell.borrow_mut();
            for &(gen_id, tokens) in retired {
                if let Some(idx) = bindings.iter().position(|b| b.generation == gen_id) {
                    let binding = bindings.swap_remove(idx);
                    remove_com_tokens_direct(&binding.webview, &binding.env5, tokens);
                }
            }
        });
    }

    fn unregister_retired_generations(app: &AppHandle, max_generation: u64) {
        let retired = {
            let state = app.state::<Arc<WebviewRecoveryState>>();
            state.take_com_tokens_up_to(max_generation)
        };
        if retired.is_empty() {
            return;
        }
        let _ = app.run_on_main_thread(move || {
            unregister_com_tokens_on_main_thread(&retired);
        });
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

    fn wait_for_browser_exited(signal: &BrowserExitedSignal, timeout: Duration) {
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
    ) -> windows_core::Result<(ICoreWebView2, ICoreWebView2Environment5, ComHandlerTokens)> {
        let webview = unsafe { controller.CoreWebView2()? };
        let env5 = environment.cast::<ICoreWebView2Environment5>()?;

        let app_for_pf = app.clone();
        let pf_handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
            let details = extract_process_failed_details(args.as_ref());
            eprintln!("{}", format_failure_log(&details));
            let action = {
                let state = app_for_pf.state::<Arc<WebviewRecoveryState>>();
                state.on_process_failed(generation, details, Instant::now())
            };
            dispatch_recovery_action(app_for_pf.clone(), generation, action);
            Ok(())
        }));
        let mut pf_token = 0i64;
        unsafe { webview.add_ProcessFailed(&pf_handler, &mut pf_token)? };

        let app_for_bpe = app;
        let bpe_handler = BrowserProcessExitedEventHandler::create(Box::new(move |_env, args| {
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
                dispatch_recovery_action(app_for_bpe.clone(), generation, action);
            } else {
                let state = app_for_bpe.state::<Arc<WebviewRecoveryState>>();
                state.mark_browser_exited(generation);
            }
            Ok(())
        }));
        let mut bpe_token = 0i64;
        if let Err(err) = unsafe { env5.add_BrowserProcessExited(&bpe_handler, &mut bpe_token) } {
            let _ = unsafe { webview.remove_ProcessFailed(pf_token) };
            return Err(err);
        }

        Ok((
            webview,
            env5,
            ComHandlerTokens {
                process_failed_token: pf_token,
                browser_process_exited_token: bpe_token,
            },
        ))
    }

    fn dispatch_recovery_action(app: AppHandle, generation: u64, action: RecoveryAction) {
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
                    let can_reload = {
                        let state = app.state::<Arc<WebviewRecoveryState>>();
                        state.can_execute_reload(generation)
                    };
                    if !can_reload {
                        return;
                    }
                    let reload_err = match app.get_webview_window(MAIN_WINDOW_LABEL) {
                        Some(window) => window.reload().err().map(|e| e.to_string()),
                        None => Some(String::from("main window handle missing during reload")),
                    };
                    if let Some(err) = reload_err {
                        eprintln!(
                            "[FS-01] WebView2 reload failed for generation={generation} ({err}); escalating recovery"
                        );
                        let escalated = {
                            let state = app.state::<Arc<WebviewRecoveryState>>();
                            state.on_reload_failed(generation, Instant::now())
                        };
                        dispatch_recovery_action(app, generation, escalated);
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
                let signal = {
                    let state = app.state::<Arc<WebviewRecoveryState>>();
                    state
                        .browser_exited_signal(generation)
                        .unwrap_or_else(new_browser_exited_signal)
                };
                std::thread::spawn(move || {
                    run_recovery_workflow(
                        app,
                        RecoveryStep::Rebuild {
                            generation,
                            browser_exited_signal: signal,
                        },
                    );
                });
            }
            RecoveryAction::PromptUserAfterExhaustion {
                attempts,
                exit_code,
                reason_code,
            } => {
                std::thread::spawn(move || {
                    run_recovery_workflow(
                        app,
                        RecoveryStep::Prompt {
                            attempts,
                            exit_code,
                            reason_code,
                        },
                    );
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

        let builder = WebviewWindowBuilder::from_config(app, &main_config)
            .map_err(|e| e.to_string())?
            .visible(false);
        #[cfg(feature = "desktop-smoke")]
        let builder = if let Some(data_dir) = crate::smoke_webview_data_dir() {
            let _ = std::fs::create_dir_all(&data_dir);
            builder.data_directory(data_dir)
        } else {
            builder
        };
        builder.build().map_err(|e| e.to_string())
    }

    fn is_shutting_down(app: &AppHandle) -> bool {
        app.state::<Arc<WebviewRecoveryState>>().is_shutting_down()
    }

    fn try_rebuild_main_window_once(
        app: &AppHandle,
        generation: u64,
        browser_exited_signal: &BrowserExitedSignal,
    ) -> Result<(), Option<RecoveryStep>> {
        if is_shutting_down(app) {
            return Err(None);
        }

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
            if is_shutting_down(app) {
                return Err(None);
            }
            std::thread::sleep(DESTROY_POLL_INTERVAL);
        }

        wait_for_browser_exited(browser_exited_signal, BROWSER_EXIT_WAIT_TIMEOUT);
        unregister_retired_generations(app, generation);

        if is_shutting_down(app) {
            return Err(None);
        }

        let build_result = match build_replacement_window(app) {
            Ok(window) => Ok(window),
            Err(first_err) => {
                if is_shutting_down(app) {
                    return Err(None);
                }
                eprintln!(
                    "[FS-01] WebView2 rebuild attempt 1 failed ({first_err}); retrying once"
                );
                std::thread::sleep(REBUILD_RETRY_DELAY);
                if is_shutting_down(app) {
                    return Err(None);
                }
                build_replacement_window(app)
            }
        };

        match build_result {
            Ok(new_window) => {
                if is_shutting_down(app) {
                    let _ = new_window.destroy();
                    return Err(None);
                }
                if !snapshot.visible {
                    if let Some(reveal) = app.try_state::<Arc<crate::StartupWindowReveal>>() {
                        reveal.reset_for_hidden_rebuild();
                    }
                    crate::spawn_startup_reveal_watchdog(app.clone());
                }
                install(app, &new_window);
                if is_shutting_down(app) {
                    let _ = new_window.destroy();
                    return Err(None);
                }
                apply_snapshot(&new_window, &snapshot);
                Ok(())
            }
            Err(err) => {
                if is_shutting_down(app) {
                    return Err(None);
                }
                eprintln!("[FS-01] WebView2 window rebuild failed: {err}");
                let fallback = {
                    let state = app.state::<Arc<WebviewRecoveryState>>();
                    state.on_recovery_failed(generation)
                };
                match fallback {
                    RecoveryAction::PromptUserAfterExhaustion {
                        attempts,
                        exit_code,
                        reason_code,
                    } => Err(Some(RecoveryStep::Prompt {
                        attempts,
                        exit_code,
                        reason_code,
                    })),
                    _ => Err(None),
                }
            }
        }
    }

    fn prompt_user_exhausted_once(
        app: &AppHandle,
        attempts: usize,
        exit_code: Option<i32>,
        reason_code: Option<i32>,
    ) -> bool {
        if is_shutting_down(app) {
            return false;
        }
        #[cfg(feature = "desktop-smoke")]
        if crate::smoke_mode_active() {
            eprintln!(
                "[FS-01] [desktop-smoke] WebView2 recovery exhausted (attempts={attempts}, exit_code={exit_code:?}, reason_code={reason_code:?}); skipping modal dialog"
            );
            let _ = std::io::Write::flush(&mut std::io::stderr());
            return false;
        }
        app.dialog()
            .message(format_exhausted_dialog(attempts, exit_code, reason_code))
            .title("FS-01 · 视图进程异常退出")
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::OkCancelCustom(
                String::from("重新加载窗口"),
                String::from("退出程序"),
            ))
            .blocking_show()
    }

    fn run_recovery_workflow(app: AppHandle, initial: RecoveryStep) {
        let mut step = initial;
        loop {
            if is_shutting_down(&app) {
                return;
            }
            match step {
                RecoveryStep::Rebuild {
                    generation,
                    browser_exited_signal,
                } => match try_rebuild_main_window_once(&app, generation, &browser_exited_signal) {
                    Ok(()) => return,
                    Err(Some(next_prompt)) => {
                        step = next_prompt;
                    }
                    Err(None) => return,
                },
                RecoveryStep::Prompt {
                    attempts,
                    exit_code,
                    reason_code,
                } => {
                    let retry = prompt_user_exhausted_once(&app, attempts, exit_code, reason_code);
                    if is_shutting_down(&app) {
                        return;
                    }
                    if retry {
                        let retry_target = {
                            let state = app.state::<Arc<WebviewRecoveryState>>();
                            state.on_user_retry()
                        };
                        let Some((next_generation, signal)) = retry_target else {
                            return;
                        };
                        step = RecoveryStep::Rebuild {
                            generation: next_generation,
                            browser_exited_signal: signal,
                        };
                    } else {
                        begin_shutdown(&app);
                        app.exit(1);
                        return;
                    }
                }
            }
        }
    }

    pub fn install(app: &AppHandle, window: &WebviewWindow) {
        let attach_ticket = {
            let state = app.state::<Arc<WebviewRecoveryState>>();
            state.begin_window_attach()
        };
        let Some((generation, _signal)) = attach_ticket else {
            let _ = window.destroy();
            return;
        };

        let app_handle = app.clone();
        let window_for_cb = window.clone();
        if let Err(err) = window.with_webview(move |platform_webview| {
            let controller = platform_webview.controller();
            let environment = platform_webview.environment();
            match attach_webview2_handlers(
                app_handle.clone(),
                generation,
                controller,
                environment,
            ) {
                Ok((webview, env5, tokens)) => {
                    let confirm_res = {
                        let state = app_handle.state::<Arc<WebviewRecoveryState>>();
                        state.confirm_handlers_attached(generation, tokens)
                    };
                    match confirm_res {
                        Ok(retired) => {
                            unregister_com_tokens_on_main_thread(&retired);
                            MAIN_THREAD_COM_BINDINGS.with(|cell| {
                                cell.borrow_mut().push(MainThreadComBinding {
                                    generation,
                                    webview,
                                    env5,
                                });
                            });
                        }
                        Err(rejected_tokens) => {
                            remove_com_tokens_direct(&webview, &env5, rejected_tokens);
                            if is_shutting_down(&app_handle) {
                                let _ = window_for_cb.destroy();
                            }
                        }
                    }
                }
                Err(com_err) => {
                    eprintln!("[FS-01] Failed to attach WebView2 recovery handlers: {com_err}");
                    let fallback = {
                        let state = app_handle.state::<Arc<WebviewRecoveryState>>();
                        state.on_recovery_failed(generation)
                    };
                    dispatch_recovery_action(app_handle, generation, fallback);
                }
            }
        }) {
            eprintln!("[FS-01] Failed to schedule WebView2 recovery install: {err}");
            let fallback = {
                let state = app.state::<Arc<WebviewRecoveryState>>();
                state.on_recovery_failed(generation)
            };
            dispatch_recovery_action(app.clone(), generation, fallback);
        }
    }

    pub fn begin_shutdown(app: &AppHandle) {
        let retired = app
            .try_state::<Arc<WebviewRecoveryState>>()
            .map(|state| state.begin_shutdown())
            .unwrap_or_default();
        if !retired.is_empty() {
            let _ = app.run_on_main_thread(move || {
                unregister_com_tokens_on_main_thread(&retired);
            });
        }
    }
}

#[cfg(windows)]
pub use windows_impl::{begin_shutdown, install};

#[cfg(not(windows))]
pub fn install(_app: &tauri::AppHandle, _window: &tauri::WebviewWindow) {}

#[cfg(not(windows))]
pub fn begin_shutdown(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Arc<WebviewRecoveryState>>() {
        let _ = state.begin_shutdown();
    }
}

pub fn is_preventing_exit(app: &tauri::AppHandle) -> bool {
    app.try_state::<Arc<WebviewRecoveryState>>()
        .is_some_and(|state| state.is_preventing_exit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_tokens(generation: u64) -> ComHandlerTokens {
        let base = (generation as i64).saturating_mul(100);
        ComHandlerTokens {
            process_failed_token: base + 1,
            browser_process_exited_token: base + 2,
        }
    }

    fn attach_and_confirm(tracker: &mut RecoveryTracker) -> u64 {
        let (generation, _) = tracker
            .begin_window_attach()
            .expect("attach allowed outside shutdown");
        assert_eq!(
            tracker.phase(),
            RecoveryPhase::AttachingHandlers { generation }
        );
        assert!(tracker.is_preventing_exit());
        let _ = tracker
            .confirm_handlers_attached(generation, dummy_tokens(generation))
            .expect("confirm handlers attached");
        assert_eq!(tracker.phase(), RecoveryPhase::Idle);
        assert!(!tracker.is_preventing_exit());
        generation
    }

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
            let g = attach_and_confirm(&mut tracker);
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

        let g4 = attach_and_confirm(&mut tracker);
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
        let g = attach_and_confirm(&mut tracker);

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
        let g = attach_and_confirm(&mut tracker);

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
        let g1 = attach_and_confirm(&mut tracker);
        let g2 = attach_and_confirm(&mut tracker);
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
        assert!(!tracker.can_execute_reload(g1));
        assert!(tracker.can_execute_reload(g2));
        assert!(!tracker.is_preventing_exit());
    }

    #[test]
    fn sliding_window_expires_failures_after_60_seconds() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        for idx in 0..3 {
            let g = attach_and_confirm(&mut tracker);
            let action = tracker.on_process_failed(
                g,
                browser_failure(Some(-1073741819), None),
                t0 + Duration::from_secs(idx),
            );
            assert!(matches!(action, RecoveryAction::RebuildWindow { .. }));
        }

        let g4 = attach_and_confirm(&mut tracker);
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
        let g = attach_and_confirm(&mut tracker);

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
    fn gpu_single_unresponsive_and_other_failures_are_log_only() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = attach_and_confirm(&mut tracker);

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
            let g = attach_and_confirm(&mut tracker);
            let _ = tracker.on_process_failed(
                g,
                browser_failure(Some(-1073741819), Some(1)),
                t0 + Duration::from_secs(idx),
            );
        }
        assert_eq!(tracker.phase(), RecoveryPhase::PromptingUser);
        assert!(tracker.is_preventing_exit());

        assert!(tracker.on_user_retry().is_some());
        assert!(matches!(tracker.phase(), RecoveryPhase::Recovering { .. }));
        assert!(tracker.is_preventing_exit());

        let g_fresh = attach_and_confirm(&mut tracker);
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
        assert_eq!(tracker.phase(), RecoveryPhase::ShuttingDown);
        assert!(tracker.is_shutting_down());
        assert!(!tracker.is_preventing_exit());
    }

    #[test]
    fn recovery_failure_transitions_to_prompting_user_without_wedging() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = attach_and_confirm(&mut tracker);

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
    fn exhaustion_via_browser_process_exited_preserves_diagnostics_until_rebuild_succeeds() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        let g1 = attach_and_confirm(&mut tracker);
        let _ = tracker.on_process_failed(g1, browser_failure(Some(-1073741819), Some(1)), t0);

        let g2 = attach_and_confirm(&mut tracker);
        let _ = tracker.on_process_failed(
            g2,
            browser_failure(Some(-1073741819), Some(2)),
            t0 + Duration::from_secs(1),
        );

        let g3 = attach_and_confirm(&mut tracker);
        let _ = tracker.on_process_failed(
            g3,
            browser_failure(Some(-1073741795), Some(3)),
            t0 + Duration::from_secs(2),
        );

        let g4 = attach_and_confirm(&mut tracker);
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

        assert!(tracker.on_user_retry().is_some());
        assert_eq!(
            tracker.last_browser_failure().and_then(|d| d.exit_code),
            Some(-1073741795)
        );

        for idx in 0..3 {
            let g = attach_and_confirm(&mut tracker);
            if idx == 0 {
                assert!(tracker.last_browser_failure().is_none());
            }
            let action = tracker.on_browser_process_exited(
                g,
                60000 + idx as u32,
                t0 + Duration::from_secs(10 + idx),
            );
            assert!(matches!(action, RecoveryAction::RebuildWindow { .. }));
        }
        let g_fresh_exhaust = attach_and_confirm(&mut tracker);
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

    #[test]
    fn commit3_lifecycle_debounces_render_bursts_recovers_consecutive_unresponsive_and_preserves_retry_diagnostics() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();
        let g = attach_and_confirm(&mut tracker);

        let first_burst = tracker.on_process_failed(
            g,
            render_failure(ProcessFailureKind::RenderProcessExited),
            t0,
        );
        assert!(matches!(first_burst, RecoveryAction::ReloadWebview { attempt: 1, .. }));
        let sub_100ms_dup = tracker.on_process_failed(
            g,
            render_failure(ProcessFailureKind::FrameRenderProcessExited),
            t0 + Duration::from_millis(40),
        );
        assert_eq!(sub_100ms_dup, RecoveryAction::LogOnly);

        let hang_details = ProcessFailureDetails {
            kind: ProcessFailureKind::Unresponsive,
            reason_code: None,
            exit_code: None,
            browser_pid: None,
        };
        assert_eq!(
            tracker.on_process_failed(g, hang_details.clone(), t0 + Duration::from_secs(2)),
            RecoveryAction::LogOnly
        );
        assert!(matches!(
            tracker.on_process_failed(g, hang_details, t0 + Duration::from_secs(4)),
            RecoveryAction::ReloadWebview { .. }
        ));

        let mut diag_tracker = RecoveryTracker::default();
        for idx in 0..4 {
            let gen_i = attach_and_confirm(&mut diag_tracker);
            let _ = diag_tracker.on_process_failed(
                gen_i,
                browser_failure(Some(-1073741819), Some(7)),
                t0 + Duration::from_secs(10 + idx),
            );
        }
        assert!(diag_tracker.on_user_retry().is_some());
        let retry_gen = diag_tracker.current_generation();
        assert_eq!(
            diag_tracker.on_recovery_failed(retry_gen),
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 1,
                exit_code: Some(-1073741819),
                reason_code: Some(7),
            }
        );
    }

    #[test]
    fn attaching_handlers_shutdown_reload_escalation_and_com_tokens_are_enforced() {
        let mut tracker = RecoveryTracker::default();
        let t0 = Instant::now();

        let (g1, sig1) = tracker.begin_window_attach().expect("g1 attach");
        assert_eq!(g1, 1);
        assert_eq!(
            tracker.phase(),
            RecoveryPhase::AttachingHandlers { generation: 1 }
        );
        assert!(tracker.is_preventing_exit());
        assert!(!is_browser_exited_signaled(&sig1));

        let attach_fail = tracker.on_recovery_failed(g1);
        assert_eq!(
            attach_fail,
            RecoveryAction::PromptUserAfterExhaustion {
                attempts: 1,
                exit_code: None,
                reason_code: None,
            }
        );
        assert_eq!(tracker.phase(), RecoveryPhase::PromptingUser);

        let (_, retry_sig1) = tracker.on_user_retry().expect("retry g1");
        assert!(!is_browser_exited_signaled(&retry_sig1));
        tracker.mark_browser_exited(g1);
        assert!(is_browser_exited_signaled(&retry_sig1));

        let (g2, sig2) = tracker.begin_window_attach().expect("g2 attach");
        let tokens2 = dummy_tokens(g2);
        assert_eq!(
            tracker.confirm_handlers_attached(g2, tokens2),
            Ok(Vec::new())
        );
        assert_eq!(tracker.active_com_tokens(g2), Some(tokens2));

        for step in 0..4 {
            let _ = tracker.on_process_failed(
                g2,
                render_failure(ProcessFailureKind::RenderProcessExited),
                t0 + Duration::from_secs(step),
            );
        }
        assert_eq!(tracker.phase(), RecoveryPhase::PromptingUser);
        let (retry_gen, render_retry_sig) = tracker.on_user_retry().expect("retry after render exhaustion");
        assert_eq!(retry_gen, g2);
        assert!(Arc::ptr_eq(&sig2, &render_retry_sig));
        assert!(!is_browser_exited_signaled(&render_retry_sig));

        let (g3, sig3) = tracker.begin_window_attach().expect("g3 attach");
        let tokens3 = dummy_tokens(g3);
        let retired = tracker
            .confirm_handlers_attached(g3, tokens3)
            .expect("confirm g3");
        assert_eq!(retired, vec![(g2, tokens2)]);
        assert_eq!(tracker.active_com_tokens(g2), None);
        assert_eq!(tracker.active_com_tokens(g3), Some(tokens3));

        assert!(tracker.can_execute_reload(g3));
        assert_eq!(
            tracker.on_reload_failed(g3, t0 + Duration::from_secs(20)),
            RecoveryAction::RebuildWindow {
                attempt: 1,
                max_attempts: 3,
            }
        );
        assert_eq!(tracker.phase(), RecoveryPhase::Recovering { generation: g3 });
        assert!(!tracker.can_execute_reload(g3));

        let shutdown_retired = tracker.begin_shutdown();
        assert_eq!(shutdown_retired, vec![(g3, tokens3)]);
        assert_eq!(tracker.phase(), RecoveryPhase::ShuttingDown);
        assert!(tracker.is_shutting_down());
        assert!(!tracker.is_preventing_exit());
        assert!(is_browser_exited_signaled(&sig3));
        assert!(tracker.begin_window_attach().is_none());
        assert!(tracker.on_user_retry().is_none());
        assert_eq!(
            tracker.on_process_failed(
                g3,
                browser_failure(Some(-1073741819), Some(1)),
                t0 + Duration::from_secs(25),
            ),
            RecoveryAction::LogOnly
        );
    }
}

use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use fs01_physics::episode::{
    decode_replay_v6_to_episode_bundle_with_label, encode_episode_bundle_binary,
    export_episode_replay_v6_from_json, parse_episode_solve_request_lite,
    run_self_tests_from_json, solve_episode_bundle_parallel_cancellable,
};
#[cfg(test)]
use fs01_physics::episode::{
    solve_episode_bundle_parallel, solve_episode_bundle_parallel_cancellable_with_hook,
};
use fs01_physics::json_lite;
use fs01_physics::replay::{FS01_REPLAY_MAX_UNCOMPRESSED_BYTES, MAX_SAFE_SEED};
use tauri::ipc::{InvokeBody, InvokeResponseBody, Request, Response};
use tauri::State;

use crate::error::DesktopError;
use crate::file_io::decode_optional_header_utf8;

const MAX_PRE_CANCELLED_EPOCHS: usize = 64;
const MAX_RETIRED_SESSION_TOKENS: usize = 16;

struct HostTaskRegistryInner<K, S> {
    generation: u64,
    shutting_down: bool,
    session_token: Option<String>,
    retired_tokens: VecDeque<String>,
    active: HashMap<K, Arc<AtomicBool>>,
    pre_cancelled: VecDeque<K>,
    state: S,
}

impl<K, S: Default> Default for HostTaskRegistryInner<K, S> {
    fn default() -> Self {
        Self {
            generation: 0,
            shutting_down: false,
            session_token: None,
            retired_tokens: VecDeque::new(),
            active: HashMap::new(),
            pre_cancelled: VecDeque::new(),
            state: S::default(),
        }
    }
}

impl<K: Eq + Hash, S: Default> HostTaskRegistryInner<K, S> {
    fn reset_generation(&mut self, retire_active_token: bool) -> usize {
        self.generation = self.generation.wrapping_add(1);
        let mut cancelled = 0;
        for flag in self.active.values() {
            flag.store(true, Ordering::Release);
            cancelled += 1;
        }
        self.active.clear();
        self.pre_cancelled.clear();
        self.state = S::default();
        let retired = if retire_active_token {
            self.session_token.take()
        } else {
            None
        };
        if let Some(prev) = retired {
            self.push_retired_token(prev);
        }
        cancelled
    }

    fn push_retired_token(&mut self, token: String) {
        if self.retired_tokens.iter().any(|existing| existing == &token) {
            return;
        }
        if self.retired_tokens.len() >= MAX_RETIRED_SESSION_TOKENS {
            self.retired_tokens.pop_front();
        }
        self.retired_tokens.push_back(token);
    }

    fn sync_session_token(&mut self, token: Option<&str>) -> bool {
        let Some(next) = token.map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        if self.session_token.as_deref() == Some(next) {
            return true;
        }
        if self.retired_tokens.iter().any(|old| old == next) {
            return false;
        }
        if let Some(prev) = self.session_token.replace(next.to_string()) {
            self.push_retired_token(prev);
            self.reset_generation(false);
        }
        true
    }

    fn push_pre_cancelled(&mut self, key: K, limit: usize) {
        if limit == 0 || self.pre_cancelled.contains(&key) {
            return;
        }
        if self.pre_cancelled.len() >= limit {
            self.pre_cancelled.pop_front();
        }
        self.pre_cancelled.push_back(key);
    }
}

pub enum RegisterTaskOutcome<'a, K: Eq + Hash + Clone, S: Default = ()> {
    Acquired(HostTaskGuard<'a, K, S>),
    Cancelled,
    CapacityExceeded,
}

pub enum RegisterTaskRawOutcome<T = ()> {
    Acquired {
        generation: u64,
        token: Arc<AtomicBool>,
        value: T,
    },
    Cancelled,
    CapacityExceeded,
}

pub struct HostTaskGuard<'a, K: Eq + Hash + Clone, S: Default = ()> {
    registry: &'a HostTaskRegistry<K, S>,
    generation: u64,
    key: K,
    token: Arc<AtomicBool>,
}

impl<K: Eq + Hash + Clone, S: Default> HostTaskGuard<'_, K, S> {
    pub fn token(&self) -> &Arc<AtomicBool> {
        &self.token
    }

    pub fn is_cancelled(&self) -> bool {
        self.token.load(Ordering::Acquire)
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

impl<K: Eq + Hash + Clone, S: Default> Drop for HostTaskGuard<'_, K, S> {
    fn drop(&mut self) {
        self.registry
            .finish_task_for_generation(self.generation, &self.key, &self.token);
    }
}

pub struct HostTaskRegistry<K: Eq + Hash + Clone, S: Default = ()> {
    max_pre_cancelled: usize,
    max_active: Option<usize>,
    inner: Mutex<HostTaskRegistryInner<K, S>>,
}

impl<K: Eq + Hash + Clone, S: Default> Default for HostTaskRegistry<K, S> {
    fn default() -> Self {
        Self::new(MAX_PRE_CANCELLED_EPOCHS, None)
    }
}

impl<K: Eq + Hash + Clone, S: Default> HostTaskRegistry<K, S> {
    pub fn new(max_pre_cancelled: usize, max_active: Option<usize>) -> Self {
        Self {
            max_pre_cancelled,
            max_active,
            inner: Mutex::new(HostTaskRegistryInner::default()),
        }
    }

    pub fn acquire_task_with_state<T>(
        &self,
        key: K,
        session_token: Option<&str>,
        admit: impl FnOnce(&mut S, &Arc<AtomicBool>) -> Option<T>,
    ) -> RegisterTaskRawOutcome<T> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return RegisterTaskRawOutcome::Cancelled;
        }
        if !guard.sync_session_token(session_token) {
            return RegisterTaskRawOutcome::Cancelled;
        }
        if let Some(pos) = guard.pre_cancelled.iter().position(|existing| existing == &key) {
            guard.pre_cancelled.remove(pos);
            return RegisterTaskRawOutcome::Cancelled;
        }
        if guard.active.contains_key(&key) {
            return RegisterTaskRawOutcome::CapacityExceeded;
        }
        if self
            .max_active
            .is_some_and(|limit| guard.active.len() >= limit)
        {
            return RegisterTaskRawOutcome::CapacityExceeded;
        }
        let token = Arc::new(AtomicBool::new(false));
        let Some(value) = admit(&mut guard.state, &token) else {
            token.store(true, Ordering::Release);
            return RegisterTaskRawOutcome::Cancelled;
        };
        let generation = guard.generation;
        guard.active.insert(key, Arc::clone(&token));
        RegisterTaskRawOutcome::Acquired {
            generation,
            token,
            value,
        }
    }

    pub fn begin_task(
        &self,
        key: K,
        session_token: Option<&str>,
    ) -> RegisterTaskOutcome<'_, K, S> {
        match self.acquire_task_with_state(key.clone(), session_token, |_, _| Some(())) {
            RegisterTaskRawOutcome::Acquired {
                generation, token, ..
            } => RegisterTaskOutcome::Acquired(HostTaskGuard {
                registry: self,
                generation,
                key,
                token,
            }),
            RegisterTaskRawOutcome::Cancelled => RegisterTaskOutcome::Cancelled,
            RegisterTaskRawOutcome::CapacityExceeded => RegisterTaskOutcome::CapacityExceeded,
        }
    }

    pub fn cancel_task_with_state(
        &self,
        key: K,
        session_token: Option<&str>,
        on_active: impl FnOnce(&mut S, &K),
    ) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return false;
        }
        if !guard.sync_session_token(session_token) {
            return false;
        }
        if let Some(flag) = guard.active.get(&key) {
            flag.store(true, Ordering::Release);
            on_active(&mut guard.state, &key);
            return true;
        }
        guard.push_pre_cancelled(key, self.max_pre_cancelled);
        false
    }

    pub fn cancel_task(&self, key: K, session_token: Option<&str>) -> bool {
        self.cancel_task_with_state(key, session_token, |_, _| {})
    }

    pub fn cancel_all_with_state(&self, on_cancel: impl FnOnce(&mut S)) -> usize {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut count = 0;
        for flag in guard.active.values() {
            flag.store(true, Ordering::Release);
            count += 1;
        }
        on_cancel(&mut guard.state);
        count
    }

    pub fn cancel_all(&self) -> usize {
        self.cancel_all_with_state(|_| {})
    }

    pub fn begin_shutdown(&self) -> usize {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.shutting_down = true;
        guard.reset_generation(true)
    }

    pub fn is_shutting_down(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .shutting_down
    }

    pub fn reset_session(&self) -> usize {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.reset_generation(true)
    }

    pub fn generation(&self) -> u64 {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation
    }

    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .len()
    }

    pub fn with_state<R>(&self, f: impl FnOnce(&S) -> R) -> R {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        f(&guard.state)
    }

    pub fn with_state_mut<R>(&self, f: impl FnOnce(&mut S) -> R) -> R {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard.state)
    }

    pub fn with_session_state_mut<R>(
        &self,
        session_token: Option<&str>,
        f: impl FnOnce(&mut S) -> R,
    ) -> Option<R> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return None;
        }
        if !guard.sync_session_token(session_token) {
            return None;
        }
        Some(f(&mut guard.state))
    }

    pub fn with_state_mut_for_generation<R>(
        &self,
        expected_generation: u64,
        f: impl FnOnce(&mut S) -> R,
    ) -> Option<R> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down || guard.generation != expected_generation {
            return None;
        }
        Some(f(&mut guard.state))
    }

    pub fn finish_task_with_state_for_generation(
        &self,
        generation: u64,
        key: &K,
        token: &Arc<AtomicBool>,
        cleanup: impl FnOnce(&mut S),
    ) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.generation != generation {
            return;
        }
        if guard
            .active
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            guard.active.remove(key);
            cleanup(&mut guard.state);
        }
    }

    fn finish_task_for_generation(&self, generation: u64, key: &K, token: &Arc<AtomicBool>) {
        self.finish_task_with_state_for_generation(generation, key, token, |_| {});
    }
}

struct ReplayTargets(Vec<Arc<AtomicBool>>);

impl ReplayTargets {
    fn commit(self) -> usize {
        let count = self.0.len();
        for flag in self.0 {
            flag.store(true, Ordering::Release);
        }
        count
    }
}

#[derive(Default)]
pub struct EpisodeHostState {
    registry: HostTaskRegistry<u64, u64>,
}

impl EpisodeHostState {
    fn acquire_epoch_entry(
        &self,
        episode_epoch: u64,
        session_token: Option<&str>,
    ) -> Option<(u64, Arc<AtomicBool>)> {
        let mut guard = self
            .registry
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return None;
        }
        if !guard.sync_session_token(session_token) {
            return None;
        }
        if episode_epoch < guard.state {
            return None;
        }
        if let Some(pos) = guard.pre_cancelled.iter().position(|&e| e == episode_epoch) {
            guard.pre_cancelled.remove(pos);
            return None;
        }
        if episode_epoch > guard.state {
            guard.state = episode_epoch;
        }
        for (&active_epoch, flag) in &guard.active {
            if active_epoch <= episode_epoch {
                flag.store(true, Ordering::Release);
            }
        }
        let token = Arc::new(AtomicBool::new(false));
        let generation = guard.generation;
        guard.active.insert(episode_epoch, Arc::clone(&token));
        Some((generation, token))
    }

    pub fn begin_epoch(&self, episode_epoch: u64) -> Option<Arc<AtomicBool>> {
        self.acquire_epoch_entry(episode_epoch, None)
            .map(|(_, token)| token)
    }

    pub fn begin_epoch_guarded(
        &self,
        episode_epoch: u64,
        session_token: Option<&str>,
    ) -> Option<HostTaskGuard<'_, u64, u64>> {
        let (generation, token) = self.acquire_epoch_entry(episode_epoch, session_token)?;
        Some(HostTaskGuard {
            registry: &self.registry,
            generation,
            key: episode_epoch,
            token,
        })
    }

    pub fn cancel_epoch(&self, episode_epoch: u64) -> bool {
        self.cancel_epoch_for_session(episode_epoch, None)
    }

    pub fn cancel_epoch_for_session(
        &self,
        episode_epoch: u64,
        session_token: Option<&str>,
    ) -> bool {
        let mut guard = self
            .registry
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return false;
        }
        if !guard.sync_session_token(session_token) {
            return false;
        }
        if let Some(flag) = guard.active.get(&episode_epoch) {
            flag.store(true, Ordering::Release);
            return true;
        }
        if episode_epoch >= guard.state {
            guard.push_pre_cancelled(episode_epoch, self.registry.max_pre_cancelled);
        }
        false
    }

    pub fn cancel_all(&self) -> usize {
        self.registry.cancel_all()
    }

    pub fn begin_shutdown(&self) -> usize {
        self.registry.begin_shutdown()
    }

    pub fn is_shutting_down(&self) -> bool {
        self.registry.is_shutting_down()
    }

    pub fn reset_session(&self) -> usize {
        self.registry.reset_session()
    }

    pub fn generation(&self) -> u64 {
        self.registry.generation()
    }

    fn snapshot_replay_targets(&self, session_token: Option<&str>) -> ReplayTargets {
        let mut guard = self
            .registry
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return ReplayTargets(Vec::new());
        }
        if !guard.sync_session_token(session_token) {
            return ReplayTargets(Vec::new());
        }
        ReplayTargets(guard.active.values().cloned().collect())
    }

    pub fn preempt_for_replay(&self, _episode_epoch: u64) -> usize {
        self.preempt_for_replay_for_session(None)
    }

    pub fn preempt_for_replay_for_session(&self, session_token: Option<&str>) -> usize {
        self.snapshot_replay_targets(session_token).commit()
    }

    pub fn finish_epoch(&self, episode_epoch: u64, token: &Arc<AtomicBool>) {
        let mut guard = self
            .registry
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard
            .active
            .get(&episode_epoch)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            guard.active.remove(&episode_epoch);
        }
    }

    pub fn active_count(&self) -> usize {
        self.registry.active_count()
    }
}

#[cfg(test)]
pub fn solve_episode_bundle_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let bundle = solve_episode_bundle_parallel(&req)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    Ok(encode_episode_bundle_binary(&bundle))
}

pub fn solve_episode_bundle_raw_bytes_with_state(
    request_json: &str,
    state: &EpisodeHostState,
) -> Result<Option<Vec<u8>>, DesktopError> {
    solve_episode_bundle_raw_bytes_with_session(request_json, state, None)
}

pub fn solve_episode_bundle_raw_bytes_with_session(
    request_json: &str,
    state: &EpisodeHostState,
    session_token: Option<&str>,
) -> Result<Option<Vec<u8>>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let Some(task_guard) = state.begin_epoch_guarded(req.episode_epoch, session_token) else {
        return Ok(None);
    };
    let Some(bundle) = solve_episode_bundle_parallel_cancellable(&req, task_guard.token())
        .map_err(|e| DesktopError::new(e.code, e.message))?
    else {
        return Ok(None);
    };
    if task_guard.is_cancelled() {
        return Ok(None);
    }
    Ok(Some(encode_episode_bundle_binary(&bundle)))
}

#[cfg(test)]
fn solve_episode_bundle_raw_bytes_with_state_and_hook<F>(
    request_json: &str,
    state: &EpisodeHostState,
    on_chunk: F,
) -> Result<Option<Vec<u8>>, DesktopError>
where
    F: Fn(usize, usize) + Sync,
{
    solve_episode_bundle_raw_bytes_with_session_and_hook(request_json, state, None, on_chunk)
}

#[cfg(test)]
fn solve_episode_bundle_raw_bytes_with_session_and_hook<F>(
    request_json: &str,
    state: &EpisodeHostState,
    session_token: Option<&str>,
    on_chunk: F,
) -> Result<Option<Vec<u8>>, DesktopError>
where
    F: Fn(usize, usize) + Sync,
{
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let Some(task_guard) = state.begin_epoch_guarded(req.episode_epoch, session_token) else {
        return Ok(None);
    };
    let Some(bundle) =
        solve_episode_bundle_parallel_cancellable_with_hook(&req, task_guard.token(), on_chunk)
            .map_err(|e| DesktopError::new(e.code, e.message))?
    else {
        return Ok(None);
    };
    if task_guard.is_cancelled() {
        return Ok(None);
    }
    Ok(Some(encode_episode_bundle_binary(&bundle)))
}

#[tauri::command]
pub async fn fs01_solve_episode_bundle(
    request_json: String,
    session_token: Option<String>,
    state: State<'_, Arc<EpisodeHostState>>,
) -> Result<Response, DesktopError> {
    let state_clone = Arc::clone(state.inner());
    let maybe_bytes = tauri::async_runtime::spawn_blocking(move || {
        solve_episode_bundle_raw_bytes_with_session(
            &request_json,
            &state_clone,
            session_token.as_deref(),
        )
    })
    .await
    .map_err(|e| DesktopError::internal(format!("episode bundle solver panicked: {e}")))??;

    match maybe_bytes {
        Some(bytes) => Ok(Response::new(InvokeResponseBody::Raw(bytes))),
        None => Err(DesktopError::new(
            "E_CANCELLED",
            "episode bundle solve cancelled",
        )),
    }
}

pub fn export_episode_replay_v6_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    Ok(export_episode_replay_v6_from_json(request_json)?.bytes)
}

#[tauri::command]
pub async fn fs01_export_episode_replay(request_json: String) -> Result<Response, DesktopError> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        export_episode_replay_v6_raw_bytes(&request_json)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("replay exporter panicked: {e}")))??;
    Ok(Response::new(InvokeResponseBody::Raw(bytes)))
}

pub fn run_self_tests_json(request_json: &str) -> Result<String, DesktopError> {
    Ok(run_self_tests_from_json(request_json, 500, 0)?)
}

#[tauri::command]
pub async fn fs01_run_self_tests(request_json: String) -> Result<String, DesktopError> {
    tauri::async_runtime::spawn_blocking(move || run_self_tests_json(&request_json))
        .await
        .map_err(|e| DesktopError::internal(format!("self-test runner panicked: {e}")))?
}

pub fn validate_replay_decode_args(
    payload_len: usize,
    episode_epoch: u64,
) -> Result<(), DesktopError> {
    if episode_epoch > MAX_SAFE_SEED {
        return Err(DesktopError::bad_message(
            "episode_epoch exceeds MAX_SAFE_SEED (2^53 - 1)",
        ));
    }
    if payload_len > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES {
        return Err(DesktopError::replay_incompatible(
            "replay payload exceeds 64 MiB uncompressed limit",
        ));
    }
    Ok(())
}

pub fn decode_episode_replay_v6_raw_bytes(
    bytes: &[u8],
    episode_epoch: u64,
) -> Result<Vec<u8>, DesktopError> {
    decode_episode_replay_v6_raw_bytes_with_label(bytes, episode_epoch, None)
}

pub fn decode_episode_replay_v6_raw_bytes_with_label(
    bytes: &[u8],
    episode_epoch: u64,
    file_name: Option<&str>,
) -> Result<Vec<u8>, DesktopError> {
    validate_replay_decode_args(bytes.len(), episode_epoch)?;
    Ok(decode_replay_v6_to_episode_bundle_with_label(
        bytes,
        episode_epoch,
        file_name,
    )?)
}

pub fn decode_episode_replay_v6_raw_bytes_with_state(
    bytes: &[u8],
    episode_epoch: u64,
    state: &EpisodeHostState,
) -> Result<Vec<u8>, DesktopError> {
    decode_episode_replay_v6_raw_bytes_with_session(bytes, episode_epoch, state, None)
}

pub fn decode_episode_replay_v6_raw_bytes_with_session(
    bytes: &[u8],
    episode_epoch: u64,
    state: &EpisodeHostState,
    session_token: Option<&str>,
) -> Result<Vec<u8>, DesktopError> {
    validate_replay_decode_args(bytes.len(), episode_epoch)?;
    let targets = state.snapshot_replay_targets(session_token);
    let decoded = decode_replay_v6_to_episode_bundle_with_label(bytes, episode_epoch, None)?;
    targets.commit();
    Ok(decoded)
}

#[tauri::command]
pub async fn fs01_decode_episode_replay(
    request: Request<'_>,
    state: State<'_, Arc<EpisodeHostState>>,
) -> Result<Response, DesktopError> {
    let episode_epoch = match request.headers().get("x-fs01-episode-epoch") {
        None => 0_u64,
        Some(header_val) => header_val
            .to_str()
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .ok_or_else(|| DesktopError::bad_message("invalid x-fs01-episode-epoch header"))?,
    };
    let session_token = request
        .headers()
        .get("x-fs01-session-token")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let file_name = decode_optional_header_utf8(&request, "x-fs01-file-name")?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let payload = match request.body() {
        InvokeBody::Raw(bytes) => {
            validate_replay_decode_args(bytes.len(), episode_epoch)?;
            bytes.clone()
        }
        InvokeBody::Json(_) => {
            return Err(DesktopError::unsupported(
                "fs01_decode_episode_replay requires InvokeBody::Raw binary payload",
            ));
        }
    };
    let targets = state.snapshot_replay_targets(session_token.as_deref());
    let bundle_bytes = tauri::async_runtime::spawn_blocking(move || {
        decode_episode_replay_v6_raw_bytes_with_label(&payload, episode_epoch, file_name.as_deref())
    })
    .await
    .map_err(|e| DesktopError::internal(format!("replay decoder panicked: {e}")))??;
    targets.commit();
    Ok(Response::new(InvokeResponseBody::Raw(bundle_bytes)))
}

#[tauri::command]
pub fn fs01_cancel_episode_bundle(
    episode_epoch: u64,
    session_token: Option<String>,
    state: State<'_, Arc<EpisodeHostState>>,
) -> bool {
    state.cancel_epoch_for_session(episode_epoch, session_token.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Barrier;

    use fs01_physics::{
        episode::{
            EPISODE_BUNDLE_FLAG_DYNAMIC, EPISODE_BUNDLE_FLAG_IMPORTED_FILE,
            EPISODE_BUNDLE_HEADER_BYTES, EPISODE_BUNDLE_MAGIC, EPISODE_BUNDLE_VERSION,
        },
        frame_pack::FRAME_PAIR_SCALAR_COUNT,
        replay::FS01_REPLAY_MAGIC,
        telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
    };

    use crate::file_io::validate_replay_magic;

    fn long_four_track_request_json(episode_epoch: u64, span_s: f64) -> String {
        format!(
            r#"{{
              "episodeEpoch": {episode_epoch},
              "tracks": [
                {{ "id": "t0", "label": "T0", "vehicle": {{}}, "setup": {{ "torsionRateF": 1050, "torsionRateR": 1250 }} }},
                {{ "id": "t1", "label": "T1", "vehicle": {{}}, "setup": {{ "torsionRateF": 1400, "torsionRateR": 1650 }} }},
                {{ "id": "t2", "label": "T2", "vehicle": {{}}, "setup": {{ "torsionRateF": 1750, "torsionRateR": 2000 }} }},
                {{ "id": "t3", "label": "T3", "vehicle": {{}}, "setup": {{ "torsionRateF": 2150, "torsionRateR": 2400 }} }}
              ],
              "boundary": {{ "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.75, "speedHold": true }},
              "excitation": {{
                "domain": "time_t",
                "span": {span_s},
                "road": {{
                  "dispatchMode": "all",
                  "corners": [
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }},
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }},
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }},
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }}
                  ]
                }},
                "grip": null,
                "aero": null,
                "driver": null
              }},
              "stepHz": 500,
              "seed": 0,
              "chunkSamples": 64
            }}"#
        )
    }

    #[test]
    fn desktop_rayon_steady_trim_returns_valid_fs02_v2_single_frame() {
        let req = r#"{
          "episodeEpoch": 3,
          "tracks": [
            { "id": "main", "label": "Main", "vehicle": {}, "setup": { "torsionRateF": 1650 } }
          ],
          "boundary": { "speedKph": 200, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.75, "speedHold": true },
          "excitation": null,
          "stepHz": 500,
          "seed": 0
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("steady trim FS02 v2");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(raw[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        assert_eq!(u32::from_le_bytes(raw[8..12].try_into().unwrap()), 1);
        assert_eq!(
            u32::from_le_bytes(raw[12..16].try_into().unwrap()) as usize,
            FRAME_PAIR_SCALAR_COUNT
        );
        assert_eq!(
            u32::from_le_bytes(raw[16..20].try_into().unwrap()) as usize,
            TELEMETRY_SAMPLE_SCALAR_COUNT
        );
        assert_eq!(u32::from_le_bytes(raw[28..32].try_into().unwrap()), 0);
        let meta_len = u32::from_le_bytes(raw[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(raw[36..40].try_into().unwrap()) as usize;
        let total_f = u32::from_le_bytes(raw[40..44].try_into().unwrap()) as usize;
        let total_t = u32::from_le_bytes(raw[44..48].try_into().unwrap()) as usize;
        assert_eq!(payload_off, (EPISODE_BUNDLE_HEADER_BYTES + meta_len + 7) & !7);
        assert_eq!(payload_off % 8, 0);
        assert_eq!(total_f, FRAME_PAIR_SCALAR_COUNT);
        assert_eq!(total_t, TELEMETRY_SAMPLE_SCALAR_COUNT);
        assert_eq!(raw.len(), payload_off + (total_f + total_t) * 8);

        let meta: serde_json::Value = serde_json::from_slice(
            &raw[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("FS02 v2 meta JSON");
        let track = &meta["tracks"][0];
        assert_eq!(track["terminationKind"], "steady_point");
        assert!(track["settlingTimeS"].is_null());
        assert_eq!(track["totalDurationS"], 0.0);
        assert_eq!(track["geometrySnapshot"]["corners"].as_array().unwrap().len(), 4);
        assert_eq!(track["geometrySnapshot"]["cartridges"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn desktop_rayon_dynamic_multi_track_returns_valid_fs02_v2_binary() {
        let req = r#"{
          "episodeEpoch": 11,
          "tracks": [
            { "id": "soft", "label": "Soft", "vehicle": {}, "setup": { "torsionRateF": 1100, "torsionRateR": 1300 } },
            { "id": "stiff", "label": "Stiff", "vehicle": {}, "setup": { "torsionRateF": 2200, "torsionRateR": 2400 } }
          ],
          "boundary": { "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.75, "speedHold": true },
          "excitation": {
            "domain": "distance_x",
            "span": 30.0,
            "road": {
              "dispatchMode": "left",
              "corners": [
                { "keyframes": [{ "x": 5, "y": 0 }, { "x": 8, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 22 }], "clampOutside": false },
                null,
                { "keyframes": [{ "x": 5, "y": 0 }, { "x": 8, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 22 }], "clampOutside": false },
                null
              ]
            },
            "grip": null,
            "aero": null,
            "driver": null
          },
          "stepHz": 500,
          "seed": 1
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("dynamic multi-track FS02 v2");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(raw[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        assert_eq!(u32::from_le_bytes(raw[8..12].try_into().unwrap()), 2);
        assert_eq!(
            u32::from_le_bytes(raw[28..32].try_into().unwrap()),
            EPISODE_BUNDLE_FLAG_DYNAMIC
        );
        let meta_len = u32::from_le_bytes(raw[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(raw[36..40].try_into().unwrap()) as usize;
        let total_f = u32::from_le_bytes(raw[40..44].try_into().unwrap()) as usize;
        let total_t = u32::from_le_bytes(raw[44..48].try_into().unwrap()) as usize;
        assert_eq!(payload_off % 8, 0);
        assert!(raw[EPISODE_BUNDLE_HEADER_BYTES + meta_len..payload_off]
            .iter()
            .all(|&b| b == 0));
        assert_eq!(raw.len(), payload_off + (total_f + total_t) * 8);
        assert!(total_f >= 150 * FRAME_PAIR_SCALAR_COUNT);
        assert!(total_t >= 150 * TELEMETRY_SAMPLE_SCALAR_COUNT);

        let meta: serde_json::Value = serde_json::from_slice(
            &raw[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("dynamic meta JSON");
        let tracks = meta["tracks"].as_array().unwrap();
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0]["sampleCount"], tracks[1]["sampleCount"]);
        assert!(tracks[0]["terminationKind"].as_str().is_some());
    }

    #[test]
    fn desktop_fs01rpl6_export_decode_roundtrip_and_rejects_legacy_rpl5() {
        let export_req = r#"{
          "input": {
            "vehicle": {},
            "setup": { "torsionRateF": 1500, "torsionRateR": 1750 },
            "boundary": { "speedKph": 140, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.75, "speedHold": true },
            "excitation": {
              "domain": "time_t",
              "span": 0.6,
              "road": {
                "dispatchMode": "all",
                "corners": [
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false },
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false },
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false },
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false }
                ]
              },
              "grip": null,
              "aero": null,
              "driver": null
            }
          },
          "stepHz": 500,
          "seed": 7,
          "format": "fs01replay",
          "compression": "none"
        }"#;

        let container = export_episode_replay_v6_raw_bytes(export_req)
            .expect("export FS01RPL6 container");
        assert_eq!(&container[0..8], &FS01_REPLAY_MAGIC);
        assert!(validate_replay_magic(&container).is_ok());

        let decoded_bundle = decode_episode_replay_v6_raw_bytes(&container, 77)
            .expect("decode FS01RPL6 container to FS02 v2");
        assert_eq!(&decoded_bundle[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(decoded_bundle[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        let flags = u32::from_le_bytes(decoded_bundle[28..32].try_into().unwrap());
        assert_ne!(flags & EPISODE_BUNDLE_FLAG_IMPORTED_FILE, 0);
        let meta_len = u32::from_le_bytes(decoded_bundle[32..36].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(
            &decoded_bundle[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("decoded bundle meta");
        assert_eq!(meta["episodeEpoch"], 77);
        assert_eq!(meta["sourceKind"], "imported-file");

        let labeled_bundle = decode_episode_replay_v6_raw_bytes_with_label(
            &container,
            77,
            Some("  desktop-clip-高速.fs01replay  "),
        )
        .expect("decode with label override");
        let labeled_meta_len =
            u32::from_le_bytes(labeled_bundle[32..36].try_into().unwrap()) as usize;
        let labeled_meta: serde_json::Value = serde_json::from_slice(
            &labeled_bundle
                [EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + labeled_meta_len],
        )
        .expect("labeled bundle meta");
        assert_eq!(
            labeled_meta["tracks"][0]["label"],
            "desktop-clip-高速.fs01replay"
        );
        assert_eq!(
            crate::file_io::decode_percent_utf8(
                "desktop-clip-%E9%AB%98%E9%80%9F.fs01replay",
                "x-fs01-file-name"
            )
            .unwrap(),
            "desktop-clip-高速.fs01replay"
        );
        assert_eq!(
            crate::file_io::decode_percent_utf8("bad%ZZ", "x-fs01-file-name")
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );

        let mut legacy = container.clone();
        legacy[7] = b'5';
        assert_eq!(
            decode_episode_replay_v6_raw_bytes(&legacy, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let (hdr_str, bundle_slice) = fs01_physics::replay::unwrap_fs01_replay_v6(&container)
            .expect("unwrap v3 replay");
        let legacy_v2_hdr = hdr_str
            .replacen("\"formatMajor\":3", "\"formatMajor\":2", 1)
            .replacen("\"fs01.contracts.v0.14\"", "\"fs01.contracts.v0.11\"", 1);
        let mut legacy_fs02 = bundle_slice.to_vec();
        legacy_fs02[4..8].copy_from_slice(&2_u32.to_le_bytes());
        legacy_fs02[16..20].copy_from_slice(&84_u32.to_le_bytes());
        let legacy_v2_replay =
            fs01_physics::replay::wrap_fs01_replay_v6(legacy_v2_hdr.as_bytes(), &legacy_fs02)
                .expect("wrap legacy v2 replay");
        let err_v2 = decode_episode_replay_v6_raw_bytes(&legacy_v2_replay, 1).unwrap_err();
        assert_eq!(err_v2.code, "E_PROTOCOL_VERSION");
        assert!(err_v2.fatal);

        let legacy_embedded =
            fs01_physics::replay::wrap_fs01_replay_v6(hdr_str.as_bytes(), &legacy_fs02)
                .expect("wrap legacy embedded fs02");
        let err_embedded = decode_episode_replay_v6_raw_bytes(&legacy_embedded, 1).unwrap_err();
        assert_eq!(err_embedded.code, "E_PROTOCOL_VERSION");
        assert!(err_embedded.fatal);
    }

    #[test]
    fn host02_multi_track_cancel_epoch_stops_rayon_within_one_chunk() {
        let state = EpisodeHostState::default();
        let req = long_four_track_request_json(21, 20.0);
        let track_chunks = [
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ];
        let cancel_invoked = AtomicBool::new(false);

        let res = solve_episode_bundle_raw_bytes_with_state_and_hook(
            &req,
            &state,
            |track_idx, _stepped| {
                track_chunks[track_idx].fetch_add(1, Ordering::Relaxed);
                if !cancel_invoked.swap(true, Ordering::AcqRel) {
                    assert!(
                        state.cancel_epoch(21),
                        "cancel_epoch must find active epoch 21"
                    );
                }
            },
        )
        .expect("cancelled solve returns Ok(None)");

        assert!(res.is_none(), "cancelled solve must not encode FS02");
        assert_eq!(state.active_count(), 0, "finished cancelled epoch must clean up registry");
        let counts: Vec<usize> = track_chunks
            .iter()
            .map(|c| c.load(Ordering::Relaxed))
            .collect();
        assert!(counts.iter().sum::<usize>() >= 1);
        for (idx, &n) in counts.iter().enumerate() {
            assert!(
                n <= 1,
                "track {idx} must stop within 1 chunk on cancel_epoch, ran {n} chunks ({counts:?})"
            );
        }
    }

    #[test]
    fn host02_higher_epoch_preempts_inflight_rayon_solve_and_commits_latest() {
        let state = Arc::new(EpisodeHostState::default());
        let first_chunk_reached = Arc::new(Barrier::new(2));
        let first_chunk_signalled = Arc::new(AtomicBool::new(false));
        let old_track_chunks = Arc::new([
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ]);

        let state_bg = Arc::clone(&state);
        let barrier_bg = Arc::clone(&first_chunk_reached);
        let signalled_bg = Arc::clone(&first_chunk_signalled);
        let chunks_bg = Arc::clone(&old_track_chunks);

        let old_handle = std::thread::spawn(move || {
            let old_req = long_four_track_request_json(100, 30.0);
            solve_episode_bundle_raw_bytes_with_state_and_hook(
                &old_req,
                &state_bg,
                |track_idx, _stepped| {
                    chunks_bg[track_idx].fetch_add(1, Ordering::Relaxed);
                    if !signalled_bg.swap(true, Ordering::AcqRel) {
                        barrier_bg.wait();
                    }
                },
            )
        });

        first_chunk_reached.wait();
        let new_req = long_four_track_request_json(101, 0.8);
        let new_bytes = solve_episode_bundle_raw_bytes_with_state(&new_req, &state)
            .expect("latest epoch 101 succeeds")
            .expect("latest epoch 101 encodes FS02");
        assert_eq!(&new_bytes[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(u32::from_le_bytes(new_bytes[8..12].try_into().unwrap()), 4);

        let old_outcome = old_handle
            .join()
            .expect("old solver thread joins cleanly")
            .expect("old solver returns Ok(None)");
        assert!(
            old_outcome.is_none(),
            "superseded epoch 100 must abort without encoding FS02"
        );
        let old_counts: Vec<usize> = old_track_chunks
            .iter()
            .map(|c| c.load(Ordering::Relaxed))
            .collect();
        for (idx, &n) in old_counts.iter().enumerate() {
            assert!(
                n <= 2,
                "preempted track {idx} must stop rapidly after epoch 101 arrives, ran {n} chunks ({old_counts:?})"
            );
        }
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn host02_pre_cancelled_epoch_aborts_before_any_chunk() {
        let state = EpisodeHostState::default();
        assert!(!state.cancel_epoch(55));
        let chunks = AtomicUsize::new(0);
        let req = long_four_track_request_json(55, 10.0);
        let res = solve_episode_bundle_raw_bytes_with_state_and_hook(&req, &state, |_, _| {
            chunks.fetch_add(1, Ordering::Relaxed);
        })
        .expect("pre-cancelled solve returns Ok(None)");
        assert!(res.is_none());
        assert_eq!(chunks.load(Ordering::Relaxed), 0);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn decode_replay_validates_epoch_and_size_and_preempts_active_solve() {
        assert_eq!(
            validate_replay_decode_args(16, MAX_SAFE_SEED + 1)
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );
        assert_eq!(
            validate_replay_decode_args(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            decode_episode_replay_v6_raw_bytes(b"FS01RPL6", MAX_SAFE_SEED + 1)
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );

        let export_req = r#"{"input":{},"stepHz":500,"seed":0,"format":"fs01replay","compression":"none"}"#;
        let replay_bytes = export_episode_replay_v6_raw_bytes(export_req).expect("export");

        let state = Arc::new(EpisodeHostState::default());
        let first_chunk_reached = Arc::new(Barrier::new(2));
        let first_chunk_signalled = Arc::new(AtomicBool::new(false));
        let state_bg = Arc::clone(&state);
        let barrier_bg = Arc::clone(&first_chunk_reached);
        let signalled_bg = Arc::clone(&first_chunk_signalled);

        let solve_handle = std::thread::spawn(move || {
            let req = long_four_track_request_json(200, 30.0);
            solve_episode_bundle_raw_bytes_with_state_and_hook(&req, &state_bg, |_, _| {
                if !signalled_bg.swap(true, Ordering::AcqRel) {
                    barrier_bg.wait();
                }
            })
        });

        first_chunk_reached.wait();
        let decoded = decode_episode_replay_v6_raw_bytes_with_state(&replay_bytes, 201, &state)
            .expect("replay decode succeeds");
        assert_eq!(&decoded[0..4], &EPISODE_BUNDLE_MAGIC);

        let solve_outcome = solve_handle
            .join()
            .expect("solve joins")
            .expect("preempted solve returns Ok(None)");
        assert!(
            solve_outcome.is_none(),
            "active solve epoch 200 must be preempted by replay decode epoch 201"
        );
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn host_task_registry_enforces_capacity_pre_cancel_and_generation_isolation() {
        let registry: HostTaskRegistry<String> = HostTaskRegistry::new(4, Some(1));
        assert!(!registry.cancel_task(String::from("pre-1"), Some("page-a")));
        assert!(matches!(
            registry.begin_task(String::from("pre-1"), Some("page-a")),
            RegisterTaskOutcome::Cancelled
        ));

        let guard_a = match registry.begin_task(String::from("run-1"), Some("page-a")) {
            RegisterTaskOutcome::Acquired(g) => g,
            _ => panic!("expected first task acquisition to succeed"),
        };
        assert_eq!(guard_a.generation(), 0);
        assert_eq!(registry.active_count(), 1);
        assert!(matches!(
            registry.begin_task(String::from("run-2"), Some("page-a")),
            RegisterTaskOutcome::CapacityExceeded
        ));

        assert_eq!(registry.reset_session(), 1);
        assert!(guard_a.is_cancelled());
        assert_eq!(registry.generation(), 1);
        assert_eq!(registry.active_count(), 0);

        assert!(matches!(
            registry.begin_task(String::from("run-1"), Some("page-a")),
            RegisterTaskOutcome::Cancelled
        ));

        let guard_b = match registry.begin_task(String::from("run-1"), Some("page-b")) {
            RegisterTaskOutcome::Acquired(g) => g,
            _ => panic!("expected new session task to succeed"),
        };
        assert_eq!(guard_b.generation(), 1);
        assert_eq!(registry.active_count(), 1);

        drop(guard_a);
        assert_eq!(registry.active_count(), 1);
        drop(guard_b);
        assert_eq!(registry.active_count(), 0);
    }

    #[test]
    fn dh_p1_01_page_load_reset_and_session_token_unblock_epoch_one_and_replay_preempts_without_polluting_epoch() {
        let state = Arc::new(EpisodeHostState::default());

        let old_guard = state
            .begin_epoch_guarded(20, Some("page-1"))
            .expect("page-1 epoch 20 starts");
        assert!(
            state.begin_epoch_guarded(1, Some("page-1")).is_none(),
            "stale epoch 1 within same page must be rejected"
        );

        assert_eq!(state.reset_session(), 1);
        assert!(old_guard.is_cancelled());
        assert_eq!(state.generation(), 1);

        assert!(
            state.begin_epoch_guarded(21, Some("page-1")).is_none(),
            "retired page-1 session token must be rejected after reload"
        );

        let new_guard = state
            .begin_epoch_guarded(1, Some("page-2"))
            .expect("reloaded page-2 epoch 1 must succeed after reset_session");
        assert_eq!(state.active_count(), 1);
        drop(old_guard);
        assert_eq!(state.active_count(), 1);

        let preempted = state.preempt_for_replay(0);
        assert_eq!(preempted, 1);
        assert!(new_guard.is_cancelled());
        drop(new_guard);

        let active_high = state
            .begin_epoch_guarded(50, Some("page-2"))
            .expect("epoch 50 starts");
        assert_eq!(
            state.preempt_for_replay(2),
            1,
            "replay preempts active epoch 50 regardless of replay epoch value"
        );
        assert!(active_high.is_cancelled());
        drop(active_high);

        assert_eq!(state.preempt_for_replay(999), 0);
        let next_live = state
            .begin_epoch_guarded(51, Some("page-2"))
            .expect("replay preempt must not pollute latest_epoch above 50");
        drop(next_live);

        let token_rotated_guard = state
            .begin_epoch_guarded(1, Some("page-3"))
            .expect("new session token rotates generation and accepts epoch 1");
        assert_eq!(state.generation(), 2);
        assert!(state.begin_epoch_guarded(52, Some("page-2")).is_none());
        drop(token_rotated_guard);
        assert_eq!(state.active_count(), 0);
    }

    fn sha256_hex(data: &[u8]) -> String {
        #[rustfmt::skip]
        const K: [u32; 64] = [
            0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4, 0xab1c_5ed5,
            0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe, 0x9bdc_06a7, 0xc19b_f174,
            0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f, 0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da,
            0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7, 0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967,
            0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc, 0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85,
            0xa2bf_e8a1, 0xa81a_664b, 0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070,
            0x19a4_c116, 0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
            0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7, 0xc671_78f2,
        ];
        fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
            let mut w = [0_u32; 64];
            for (word, &chunk) in w.iter_mut().take(16).zip(block.as_chunks::<4>().0) {
                *word = u32::from_be_bytes(chunk);
            }
            for i in 16..64 {
                let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
                let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16]
                    .wrapping_add(s0)
                    .wrapping_add(w[i - 7])
                    .wrapping_add(s1);
            }
            let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
            for i in 0..64 {
                let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
                let ch = (e & f) ^ ((!e) & g);
                let t1 = h
                    .wrapping_add(s1)
                    .wrapping_add(ch)
                    .wrapping_add(K[i])
                    .wrapping_add(w[i]);
                let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
                let maj = (a & b) ^ (a & c) ^ (b & c);
                let t2 = s0.wrapping_add(maj);
                h = g;
                g = f;
                f = e;
                e = d.wrapping_add(t1);
                d = c;
                c = b;
                b = a;
                a = t1.wrapping_add(t2);
            }
            let next = [a, b, c, d, e, f, g, h];
            for i in 0..8 {
                state[i] = state[i].wrapping_add(next[i]);
            }
        }
        let mut state: [u32; 8] = [
            0x6a09_e667,
            0xbb67_ae85,
            0x3c6e_f372,
            0xa54f_f53a,
            0x510e_527f,
            0x9b05_688c,
            0x1f83_d9ab,
            0x5be0_cd19,
        ];
        let mut buf = [0_u8; 64];
        let mut pos = 0_usize;
        for &byte in data {
            buf[pos] = byte;
            pos += 1;
            if pos == 64 {
                compress(&mut state, &buf);
                pos = 0;
            }
        }
        buf[pos] = 0x80;
        pos += 1;
        if pos > 56 {
            buf[pos..].fill(0);
            compress(&mut state, &buf);
            pos = 0;
        }
        buf[pos..56].fill(0);
        buf[56..64].copy_from_slice(&((data.len() as u64) * 8).to_be_bytes());
        compress(&mut state, &buf);
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(64);
        for word in state {
            for byte in word.to_be_bytes() {
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 15) as usize] as char);
            }
        }
        out
    }

    #[test]
    fn canonical_l3_fs02_sha256_matches_manifest() {
        let canonical_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../crates/fs01-parity-cli/golden/canonical-v1");
        let cases_bytes = std::fs::read(canonical_dir.join("cases.json"))
            .expect("canonical cases.json must exist");
        let manifest_bytes = std::fs::read(canonical_dir.join("manifest.json"))
            .expect("canonical manifest.json must exist");
        let cases: serde_json::Value =
            serde_json::from_slice(&cases_bytes).expect("parse canonical cases.json");
        let manifest: serde_json::Value =
            serde_json::from_slice(&manifest_bytes).expect("parse canonical manifest.json");

        assert_eq!(
            sha256_hex(&cases_bytes),
            manifest["casesSha256"].as_str().expect("casesSha256")
        );

        let episode_cases = cases["episodeCases"]
            .as_array()
            .expect("episodeCases array");
        let manifest_cases = manifest["episodeCases"]
            .as_array()
            .expect("manifest episodeCases array");
        assert!(episode_cases.len() >= 14);
        assert_eq!(episode_cases.len(), manifest_cases.len());
        assert!(episode_cases
            .iter()
            .any(|c| c["id"].as_str() == Some("c13_f1_benchmark_corner_kerb_rescue")));
        assert!(episode_cases
            .iter()
            .any(|c| c["id"].as_str() == Some("c14_custom_driver_dual_setup_corner")));

        for case_entry in episode_cases {
            let id = case_entry["id"].as_str().expect("case id");
            let expected = manifest_cases
                .iter()
                .find(|m| m["id"].as_str() == Some(id))
                .unwrap_or_else(|| panic!("missing manifest entry for {id}"));
            let req_json =
                serde_json::to_string(&case_entry["request"]).expect("serialize case request");
            let raw = solve_episode_bundle_raw_bytes(&req_json)
                .unwrap_or_else(|e| panic!("canonical {id} solve failed: {} {}", e.code, e.message));
            let expected_len = expected["fs02ByteLength"]
                .as_u64()
                .expect("fs02ByteLength") as usize;
            let expected_sha = expected["fs02Sha256"].as_str().expect("fs02Sha256");
            assert_eq!(raw.len(), expected_len, "canonical {id} FS02 byte length");
            assert_eq!(sha256_hex(&raw), expected_sha, "canonical {id} FS02 SHA-256");
        }

        let replay_case = &cases["replayCase"];
        let replay_summary = &manifest["replaySummary"];
        let replay_req = serde_json::json!({
            "input": replay_case["input"],
            "stepHz": replay_case["stepHz"],
            "seed": replay_case["seed"],
            "format": "fs01replay",
            "compression": "none",
            "appVersion": replay_summary["appVersion"],
            "createdAt": replay_case["createdAt"],
        });
        let replay_bytes = export_episode_replay_v6_raw_bytes(&replay_req.to_string())
            .expect("canonical replay export");
        assert_eq!(
            replay_bytes.len(),
            replay_summary["replayByteLength"].as_u64().unwrap() as usize
        );
        assert_eq!(
            sha256_hex(&replay_bytes),
            replay_summary["replaySha256"].as_str().unwrap()
        );
        let decoded_fs02 =
            decode_episode_replay_v6_raw_bytes(&replay_bytes, 99).expect("canonical replay decode");
        assert_eq!(
            decoded_fs02.len(),
            replay_summary["decodedFs02ByteLength"].as_u64().unwrap() as usize
        );
        assert_eq!(
            sha256_hex(&decoded_fs02),
            replay_summary["decodedFs02Sha256"].as_str().unwrap()
        );
        assert_eq!(
            u32::from_le_bytes(decoded_fs02[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        let payload_off = u32::from_le_bytes(decoded_fs02[36..40].try_into().unwrap()) as usize;
        let total_f_words = u32::from_le_bytes(decoded_fs02[40..44].try_into().unwrap()) as usize;
        let total_t_words = u32::from_le_bytes(decoded_fs02[44..48].try_into().unwrap()) as usize;
        let sample_count = total_t_words / TELEMETRY_SAMPLE_SCALAR_COUNT;
        let tel_start = payload_off + total_f_words * 8;
        let mut max_s = 0.0_f64;
        let mut max_p = 0.0_f64;
        let mut max_d = 0.0_f64;
        for idx in 0..sample_count {
            let base = tel_start + idx * TELEMETRY_SAMPLE_SCALAR_COUNT * 8;
            let s = f64::from_le_bytes(decoded_fs02[base + 84 * 8..base + 85 * 8].try_into().unwrap());
            let p = f64::from_le_bytes(decoded_fs02[base + 85 * 8..base + 86 * 8].try_into().unwrap());
            let d = f64::from_le_bytes(decoded_fs02[base + 86 * 8..base + 87 * 8].try_into().unwrap());
            assert!(s.is_finite() && p.is_finite() && d.is_finite());
            max_s = max_s.max(s.abs());
            max_p = max_p.max(p.abs());
            max_d = max_d.max(d.abs());
        }
        assert!(max_s > 1e-6 && max_p > 1e-6 && max_d > 1e-6);
    }

    #[test]
    fn desktop_run_self_tests_json_passes_all_31_checks_and_rejects_unknown_fields() {
        let input = serde_json::json!({
            "vehicle": {},
            "setup": {},
            "boundary": {},
            "excitation": null,
        });
        let wrapped = serde_json::json!({
            "input": input,
            "stepHz": 500,
            "seed": 0,
        });
        let raw_report = run_self_tests_json(&wrapped.to_string()).expect("run_self_tests_json");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw_report).expect("valid self-test JSON");
        assert_eq!(parsed["allPass"], true);
        assert_eq!(parsed["passed"], 31);
        assert_eq!(parsed["total"], 31);

        let bad = serde_json::json!({
            "input": { "vehicle": {}, "setup": {}, "boundary": {}, "excitation": null },
            "extra": 1,
        });
        let err = run_self_tests_json(&bad.to_string()).expect_err("reject unknown field");
        assert_eq!(err.code, "E_BAD_CONFIG");
    }

    #[test]
    fn corrupt_replay_decode_does_not_cancel_active_solve() {
        let state = Arc::new(EpisodeHostState::default());
        let first_chunk_reached = Arc::new(Barrier::new(2));
        let resume_solve = Arc::new(Barrier::new(2));
        let first_chunk_signalled = Arc::new(AtomicBool::new(false));
        let state_bg = Arc::clone(&state);
        let barrier_reached = Arc::clone(&first_chunk_reached);
        let barrier_resume = Arc::clone(&resume_solve);
        let signalled_bg = Arc::clone(&first_chunk_signalled);

        let solve_handle = std::thread::spawn(move || {
            let req = long_four_track_request_json(300, 0.8);
            solve_episode_bundle_raw_bytes_with_session_and_hook(
                &req,
                &state_bg,
                Some("page-corrupt-test"),
                |_, _| {
                    if !signalled_bg.swap(true, Ordering::AcqRel) {
                        barrier_reached.wait();
                        barrier_resume.wait();
                    }
                },
            )
        });

        first_chunk_reached.wait();
        assert_eq!(state.active_count(), 1);

        let err_truncated = decode_episode_replay_v6_raw_bytes_with_session(
            b"FS01RPL6-corrupt-truncated",
            301,
            &state,
            Some("page-corrupt-test"),
        )
        .expect_err("corrupt replay payload must fail decode");
        assert_eq!(err_truncated.code, "E_REPLAY_INCOMPATIBLE");

        let err_legacy = decode_episode_replay_v6_raw_bytes_with_session(
            b"FS01RPL5-legacy-header",
            302,
            &state,
            Some("page-corrupt-test"),
        )
        .expect_err("legacy replay payload must fail decode");
        assert_eq!(err_legacy.code, "E_REPLAY_INCOMPATIBLE");

        resume_solve.wait();
        let solve_bytes = solve_handle
            .join()
            .expect("solve thread joins cleanly")
            .expect("active solve returns Ok")
            .expect("corrupt replay decode must not cancel active solve");
        assert_eq!(&solve_bytes[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn valid_replay_decode_cancels_only_pre_snapshot_tasks_not_concurrent_new_task() {
        let export_req = r#"{"input":{},"stepHz":500,"seed":0,"format":"fs01replay","compression":"none"}"#;
        let replay_bytes = export_episode_replay_v6_raw_bytes(export_req).expect("export");
        let state = EpisodeHostState::default();

        let guard_pre = state
            .begin_epoch_guarded(10, Some("page-1"))
            .expect("pre-snapshot task starts");
        let targets_pre = state.snapshot_replay_targets(Some("page-1"));
        assert!(
            !guard_pre.is_cancelled(),
            "snapshot must not cancel active tasks before decode commits"
        );
        let decoded = decode_episode_replay_v6_raw_bytes(&replay_bytes, 11)
            .expect("valid replay decode succeeds");
        assert_eq!(&decoded[0..4], &EPISODE_BUNDLE_MAGIC);
        assert!(!guard_pre.is_cancelled());
        assert_eq!(targets_pre.commit(), 1);
        assert!(guard_pre.is_cancelled());
        drop(guard_pre);

        let guard_before = state
            .begin_epoch_guarded(20, Some("page-1"))
            .expect("task active before snapshot");
        let targets_during = state.snapshot_replay_targets(Some("page-1"));
        assert!(!guard_before.is_cancelled());

        let guard_concurrent = state
            .begin_epoch_guarded(21, Some("page-1"))
            .expect("concurrent task started during decode");
        assert!(!guard_concurrent.is_cancelled());

        let decoded_concurrent = decode_episode_replay_v6_raw_bytes(&replay_bytes, 22)
            .expect("valid replay decode with concurrent task");
        assert_eq!(&decoded_concurrent[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(targets_during.commit(), 1);
        assert!(guard_before.is_cancelled());
        assert!(
            !guard_concurrent.is_cancelled(),
            "task started after snapshot must not be cancelled on commit"
        );
        drop(guard_before);
        drop(guard_concurrent);

        let targets_empty = state.snapshot_replay_targets(Some("page-1"));
        let guard_after_empty = state
            .begin_epoch_guarded(30, Some("page-1"))
            .expect("task started during decode after empty snapshot");
        assert_eq!(targets_empty.commit(), 0);
        assert!(!guard_after_empty.is_cancelled());
        drop(guard_after_empty);

        let guard_page2 = state
            .begin_epoch_guarded(1, Some("page-2"))
            .expect("new page session task starts");
        let retired_decoded = decode_episode_replay_v6_raw_bytes_with_session(
            &replay_bytes,
            2,
            &state,
            Some("page-1"),
        )
        .expect("retired session decode succeeds without preempting active session");
        assert_eq!(&retired_decoded[0..4], &EPISODE_BUNDLE_MAGIC);
        assert!(!guard_page2.is_cancelled());
        drop(guard_page2);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn begin_shutdown_cancels_active_and_permanently_rejects_late_spawn_blocking_registrations() {
        let registry: HostTaskRegistry<String> = HostTaskRegistry::new(4, Some(2));
        let reg_guard = match registry.begin_task(String::from("reg-active"), Some("sess-1")) {
            RegisterTaskOutcome::Acquired(g) => g,
            _ => panic!("expected registry acquisition"),
        };
        assert!(!registry.is_shutting_down());
        assert_eq!(registry.begin_shutdown(), 1);
        assert!(registry.is_shutting_down());
        assert!(reg_guard.is_cancelled());
        assert_eq!(registry.active_count(), 0);
        assert_eq!(registry.begin_shutdown(), 0);
        assert!(matches!(
            registry.begin_task(String::from("reg-late"), Some("sess-2")),
            RegisterTaskOutcome::Cancelled
        ));
        assert_eq!(registry.reset_session(), 0);
        assert!(registry.is_shutting_down());
        assert!(matches!(
            registry.begin_task(String::from("reg-after-reset"), Some("sess-3")),
            RegisterTaskOutcome::Cancelled
        ));
        drop(reg_guard);

        let state = Arc::new(EpisodeHostState::default());
        let active_guard = state
            .begin_epoch_guarded(10, Some("sess-live"))
            .expect("active epoch acquires before shutdown");
        let queued = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let state_bg = Arc::clone(&state);
        let q_bg = Arc::clone(&queued);
        let r_bg = Arc::clone(&release);

        let handle = std::thread::spawn(move || {
            let req = long_four_track_request_json(11, 2.0);
            q_bg.wait();
            r_bg.wait();
            let guard_opt = state_bg.begin_epoch_guarded(11, Some("late-session"));
            let solve_res =
                solve_episode_bundle_raw_bytes_with_session(&req, &state_bg, Some("late-session"))
                    .expect("shutdown solve returns Ok(None)");
            (guard_opt.is_some(), solve_res.is_some())
        });

        queued.wait();
        assert_eq!(state.begin_shutdown(), 1);
        assert!(state.is_shutting_down());
        assert!(active_guard.is_cancelled());
        assert_eq!(state.begin_shutdown(), 0);
        assert_eq!(state.reset_session(), 0);
        assert!(state.is_shutting_down());
        assert!(!state.cancel_epoch_for_session(12, Some("late-session")));
        release.wait();

        let (acquired_after_close, solved_after_close) = handle.join().expect("worker joins");
        assert!(!acquired_after_close);
        assert!(!solved_after_close);
        drop(active_guard);
        assert_eq!(state.active_count(), 0);
    }
}

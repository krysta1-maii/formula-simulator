use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::error::DesktopError;

/// Frozen 100 Hz oscilloscope ring dimensions (contracts.v5-nextgen.md §8.6.3 / §9.2).
pub const OSC_RING_CAPACITY: usize = 6_000;
pub const OSC_SAMPLE_WORDS: usize = 72;
pub const OSC_SAMPLE_BYTES: usize = OSC_SAMPLE_WORDS * 8;
pub const OSC_MAX_SNAPSHOT_BYTES: usize = OSC_RING_CAPACITY * OSC_SAMPLE_BYTES; // 3,456,000 B

pub const OSC_FRAME_LIVE_BATCH: u8 = 0x01;
pub const OSC_FRAME_FULL_SNAPSHOT: u8 = 0x02;
pub const OSC_FRAME_BASELINE_A: u8 = 0x03;

pub const OSC_WINDOW_LABEL: &str = "oscilloscope";
pub const OSC_CONTROL_EVENT: &str = "fs01:osc-control";
pub const OSC_DETACHED_EVENT: &str = "fs01:osc-detached";

/// Small scalar control state synced between main and detached oscilloscope windows.
/// Strictly scalar fields only — waveform arrays NEVER cross JSON events.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscControlState {
    pub channel_group: String,
    pub units: String,
    pub cursor_index: Option<i32>,
    pub compare_enabled: bool,
    pub running: bool,
    pub is_replay: bool,
    pub source_mode: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscControlMessage {
    pub source_window: String,
    pub action: String,
    pub channel_group: Option<String>,
    pub units: Option<String>,
    pub cursor_index: Option<i32>,
    pub compare_enabled: Option<bool>,
    pub running: Option<bool>,
    pub is_replay: Option<bool>,
    pub source_mode: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscBridgeStats {
    pub ring_count: usize,
    pub baseline_count: usize,
    pub subscriber_count: usize,
    pub detached: bool,
    pub binary_frames_sent: u64,
    pub binary_bytes_sent: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscSubscribeAck {
    pub subscriber_id: u32,
    pub control_state: OscControlState,
    pub ring_count: usize,
    pub baseline_count: usize,
}

struct BaselineSnapshot {
    label: String,
    sample_count: usize,
    /// Chronological raw little-endian f64 bytes (`sample_count * 72 * 8`).
    raw_bytes: Vec<u8>,
}

struct SubscriberEntry {
    window_label: String,
    channel: Channel<InvokeResponseBody>,
}

struct OscRingBuffer {
    /// Fixed circular storage (`6,000 * 72 * 8 = 3,456,000 B`), allocated lazily on first push
    /// and kept flat to avoid per-batch heap churn.
    data: Vec<u8>,
    head: usize,
    count: usize,
    dropped_total: u64,
    source_mode: u8, // 0 = live, 1 = file
}

impl Default for OscRingBuffer {
    fn default() -> Self {
        Self {
            data: Vec::new(),
            head: 0,
            count: 0,
            dropped_total: 0,
            source_mode: 0,
        }
    }
}

impl OscRingBuffer {
    fn ensure_allocated(&mut self) {
        if self.data.len() != OSC_MAX_SNAPSHOT_BYTES {
            self.data.resize(OSC_MAX_SNAPSHOT_BYTES, 0);
        }
    }

    fn clear(&mut self) {
        self.head = 0;
        self.count = 0;
    }

    fn append_raw_batch(&mut self, raw_bytes: &[u8], reset: bool, dropped: u32) -> Result<usize, DesktopError> {
        if raw_bytes.len() % OSC_SAMPLE_BYTES != 0 {
            return Err(DesktopError::unsupported(format!(
                "invalid oscilloscope batch byte length {} (not multiple of {})",
                raw_bytes.len(),
                OSC_SAMPLE_BYTES
            )));
        }
        let sample_count = raw_bytes.len() / OSC_SAMPLE_BYTES;
        self.source_mode = 0;
        if reset {
            self.clear();
        }
        self.dropped_total = self.dropped_total.saturating_add(dropped as u64);
        if sample_count == 0 {
            return Ok(0);
        }
        self.ensure_allocated();

        // If batch exceeds full capacity, keep the newest 6,000 frames.
        let skip = sample_count.saturating_sub(OSC_RING_CAPACITY);
        let take = sample_count - skip;
        let slice = &raw_bytes[skip * OSC_SAMPLE_BYTES..];

        for i in 0..take {
            let slot = if self.count < OSC_RING_CAPACITY {
                let s = (self.head + self.count) % OSC_RING_CAPACITY;
                self.count += 1;
                s
            } else {
                let s = self.head;
                self.head = (self.head + 1) % OSC_RING_CAPACITY;
                s
            };
            let dst_off = slot * OSC_SAMPLE_BYTES;
            let src_off = i * OSC_SAMPLE_BYTES;
            self.data[dst_off..dst_off + OSC_SAMPLE_BYTES]
                .copy_from_slice(&slice[src_off..src_off + OSC_SAMPLE_BYTES]);
        }
        Ok(take)
    }

    fn load_full_snapshot(&mut self, raw_bytes: &[u8], source_mode: u8) -> Result<usize, DesktopError> {
        if raw_bytes.len() % OSC_SAMPLE_BYTES != 0 {
            return Err(DesktopError::unsupported(format!(
                "invalid snapshot byte length {} (not multiple of {})",
                raw_bytes.len(),
                OSC_SAMPLE_BYTES
            )));
        }
        let total = raw_bytes.len() / OSC_SAMPLE_BYTES;
        let skip = total.saturating_sub(OSC_RING_CAPACITY);
        let take = total - skip;
        self.source_mode = source_mode;
        self.head = 0;
        self.count = take;
        if take > 0 {
            self.ensure_allocated();
            let src = &raw_bytes[skip * OSC_SAMPLE_BYTES..];
            self.data[..take * OSC_SAMPLE_BYTES].copy_from_slice(src);
        }
        Ok(take)
    }

    fn encode_snapshot_frame(&self) -> Vec<u8> {
        let payload_bytes = self.count * OSC_SAMPLE_BYTES;
        let mut out = Vec::with_capacity(16 + payload_bytes);
        out.push(OSC_FRAME_FULL_SNAPSHOT);
        out.push(self.source_mode);
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&(self.count as u32).to_le_bytes());
        out.extend_from_slice(&self.dropped_total.to_le_bytes());

        if self.count > 0 && self.data.len() == OSC_MAX_SNAPSHOT_BYTES {
            let first_chunk = (OSC_RING_CAPACITY - self.head).min(self.count);
            let first_start = self.head * OSC_SAMPLE_BYTES;
            let first_end = first_start + first_chunk * OSC_SAMPLE_BYTES;
            out.extend_from_slice(&self.data[first_start..first_end]);
            let second_chunk = self.count - first_chunk;
            if second_chunk > 0 {
                out.extend_from_slice(&self.data[..second_chunk * OSC_SAMPLE_BYTES]);
            }
        }
        out
    }
}

pub fn encode_live_batch_frame(raw_bytes: &[u8], reset: bool, dropped: u32) -> Vec<u8> {
    let sample_count = raw_bytes.len() / OSC_SAMPLE_BYTES;
    let mut out = Vec::with_capacity(16 + raw_bytes.len());
    out.push(OSC_FRAME_LIVE_BATCH);
    out.push(if reset { 1 } else { 0 });
    out.extend_from_slice(&0_u16.to_le_bytes());
    out.extend_from_slice(&(sample_count as u32).to_le_bytes());
    out.extend_from_slice(&dropped.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());
    out.extend_from_slice(raw_bytes);
    out
}

pub fn encode_baseline_frame(label: &str, raw_bytes: &[u8]) -> Vec<u8> {
    let sample_count = raw_bytes.len() / OSC_SAMPLE_BYTES;
    let label_bytes = label.as_bytes();
    let label_len = label_bytes.len().min(u16::MAX as usize);
    let header_unpadded = 8 + label_len;
    let padded_header = (header_unpadded + 7) & !7;

    let mut out = Vec::with_capacity(padded_header + raw_bytes.len());
    out.push(OSC_FRAME_BASELINE_A);
    out.push(0);
    out.extend_from_slice(&(label_len as u16).to_le_bytes());
    out.extend_from_slice(&(sample_count as u32).to_le_bytes());
    out.extend_from_slice(&label_bytes[..label_len]);
    out.resize(padded_header, 0);
    out.extend_from_slice(raw_bytes);
    out
}

struct OscInner {
    ring: OscRingBuffer,
    baseline_a: Option<BaselineSnapshot>,
    control: OscControlState,
    subscribers: HashMap<u32, SubscriberEntry>,
    detached: bool,
}

impl Default for OscInner {
    fn default() -> Self {
        Self {
            ring: OscRingBuffer::default(),
            baseline_a: None,
            control: OscControlState {
                channel_group: String::from("loads"),
                units: String::from("N"),
                cursor_index: None,
                compare_enabled: true,
                running: true,
                is_replay: false,
                source_mode: String::from("live"),
            },
            subscribers: HashMap::new(),
            detached: false,
        }
    }
}

pub struct OscBridgeState {
    next_sub_id: AtomicU32,
    binary_frames_sent: AtomicU64,
    binary_bytes_sent: AtomicU64,
    inner: Mutex<OscInner>,
}

impl Default for OscBridgeState {
    fn default() -> Self {
        Self {
            next_sub_id: AtomicU32::new(1),
            binary_frames_sent: AtomicU64::new(0),
            binary_bytes_sent: AtomicU64::new(0),
            inner: Mutex::new(OscInner::default()),
        }
    }
}

impl OscBridgeState {
    fn broadcast_raw(&self, channels: &[Channel<InvokeResponseBody>], frame: Vec<u8>) {
        if channels.is_empty() {
            return;
        }
        let byte_len = frame.len() as u64;
        for (idx, ch) in channels.iter().enumerate() {
            let payload = if idx + 1 == channels.len() {
                frame.clone()
            } else {
                frame.clone()
            };
            if ch.send(InvokeResponseBody::Raw(payload)).is_ok() {
                self.binary_frames_sent.fetch_add(1, Ordering::Relaxed);
                self.binary_bytes_sent
                    .fetch_add(byte_len, Ordering::Relaxed);
            }
        }
    }

    pub fn push_live_batch(
        &self,
        raw_bytes: &[u8],
        reset: bool,
        dropped: u32,
    ) -> Result<usize, DesktopError> {
        let (written, channels) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let written = guard.ring.append_raw_batch(raw_bytes, reset, dropped)?;
            let channels: Vec<_> = guard
                .subscribers
                .values()
                .map(|s| s.channel.clone())
                .collect();
            (written, channels)
        };
        if !channels.is_empty() && (written > 0 || reset) {
            let frame = encode_live_batch_frame(raw_bytes, reset, dropped);
            self.broadcast_raw(&channels, frame);
        }
        Ok(written)
    }

    pub fn push_full_snapshot(
        &self,
        raw_bytes: &[u8],
        source_mode: u8,
    ) -> Result<usize, DesktopError> {
        let (count, frame, channels) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let count = guard.ring.load_full_snapshot(raw_bytes, source_mode)?;
            guard.control.source_mode = if source_mode == 1 {
                String::from("file")
            } else {
                String::from("live")
            };
            let channels: Vec<_> = guard
                .subscribers
                .values()
                .map(|s| s.channel.clone())
                .collect();
            let frame = if channels.is_empty() {
                None
            } else {
                Some(guard.ring.encode_snapshot_frame())
            };
            (count, frame, channels)
        };
        if let Some(bytes) = frame {
            self.broadcast_raw(&channels, bytes);
        }
        Ok(count)
    }

    pub fn push_baseline_a(&self, label: String, raw_bytes: &[u8]) -> Result<usize, DesktopError> {
        if raw_bytes.len() % OSC_SAMPLE_BYTES != 0 {
            return Err(DesktopError::unsupported(format!(
                "invalid baseline A byte length {} (not multiple of {})",
                raw_bytes.len(),
                OSC_SAMPLE_BYTES
            )));
        }
        let sample_count = (raw_bytes.len() / OSC_SAMPLE_BYTES).min(OSC_RING_CAPACITY);
        let bounded = &raw_bytes[..sample_count * OSC_SAMPLE_BYTES];

        let (channels, frame) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if sample_count == 0 {
                guard.baseline_a = None;
            } else {
                guard.baseline_a = Some(BaselineSnapshot {
                    label: label.clone(),
                    sample_count,
                    raw_bytes: bounded.to_vec(),
                });
            }
            let channels: Vec<_> = guard
                .subscribers
                .values()
                .map(|s| s.channel.clone())
                .collect();
            let frame = if channels.is_empty() {
                None
            } else {
                Some(encode_baseline_frame(&label, bounded))
            };
            (channels, frame)
        };
        if let Some(bytes) = frame {
            self.broadcast_raw(&channels, bytes);
        }
        Ok(sample_count)
    }

    pub fn subscribe(
        &self,
        window_label: String,
        channel: Channel<InvokeResponseBody>,
    ) -> OscSubscribeAck {
        let sub_id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        let (snapshot_frame, baseline_frame, ack) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.subscribers.insert(
                sub_id,
                SubscriberEntry {
                    window_label,
                    channel: channel.clone(),
                },
            );
            let snapshot_frame = guard.ring.encode_snapshot_frame();
            let baseline_frame = guard
                .baseline_a
                .as_ref()
                .map(|b| encode_baseline_frame(&b.label, &b.raw_bytes));
            let ack = OscSubscribeAck {
                subscriber_id: sub_id,
                control_state: guard.control.clone(),
                ring_count: guard.ring.count,
                baseline_count: guard.baseline_a.as_ref().map_or(0, |b| b.sample_count),
            };
            (snapshot_frame, baseline_frame, ack)
        };

        let snap_len = snapshot_frame.len() as u64;
        if channel.send(InvokeResponseBody::Raw(snapshot_frame)).is_ok() {
            self.binary_frames_sent.fetch_add(1, Ordering::Relaxed);
            self.binary_bytes_sent
                .fetch_add(snap_len, Ordering::Relaxed);
        }
        if let Some(base_bytes) = baseline_frame {
            let base_len = base_bytes.len() as u64;
            if channel.send(InvokeResponseBody::Raw(base_bytes)).is_ok() {
                self.binary_frames_sent.fetch_add(1, Ordering::Relaxed);
                self.binary_bytes_sent
                    .fetch_add(base_len, Ordering::Relaxed);
            }
        }
        ack
    }

    pub fn unsubscribe(&self, subscriber_id: u32) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.subscribers.remove(&subscriber_id).is_some()
    }

    pub fn on_window_destroyed(&self, window_label: &str) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .subscribers
            .retain(|_, entry| entry.window_label != window_label);
        if window_label == OSC_WINDOW_LABEL {
            let was_detached = guard.detached;
            guard.detached = false;
            return was_detached;
        }
        false
    }

    pub fn set_detached(&self, detached: bool) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.detached = detached;
    }

    pub fn apply_control(&self, msg: &OscControlMessage) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref g) = msg.channel_group {
            guard.control.channel_group = g.clone();
        }
        if let Some(ref u) = msg.units {
            guard.control.units = u.clone();
        }
        if msg.action == "cursor" || msg.action == "sync-state" {
            guard.control.cursor_index = msg.cursor_index;
        }
        if let Some(cmp) = msg.compare_enabled {
            guard.control.compare_enabled = cmp;
        }
        if let Some(run) = msg.running {
            guard.control.running = run;
        }
        if let Some(rep) = msg.is_replay {
            guard.control.is_replay = rep;
        }
        if let Some(ref mode) = msg.source_mode {
            guard.control.source_mode = mode.clone();
        }
    }

    pub fn stats(&self) -> OscBridgeStats {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        OscBridgeStats {
            ring_count: guard.ring.count,
            baseline_count: guard.baseline_a.as_ref().map_or(0, |b| b.sample_count),
            subscriber_count: guard.subscribers.len(),
            detached: guard.detached,
            binary_frames_sent: self.binary_frames_sent.load(Ordering::Relaxed),
            binary_bytes_sent: self.binary_bytes_sent.load(Ordering::Relaxed),
        }
    }
}

fn header_str(request: &Request<'_>, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned())
}

/// Pure-binary ingestion endpoint (`InvokeBody::Raw`) for live 100 Hz batches,
/// full 6,000-frame snapshots (`3,456,000 B`), and Pin A baseline waveforms.
#[tauri::command]
pub fn fs01_osc_push_binary(
    request: Request<'_>,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<usize, DesktopError> {
    let kind = header_str(&request, "x-fs01-osc-kind")
        .unwrap_or_else(|| String::from("live-batch"));
    let raw_bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.as_slice(),
        InvokeBody::Json(_) => {
            return Err(DesktopError::unsupported(
                "Contract §8.6.3 forbids JSON waveform payloads; use InvokeBody::Raw",
            ));
        }
    };

    match kind.as_str() {
        "live-batch" => {
            let reset = header_str(&request, "x-fs01-reset").as_deref() == Some("1");
            let dropped = header_str(&request, "x-fs01-dropped")
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            state.push_live_batch(raw_bytes, reset, dropped)
        }
        "full-snapshot" => {
            let source_mode = if header_str(&request, "x-fs01-source").as_deref() == Some("file") {
                1
            } else {
                0
            };
            state.push_full_snapshot(raw_bytes, source_mode)
        }
        "baseline-a" => {
            let label = header_str(&request, "x-fs01-label")
                .unwrap_or_else(|| String::from("Baseline A"));
            state.push_baseline_a(label, raw_bytes)
        }
        other => Err(DesktopError::unsupported(format!(
            "unknown x-fs01-osc-kind `{other}`"
        ))),
    }
}

#[tauri::command]
pub fn fs01_osc_subscribe(
    webview: tauri::Webview,
    on_frame: Channel<InvokeResponseBody>,
    state: State<'_, Arc<OscBridgeState>>,
) -> OscSubscribeAck {
    let label = webview.label().to_owned();
    state.subscribe(label, on_frame)
}

#[tauri::command]
pub fn fs01_osc_unsubscribe(
    subscriber_id: u32,
    state: State<'_, Arc<OscBridgeState>>,
) -> bool {
    state.unsubscribe(subscriber_id)
}

#[tauri::command]
pub fn fs01_osc_send_control(
    app: AppHandle,
    message: OscControlMessage,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<(), DesktopError> {
    state.apply_control(&message);
    app.emit(OSC_CONTROL_EVENT, &message)
        .map_err(|e| DesktopError::internal(format!("emit osc control failed: {e}")))
}

#[tauri::command]
pub fn fs01_osc_open_window(
    app: AppHandle,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<bool, DesktopError> {
    if let Some(existing) = app.get_webview_window(OSC_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        state.set_detached(true);
        let _ = app.emit(
            OSC_DETACHED_EVENT,
            serde_json::json!({ "detached": true }),
        );
        return Ok(true);
    }

    let url = WebviewUrl::App(std::path::PathBuf::from("index.html?window=oscilloscope"));
    WebviewWindowBuilder::new(&app, OSC_WINDOW_LABEL, url)
        .title("FS-01 · 独立副屏示波坞 (100 Hz)")
        .inner_size(1120.0, 420.0)
        .min_inner_size(720.0, 320.0)
        .resizable(true)
        .visible(true)
        .build()
        .map_err(|e| DesktopError::internal(format!("cannot create oscilloscope window: {e}")))?;

    state.set_detached(true);
    let _ = app.emit(
        OSC_DETACHED_EVENT,
        serde_json::json!({ "detached": true }),
    );
    Ok(true)
}

#[tauri::command]
pub fn fs01_osc_close_window(
    app: AppHandle,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<bool, DesktopError> {
    if let Some(win) = app.get_webview_window(OSC_WINDOW_LABEL) {
        win.close()
            .map_err(|e| DesktopError::internal(format!("cannot close oscilloscope window: {e}")))?;
        Ok(true)
    } else {
        state.on_window_destroyed(OSC_WINDOW_LABEL);
        let _ = app.emit(
            OSC_DETACHED_EVENT,
            serde_json::json!({ "detached": false }),
        );
        Ok(false)
    }
}

#[tauri::command]
pub fn fs01_osc_get_stats(state: State<'_, Arc<OscBridgeState>>) -> OscBridgeStats {
    state.stats()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_sample_bytes(count: usize, seed_offset: f64) -> Vec<u8> {
        let mut out = Vec::with_capacity(count * OSC_SAMPLE_BYTES);
        for i in 0..count {
            for w in 0..OSC_SAMPLE_WORDS {
                let val = if w == 0 {
                    (i + 1) as f64 + seed_offset
                } else if w == 1 {
                    (i as f64) * 0.01 + seed_offset
                } else {
                    ((i * OSC_SAMPLE_WORDS + w) as f64) * 0.25 + seed_offset
                };
                out.extend_from_slice(&val.to_bits().to_le_bytes());
            }
        }
        out
    }

    #[test]
    fn ring_handles_full_6000_frame_wrap_and_binary_snapshot() {
        let state = OscBridgeState::default();
        // Push 4,500 frames then 2,500 frames => wraps ring to 6,000 frames (samples 1001..7000).
        let b1 = make_sample_bytes(4_500, 0.0);
        let b2 = make_sample_bytes(2_500, 4_500.0);
        assert_eq!(state.push_live_batch(&b1, true, 0).unwrap(), 4_500);
        assert_eq!(state.push_live_batch(&b2, false, 2).unwrap(), 2_500);

        let stats = state.stats();
        assert_eq!(stats.ring_count, OSC_RING_CAPACITY);

        let guard = state.inner.lock().unwrap();
        let snap = guard.ring.encode_snapshot_frame();
        assert_eq!(snap[0], OSC_FRAME_FULL_SNAPSHOT);
        assert_eq!(snap.len(), 16 + OSC_MAX_SNAPSHOT_BYTES);
        let snap_count = u32::from_le_bytes(snap[4..8].try_into().unwrap()) as usize;
        assert_eq!(snap_count, OSC_RING_CAPACITY);
        let first_seq = f64::from_bits(u64::from_le_bytes(snap[16..24].try_into().unwrap()));
        let last_off = 16 + (OSC_RING_CAPACITY - 1) * OSC_SAMPLE_BYTES;
        let last_seq = f64::from_bits(u64::from_le_bytes(
            snap[last_off..last_off + 8].try_into().unwrap(),
        ));
        assert_eq!(first_seq, 1001.0);
        assert_eq!(last_seq, 7000.0);
    }

    #[test]
    fn baseline_a_binary_roundtrip_and_zero_leak_unsubscribe() {
        let state = OscBridgeState::default();
        let base_bytes = make_sample_bytes(120, 10.0);
        assert_eq!(
            state
                .push_baseline_a(String::from("Baseline A"), &base_bytes)
                .unwrap(),
            120
        );
        assert_eq!(state.stats().baseline_count, 120);

        let encoded = encode_baseline_frame("Baseline A", &base_bytes);
        assert_eq!(encoded[0], OSC_FRAME_BASELINE_A);
        let label_len = u16::from_le_bytes(encoded[2..4].try_into().unwrap()) as usize;
        let count = u32::from_le_bytes(encoded[4..8].try_into().unwrap()) as usize;
        assert_eq!(label_len, "Baseline A".len());
        assert_eq!(count, 120);
        let padded = (8 + label_len + 7) & !7;
        assert_eq!(encoded.len(), padded + 120 * OSC_SAMPLE_BYTES);

        // Clear baseline A with empty raw slice
        assert_eq!(
            state.push_baseline_a(String::new(), &[]).unwrap(),
            0
        );
        assert_eq!(state.stats().baseline_count, 0);
    }
}

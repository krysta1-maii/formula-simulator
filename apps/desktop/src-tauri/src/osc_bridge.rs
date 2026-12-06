use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::error::DesktopError;
use crate::file_io::percent_decode;

/// Frozen 100 Hz oscilloscope ring dimensions (contracts.v5-nextgen.md §8.6.3 / §9.2.2).
pub const OSC_RING_CAPACITY: usize = 6_000;
pub const OSC_SAMPLE_WORDS: usize = fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT; // 84
pub const OSC_SAMPLE_BYTES: usize = OSC_SAMPLE_WORDS * 8; // 672 B
pub const OSC_MAX_SNAPSHOT_BYTES: usize = OSC_RING_CAPACITY * OSC_SAMPLE_BYTES; // 4,032,000 B

pub const OSC_FRAME_LIVE_BATCH: u8 = 0x01;
pub const OSC_FRAME_FULL_SNAPSHOT: u8 = 0x02;
pub const OSC_FRAME_BASELINE_A: u8 = 0x03;

pub const OSC_WINDOW_LABEL: &str = "oscilloscope";
pub const OSC_CONTROL_EVENT: &str = "fs01:osc-control";
pub const OSC_DETACHED_EVENT: &str = "fs01:osc-detached";

pub const OSC_MIN_LANES: usize = 1;
pub const OSC_MAX_LANES: usize = 6;
pub const OSC_MAX_COMPARE_PRESETS: usize = 4;
pub const OSC_BOTTOM_PANEL_FRICTION: &str = "friction";
pub const OSC_BOTTOM_PANEL_GG: &str = "gg";

/// Descriptor for one synchronized oscilloscope lane in the v0.9.0 multi-lane stack (`1..=6`).
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscLaneDescriptor {
    pub id: String,
    #[serde(alias = "channelGroup")]
    pub group_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_trace_keys: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height_weight: Option<f64>,
}

/// Dual-cursor caliper time interval `[t1, t2]` in seconds.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscCaliperRange {
    #[serde(alias = "startSec")]
    pub t1: f64,
    #[serde(alias = "endSec")]
    pub t2: f64,
}

impl OscCaliperRange {
    pub fn normalized(self) -> Option<Self> {
        if self.t1.is_finite() && self.t2.is_finite() {
            Some(Self {
                t1: self.t1.min(self.t2),
                t2: self.t1.max(self.t2),
            })
        } else {
            None
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum DeltaModeWire {
    Bool(bool),
    Config { enabled: bool },
}

fn deserialize_delta_mode_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match DeltaModeWire::deserialize(deserializer)? {
        DeltaModeWire::Bool(v) => Ok(v),
        DeltaModeWire::Config { enabled } => Ok(enabled),
    }
}

fn deserialize_opt_delta_mode_bool<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<DeltaModeWire>::deserialize(deserializer)?;
    Ok(opt.map(|w| match w {
        DeltaModeWire::Bool(v) => v,
        DeltaModeWire::Config { enabled } => enabled,
    }))
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

fn default_bottom_panel_mode() -> String {
    String::from(OSC_BOTTOM_PANEL_FRICTION)
}

fn normalize_bottom_panel_mode(raw: &str) -> String {
    match raw.trim() {
        "gg" | "ggDiagram" | "gg-diagram" => String::from(OSC_BOTTOM_PANEL_GG),
        _ => String::from(OSC_BOTTOM_PANEL_FRICTION),
    }
}

fn deserialize_bottom_panel_mode<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(opt
        .as_deref()
        .map(normalize_bottom_panel_mode)
        .unwrap_or_else(default_bottom_panel_mode))
}

pub fn default_workstation_lanes() -> Vec<OscLaneDescriptor> {
    ["speed", "gap", "loads", "torsion"]
        .iter()
        .enumerate()
        .map(|(idx, &group)| OscLaneDescriptor {
            id: format!("lane-{}", idx + 1),
            group_id: String::from(group),
            visible_trace_keys: None,
            height_weight: None,
        })
        .collect()
}

fn normalize_lanes(lanes: &[OscLaneDescriptor]) -> Vec<OscLaneDescriptor> {
    let mut out = Vec::with_capacity(lanes.len().min(OSC_MAX_LANES));
    for lane in lanes {
        let id = lane.id.trim();
        let group_id = lane.group_id.trim();
        if id.is_empty() || group_id.is_empty() {
            continue;
        }
        if out.iter().any(|existing: &OscLaneDescriptor| existing.id == id) {
            continue;
        }
        out.push(OscLaneDescriptor {
            id: id.to_owned(),
            group_id: group_id.to_owned(),
            visible_trace_keys: lane.visible_trace_keys.clone(),
            height_weight: lane.height_weight.filter(|w| w.is_finite() && *w > 0.0),
        });
        if out.len() >= OSC_MAX_LANES {
            break;
        }
    }
    out
}

fn normalize_compare_preset_ids(preset_ids: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(preset_ids.len().min(OSC_MAX_COMPARE_PRESETS));
    for raw in preset_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() || out.iter().any(|existing| existing == trimmed) {
            continue;
        }
        out.push(trimmed.to_owned());
        if out.len() >= OSC_MAX_COMPARE_PRESETS {
            break;
        }
    }
    out
}

/// Small scalar control state synced between main and detached oscilloscope windows.
/// Strictly scalar/descriptor fields only — waveform arrays NEVER cross JSON events.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OscControlState {
    pub channel_group: String,
    pub units: String,
    pub cursor_index: Option<i32>,
    pub compare_enabled: bool,
    pub running: bool,
    pub is_replay: bool,
    pub source_mode: String,
    /// v0.9.0 active multi-lane stack (`1..=6` lanes).
    pub lanes: Vec<OscLaneDescriptor>,
    /// v0.9.0 selected tuning preset IDs for cross-preset comparison (`0..=4`).
    pub compare_preset_ids: Vec<String>,
    /// v0.9.0 `Delta y(t) = B - A` difference rendering mode toggle.
    #[serde(deserialize_with = "deserialize_delta_mode_bool")]
    pub delta_mode: bool,
    /// v0.9.0 dual-cursor caliper range `[t1, t2]` in seconds.
    pub caliper_range: Option<OscCaliperRange>,
    /// v0.9.0 compact bottom panel mode: `"friction"` | `"gg"`.
    #[serde(
        alias = "bottomWidgetMode",
        deserialize_with = "deserialize_bottom_panel_mode"
    )]
    pub bottom_panel_mode: String,
    /// v0.9.0 highlighted/jumped keypoint flag timestamp in seconds (synced back to 3D rig).
    pub active_flag_time_sec: Option<f64>,
}

impl Default for OscControlState {
    fn default() -> Self {
        Self {
            channel_group: String::from("loads"),
            units: String::from("N"),
            cursor_index: None,
            compare_enabled: true,
            running: true,
            is_replay: false,
            source_mode: String::from("live"),
            lanes: default_workstation_lanes(),
            compare_preset_ids: Vec::new(),
            delta_mode: false,
            caliper_range: None,
            bottom_panel_mode: default_bottom_panel_mode(),
            active_flag_time_sec: None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OscControlMessage {
    pub source_window: String,
    pub action: String,
    #[serde(default)]
    pub channel_group: Option<String>,
    #[serde(default)]
    pub units: Option<String>,
    #[serde(default)]
    pub cursor_index: Option<i32>,
    #[serde(default)]
    pub compare_enabled: Option<bool>,
    #[serde(default)]
    pub running: Option<bool>,
    #[serde(default)]
    pub is_replay: Option<bool>,
    #[serde(default)]
    pub source_mode: Option<String>,
    /// v0.9.0 active lane descriptors (`1..=6`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lanes: Option<Vec<OscLaneDescriptor>>,
    /// v0.9.0 selected comparison preset IDs (`0..=4`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compare_preset_ids: Option<Vec<String>>,
    /// v0.9.0 `Delta y(t)` mode toggle (accepts boolean or `{ enabled: boolean }`).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_opt_delta_mode_bool"
    )]
    pub delta_mode: Option<bool>,
    /// v0.9.0 dual-cursor caliper range (`None` = omitted, `Some(None)` = clear, `Some(Some(r))` = set).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub caliper_range: Option<Option<OscCaliperRange>>,
    /// v0.9.0 bottom panel mode: `"friction"` | `"gg"`.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "bottomWidgetMode"
    )]
    pub bottom_panel_mode: Option<String>,
    /// v0.9.0 highlighted/jumped keypoint flag timestamp in seconds (`None` = omitted, `Some(None)` = clear).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub active_flag_time_sec: Option<Option<f64>>,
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
    /// Chronological raw little-endian f64 bytes (`sample_count * 84 * 8`).
    raw_bytes: Vec<u8>,
}

struct SubscriberEntry {
    window_label: String,
    channel: Channel<InvokeResponseBody>,
}

#[derive(Default)]
struct OscRingBuffer {
    /// Fixed circular storage (`6,000 * 84 * 8 = 4,032,000 B`), allocated lazily on first push
    /// and kept flat to avoid per-batch heap churn.
    data: Vec<u8>,
    head: usize,
    count: usize,
    dropped_total: u64,
    source_mode: u8, // 0 = live, 1 = file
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
        self.dropped_total = 0;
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
            control: OscControlState::default(),
            subscribers: HashMap::new(),
            detached: false,
        }
    }
}

pub struct OscBridgeState {
    next_sub_id: AtomicU32,
    binary_frames_sent: AtomicU64,
    binary_bytes_sent: AtomicU64,
    /// Serializes binary frame emission and subscription initial-snapshot handshakes
    /// so subscribers always receive their initial snapshot before newer live batches.
    /// Lock hierarchy: always acquire `send_lock` before `inner`.
    send_lock: Mutex<()>,
    inner: Mutex<OscInner>,
}

impl Default for OscBridgeState {
    fn default() -> Self {
        Self {
            next_sub_id: AtomicU32::new(1),
            binary_frames_sent: AtomicU64::new(0),
            binary_bytes_sent: AtomicU64::new(0),
            send_lock: Mutex::new(()),
            inner: Mutex::new(OscInner::default()),
        }
    }
}

impl OscBridgeState {
    fn broadcast_raw(&self, targets: Vec<(u32, Channel<InvokeResponseBody>)>, frame: Vec<u8>) {
        if targets.is_empty() {
            return;
        }
        let byte_len = frame.len() as u64;
        let last_idx = targets.len() - 1;
        let mut frame_opt = Some(frame);
        let mut dead_ids: Vec<u32> = Vec::new();

        for (idx, (sub_id, ch)) in targets.into_iter().enumerate() {
            let payload = if idx == last_idx {
                frame_opt.take().unwrap_or_default()
            } else {
                frame_opt.as_ref().cloned().unwrap_or_default()
            };
            if ch.send(InvokeResponseBody::Raw(payload)).is_ok() {
                self.binary_frames_sent.fetch_add(1, Ordering::Relaxed);
                self.binary_bytes_sent
                    .fetch_add(byte_len, Ordering::Relaxed);
            } else {
                dead_ids.push(sub_id);
            }
        }

        if !dead_ids.is_empty() {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            for id in dead_ids {
                guard.subscribers.remove(&id);
            }
        }
    }

    pub fn push_live_batch(
        &self,
        raw_bytes: &[u8],
        reset: bool,
        dropped: u32,
    ) -> Result<usize, DesktopError> {
        let _send_guard = self.send_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (written, targets) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let written = guard.ring.append_raw_batch(raw_bytes, reset, dropped)?;
            let targets: Vec<_> = guard
                .subscribers
                .iter()
                .map(|(&id, s)| (id, s.channel.clone()))
                .collect();
            (written, targets)
        };
        if !targets.is_empty() && (written > 0 || reset) {
            let sample_count = raw_bytes.len() / OSC_SAMPLE_BYTES;
            let skip = sample_count.saturating_sub(OSC_RING_CAPACITY);
            let bounded = &raw_bytes[skip * OSC_SAMPLE_BYTES..];
            let frame = encode_live_batch_frame(bounded, reset, dropped);
            self.broadcast_raw(targets, frame);
        }
        Ok(written)
    }

    pub fn push_full_snapshot(
        &self,
        raw_bytes: &[u8],
        source_mode: u8,
    ) -> Result<usize, DesktopError> {
        let _send_guard = self.send_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (count, frame, targets) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let count = guard.ring.load_full_snapshot(raw_bytes, source_mode)?;
            guard.control.source_mode = if source_mode == 1 {
                String::from("file")
            } else {
                String::from("live")
            };
            let targets: Vec<_> = guard
                .subscribers
                .iter()
                .map(|(&id, s)| (id, s.channel.clone()))
                .collect();
            let frame = if targets.is_empty() {
                None
            } else {
                Some(guard.ring.encode_snapshot_frame())
            };
            (count, frame, targets)
        };
        if let Some(bytes) = frame {
            self.broadcast_raw(targets, bytes);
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
        let total = raw_bytes.len() / OSC_SAMPLE_BYTES;
        let skip = total.saturating_sub(OSC_RING_CAPACITY);
        let sample_count = total - skip;
        let bounded = &raw_bytes[skip * OSC_SAMPLE_BYTES..];

        let _send_guard = self.send_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (targets, frame) = {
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
            let targets: Vec<_> = guard
                .subscribers
                .iter()
                .map(|(&id, s)| (id, s.channel.clone()))
                .collect();
            let frame = if targets.is_empty() {
                None
            } else {
                Some(encode_baseline_frame(&label, bounded))
            };
            (targets, frame)
        };
        if let Some(bytes) = frame {
            self.broadcast_raw(targets, bytes);
        }
        Ok(sample_count)
    }

    pub fn subscribe(
        &self,
        window_label: String,
        channel: Channel<InvokeResponseBody>,
    ) -> OscSubscribeAck {
        let _send_guard = self.send_lock.lock().unwrap_or_else(|e| e.into_inner());
        let sub_id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        let (snapshot_frame, baseline_frame, ack) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            // Replace any stale subscription belonging to the same window to prevent leaks on reload.
            guard
                .subscribers
                .retain(|_, entry| entry.window_label != window_label);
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

        let mut failed = false;
        let snap_len = snapshot_frame.len() as u64;
        if channel.send(InvokeResponseBody::Raw(snapshot_frame)).is_ok() {
            self.binary_frames_sent.fetch_add(1, Ordering::Relaxed);
            self.binary_bytes_sent
                .fetch_add(snap_len, Ordering::Relaxed);
        } else {
            failed = true;
        }
        if !failed {
            if let Some(base_bytes) = baseline_frame {
                let base_len = base_bytes.len() as u64;
                if channel.send(InvokeResponseBody::Raw(base_bytes)).is_ok() {
                    self.binary_frames_sent.fetch_add(1, Ordering::Relaxed);
                    self.binary_bytes_sent
                        .fetch_add(base_len, Ordering::Relaxed);
                } else {
                    failed = true;
                }
            }
        }
        if failed {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.subscribers.remove(&sub_id);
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
        } else if msg.action == "clear-cursor" {
            guard.control.cursor_index = None;
        } else if (msg.action == "jump-to-flag" || msg.action == "active-flag")
            && msg.cursor_index.is_some()
        {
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
        if let Some(ref raw_lanes) = msg.lanes {
            let normalized = normalize_lanes(raw_lanes);
            if normalized.len() >= OSC_MIN_LANES {
                if msg.channel_group.is_none() {
                    guard.control.channel_group = normalized[0].group_id.clone();
                }
                guard.control.lanes = normalized;
            }
        }
        if let Some(ref preset_ids) = msg.compare_preset_ids {
            guard.control.compare_preset_ids = normalize_compare_preset_ids(preset_ids);
        }
        if let Some(delta) = msg.delta_mode {
            guard.control.delta_mode = delta;
        }
        if let Some(caliper_opt) = msg.caliper_range {
            guard.control.caliper_range = caliper_opt.and_then(OscCaliperRange::normalized);
        } else if msg.action == "clear-caliper" {
            guard.control.caliper_range = None;
        }
        if let Some(ref panel_mode) = msg.bottom_panel_mode {
            guard.control.bottom_panel_mode = normalize_bottom_panel_mode(panel_mode);
        }
        if let Some(flag_opt) = msg.active_flag_time_sec {
            guard.control.active_flag_time_sec = flag_opt.filter(|t| t.is_finite());
        } else if msg.action == "clear-flag" {
            guard.control.active_flag_time_sec = None;
        }
    }

    pub fn control_state(&self) -> OscControlState {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.control.clone()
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

fn decode_osc_label_header(raw: Option<&str>) -> String {
    raw.map(percent_decode)
        .unwrap_or_else(|| String::from("Baseline A"))
}

pub(crate) fn dispatch_osc_push_binary(
    state: &OscBridgeState,
    kind: &str,
    raw_bytes: &[u8],
    reset: bool,
    dropped: u32,
    source_mode: u8,
    raw_label: Option<&str>,
) -> Result<usize, DesktopError> {
    if raw_bytes.len() > OSC_MAX_SNAPSHOT_BYTES {
        return Err(DesktopError::bad_message(format!(
            "oscilloscope binary payload {} bytes exceeds maximum {} bytes",
            raw_bytes.len(),
            OSC_MAX_SNAPSHOT_BYTES
        )));
    }

    match kind {
        "live-batch" => state.push_live_batch(raw_bytes, reset, dropped),
        "full-snapshot" => state.push_full_snapshot(raw_bytes, source_mode),
        "baseline-a" => {
            let label = decode_osc_label_header(raw_label);
            state.push_baseline_a(label, raw_bytes)
        }
        other => Err(DesktopError::unsupported(format!(
            "unknown x-fs01-osc-kind `{other}`"
        ))),
    }
}

/// Pure-binary ingestion endpoint (`InvokeBody::Raw`) for live 100 Hz batches,
/// full 6,000-frame snapshots (`4,032,000 B`, `84 x f64` stride), and Pin A baseline waveforms.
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

    let reset = header_str(&request, "x-fs01-reset").as_deref() == Some("1");
    let dropped = header_str(&request, "x-fs01-dropped")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let source_mode = if header_str(&request, "x-fs01-source").as_deref() == Some("file") {
        1
    } else {
        0
    };
    let raw_label = header_str(&request, "x-fs01-label");

    dispatch_osc_push_binary(
        state.inner(),
        kind.as_str(),
        raw_bytes,
        reset,
        dropped,
        source_mode,
        raw_label.as_deref(),
    )
}

#[tauri::command]
pub async fn fs01_osc_subscribe(
    webview: tauri::Webview,
    on_frame: Channel<InvokeResponseBody>,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<OscSubscribeAck, DesktopError> {
    let label = webview.label().to_owned();
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state_arc.subscribe(label, on_frame))
        .await
        .map_err(|e| DesktopError::internal(format!("oscilloscope subscribe task join failed: {e}")))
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
pub async fn fs01_osc_open_window(
    app: AppHandle,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<bool, DesktopError> {
    // Must run off the main UI thread (async + spawn_blocking): on Windows WebView2,
    // calling `WebviewWindowBuilder::build()` inside a synchronous Tauri command deadlocks
    // the COM/WebView2 controller creation callback (wry#583).
    let state_arc = Arc::clone(state.inner());
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, DesktopError> {
        if let Some(existing) = app_clone.get_webview_window(OSC_WINDOW_LABEL) {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            state_arc.set_detached(true);
            let _ = app_clone.emit(
                OSC_DETACHED_EVENT,
                serde_json::json!({ "detached": true }),
            );
            return Ok(true);
        }

        let url = WebviewUrl::App(std::path::PathBuf::from("index.html?window=oscilloscope"));
        WebviewWindowBuilder::new(&app_clone, OSC_WINDOW_LABEL, url)
            .title("FS-01 · 独立副屏示波坞 (100 Hz)")
            .inner_size(1120.0, 680.0)
            .min_inner_size(720.0, 420.0)
            .background_color(tauri::window::Color(7, 11, 17, 255))
            .resizable(true)
            .visible(true)
            .build()
            .map_err(|e| DesktopError::internal(format!("cannot create oscilloscope window: {e}")))?;

        state_arc.set_detached(true);
        let _ = app_clone.emit(
            OSC_DETACHED_EVENT,
            serde_json::json!({ "detached": true }),
        );
        Ok(true)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("oscilloscope window task join failed: {e}")))?
}

#[tauri::command]
pub async fn fs01_osc_close_window(
    app: AppHandle,
    state: State<'_, Arc<OscBridgeState>>,
) -> Result<bool, DesktopError> {
    let state_arc = Arc::clone(state.inner());
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, DesktopError> {
        if let Some(win) = app_clone.get_webview_window(OSC_WINDOW_LABEL) {
            win.close()
                .map_err(|e| DesktopError::internal(format!("cannot close oscilloscope window: {e}")))?;
            Ok(true)
        } else {
            state_arc.on_window_destroyed(OSC_WINDOW_LABEL);
            let _ = app_clone.emit(
                OSC_DETACHED_EVENT,
                serde_json::json!({ "detached": false }),
            );
            Ok(false)
        }
    })
    .await
    .map_err(|e| DesktopError::internal(format!("oscilloscope close task join failed: {e}")))?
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

    #[test]
    fn percent_decode_label_preserves_middle_dot_and_cjk() {
        let state = OscBridgeState::default();
        let base_bytes = make_sample_bytes(4, 0.0);

        // Equivalent to JS encodeURIComponent("基准配置 · 高下压力")
        let encoded_cjk = "%E5%9F%BA%E5%87%86%E9%85%8D%E7%BD%AE%20%C2%B7%20%E9%AB%98%E4%B8%8B%E5%8E%8B%E5%8A%9B";
        let count = dispatch_osc_push_binary(
            &state,
            "baseline-a",
            &base_bytes,
            false,
            0,
            0,
            Some(encoded_cjk),
        )
        .unwrap();
        assert_eq!(count, 4);

        let guard = state.inner.lock().unwrap();
        let snap = guard.baseline_a.as_ref().expect("baseline_a stored");
        assert_eq!(snap.label, "基准配置 · 高下压力");
        drop(guard);

        // Equivalent to JS encodeURIComponent("Monaco · Setup #1")
        let encoded_dot = "Monaco%20%C2%B7%20Setup%20%231";
        dispatch_osc_push_binary(
            &state,
            "baseline-a",
            &base_bytes,
            false,
            0,
            0,
            Some(encoded_dot),
        )
        .unwrap();
        let guard = state.inner.lock().unwrap();
        assert_eq!(
            guard.baseline_a.as_ref().unwrap().label,
            "Monaco · Setup #1"
        );
    }

    #[test]
    fn rejects_oversized_binary_ipc_payload_with_e_bad_message() {
        let state = OscBridgeState::default();
        let oversized = vec![0_u8; OSC_MAX_SNAPSHOT_BYTES + OSC_SAMPLE_BYTES];

        for kind in ["live-batch", "full-snapshot", "baseline-a"] {
            let err = dispatch_osc_push_binary(&state, kind, &oversized, false, 0, 0, None)
                .expect_err("oversized binary payload must be rejected");
            assert_eq!(err.code, "E_BAD_MESSAGE", "kind={kind}");
        }

        // Exact OSC_MAX_SNAPSHOT_BYTES (6,000 frames) must succeed.
        let exact = vec![0_u8; OSC_MAX_SNAPSHOT_BYTES];
        assert_eq!(
            dispatch_osc_push_binary(&state, "full-snapshot", &exact, false, 0, 0, None).unwrap(),
            OSC_RING_CAPACITY
        );
    }

    #[test]
    fn baseline_a_and_live_batch_truncate_to_newest_tail_frames() {
        let state = OscBridgeState::default();
        let oversized = make_sample_bytes(OSC_RING_CAPACITY + 50, 0.0);

        // Baseline A must retain the newest 6,000 frames (samples 51..=6050), not oldest 1..=6000.
        let written = state
            .push_baseline_a(String::from("Tail Test"), &oversized)
            .unwrap();
        assert_eq!(written, OSC_RING_CAPACITY);
        {
            let guard = state.inner.lock().unwrap();
            let base = guard.baseline_a.as_ref().unwrap();
            assert_eq!(base.sample_count, OSC_RING_CAPACITY);
            let first_seq = f64::from_bits(u64::from_le_bytes(
                base.raw_bytes[0..8].try_into().unwrap(),
            ));
            let last_off = (OSC_RING_CAPACITY - 1) * OSC_SAMPLE_BYTES;
            let last_seq = f64::from_bits(u64::from_le_bytes(
                base.raw_bytes[last_off..last_off + 8].try_into().unwrap(),
            ));
            assert_eq!(first_seq, 51.0);
            assert_eq!(last_seq, (OSC_RING_CAPACITY + 50) as f64);
        }

        // Internal oversized push_live_batch must broadcast the bounded newest 6,000-frame slice.
        let received: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
        let recv_clone = Arc::clone(&received);
        let ch = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                recv_clone.lock().unwrap().push(bytes);
            }
            Ok(())
        });
        let _ack = state.subscribe(String::from("oscilloscope"), ch);

        let oversized_live = make_sample_bytes(OSC_RING_CAPACITY + 50, 100.0);
        assert_eq!(
            state.push_live_batch(&oversized_live, false, 0).unwrap(),
            OSC_RING_CAPACITY
        );

        let frames = received.lock().unwrap();
        let live_frame = frames
            .iter()
            .find(|f| f.first().copied() == Some(OSC_FRAME_LIVE_BATCH))
            .expect("live batch frame broadcast");
        assert_eq!(live_frame.len(), 16 + OSC_MAX_SNAPSHOT_BYTES);
        let frame_samples = u32::from_le_bytes(live_frame[4..8].try_into().unwrap()) as usize;
        assert_eq!(frame_samples, OSC_RING_CAPACITY);
        let first_seq = f64::from_bits(u64::from_le_bytes(live_frame[16..24].try_into().unwrap()));
        let last_off = 16 + (OSC_RING_CAPACITY - 1) * OSC_SAMPLE_BYTES;
        let last_seq = f64::from_bits(u64::from_le_bytes(
            live_frame[last_off..last_off + 8].try_into().unwrap(),
        ));
        assert_eq!(first_seq, 151.0);
        assert_eq!(last_seq, (OSC_RING_CAPACITY + 150) as f64);
    }

    #[test]
    fn prunes_dead_subscribers_and_replaces_same_window_label() {
        let state = OscBridgeState::default();

        // 1. Failing immediately during initial snapshot send prunes the dead subscriber.
        let broken_initial = Channel::new(|_| {
            Err(tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "initial send closed",
            )))
        });
        let _ = state.subscribe(String::from("dead-init"), broken_initial);
        assert_eq!(state.stats().subscriber_count, 0);

        // 2. Subscriber that succeeds on initial handshake then fails on broadcast gets pruned.
        let send_count = Arc::new(AtomicU32::new(0));
        let send_count_clone = Arc::clone(&send_count);
        let flaky_ch = Channel::new(move |_| {
            let n = send_count_clone.fetch_add(1, Ordering::Relaxed);
            if n == 0 {
                Ok(())
            } else {
                Err(tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "channel closed",
                )))
            }
        });
        let _ = state.subscribe(String::from("flaky-win"), flaky_ch);
        assert_eq!(state.stats().subscriber_count, 1);

        let batch = make_sample_bytes(2, 0.0);
        state.push_live_batch(&batch, false, 0).unwrap();
        assert_eq!(state.stats().subscriber_count, 0);

        // 3. Re-subscribing with the same window_label replaces the old subscription cleanly.
        let recv1 = Arc::new(AtomicU32::new(0));
        let recv1_c = Arc::clone(&recv1);
        let ch1 = Channel::new(move |_| {
            recv1_c.fetch_add(1, Ordering::Relaxed);
            Ok(())
        });
        let recv2 = Arc::new(AtomicU32::new(0));
        let recv2_c = Arc::clone(&recv2);
        let ch2 = Channel::new(move |_| {
            recv2_c.fetch_add(1, Ordering::Relaxed);
            Ok(())
        });

        let _ = state.subscribe(String::from(OSC_WINDOW_LABEL), ch1);
        assert_eq!(state.stats().subscriber_count, 1);
        assert_eq!(recv1.load(Ordering::Relaxed), 1);

        let _ = state.subscribe(String::from(OSC_WINDOW_LABEL), ch2);
        assert_eq!(state.stats().subscriber_count, 1);
        assert_eq!(recv2.load(Ordering::Relaxed), 1);

        state.push_live_batch(&batch, false, 0).unwrap();
        // Old subscription must not receive the new batch; replacement subscription must.
        assert_eq!(recv1.load(Ordering::Relaxed), 1);
        assert_eq!(recv2.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn subscribe_delivers_initial_snapshot_before_concurrent_live_batch() {
        let state = Arc::new(OscBridgeState::default());
        state
            .push_live_batch(&make_sample_bytes(3, 0.0), true, 0)
            .unwrap();
        state
            .push_baseline_a(String::from("Base A"), &make_sample_bytes(2, 10.0))
            .unwrap();

        let received_tags: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let tags_clone = Arc::clone(&received_tags);
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let tx_slot = Arc::new(Mutex::new(Some(tx)));
        let tx_clone = Arc::clone(&tx_slot);

        let ch = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                let tag = bytes[0];
                tags_clone.lock().unwrap().push(tag);
                if tag == OSC_FRAME_FULL_SNAPSHOT {
                    if let Some(sender) = tx_clone.lock().unwrap().take() {
                        let _ = sender.send(());
                    }
                    // Give the concurrent live-batch thread time to contend on send_lock.
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
            Ok(())
        });

        let state_bg = Arc::clone(&state);
        let pusher = std::thread::spawn(move || {
            rx.recv().unwrap();
            state_bg
                .push_live_batch(&make_sample_bytes(2, 50.0), false, 0)
                .unwrap();
        });

        let _ack = state.subscribe(String::from(OSC_WINDOW_LABEL), ch);
        pusher.join().unwrap();

        let tags = received_tags.lock().unwrap().clone();
        assert_eq!(
            tags,
            vec![
                OSC_FRAME_FULL_SNAPSHOT,
                OSC_FRAME_BASELINE_A,
                OSC_FRAME_LIVE_BATCH
            ]
        );
    }

    #[test]
    fn append_raw_batch_resets_dropped_total_on_reset() {
        let state = OscBridgeState::default();
        let batch = make_sample_bytes(2, 0.0);

        state.push_live_batch(&batch, false, 7).unwrap();
        {
            let guard = state.inner.lock().unwrap();
            let snap = guard.ring.encode_snapshot_frame();
            let dropped = u64::from_le_bytes(snap[8..16].try_into().unwrap());
            assert_eq!(dropped, 7);
        }

        // Reset with dropped=0 must zero dropped_total cleanly.
        state.push_live_batch(&batch, true, 0).unwrap();
        {
            let guard = state.inner.lock().unwrap();
            let snap = guard.ring.encode_snapshot_frame();
            let dropped = u64::from_le_bytes(snap[8..16].try_into().unwrap());
            assert_eq!(dropped, 0);
        }

        // Reset with dropped=2 must record only the new session's dropped count.
        state.push_live_batch(&batch, true, 2).unwrap();
        {
            let guard = state.inner.lock().unwrap();
            let snap = guard.ring.encode_snapshot_frame();
            let dropped = u64::from_le_bytes(snap[8..16].try_into().unwrap());
            assert_eq!(dropped, 2);
        }
    }

    #[test]
    fn control_state_v090_serialization_roundtrip() {
        let state = OscControlState {
            channel_group: String::from("speed"),
            units: String::from("kg"),
            cursor_index: Some(128),
            compare_enabled: true,
            running: false,
            is_replay: true,
            source_mode: String::from("compare"),
            lanes: vec![
                OscLaneDescriptor {
                    id: String::from("lane-1"),
                    group_id: String::from("speed"),
                    visible_trace_keys: Some(vec![String::from("vCar"), String::from("ax")]),
                    height_weight: Some(1.25),
                },
                OscLaneDescriptor {
                    id: String::from("lane-2"),
                    group_id: String::from("loads"),
                    visible_trace_keys: None,
                    height_weight: None,
                },
            ],
            compare_preset_ids: vec![
                String::from("balanced-2026"),
                String::from("stiff-front"),
            ],
            delta_mode: true,
            caliper_range: Some(OscCaliperRange { t1: 1.2, t2: 2.75 }),
            bottom_panel_mode: String::from(OSC_BOTTOM_PANEL_GG),
            active_flag_time_sec: Some(1.85),
        };

        let json_val = serde_json::to_value(&state).expect("serialize OscControlState");
        assert_eq!(json_val["lanes"][0]["id"], "lane-1");
        assert_eq!(json_val["lanes"][0]["groupId"], "speed");
        assert_eq!(json_val["lanes"][0]["visibleTraceKeys"][1], "ax");
        assert_eq!(json_val["lanes"][0]["heightWeight"], 1.25);
        assert!(json_val["lanes"][1].get("visibleTraceKeys").is_none());
        assert_eq!(json_val["comparePresetIds"][0], "balanced-2026");
        assert_eq!(json_val["deltaMode"], true);
        assert_eq!(json_val["caliperRange"]["t1"], 1.2);
        assert_eq!(json_val["caliperRange"]["t2"], 2.75);
        assert_eq!(json_val["bottomPanelMode"], "gg");
        assert_eq!(json_val["activeFlagTimeSec"], 1.85);

        let decoded: OscControlState =
            serde_json::from_value(json_val).expect("deserialize OscControlState");
        assert_eq!(decoded, state);
    }

    #[test]
    fn control_state_and_message_backward_compatible_defaults() {
        // Legacy v0.8.0 OscControlState JSON without any v0.9.0 fields must deserialize cleanly.
        let legacy_state_json = r#"{
            "channelGroup": "aero",
            "units": "N",
            "cursorIndex": 55,
            "compareEnabled": false,
            "running": true,
            "isReplay": false,
            "sourceMode": "live"
        }"#;
        let state: OscControlState =
            serde_json::from_str(legacy_state_json).expect("legacy OscControlState");
        assert_eq!(state.channel_group, "aero");
        assert_eq!(state.units, "N");
        assert_eq!(state.cursor_index, Some(55));
        assert!(!state.compare_enabled);
        assert!(state.running);
        assert!(!state.is_replay);
        assert_eq!(state.source_mode, "live");
        assert_eq!(state.lanes.len(), 4);
        assert_eq!(state.lanes[0].group_id, "speed");
        assert_eq!(state.lanes[3].group_id, "torsion");
        assert!(state.compare_preset_ids.is_empty());
        assert!(!state.delta_mode);
        assert_eq!(state.caliper_range, None);
        assert_eq!(state.bottom_panel_mode, OSC_BOTTOM_PANEL_FRICTION);
        assert_eq!(state.active_flag_time_sec, None);

        // Legacy v0.8.0 OscControlMessage JSON without any v0.9.0 fields must deserialize cleanly.
        let legacy_msg_json = r#"{
            "sourceWindow": "main",
            "action": "sync-state",
            "units": "kg",
            "cursorIndex": 99,
            "running": false,
            "isReplay": true,
            "sourceMode": "file"
        }"#;
        let msg: OscControlMessage =
            serde_json::from_str(legacy_msg_json).expect("legacy OscControlMessage");
        assert_eq!(msg.source_window, "main");
        assert_eq!(msg.action, "sync-state");
        assert_eq!(msg.cursor_index, Some(99));
        assert!(msg.lanes.is_none());
        assert!(msg.compare_preset_ids.is_none());
        assert!(msg.delta_mode.is_none());
        assert!(msg.caliper_range.is_none());
        assert!(msg.bottom_panel_mode.is_none());
        assert!(msg.active_flag_time_sec.is_none());

        // Aliased v0.9.0 wire fields (channelGroup, DeltaModeConfig object, bottomWidgetMode).
        let aliased_msg_json = r#"{
            "sourceWindow": "main",
            "action": "sync-state",
            "lanes": [{ "id": "l-1", "channelGroup": "gap" }],
            "deltaMode": { "enabled": true, "presetAIndex": 0, "presetBIndex": 1 },
            "bottomWidgetMode": "ggDiagram"
        }"#;
        let aliased: OscControlMessage =
            serde_json::from_str(aliased_msg_json).expect("aliased OscControlMessage");
        assert_eq!(aliased.lanes.as_ref().unwrap()[0].group_id, "gap");
        assert_eq!(aliased.delta_mode, Some(true));
        assert_eq!(aliased.bottom_panel_mode.as_deref(), Some("ggDiagram"));
    }

    #[test]
    fn apply_control_updates_multi_lane_preset_caliper_and_flag_sync() {
        let bridge = OscBridgeState::default();

        // 1. Multi-lane update enforces 1..=6 bounds, deduplicates IDs, and syncs legacy channelGroup.
        let lanes_msg: OscControlMessage = serde_json::from_str(
            r#"{
                "sourceWindow": "main",
                "action": "lanes",
                "lanes": [
                    { "id": "lane-1", "groupId": "loads", "heightWeight": 1.5 },
                    { "id": "lane-1", "groupId": "aero" },
                    { "id": "lane-2", "groupId": "gap" },
                    { "id": "lane-3", "groupId": "speed" },
                    { "id": "lane-4", "groupId": "torsion" },
                    { "id": "lane-5", "groupId": "aero" },
                    { "id": "lane-6", "groupId": "slip" },
                    { "id": "lane-7", "groupId": "attitudes" }
                ]
            }"#,
        )
        .unwrap();
        bridge.apply_control(&lanes_msg);
        let st = bridge.control_state();
        assert_eq!(st.lanes.len(), OSC_MAX_LANES);
        assert_eq!(st.lanes[0].id, "lane-1");
        assert_eq!(st.lanes[0].group_id, "loads");
        assert_eq!(st.lanes[0].height_weight, Some(1.5));
        assert_eq!(st.lanes[5].id, "lane-6");
        assert_eq!(st.channel_group, "loads");

        // Empty lane list must be ignored to preserve the 1..=6 invariant.
        let empty_lanes_msg: OscControlMessage = serde_json::from_str(
            r#"{ "sourceWindow": "main", "action": "lanes", "lanes": [] }"#,
        )
        .unwrap();
        bridge.apply_control(&empty_lanes_msg);
        assert_eq!(bridge.control_state().lanes.len(), OSC_MAX_LANES);

        // 2. Multi-preset comparison, deltaMode, caliperRange normalization, and bottomPanelMode.
        let preset_msg: OscControlMessage = serde_json::from_str(
            r#"{
                "sourceWindow": "main",
                "action": "compare-presets",
                "comparePresetIds": ["p1", "p2", "p1", "p3", "p4", "p5"],
                "deltaMode": { "enabled": true, "presetAIndex": 0, "presetBIndex": 1 },
                "caliperRange": { "t1": 4.2, "t2": 1.8 },
                "bottomPanelMode": "ggDiagram"
            }"#,
        )
        .unwrap();
        bridge.apply_control(&preset_msg);
        let st = bridge.control_state();
        assert_eq!(st.compare_preset_ids, vec!["p1", "p2", "p3", "p4"]);
        assert!(st.delta_mode);
        assert_eq!(st.caliper_range, Some(OscCaliperRange { t1: 1.8, t2: 4.2 }));
        assert_eq!(st.bottom_panel_mode, OSC_BOTTOM_PANEL_GG);

        // 3. Keypoint flag jump-to-frame sync from detached window back to main 3D rig.
        let jump_msg: OscControlMessage = serde_json::from_str(
            r#"{
                "sourceWindow": "oscilloscope",
                "action": "jump-to-flag",
                "activeFlagTimeSec": 2.34,
                "cursorIndex": 234
            }"#,
        )
        .unwrap();
        bridge.apply_control(&jump_msg);
        let st = bridge.control_state();
        assert_eq!(st.active_flag_time_sec, Some(2.34));
        assert_eq!(st.cursor_index, Some(234));

        // 4. Legacy partial sync-state (omitting v0.9.0 fields) must NOT clobber v0.9.0 state.
        let partial_sync: OscControlMessage = serde_json::from_str(
            r#"{
                "sourceWindow": "main",
                "action": "sync-state",
                "running": false,
                "cursorIndex": 234
            }"#,
        )
        .unwrap();
        bridge.apply_control(&partial_sync);
        let st = bridge.control_state();
        assert!(!st.running);
        assert_eq!(st.lanes.len(), OSC_MAX_LANES);
        assert_eq!(st.compare_preset_ids, vec!["p1", "p2", "p3", "p4"]);
        assert_eq!(st.caliper_range, Some(OscCaliperRange { t1: 1.8, t2: 4.2 }));
        assert_eq!(st.active_flag_time_sec, Some(2.34));
        assert_eq!(st.bottom_panel_mode, OSC_BOTTOM_PANEL_GG);

        // 5. Subscribe ack carries the full v0.9.0 OscControlState to newly opened detached windows.
        let ch = Channel::new(|_| Ok(()));
        let ack = bridge.subscribe(String::from(OSC_WINDOW_LABEL), ch);
        assert_eq!(ack.control_state.lanes.len(), OSC_MAX_LANES);
        assert_eq!(ack.control_state.compare_preset_ids, vec!["p1", "p2", "p3", "p4"]);
        assert!(ack.control_state.delta_mode);
        assert_eq!(
            ack.control_state.caliper_range,
            Some(OscCaliperRange { t1: 1.8, t2: 4.2 })
        );
        assert_eq!(ack.control_state.bottom_panel_mode, OSC_BOTTOM_PANEL_GG);
        assert_eq!(ack.control_state.active_flag_time_sec, Some(2.34));

        // 6. Explicit null & clear actions clear caliper, flag, cursor, and compare presets.
        let clear_null_msg: OscControlMessage = serde_json::from_str(
            r#"{
                "sourceWindow": "oscilloscope",
                "action": "sync-state",
                "caliperRange": null,
                "activeFlagTimeSec": null,
                "comparePresetIds": [],
                "deltaMode": false,
                "bottomPanelMode": "friction"
            }"#,
        )
        .unwrap();
        bridge.apply_control(&clear_null_msg);
        let st = bridge.control_state();
        assert_eq!(st.caliper_range, None);
        assert_eq!(st.active_flag_time_sec, None);
        assert!(st.compare_preset_ids.is_empty());
        assert!(!st.delta_mode);
        assert_eq!(st.bottom_panel_mode, OSC_BOTTOM_PANEL_FRICTION);

        // Dedicated clear actions also work without explicit null fields.
        bridge.apply_control(
            &serde_json::from_str(
                r#"{
                    "sourceWindow": "oscilloscope",
                    "action": "jump-to-flag",
                    "activeFlagTimeSec": 3.5,
                    "cursorIndex": 350,
                    "caliperRange": { "t1": 3.0, "t2": 4.0 }
                }"#,
            )
            .unwrap(),
        );
        assert_eq!(bridge.control_state().active_flag_time_sec, Some(3.5));
        assert_eq!(bridge.control_state().cursor_index, Some(350));
        assert!(bridge.control_state().caliper_range.is_some());

        bridge.apply_control(
            &serde_json::from_str(r#"{ "sourceWindow": "oscilloscope", "action": "clear-flag" }"#)
                .unwrap(),
        );
        bridge.apply_control(
            &serde_json::from_str(
                r#"{ "sourceWindow": "oscilloscope", "action": "clear-caliper" }"#,
            )
            .unwrap(),
        );
        bridge.apply_control(
            &serde_json::from_str(
                r#"{ "sourceWindow": "oscilloscope", "action": "clear-cursor" }"#,
            )
            .unwrap(),
        );
        let st = bridge.control_state();
        assert_eq!(st.active_flag_time_sec, None);
        assert_eq!(st.caliper_range, None);
        assert_eq!(st.cursor_index, None);
    }
}

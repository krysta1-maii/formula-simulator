use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use fs01_physics::replay::{FS01_REPLAY_MAGIC, FS01_REPLAY_MAX_UNCOMPRESSED_BYTES};
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::error::DesktopError;

const MAX_REPLAY_BYTES: usize = FS01_REPLAY_MAX_UNCOMPRESSED_BYTES;
const MAX_CSV_BYTES: usize = 64 * 1024 * 1024;
const MAX_SETUP_JSON_BYTES: usize = 4 * 1024 * 1024;
const MAX_PNG_BYTES: usize = 32 * 1024 * 1024;
const GZIP_MAGIC: &[u8; 2] = &[0x1f, 0x8b];
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpenKind {
    Replay,
    SetupJson,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SaveFormat {
    Fs01Replay,
    Csv,
    Json,
    Png,
    Parquet,
}

impl std::str::FromStr for SaveFormat {
    type Err = DesktopError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "fs01replay" => Ok(Self::Fs01Replay),
            "csv" => Ok(Self::Csv),
            "json" => Ok(Self::Json),
            "png" => Ok(Self::Png),
            "parquet" => Ok(Self::Parquet),
            other => Err(DesktopError::unsupported(format!(
                "unsupported save format `{other}`; expected fs01replay, csv, json, png, or parquet"
            ))),
        }
    }
}

impl SaveFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Fs01Replay => "fs01replay",
            Self::Csv => "csv",
            Self::Json => "json",
            Self::Png => "png",
            Self::Parquet => "parquet",
        }
    }

    pub fn filter_label(self) -> &'static str {
        match self {
            Self::Fs01Replay => "FS-01 Replay (.fs01replay)",
            Self::Csv => "CSV Telemetry (.csv)",
            Self::Json => "FS-01 Setup Sheet (.json)",
            Self::Png => "PNG Engineering Poster (.png)",
            Self::Parquet => "Apache Parquet Sweep (.parquet)",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSaveResponse {
    pub saved: bool,
    pub path: Option<String>,
    pub byte_length: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTextResponse {
    pub cancelled: bool,
    pub file_name: Option<String>,
    pub text: Option<String>,
}

#[cfg(feature = "desktop-smoke")]
fn direct_io_allowed() -> bool {
    std::env::var("FS01_TEST_ALLOW_DIRECT_IO").as_deref() == Ok("1")
}

#[cfg(feature = "desktop-smoke")]
fn direct_io_sandbox_root() -> Result<PathBuf, DesktopError> {
    let raw = std::env::var("FS01_SMOKE_TEMP_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DesktopError::unsupported(
                "FS01_SMOKE_TEMP_DIR must be set to an existing directory for direct IO",
            )
        })?;
    let root = PathBuf::from(raw);
    let meta = std::fs::metadata(&root).map_err(|_| {
        DesktopError::unsupported(
            "FS01_SMOKE_TEMP_DIR must point to an existing directory for direct IO",
        )
    })?;
    if !meta.is_dir() {
        return Err(DesktopError::unsupported(
            "FS01_SMOKE_TEMP_DIR must point to a directory for direct IO",
        ));
    }
    Ok(root)
}

pub fn validate_direct_io_path_in_root(
    path: &Path,
    sandbox_root: &Path,
) -> Result<PathBuf, DesktopError> {
    if path.as_os_str().is_empty() {
        return Err(DesktopError::unsupported("direct IO path must not be empty"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(DesktopError::unsupported(
            "direct IO path must not contain parent directory traversal",
        ));
    }
    let root_meta = std::fs::metadata(sandbox_root)
        .map_err(|e| DesktopError::io(format!("cannot stat direct IO sandbox root: {e}")))?;
    if !root_meta.is_dir() {
        return Err(DesktopError::unsupported(
            "direct IO sandbox root must be an existing directory",
        ));
    }
    let canon_root = std::fs::canonicalize(sandbox_root)
        .map_err(|e| DesktopError::io(format!("cannot canonicalize direct IO sandbox root: {e}")))?;
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        canon_root.join(path)
    };
    let mut existing = candidate.as_path();
    let mut trailing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match std::fs::symlink_metadata(existing) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let target = std::fs::canonicalize(existing).map_err(|_| {
                        DesktopError::unsupported("direct IO path contains dangling symlink")
                    })?;
                    if !target.starts_with(&canon_root) {
                        return Err(DesktopError::unsupported(
                            "direct IO path escapes allowed sandbox directory",
                        ));
                    }
                }
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = existing.file_name() else {
                    return Err(DesktopError::unsupported(
                        "direct IO path has no valid existing ancestor inside sandbox",
                    ));
                };
                trailing.push(name.to_os_string());
                let Some(parent) = existing.parent() else {
                    return Err(DesktopError::unsupported(
                        "direct IO path escapes allowed sandbox directory",
                    ));
                };
                existing = parent;
            }
            Err(_) => {
                return Err(DesktopError::unsupported(
                    "direct IO path cannot be inspected inside sandbox",
                ));
            }
        }
    }
    let mut resolved = std::fs::canonicalize(existing)
        .map_err(|e| DesktopError::io(format!("cannot canonicalize direct IO path: {e}")))?;
    if !resolved.starts_with(&canon_root) {
        return Err(DesktopError::unsupported(
            "direct IO path escapes allowed sandbox directory",
        ));
    }
    for segment in trailing.into_iter().rev() {
        resolved.push(segment);
        if std::fs::symlink_metadata(&resolved).is_ok_and(|meta| meta.file_type().is_symlink()) {
            let target = std::fs::canonicalize(&resolved).map_err(|_| {
                DesktopError::unsupported("direct IO path contains dangling symlink")
            })?;
            if !target.starts_with(&canon_root) {
                return Err(DesktopError::unsupported(
                    "direct IO path escapes allowed sandbox directory",
                ));
            }
            resolved = target;
        }
        if !resolved.starts_with(&canon_root) {
            return Err(DesktopError::unsupported(
                "direct IO path escapes allowed sandbox directory",
            ));
        }
    }
    Ok(resolved)
}

pub fn resolve_direct_save_path_in_root(
    raw: &Path,
    format: SaveFormat,
    sandbox_root: &Path,
) -> Result<PathBuf, DesktopError> {
    if raw.as_os_str().is_empty() {
        return Err(DesktopError::unsupported("direct IO path must not be empty"));
    }
    let with_ext = ensure_save_extension(raw.to_path_buf(), format, true)?;
    let sandboxed = validate_direct_io_path_in_root(&with_ext, sandbox_root)?;
    let expected = format.extension();
    match lowercase_ext(&sandboxed) {
        Some(ext) if ext == expected => Ok(sandboxed),
        Some(other) => Err(DesktopError::unsupported(format!(
            "resolved save path extension `.{other}` does not match required `.{expected}`"
        ))),
        None => Err(DesktopError::unsupported(format!(
            "resolved save path is missing required `.{expected}` extension"
        ))),
    }
}

#[cfg(feature = "desktop-smoke")]
pub fn validate_direct_io_path(path: &Path) -> Result<PathBuf, DesktopError> {
    let root = direct_io_sandbox_root()?;
    validate_direct_io_path_in_root(path, &root)
}

#[cfg(not(feature = "desktop-smoke"))]
pub fn validate_direct_io_path(_path: &Path) -> Result<PathBuf, DesktopError> {
    Err(DesktopError::unsupported(
        "direct IO path override is disabled in production builds",
    ))
}

fn lowercase_ext(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
}

pub fn validate_open_path(path: &Path, kind: OpenKind) -> Result<(), DesktopError> {
    let ext = lowercase_ext(path).unwrap_or_default();
    match kind {
        OpenKind::Replay => {
            if ext == "parquet" || ext == "csv" {
                return Err(DesktopError::unsupported(format!(
                    "Contract §8.6.2 forbids opening `.{ext}` as a replay source; only `.fs01replay` is allowed"
                )));
            }
            if ext != "fs01replay" {
                return Err(DesktopError::unsupported(format!(
                    "unsupported replay extension `.{ext}`; expected `.fs01replay`"
                )));
            }
            Ok(())
        }
        OpenKind::SetupJson => {
            if ext != "json" {
                return Err(DesktopError::unsupported(format!(
                    "unsupported setup sheet extension `.{ext}`; expected `.json`"
                )));
            }
            Ok(())
        }
    }
}

pub fn validate_replay_magic(bytes: &[u8]) -> Result<(), DesktopError> {
    if bytes.is_empty() {
        return Err(DesktopError::replay_incompatible("replay file is empty"));
    }
    if bytes.len() > MAX_REPLAY_BYTES {
        return Err(DesktopError::replay_incompatible(
            "replay file exceeds 64 MiB uncompressed limit",
        ));
    }
    let is_raw = bytes.len() >= FS01_REPLAY_MAGIC.len() && bytes[..8] == FS01_REPLAY_MAGIC;
    let is_gzip = bytes.len() >= GZIP_MAGIC.len() && &bytes[..2] == GZIP_MAGIC;
    if !is_raw && !is_gzip {
        return Err(DesktopError::replay_incompatible(
            "invalid .fs01replay header (expected FS01RPL6 or gzip container)",
        ));
    }
    Ok(())
}

pub fn validate_png_bytes(bytes: &[u8]) -> Result<(), DesktopError> {
    if bytes.is_empty() {
        return Err(DesktopError::bad_message("PNG payload is empty"));
    }
    if bytes.len() > MAX_PNG_BYTES {
        return Err(DesktopError::bad_message(
            "PNG payload exceeds 32 MiB limit",
        ));
    }
    if bytes.len() < PNG_MAGIC.len() || &bytes[..PNG_MAGIC.len()] != PNG_MAGIC {
        return Err(DesktopError::bad_message(
            "invalid PNG header (expected 8-byte PNG signature)",
        ));
    }
    Ok(())
}

pub fn validate_save_payload(format: SaveFormat, bytes: &[u8]) -> Result<(), DesktopError> {
    match format {
        SaveFormat::Fs01Replay => validate_replay_magic(bytes),
        SaveFormat::Png => validate_png_bytes(bytes),
        SaveFormat::Csv => {
            if bytes.is_empty() {
                return Err(DesktopError::bad_message("CSV payload is empty"));
            }
            if bytes.len() > MAX_CSV_BYTES {
                return Err(DesktopError::bad_message(
                    "CSV payload exceeds 64 MiB limit",
                ));
            }
            Ok(())
        }
        SaveFormat::Json => {
            if bytes.is_empty() {
                return Err(DesktopError::bad_message("JSON payload is empty"));
            }
            if bytes.len() > MAX_SETUP_JSON_BYTES {
                return Err(DesktopError::bad_message(
                    "JSON payload exceeds 4 MiB limit",
                ));
            }
            Ok(())
        }
        SaveFormat::Parquet => Err(DesktopError::unsupported(
            "use fs01_sweep_export_parquet for native Parquet export",
        )),
    }
}

fn append_extension(path: PathBuf, expected: &str) -> PathBuf {
    let mut os = path.into_os_string();
    if !os.to_string_lossy().ends_with('.') {
        os.push(".");
    }
    os.push(expected);
    PathBuf::from(os)
}

pub fn ensure_save_extension(
    path: PathBuf,
    format: SaveFormat,
    strict: bool,
) -> Result<PathBuf, DesktopError> {
    let expected = format.extension();
    match lowercase_ext(&path) {
        Some(ext) if ext == expected => Ok(path),
        None => Ok(append_extension(path, expected)),
        Some(_) if !strict => Ok(append_extension(path, expected)),
        Some(other) => Err(DesktopError::unsupported(format!(
            "save path extension `.{other}` does not match required `.{expected}`"
        ))),
    }
}

pub fn read_file_bounded(
    path: &Path,
    max_bytes: usize,
    too_large_err: impl FnOnce() -> DesktopError,
) -> Result<Vec<u8>, DesktopError> {
    let file = std::fs::File::open(path)
        .map_err(|e| DesktopError::io(format!("cannot open file: {e}")))?;
    let meta = file
        .metadata()
        .map_err(|e| DesktopError::io(format!("cannot stat file: {e}")))?;
    if meta.len() > max_bytes as u64 {
        return Err(too_large_err());
    }
    let prealloc = usize::try_from(meta.len()).unwrap_or(max_bytes).min(max_bytes);
    let mut data = Vec::with_capacity(prealloc);
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| DesktopError::io(format!("cannot read file: {e}")))?;
    if data.len() > max_bytes {
        return Err(too_large_err());
    }
    Ok(data)
}

pub fn resolve_open_path(
    app: &AppHandle,
    kind: OpenKind,
    direct_path: Option<String>,
) -> Result<Option<PathBuf>, DesktopError> {
    #[cfg(feature = "desktop-smoke")]
    if let Some(raw) = direct_path {
        if !direct_io_allowed() {
            return Err(DesktopError::unsupported(
                "direct path override is disabled outside automated verification",
            ));
        }
        let path = validate_direct_io_path(Path::new(&raw))?;
        validate_open_path(&path, kind)?;
        return Ok(Some(path));
    }

    #[cfg(not(feature = "desktop-smoke"))]
    if direct_path.is_some() {
        return Err(DesktopError::unsupported(
            "direct path override is disabled in production builds",
        ));
    }

    let (label, ext) = match kind {
        OpenKind::Replay => ("FS-01 Replay (.fs01replay)", "fs01replay"),
        OpenKind::SetupJson => ("FS-01 Setup Sheet (.json)", "json"),
    };
    let picked = app
        .dialog()
        .file()
        .add_filter(label, &[ext])
        .blocking_pick_file();
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| DesktopError::io(format!("invalid dialog file path: {e}")))?;
    validate_open_path(&path, kind)?;
    Ok(Some(path))
}

pub fn resolve_save_path(
    app: &AppHandle,
    format: SaveFormat,
    suggested_name: &str,
    direct_path: Option<String>,
) -> Result<Option<PathBuf>, DesktopError> {
    #[cfg(feature = "desktop-smoke")]
    if let Some(raw) = direct_path {
        if !direct_io_allowed() {
            return Err(DesktopError::unsupported(
                "direct path override is disabled outside automated verification",
            ));
        }
        let root = direct_io_sandbox_root()?;
        let path = resolve_direct_save_path_in_root(Path::new(&raw), format, &root)?;
        return Ok(Some(path));
    }

    #[cfg(not(feature = "desktop-smoke"))]
    if direct_path.is_some() {
        return Err(DesktopError::unsupported(
            "direct path override is disabled in production builds",
        ));
    }

    let picked = app
        .dialog()
        .file()
        .set_file_name(suggested_name)
        .add_filter(format.filter_label(), &[format.extension()])
        .blocking_save_file();
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| DesktopError::io(format!("invalid dialog save path: {e}")))?;
    let path = ensure_save_extension(path, format, false)?;
    Ok(Some(path))
}

fn encode_open_replay_binary(file_name: Option<&str>, bytes: &[u8]) -> Vec<u8> {
    match file_name {
        None => vec![1_u8, 0, 0, 0, 0],
        Some(name) => {
            let name_bytes = name.as_bytes();
            let mut out = Vec::with_capacity(5 + name_bytes.len() + bytes.len());
            out.push(0_u8);
            out.extend_from_slice(&(name_bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(bytes);
            out
        }
    }
}

#[tauri::command]
pub async fn fs01_open_replay_file(
    app: AppHandle,
    direct_path: Option<String>,
) -> Result<Response, DesktopError> {
    let app_clone = app.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, DesktopError> {
        let Some(path) = resolve_open_path(&app_clone, OpenKind::Replay, direct_path)? else {
            return Ok(encode_open_replay_binary(None, &[]));
        };
        let data = read_file_bounded(&path, MAX_REPLAY_BYTES, || {
            DesktopError::replay_incompatible("replay file exceeds 64 MiB limit")
        })?;
        validate_replay_magic(&data)?;
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("replay.fs01replay");
        Ok(encode_open_replay_binary(Some(file_name), &data))
    })
    .await
    .map_err(|e| DesktopError::internal(format!("open replay task failed: {e}")))??;

    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn fs01_open_setup_json(
    app: AppHandle,
    direct_path: Option<String>,
) -> Result<OpenTextResponse, DesktopError> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<OpenTextResponse, DesktopError> {
        let Some(path) = resolve_open_path(&app_clone, OpenKind::SetupJson, direct_path)? else {
            return Ok(OpenTextResponse {
                cancelled: true,
                file_name: None,
                text: None,
            });
        };
        let bytes = read_file_bounded(&path, MAX_SETUP_JSON_BYTES, || {
            DesktopError::io("setup JSON file exceeds 4 MiB limit")
        })?;
        let text = String::from_utf8(bytes)
            .map_err(|e| DesktopError::io(format!("setup JSON is not valid UTF-8: {e}")))?;
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_owned());
        Ok(OpenTextResponse {
            cancelled: false,
            file_name,
            text: Some(text),
        })
    })
    .await
    .map_err(|e| DesktopError::internal(format!("open setup task failed: {e}")))?
}

pub(crate) fn decode_percent_utf8(
    raw: &str,
    header_name: &str,
) -> Result<String, DesktopError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(DesktopError::bad_message(format!(
                    "invalid percent-encoding in {header_name} header"
                )));
            }
            let hex = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            let hi = hex(bytes[i + 1]).ok_or_else(|| {
                DesktopError::bad_message(format!("invalid hex digit in {header_name} header"))
            })?;
            let lo = hex(bytes[i + 2]).ok_or_else(|| {
                DesktopError::bad_message(format!("invalid hex digit in {header_name} header"))
            })?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|_| DesktopError::bad_message(format!("{header_name} header is not valid UTF-8")))
}

pub(crate) fn decode_optional_header_utf8(
    request: &Request<'_>,
    name: &str,
) -> Result<Option<String>, DesktopError> {
    let Some(header_val) = request.headers().get(name) else {
        return Ok(None);
    };
    let raw = header_val
        .to_str()
        .map_err(|_| DesktopError::bad_message(format!("invalid {name} header")))?;
    decode_percent_utf8(raw.trim(), name).map(Some)
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

const MAX_SIBLING_STEM_BYTES: usize = 64;

fn bounded_sibling_stem(target: &Path) -> String {
    let raw = target
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("fs01-export");
    let mut end = raw.len().min(MAX_SIBLING_STEM_BYTES);
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    let prefix = &raw[..end];
    if prefix.is_empty() {
        String::from("fs01-export")
    } else {
        prefix.to_owned()
    }
}

fn build_unique_sibling_path(target: &Path, tag: &str, seq: u64) -> PathBuf {
    let parent = match target.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let stem = bounded_sibling_stem(target);
    let pid = std::process::id();
    parent.join(format!(".{stem}.fs01-{tag}-{pid}-{seq}"))
}

fn create_unique_sibling_temp_file(
    target: &Path,
) -> Result<(PathBuf, std::fs::File), DesktopError> {
    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
    for _ in 0..64 {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = build_unique_sibling_path(target, "tmp", seq);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((candidate, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(DesktopError::io(format!(
                    "cannot create atomic temp file: {err}"
                )));
            }
        }
    }
    Err(DesktopError::io(
        "cannot allocate unique atomic temp file after 64 attempts",
    ))
}

#[cfg(windows)]
fn replace_file_atomic(temp_path: &Path, target: &Path) -> Result<(), DesktopError> {
    std::fs::rename(temp_path, target)
        .map_err(|e| DesktopError::io(format!("cannot replace target file atomically: {e}")))
}

#[cfg(not(windows))]
fn sync_parent_dir(target: &Path) -> Result<(), DesktopError> {
    let parent = match target.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let dir = std::fs::File::open(parent)
        .map_err(|e| DesktopError::io(format!("cannot open parent directory for sync: {e}")))?;
    match dir.sync_all() {
        Ok(()) => Ok(()),
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::InvalidInput | std::io::ErrorKind::Unsupported
            ) =>
        {
            Ok(())
        }
        Err(err) => Err(DesktopError::io(format!(
            "cannot sync parent directory: {err}"
        ))),
    }
}

#[cfg(not(windows))]
fn replace_file_atomic(temp_path: &Path, target: &Path) -> Result<(), DesktopError> {
    std::fs::rename(temp_path, target)
        .map_err(|e| DesktopError::io(format!("cannot replace target file atomically: {e}")))?;
    sync_parent_dir(target)
}

pub fn write_file_atomic_with<F>(path: &Path, write_fn: F) -> Result<usize, DesktopError>
where
    F: FnOnce(&mut std::fs::File) -> Result<(), DesktopError>,
{
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) {
        return Err(DesktopError::io(format!(
            "cannot overwrite directory `{}` with a file",
            path.display()
        )));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| DesktopError::io(format!("create directory failed: {e}")))?;
        }
    }
    let (temp_path, file) = create_unique_sibling_temp_file(path)?;
    let mut guard = TempFileGuard::new(temp_path.clone());

    let byte_length = {
        let mut file = file;
        write_fn(&mut file)?;
        file.flush()
            .map_err(|e| DesktopError::io(format!("cannot flush temp file: {e}")))?;
        file.sync_all()
            .map_err(|e| DesktopError::io(format!("cannot sync temp file: {e}")))?;
        let meta = file
            .metadata()
            .map_err(|e| DesktopError::io(format!("cannot stat temp file: {e}")))?;
        usize::try_from(meta.len())
            .map_err(|_| DesktopError::io("written file length exceeds usize range"))?
    };

    replace_file_atomic(&temp_path, path)?;
    guard.disarm();
    Ok(byte_length)
}

pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<usize, DesktopError> {
    write_file_atomic_with(path, |file| {
        file.write_all(bytes)
            .map_err(|e| DesktopError::io(format!("cannot write file: {e}")))
    })
}

#[tauri::command]
pub async fn fs01_save_binary_file(
    app: AppHandle,
    request: Request<'_>,
) -> Result<FileSaveResponse, DesktopError> {
    let format_raw = decode_optional_header_utf8(&request, "x-fs01-format")?
        .ok_or_else(|| DesktopError::unsupported("missing x-fs01-format header"))?;
    let format = format_raw.parse::<SaveFormat>()?;
    if format == SaveFormat::Parquet {
        return Err(DesktopError::unsupported(
            "use fs01_sweep_export_parquet for native Parquet export",
        ));
    }
    let suggested_name = decode_optional_header_utf8(&request, "x-fs01-filename")?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("fs01-export.{}", format.extension()));
    let direct_path = decode_optional_header_utf8(&request, "x-fs01-direct-path")?
        .filter(|s| !s.trim().is_empty());

    let payload = match request.body() {
        InvokeBody::Raw(bytes) => {
            validate_save_payload(format, bytes)?;
            bytes.clone()
        }
        InvokeBody::Json(_) => {
            return Err(DesktopError::unsupported(
                "fs01_save_binary_file requires InvokeBody::Raw binary payload",
            ));
        }
    };

    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<FileSaveResponse, DesktopError> {
        let Some(path) = resolve_save_path(&app_clone, format, &suggested_name, direct_path)?
        else {
            return Ok(FileSaveResponse {
                saved: false,
                path: None,
                byte_length: 0,
            });
        };
        let byte_length = write_file_atomic(&path, &payload)?;
        Ok(FileSaveResponse {
            saved: true,
            path: Some(path.to_string_lossy().into_owned()),
            byte_length,
        })
    })
    .await
    .map_err(|e| DesktopError::internal(format!("save binary task failed: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_contract_8_6_2_open_boundaries() {
        assert!(validate_open_path(Path::new("/tmp/a.fs01replay"), OpenKind::Replay).is_ok());
        assert!(validate_open_path(Path::new("/tmp/a.FS01REPLAY"), OpenKind::Replay).is_ok());
        assert_eq!(
            validate_open_path(Path::new("/tmp/a.parquet"), OpenKind::Replay)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
        assert_eq!(
            validate_open_path(Path::new("/tmp/a.csv"), OpenKind::Replay)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
        assert_eq!(
            validate_open_path(Path::new("/tmp/a.json"), OpenKind::Replay)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );

        assert!(validate_open_path(Path::new("/tmp/setup.json"), OpenKind::SetupJson).is_ok());
        assert_eq!(
            validate_open_path(Path::new("/tmp/setup.parquet"), OpenKind::SetupJson)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
        assert_eq!(
            validate_open_path(Path::new("/tmp/setup.csv"), OpenKind::SetupJson)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
    }

    #[test]
    fn validates_replay_magic_raw_and_gzip() {
        assert!(validate_replay_magic(b"FS01RPL6payload").is_ok());
        assert!(validate_replay_magic(&[0x1f, 0x8b, 0x08, 0x00]).is_ok());
        assert_eq!(
            validate_replay_magic(b"FS01RPL5payload").unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_magic(b"PAR1parquet").unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_magic(b"").unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
    }

    #[test]
    fn enforces_save_extension_symmetry() {
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/out"), SaveFormat::Parquet, true).unwrap(),
            PathBuf::from("/tmp/out.parquet")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/out.csv"), SaveFormat::Csv, true).unwrap(),
            PathBuf::from("/tmp/out.csv")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/out.txt"), SaveFormat::Fs01Replay, true)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/car.v1"), SaveFormat::Json, true)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );

        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/car.v1"), SaveFormat::Json, false).unwrap(),
            PathBuf::from("/tmp/car.v1.json")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/car.v1.json"), SaveFormat::Json, false)
                .unwrap(),
            PathBuf::from("/tmp/car.v1.json")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/poster.v2"), SaveFormat::Png, false)
                .unwrap(),
            PathBuf::from("/tmp/poster.v2.png")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/poster"), SaveFormat::Png, false).unwrap(),
            PathBuf::from("/tmp/poster.png")
        );
    }

    #[test]
    fn validates_png_format_magic_and_size_limit() {
        assert_eq!("png".parse::<SaveFormat>().unwrap(), SaveFormat::Png);
        assert_eq!(SaveFormat::Png.extension(), "png");

        let mut valid_png = PNG_MAGIC.to_vec();
        valid_png.extend_from_slice(&[0, 0, 0, 13]);
        assert!(validate_png_bytes(&valid_png).is_ok());

        assert_eq!(validate_png_bytes(b"").unwrap_err().code, "E_BAD_MESSAGE");
        assert_eq!(
            validate_png_bytes(b"NOT_A_PNG_FILE").unwrap_err().code,
            "E_BAD_MESSAGE"
        );
        assert_eq!(
            validate_png_bytes(&PNG_MAGIC[..4]).unwrap_err().code,
            "E_BAD_MESSAGE"
        );

        let mut oversized = vec![0_u8; MAX_PNG_BYTES + 1];
        oversized[..PNG_MAGIC.len()].copy_from_slice(PNG_MAGIC);
        assert_eq!(
            validate_png_bytes(&oversized).unwrap_err().code,
            "E_BAD_MESSAGE"
        );
    }

    #[test]
    fn read_file_bounded_enforces_exact_ceiling() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("bounded.bin");
        std::fs::write(&path, vec![0xAB_u8; 64]).expect("write");

        let ok = read_file_bounded(&path, 64, || DesktopError::io("too large"))
            .expect("exact limit should pass");
        assert_eq!(ok.len(), 64);

        let err = read_file_bounded(&path, 63, || DesktopError::replay_incompatible("over limit"))
            .expect_err("file 1 byte over limit must be rejected");
        assert_eq!(err.code, "E_REPLAY_INCOMPATIBLE");
    }

    fn sha256_bytes(data: &[u8]) -> [u8; 32] {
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
        let mut h: [u32; 8] = [
            0x6a09_e667, 0xbb67_ae85, 0x3c6e_f372, 0xa54f_f53a,
            0x510e_527f, 0x9b05_688c, 0x1f83_d9ab, 0x5be0_cd19,
        ];
        let mut padded = data.to_vec();
        padded.push(0x80);
        while (padded.len() % 64) != 56 {
            padded.push(0);
        }
        padded.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
        for block in padded.as_chunks::<64>().0 {
            let mut w = [0_u32; 64];
            for (slot, &chunk) in w.iter_mut().take(16).zip(block.as_chunks::<4>().0) {
                *slot = u32::from_be_bytes(chunk);
            }
            for i in 16..64 {
                let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
                let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
            }
            let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
            for i in 0..64 {
                let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
                let ch = (e & f) ^ ((!e) & g);
                let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
                let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
                let maj = (a & b) ^ (a & c) ^ (b & c);
                let t2 = s0.wrapping_add(maj);
                hh = g;
                g = f;
                f = e;
                e = d.wrapping_add(t1);
                d = c;
                c = b;
                b = a;
                a = t1.wrapping_add(t2);
            }
            let next = [a, b, c, d, e, f, g, hh];
            for (dst, add) in h.iter_mut().zip(next) {
                *dst = dst.wrapping_add(add);
            }
        }
        let mut out = [0_u8; 32];
        for (chunk, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(h) {
            *chunk = word.to_be_bytes();
        }
        out
    }

    #[test]
    fn io05_write_file_atomic_preserves_original_sha256_on_mid_write_failure_and_cleans_temp() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("archive.fs01replay");
        let original = b"FS01RPL6-original-validated-replay-payload-0123456789";
        let initial_len = write_file_atomic(&target, original).expect("initial atomic write");
        assert_eq!(initial_len, original.len());
        let original_sha = sha256_bytes(&std::fs::read(&target).expect("read original"));

        let err = write_file_atomic_with(&target, |file| {
            file.write_all(b"FS01RPL6-partial-corrupt-")
                .map_err(|e| DesktopError::io(e.to_string()))?;
            file.flush().map_err(|e| DesktopError::io(e.to_string()))?;
            Err(DesktopError::io("simulated ENOSPC mid-write failure"))
        })
        .expect_err("mid-write error must propagate");
        assert_eq!(err.code, "E_IO");

        let after_fail = std::fs::read(&target).expect("read target after failure");
        assert_eq!(sha256_bytes(&after_fail), original_sha);
        assert_eq!(after_fail.as_slice(), original);

        let entries: Vec<String> = std::fs::read_dir(dir.path())
            .expect("read_dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![String::from("archive.fs01replay")]);

        let replacement = b"FS01RPL6-new-replacement-payload-abcdef";
        let new_len = write_file_atomic(&target, replacement).expect("atomic overwrite");
        assert_eq!(new_len, replacement.len());
        let after_ok = std::fs::read(&target).expect("read overwritten");
        assert_eq!(after_ok.as_slice(), replacement);
        assert_ne!(sha256_bytes(&after_ok), original_sha);
    }

    #[test]
    fn validates_csv_and_json_save_payload_caps() {
        assert!(validate_save_payload(SaveFormat::Csv, b"t,v\n0,1\n").is_ok());
        assert_eq!(
            validate_save_payload(SaveFormat::Csv, b"").unwrap_err().code,
            "E_BAD_MESSAGE"
        );
        let over_csv = vec![b'a'; MAX_CSV_BYTES + 1];
        assert_eq!(
            validate_save_payload(SaveFormat::Csv, &over_csv)
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );

        assert!(validate_save_payload(SaveFormat::Json, b"{}").is_ok());
        assert_eq!(
            validate_save_payload(SaveFormat::Json, b"").unwrap_err().code,
            "E_BAD_MESSAGE"
        );
        let over_json = vec![b' '; MAX_SETUP_JSON_BYTES + 1];
        assert_eq!(
            validate_save_payload(SaveFormat::Json, &over_json)
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );
    }

    #[test]
    fn direct_io_sandbox_allows_temp_children_and_blocks_escapes() {
        let sandbox = tempfile::tempdir().expect("sandbox");
        let outside = tempfile::tempdir().expect("outside");

        let nested_new = sandbox.path().join("sub").join("export.csv");
        let ok = validate_direct_io_path_in_root(&nested_new, sandbox.path()).expect("allowed");
        assert!(ok.starts_with(std::fs::canonicalize(sandbox.path()).unwrap()));

        let traversal = sandbox.path().join("..").join("escape.csv");
        assert_eq!(
            validate_direct_io_path_in_root(&traversal, sandbox.path())
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );

        let outside_file = outside.path().join("secret.json");
        assert_eq!(
            validate_direct_io_path_in_root(&outside_file, sandbox.path())
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );

        #[cfg(unix)]
        {
            let link_path = sandbox.path().join("escape-link");
            std::os::unix::fs::symlink(outside.path(), &link_path).expect("symlink");
            let via_symlink = link_path.join("secret.json");
            assert_eq!(
                validate_direct_io_path_in_root(&via_symlink, sandbox.path())
                    .unwrap_err()
                    .code,
                "E_UNSUPPORTED"
            );

            let dangling_file = sandbox.path().join("dangling.csv");
            std::os::unix::fs::symlink(outside.path().join("new-secret.csv"), &dangling_file)
                .expect("dangling file symlink");
            assert_eq!(
                validate_direct_io_path_in_root(&dangling_file, sandbox.path())
                    .unwrap_err()
                    .code,
                "E_UNSUPPORTED"
            );

            let dangling_dir = sandbox.path().join("dangling-dir");
            std::os::unix::fs::symlink(outside.path().join("nonexistent-sub"), &dangling_dir)
                .expect("dangling dir symlink");
            assert_eq!(
                validate_direct_io_path_in_root(&dangling_dir.join("out.csv"), sandbox.path())
                    .unwrap_err()
                    .code,
                "E_UNSUPPORTED"
            );

            let suffix_escape = sandbox.path().join("export.parquet");
            std::os::unix::fs::symlink(outside.path().join("stolen.parquet"), &suffix_escape)
                .expect("suffix symlink");
            assert_eq!(
                resolve_direct_save_path_in_root(
                    &sandbox.path().join("export"),
                    SaveFormat::Parquet,
                    sandbox.path()
                )
                .unwrap_err()
                .code,
                "E_UNSUPPORTED"
            );

            let inner_txt = sandbox.path().join("note.txt");
            std::fs::write(&inner_txt, b"hi").expect("write inner txt");
            let wrong_ext_link = sandbox.path().join("alias.parquet");
            std::os::unix::fs::symlink(&inner_txt, &wrong_ext_link).expect("alias symlink");
            assert_eq!(
                resolve_direct_save_path_in_root(
                    &sandbox.path().join("alias"),
                    SaveFormat::Parquet,
                    sandbox.path()
                )
                .unwrap_err()
                .code,
                "E_UNSUPPORTED"
            );
        }
    }

    #[test]
    fn atomic_sibling_names_bound_length_and_avoid_pid_collisions() {
        let dir = tempfile::tempdir().expect("tempdir");
        let long_name = format!("{}.fs01replay", "a".repeat(235));
        let long_target = dir.path().join(&long_name);

        let sib1 = build_unique_sibling_path(&long_target, "bak", 1);
        let sib2 = build_unique_sibling_path(&long_target, "bak", 2);
        assert_ne!(sib1, sib2);
        let sib1_name = sib1.file_name().unwrap().to_string_lossy();
        assert!(sib1_name.len() <= 255);

        let utf8_target = dir.path().join(format!("{}.json", "赛车".repeat(40)));
        let utf8_sib = build_unique_sibling_path(&utf8_target, "tmp", 7);
        assert!(utf8_sib.file_name().unwrap().to_string_lossy().len() <= 255);

        let written = write_file_atomic(&long_target, b"FS01RPL6-long-name-atomic-payload")
            .expect("atomic write with 246-byte filename succeeds");
        assert_eq!(written, 33);
        assert_eq!(
            std::fs::read(&long_target).expect("read long target"),
            b"FS01RPL6-long-name-atomic-payload"
        );
    }

    #[test]
    fn decode_percent_utf8_rejects_malformed_hex_and_invalid_utf8() {
        assert_eq!(
            decode_percent_utf8("setup-%E8%B5%9B%E8%BD%A6.json", "x-fs01-filename").unwrap(),
            "setup-赛车.json"
        );
        assert_eq!(
            decode_percent_utf8("truncated-%E8%B", "x-fs01-filename")
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );
        assert_eq!(
            decode_percent_utf8("bad-%GG.json", "x-fs01-filename")
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );
        assert_eq!(
            decode_percent_utf8("non-utf8-%FF%FE.json", "x-fs01-filename")
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );
    }

    #[cfg(not(feature = "desktop-smoke"))]
    #[test]
    fn production_build_rejects_direct_io_override() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(
            validate_direct_io_path(&dir.path().join("test.csv"))
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
    }

    #[test]
    fn write_file_atomic_rejects_existing_directory_without_touching_children() {
        let parent = tempfile::tempdir().expect("tempdir");
        let existing_dir = parent.path().join("protected.fs01replay");
        std::fs::create_dir(&existing_dir).expect("create target dir");
        let child = existing_dir.join("child.txt");
        let child_payload = b"important-child-content";
        std::fs::write(&child, child_payload).expect("write child file");

        let err = write_file_atomic(&existing_dir, b"FS01RPL6-overwrite-attempt")
            .expect_err("writing to an existing directory must fail");
        assert_eq!(err.code, "E_IO");

        let mut writer_invoked = false;
        let err_with = write_file_atomic_with(&existing_dir, |_| {
            writer_invoked = true;
            Ok(())
        })
        .expect_err("write_file_atomic_with to an existing directory must fail");
        assert_eq!(err_with.code, "E_IO");
        assert!(!writer_invoked);

        assert!(existing_dir.is_dir());
        assert_eq!(
            std::fs::read(&child).expect("read preserved child"),
            child_payload
        );

        let parent_entries: Vec<String> = std::fs::read_dir(parent.path())
            .expect("read parent dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(parent_entries, vec![String::from("protected.fs01replay")]);

        let child_entries: Vec<String> = std::fs::read_dir(&existing_dir)
            .expect("read existing dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(child_entries, vec![String::from("child.txt")]);
    }
}

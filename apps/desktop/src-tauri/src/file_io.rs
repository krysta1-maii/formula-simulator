use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::error::DesktopError;

const MAX_REPLAY_BYTES: usize = 64 * 1024 * 1024;
const MAX_SETUP_JSON_BYTES: usize = 4 * 1024 * 1024;
const FS01_REPLAY_MAGIC: &[u8; 8] = b"FS01RPL5";
const GZIP_MAGIC: &[u8; 2] = &[0x1f, 0x8b];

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
    Parquet,
}

impl SaveFormat {
    pub fn from_str(raw: &str) -> Result<Self, DesktopError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "fs01replay" => Ok(Self::Fs01Replay),
            "csv" => Ok(Self::Csv),
            "json" => Ok(Self::Json),
            "parquet" => Ok(Self::Parquet),
            other => Err(DesktopError::unsupported(format!(
                "unsupported save format `{other}`; expected fs01replay, csv, json, or parquet"
            ))),
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Fs01Replay => "fs01replay",
            Self::Csv => "csv",
            Self::Json => "json",
            Self::Parquet => "parquet",
        }
    }

    pub fn filter_label(self) -> &'static str {
        match self {
            Self::Fs01Replay => "FS-01 Replay (.fs01replay)",
            Self::Csv => "CSV Telemetry (.csv)",
            Self::Json => "FS-01 Setup Sheet (.json)",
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

fn direct_io_allowed() -> bool {
    std::env::var("FS01_TEST_ALLOW_DIRECT_IO").as_deref() == Ok("1")
}

fn lowercase_ext(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
}

/// Strictly enforces contracts.v5-nextgen.md §8.6.2 Open Dialog boundary:
/// - Replay open accepts ONLY `.fs01replay` (never `.parquet` or `.csv`).
/// - Setup open accepts ONLY `.json` (never `.parquet`, `.csv`, or `.fs01replay`).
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
    let is_raw = bytes.len() >= FS01_REPLAY_MAGIC.len() && &bytes[..8] == FS01_REPLAY_MAGIC;
    let is_gzip = bytes.len() >= GZIP_MAGIC.len() && &bytes[..2] == GZIP_MAGIC;
    if !is_raw && !is_gzip {
        return Err(DesktopError::replay_incompatible(
            "invalid .fs01replay header (expected FS01RPL5 or gzip container)",
        ));
    }
    Ok(())
}

pub fn ensure_save_extension(mut path: PathBuf, format: SaveFormat) -> Result<PathBuf, DesktopError> {
    let expected = format.extension();
    match lowercase_ext(&path) {
        Some(ext) if ext == expected => Ok(path),
        None => {
            path.set_extension(expected);
            Ok(path)
        }
        Some(other) => Err(DesktopError::unsupported(format!(
            "save path extension `.{other}` does not match required `.{expected}`"
        ))),
    }
}

pub fn resolve_open_path(
    app: &AppHandle,
    kind: OpenKind,
    direct_path: Option<String>,
) -> Result<Option<PathBuf>, DesktopError> {
    if let Some(raw) = direct_path {
        if !direct_io_allowed() {
            return Err(DesktopError::unsupported(
                "direct path override is disabled outside automated verification",
            ));
        }
        let path = PathBuf::from(raw);
        validate_open_path(&path, kind)?;
        return Ok(Some(path));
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
    if let Some(raw) = direct_path {
        if !direct_io_allowed() {
            return Err(DesktopError::unsupported(
                "direct path override is disabled outside automated verification",
            ));
        }
        let path = ensure_save_extension(PathBuf::from(raw), format)?;
        return Ok(Some(path));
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
    let path = ensure_save_extension(path, format)?;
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

/// Opens a `.fs01replay` file via OS native Open Dialog and returns raw binary payload
/// (`[cancelled: u8][nameLen: u32 LE][nameUtf8][fileBytes]`), avoiding any JSON encoding.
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
        let meta = std::fs::metadata(&path)
            .map_err(|e| DesktopError::io(format!("cannot stat replay file: {e}")))?;
        if meta.len() as usize > MAX_REPLAY_BYTES {
            return Err(DesktopError::replay_incompatible(
                "replay file exceeds 64 MiB limit",
            ));
        }
        let data = std::fs::read(&path)
            .map_err(|e| DesktopError::io(format!("cannot read replay file: {e}")))?;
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

/// Opens a `.json` 5-layer setup sheet via OS native Open Dialog.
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
        let meta = std::fs::metadata(&path)
            .map_err(|e| DesktopError::io(format!("cannot stat setup json: {e}")))?;
        if meta.len() as usize > MAX_SETUP_JSON_BYTES {
            return Err(DesktopError::io("setup JSON file exceeds 4 MiB limit"));
        }
        let text = std::fs::read_to_string(&path)
            .map_err(|e| DesktopError::io(format!("cannot read setup JSON: {e}")))?;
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

fn decode_header_str(request: &Request<'_>, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
}

pub(crate) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Saves raw binary payloads (`.fs01replay`, `.csv`, `.json`) via `InvokeBody::Raw`
/// and OS native Save Dialog without JSON array serialization.
#[tauri::command]
pub async fn fs01_save_binary_file(
    app: AppHandle,
    request: Request<'_>,
) -> Result<FileSaveResponse, DesktopError> {
    let format_raw = decode_header_str(&request, "x-fs01-format")
        .ok_or_else(|| DesktopError::unsupported("missing x-fs01-format header"))?;
    let format = SaveFormat::from_str(&format_raw)?;
    if format == SaveFormat::Parquet {
        return Err(DesktopError::unsupported(
            "use fs01_sweep_export_parquet for native Parquet export",
        ));
    }
    let suggested_name = decode_header_str(&request, "x-fs01-filename")
        .unwrap_or_else(|| format!("fs01-export.{}", format.extension()));
    let direct_path = decode_header_str(&request, "x-fs01-direct-path");

    let payload = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err(DesktopError::unsupported(
                "fs01_save_binary_file requires InvokeBody::Raw binary payload",
            ));
        }
    };

    if format == SaveFormat::Fs01Replay {
        validate_replay_magic(&payload)?;
    }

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
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| DesktopError::io(format!("create directory failed: {e}")))?;
            }
        }
        std::fs::write(&path, &payload)
            .map_err(|e| DesktopError::io(format!("cannot write file: {e}")))?;
        Ok(FileSaveResponse {
            saved: true,
            path: Some(path.to_string_lossy().into_owned()),
            byte_length: payload.len(),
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
        assert!(validate_replay_magic(b"FS01RPL5payload").is_ok());
        assert!(validate_replay_magic(&[0x1f, 0x8b, 0x08, 0x00]).is_ok());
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
            ensure_save_extension(PathBuf::from("/tmp/out"), SaveFormat::Parquet).unwrap(),
            PathBuf::from("/tmp/out.parquet")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/out.csv"), SaveFormat::Csv).unwrap(),
            PathBuf::from("/tmp/out.csv")
        );
        assert_eq!(
            ensure_save_extension(PathBuf::from("/tmp/out.txt"), SaveFormat::Fs01Replay)
                .unwrap_err()
                .code,
            "E_UNSUPPORTED"
        );
    }
}

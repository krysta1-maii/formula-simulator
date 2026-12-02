use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::error::DesktopError;

const MAX_REPLAY_BYTES: usize = 64 * 1024 * 1024;
const MAX_SETUP_JSON_BYTES: usize = 4 * 1024 * 1024;
const MAX_PNG_BYTES: usize = 32 * 1024 * 1024;
const FS01_REPLAY_MAGIC: &[u8; 8] = b"FS01RPL5";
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

fn append_extension(path: PathBuf, expected: &str) -> PathBuf {
    let mut os = path.into_os_string();
    if !os.to_string_lossy().ends_with('.') {
        os.push(".");
    }
    os.push(expected);
    PathBuf::from(os)
}

/// Ensures the save path carries the required extension for `format`.
/// - When `strict == true` (automated `direct_path` override): rejects mismatched non-empty
///   extensions with `E_UNSUPPORTED` while appending `.expected` when no extension is present.
/// - When `strict == false` (interactive OS Save Dialog): allows filenames containing dots
///   such as `car.v1` by appending `.expected` (`car.v1.json`) whenever the trailing extension
///   does not already match.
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

/// Reads a file from disk with a strict byte ceiling, avoiding `metadata -> read` TOCTOU
/// races and 32-bit `u64 as usize` truncation.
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
        let path = ensure_save_extension(PathBuf::from(raw), format, true)?;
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

/// Saves raw binary payloads (`.fs01replay`, `.csv`, `.json`, `.png`) via `InvokeBody::Raw`
/// and OS native Save Dialog without JSON array serialization.
#[tauri::command]
pub async fn fs01_save_binary_file(
    app: AppHandle,
    request: Request<'_>,
) -> Result<FileSaveResponse, DesktopError> {
    let format_raw = decode_header_str(&request, "x-fs01-format")
        .ok_or_else(|| DesktopError::unsupported("missing x-fs01-format header"))?;
    let format = format_raw.parse::<SaveFormat>()?;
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
    } else if format == SaveFormat::Png {
        validate_png_bytes(&payload)?;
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
        // Strict direct_path mode: appends when absent, preserves when matching, rejects mismatch.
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

        // Interactive dialog mode: appends `.expected` for dotted filenames whose suffix differs.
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
}

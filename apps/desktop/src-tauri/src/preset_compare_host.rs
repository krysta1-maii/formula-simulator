//! Native `rayon` parallel batch preset comparison command returning pure binary
//! `InvokeResponseBody::Raw` (zero JSON serialization of float telemetry arrays).

use fs01_physics::json_lite;
use fs01_physics::preset_compare::{
    encode_preset_comparison_binary, parse_preset_comparison_request_lite,
    run_preset_comparison_parallel,
};
use tauri::ipc::{InvokeResponseBody, Response};

use crate::error::DesktopError;

/// Runs 1..=4 presets in parallel on `rayon` and returns the 8-byte-aligned `FS01` binary payload.
pub fn run_preset_comparison_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_preset_comparison_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let res = run_preset_comparison_parallel(&req)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    Ok(encode_preset_comparison_binary(&res))
}

#[tauri::command]
pub async fn fs01_run_preset_comparison(request_json: String) -> Result<Response, DesktopError> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        run_preset_comparison_raw_bytes(&request_json)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("preset comparison worker panicked: {e}")))??;

    Ok(Response::new(InvokeResponseBody::Raw(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs01_physics::preset_compare::PRESET_COMPARE_MAGIC;
    use fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

    #[test]
    fn desktop_rayon_preset_comparison_returns_valid_84_f64_raw_binary() {
        let req = r#"{
          "presets": [
            { "id": "soft", "label": "Soft", "config": { "setup": { "wheelRateF": 95, "wheelRateR": 110 } } },
            { "id": "stiff", "label": "Stiff", "config": { "setup": { "wheelRateF": 240, "wheelRateR": 260 } } }
          ],
          "condition": { "venue": "rig", "regime": "cruise", "speedKph": 160, "speedHold": true },
          "input": {
            "program": {
              "version": 1,
              "domain": "distance_x",
              "startTime": 0.0,
              "span": 30.0,
              "tailDurationS": 0.2,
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
            }
          },
          "stepHz": 500
        }"#;

        let raw = run_preset_comparison_raw_bytes(req).expect("raw binary preset comparison");
        assert!(raw.len() > 64);
        assert_eq!(&raw[0..4], &PRESET_COMPARE_MAGIC);
        let version = u32::from_le_bytes(raw[4..8].try_into().unwrap());
        let preset_count = u32::from_le_bytes(raw[8..12].try_into().unwrap());
        let stride = u32::from_le_bytes(raw[12..16].try_into().unwrap());
        let meta_len = u32::from_le_bytes(raw[24..28].try_into().unwrap()) as usize;
        let total_words = u32::from_le_bytes(raw[28..32].try_into().unwrap()) as usize;
        assert_eq!(version, 1);
        assert_eq!(preset_count, 2);
        assert_eq!(stride as usize, TELEMETRY_SAMPLE_SCALAR_COUNT);
        let data_offset = (32 + meta_len + 7) & !7;
        assert_eq!(data_offset % 8, 0);
        assert_eq!(raw.len(), data_offset + total_words * 8);
        assert!(total_words >= 100 * TELEMETRY_SAMPLE_SCALAR_COUNT);
    }
}

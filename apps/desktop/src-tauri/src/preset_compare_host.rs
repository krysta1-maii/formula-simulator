use fs01_physics::json_lite;
use fs01_physics::preset_compare::{
    encode_preset_comparison_binary, parse_preset_comparison_request_lite,
    run_preset_comparison_parallel,
};
use tauri::ipc::{InvokeResponseBody, Response};

use crate::error::DesktopError;

pub fn run_preset_comparison_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::bad_message(e.message))?;
    let req = parse_preset_comparison_request_lite(&val)?;
    let res = run_preset_comparison_parallel(&req)?;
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
    use fs01_physics::preset_compare::{PRESET_COMPARE_MAGIC, PRESET_COMPARE_VERSION};
    use fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

    #[test]
    fn desktop_rayon_preset_comparison_returns_valid_84_f64_raw_binary() {
        let req = r#"{
          "presets": [
            { "id": "soft", "label": "Soft", "input": { "setup": { "torsionRateF": 1100, "torsionRateR": 1300 } } },
            { "id": "stiff", "label": "Stiff", "input": { "setup": { "torsionRateF": 2200, "torsionRateR": 2400 } } }
          ],
          "boundary": { "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true },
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
        assert_eq!(version, PRESET_COMPARE_VERSION);
        assert_eq!(preset_count, 2);
        assert_eq!(stride as usize, TELEMETRY_SAMPLE_SCALAR_COUNT);
        let data_offset = (32 + meta_len + 7) & !7;
        assert_eq!(data_offset % 8, 0);
        assert_eq!(raw.len(), data_offset + total_words * 8);
        assert!(total_words >= 100 * TELEMETRY_SAMPLE_SCALAR_COUNT);
        let meta_json: serde_json::Value =
            serde_json::from_slice(&raw[32..32 + meta_len]).expect("meta json");
        let items = meta_json.as_array().expect("meta array");
        assert_eq!(items.len(), 2);
        assert!(items[0].get("terminationKind").is_some());
        assert!(items[1].get("terminationKind").is_some());
    }
}

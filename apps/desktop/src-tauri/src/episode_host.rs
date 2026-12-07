//! Native `rayon` parallel episode bundle solver command returning pure binary `FS02`
//! via `tauri::ipc::Response` (`InvokeResponseBody::Raw`).

use fs01_physics::episode::{
    encode_episode_bundle_binary, parse_episode_solve_request_lite, solve_episode_bundle_parallel,
};
use fs01_physics::json_lite;
use tauri::ipc::{InvokeResponseBody, Response};

use crate::error::DesktopError;

/// Runs 1..=4 vehicle tracks in parallel via `rayon` and encodes the 8-byte-aligned `FS02` container.
pub fn solve_episode_bundle_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let bundle = solve_episode_bundle_parallel(&req)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    Ok(encode_episode_bundle_binary(&bundle))
}

#[tauri::command]
pub async fn fs01_solve_episode_bundle(request_json: String) -> Result<Response, DesktopError> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        solve_episode_bundle_raw_bytes(&request_json)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("episode bundle solver panicked: {e}")))??;

    Ok(Response::new(InvokeResponseBody::Raw(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs01_physics::{
        episode::{EPISODE_BUNDLE_HEADER_BYTES, EPISODE_BUNDLE_MAGIC},
        frame_pack::FRAME_PAIR_SCALAR_COUNT,
        telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
    };

    #[test]
    fn desktop_rayon_steady_trim_returns_valid_fs02_single_frame() {
        let req = r#"{
          "episodeEpoch": 3,
          "tracks": [
            { "id": "main", "label": "Main", "spec": {}, "setup": { "wheelRateF": 165 } }
          ],
          "condition": { "venue": "provingGround", "regime": "cruise", "speedKph": 200, "speedHold": true },
          "program": null,
          "stepHz": 500,
          "seed": 0
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("steady trim FS02");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(u32::from_le_bytes(raw[4..8].try_into().unwrap()), 1);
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
    }

    #[test]
    fn desktop_rayon_dynamic_multi_track_returns_valid_fs02_binary() {
        let req = r#"{
          "episodeEpoch": 11,
          "tracks": [
            { "id": "soft", "label": "Soft", "spec": {}, "setup": { "wheelRateF": 95, "wheelRateR": 110 } },
            { "id": "stiff", "label": "Stiff", "spec": {}, "setup": { "wheelRateF": 240, "wheelRateR": 260 } }
          ],
          "condition": { "venue": "provingGround", "regime": "cruise", "speedKph": 160, "speedHold": true },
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
          },
          "stepHz": 500,
          "seed": 1
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("dynamic multi-track FS02");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(u32::from_le_bytes(raw[8..12].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(raw[28..32].try_into().unwrap()), 1);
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
    }
}

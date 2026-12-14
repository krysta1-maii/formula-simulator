use fs01_physics::{
    config::{
        ActuationMode, BoundaryConditionV1, DriverModeV1, DriverSpecV1, PhysicsInputV1, SetupV1,
        TireCompound, VehicleSpecV1, DEFAULT_SURFACE_GRIP,
    },
    curve::{
        AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
        DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1,
        PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    driver::DriverRegulatorParams,
    episode::{
        decode_replay_v6_to_episode_bundle, encode_episode_bundle_binary,
        export_episode_replay_v6, parse_episode_solve_request_lite, solve_episode_bundle,
        solve_episode_bundle_parallel, EpisodeBundle, EpisodeSolveRequest, EpisodeTerminationKind,
        EpisodeTrackSpec, EPISODE_BUNDLE_FLAG_IMPORTED_FILE, EPISODE_BUNDLE_HEADER_BYTES,
        EPISODE_BUNDLE_MAGIC, EPISODE_BUNDLE_VERSION,
    },
    feasibility::{
        evaluate_feasibility_and_slices, FeasibilityEvalRequest, ParameterRangeSpecV1,
    },
    frame_pack::FRAME_PAIR_SCALAR_COUNT,
    json_lite::{self, JsonWriter},
    replay::{unwrap_fs01_replay_v6, FS01_REPLAY_MAGIC},
    sweep::{
        self, CancellationToken, NumericSetupPath, SweepAxis, SweepMetric, SweepRequest,
        SweepResult, SweepRunStatus,
    },
    telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
    wire,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::{
    consistency_l2::{self, L2ConsistencyReport},
    oracle_l1::{self, parse_sha256sums, L1TruthReport, L1VerifyOptions, DEFAULT_ORACLE_DIR},
    v11_canonical_parity::{self, V11CanonicalVerifyReport},
};

pub const DEFAULT_CANONICAL_DIR: &str = "crates/fs01-parity-cli/golden/canonical-v1";
pub const CASES_SCHEMA_VERSION: &str = "fs01.l3_canonical_cases.v1";
pub const MANIFEST_SCHEMA_VERSION: &str = "fs01.l3_canonical_manifest.v1";

#[derive(Clone, Debug)]
pub struct L3CanonicalOptions {
    pub canonical_dir: String,
    pub oracle_dir: String,
}

impl Default for L3CanonicalOptions {
    fn default() -> Self {
        Self {
            canonical_dir: DEFAULT_CANONICAL_DIR.to_owned(),
            oracle_dir: DEFAULT_ORACLE_DIR.to_owned(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalEpisodeTrackSpecJson {
    pub id: String,
    pub label: String,
    pub vehicle: VehicleSpecV1,
    pub setup: SetupV1,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalEpisodeRequestJson {
    pub episode_epoch: u64,
    pub tracks: Vec<CanonicalEpisodeTrackSpecJson>,
    pub boundary: BoundaryConditionV1,
    pub excitation: Option<ExcitationFunctionsV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver: Option<DriverSpecV1>,
    pub step_hz: u32,
    pub seed: u64,
    pub chunk_samples: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalEpisodeCaseSpec {
    pub id: String,
    pub description: String,
    pub core: bool,
    pub request: CanonicalEpisodeRequestJson,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalReplayCaseSpec {
    pub id: String,
    pub input: PhysicsInputV1,
    pub step_hz: u32,
    pub seed: u64,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalFeasibilityCaseSpec {
    pub id: String,
    pub request: FeasibilityEvalRequest,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalSweepAxisSpec {
    pub path: String,
    pub start: f64,
    pub end: f64,
    pub count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalSweepCaseSpec {
    pub id: String,
    pub run_id: String,
    pub base: PhysicsInputV1,
    pub axes: [CanonicalSweepAxisSpec; 2],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalCasesFile {
    pub schema_version: String,
    pub episode_cases: Vec<CanonicalEpisodeCaseSpec>,
    pub replay_case: CanonicalReplayCaseSpec,
    pub feasibility_case: CanonicalFeasibilityCaseSpec,
    pub sweep_case: CanonicalSweepCaseSpec,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalTrackKeyScalars {
    pub t0_heave_mm: f64,
    pub t0_pitch_deg: f64,
    pub t0_roll_deg: f64,
    pub t0_sum_normal_n: f64,
    pub t_end_speed_kph: f64,
    pub peak_lat_g: f64,
    pub peak_long_g: f64,
    pub peak_roll_deg: f64,
    pub peak_pitch_deg: f64,
    pub max_downforce_n: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalTrackSummary {
    pub id: String,
    pub sample_count: usize,
    pub termination_kind: String,
    pub settling_time_s: Option<f64>,
    pub total_duration_s: f64,
    pub key_scalars: CanonicalTrackKeyScalars,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalEpisodeManifestEntry {
    pub id: String,
    pub core: bool,
    pub fs02_sha256: String,
    pub fs02_byte_length: usize,
    pub mode: String,
    pub track_count: usize,
    pub sample_hz: u32,
    pub step_hz: u32,
    pub tracks: Vec<CanonicalTrackSummary>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalReplaySummary {
    pub id: String,
    pub app_version: String,
    pub input_hash: String,
    pub sample_count: usize,
    pub replay_byte_length: usize,
    pub replay_sha256: String,
    pub decoded_fs02_byte_length: usize,
    pub decoded_fs02_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalFeasibilitySliceSummary {
    pub path: String,
    pub intervals: Vec<[f64; 2]>,
    pub best_approach_value: f64,
    pub min_violation_margin: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalFeasibilitySummary {
    pub id: String,
    pub feasible: bool,
    pub violation_ids: Vec<String>,
    pub slices: Vec<CanonicalFeasibilitySliceSummary>,
    pub report_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalSweepSummary {
    pub id: String,
    pub cells: usize,
    pub completed_count: usize,
    pub request_hash: String,
    pub parquet_rows: usize,
    pub parquet_columns: usize,
    pub metrics_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalManifestFile {
    pub schema_version: String,
    pub blessed_version: String,
    pub l1_truth_passed: bool,
    pub l1_checks_passed: usize,
    pub l2_consistency_passed: bool,
    pub l2_checks_passed: usize,
    pub cases_sha256: String,
    pub episode_cases: Vec<CanonicalEpisodeManifestEntry>,
    pub replay_summary: CanonicalReplaySummary,
    pub feasibility_summary: CanonicalFeasibilitySummary,
    pub sweep_summary: CanonicalSweepSummary,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L3BlessReport {
    pub command: &'static str,
    pub status: &'static str,
    pub canonical_dir: String,
    pub blessed_version: String,
    pub l1_checks_passed: usize,
    pub l2_checks_passed: usize,
    pub episode_cases_blessed: usize,
    pub cases_sha256: String,
    pub manifest_sha256: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L3EpisodeCaseCheck {
    pub id: String,
    pub core: bool,
    pub passed: bool,
    pub seq_eq_par: bool,
    pub fs02_sha256: String,
    pub fs02_byte_length: usize,
    pub tracks: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L3VerifyReport {
    pub command: &'static str,
    pub status: &'static str,
    pub canonical_dir: String,
    pub blessed_version: String,
    pub sha256sums_verified: bool,
    pub episode_cases_verified: usize,
    pub episode_cases_diverged: usize,
    pub replay_roundtrip_verified: bool,
    pub feasibility_verified: bool,
    pub sweep_verified: bool,
    pub v11_protocol_checks_passed: usize,
    pub episode_checks: Vec<L3EpisodeCaseCheck>,
    pub v11_protocol_report: V11CanonicalVerifyReport,
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn bump_curve(start: f64, end: f64, amp_mm: f64) -> PiecewiseCurveV1 {
    let mut seg = CurveSegmentV1::new(CurveSegmentKind::Bump);
    seg.amplitude = Some(amp_mm);
    PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: start, y: 0.0 },
            CurveKeyframeV1 { x: end, y: 0.0 },
        ],
        segments: vec![seg],
        clamp_outside: Some(false),
    }
}

fn all_wheel_bump_excitation(span_s: f64, start_s: f64, end_s: f64, amp_mm: f64) -> ExcitationFunctionsV1 {
    let curve = bump_curve(start_s, end_s, amp_mm);
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: span_s,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(curve.clone()),
                Some(curve.clone()),
                Some(curve.clone()),
                Some(curve),
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

fn left_curb_excitation(span_s: f64, start_s: f64, end_s: f64, amp_mm: f64) -> ExcitationFunctionsV1 {
    let curve = bump_curve(start_s, end_s, amp_mm);
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: span_s,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(curve.clone()), None, Some(curve), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

fn distance_left_kerb_excitation(
    span_m: f64,
    start_m: f64,
    end_m: f64,
    amp_mm: f64,
) -> ExcitationFunctionsV1 {
    let curve = bump_curve(start_m, end_m, amp_mm);
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: span_m,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(curve.clone()), None, Some(curve), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

pub fn default_canonical_cases_file() -> CanonicalCasesFile {
    let base_vehicle = VehicleSpecV1::f1_2026_default();
    let base_setup = SetupV1::f1_2026_default();

    let c1_level = CanonicalEpisodeCaseSpec {
        id: "level_static".to_owned(),
        description: "Level static equilibrium baseline".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 1,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 0.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: false,
            },
            excitation: None,
            driver: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        },
    };

    let c2_slope = CanonicalEpisodeCaseSpec {
        id: "slope_bank_parking".to_owned(),
        description: "8 deg pitch and 7 deg bank static parking equilibrium".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 2,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 0.0,
                target_lat_g: 0.0,
                slope_deg: 8.0,
                bank_deg: 7.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: false,
            },
            excitation: None,
            driver: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        },
    };

    let c3_cruise = CanonicalEpisodeCaseSpec {
        id: "high_speed_cruise_260".to_owned(),
        description: "260 km/h straight steady aerodynamic cruise".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 3,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 260.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: None,
            driver: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        },
    };

    let mut high_df_setup = base_setup;
    high_df_setup.aero_level = 100.0;
    high_df_setup.aero_balance = 45.0;
    high_df_setup.tire_compound = TireCompound::C5;
    high_df_setup.camber_shim_deg_f = -2.0;
    high_df_setup.camber_shim_deg_r = -1.2;
    let c4_corner_curb = CanonicalEpisodeCaseSpec {
        id: "corner_curb_impact_3p5g".to_owned(),
        description: "305 km/h 3.5G high-downforce steady corner with left curb impact".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 4,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: high_df_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 305.0,
                target_lat_g: 3.5,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(left_curb_excitation(0.35, 0.05, 0.30, 8.0)),
            driver: None,
            step_hz: 500,
            seed: 11,
            chunk_samples: 64,
        },
    };

    let brake_curve = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.15, y: 0.82 },
            CurveKeyframeV1 { x: 2.8, y: 0.82 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(true),
    };
    let c5_braking = CanonicalEpisodeCaseSpec {
        id: "heavy_braking_to_stop".to_owned(),
        description: "160 km/h heavy braking to full stop with attitude rebound".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 5,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 160.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: false,
            },
            excitation: Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 2.8,
                road: None,
                grip: None,
                aero: None,
                driver: Some(DriverInputChannelV1 {
                    steer_deg: None,
                    throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.8, 0.0)),
                    brake: Some(brake_curve),
                }),
            }),
            driver: None,
            step_hz: 500,
            seed: 12,
            chunk_samples: 64,
        },
    };

    let steer_curve = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.4, y: 4.0 },
            CurveKeyframeV1 { x: 1.2, y: -4.0 },
            CurveKeyframeV1 { x: 1.6, y: 0.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
        ],
        clamp_outside: Some(true),
    };
    let c6_s_curve = CanonicalEpisodeCaseSpec {
        id: "continuous_s_curve_steer".to_owned(),
        description: "140 km/h continuous S-curve steering switch".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 6,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 140.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 1.6,
                road: None,
                grip: None,
                aero: None,
                driver: Some(DriverInputChannelV1 {
                    steer_deg: Some(steer_curve),
                    throttle: None,
                    brake: None,
                }),
            }),
            driver: None,
            step_hz: 500,
            seed: 13,
            chunk_samples: 64,
        },
    };

    let mut stiff_setup = base_setup;
    stiff_setup.torsion_rate_f *= 1.25;
    stiff_setup.torsion_rate_r *= 1.25;
    stiff_setup.damper_rate_f *= 1.5;
    stiff_setup.damper_rate_r *= 1.5;
    let mut soft_setup = base_setup;
    soft_setup.torsion_rate_f *= 0.80;
    soft_setup.torsion_rate_r *= 0.80;
    soft_setup.damper_rate_f *= 0.45;
    soft_setup.damper_rate_r *= 0.45;
    let c7_dual_preset = CanonicalEpisodeCaseSpec {
        id: "dual_preset_stiff_vs_soft".to_owned(),
        description: "Dual-track stiff vs soft suspension preset comparison over 18 mm curb bump"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 7,
            tracks: vec![
                CanonicalEpisodeTrackSpecJson {
                    id: "stiff".to_owned(),
                    label: "Stiff".to_owned(),
                    vehicle: base_vehicle,
                    setup: stiff_setup,
                },
                CanonicalEpisodeTrackSpecJson {
                    id: "soft".to_owned(),
                    label: "Soft".to_owned(),
                    vehicle: base_vehicle,
                    setup: soft_setup,
                },
            ],
            boundary: BoundaryConditionV1 {
                speed_kph: 150.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(all_wheel_bump_excitation(0.35, 0.05, 0.30, 18.0)),
            driver: None,
            step_hz: 500,
            seed: 14,
            chunk_samples: 64,
        },
    };

    let mut cambered_setup = base_setup;
    cambered_setup.camber_shim_deg_f = -2.0;
    cambered_setup.camber_shim_deg_r = -1.2;
    let c8_camber = CanonicalEpisodeCaseSpec {
        id: "camber_shim_comparison".to_owned(),
        description: "Dual-track neutral vs negative camber shim comparison in 180 km/h 1.6G corner"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 8,
            tracks: vec![
                CanonicalEpisodeTrackSpecJson {
                    id: "neutral".to_owned(),
                    label: "Neutral".to_owned(),
                    vehicle: base_vehicle,
                    setup: base_setup,
                },
                CanonicalEpisodeTrackSpecJson {
                    id: "cambered".to_owned(),
                    label: "Cambered".to_owned(),
                    vehicle: base_vehicle,
                    setup: cambered_setup,
                },
            ],
            boundary: BoundaryConditionV1 {
                speed_kph: 180.0,
                target_lat_g: 1.6,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(all_wheel_bump_excitation(0.30, 0.05, 0.25, 12.0)),
            driver: None,
            step_hz: 500,
            seed: 15,
            chunk_samples: 64,
        },
    };

    let dist_curb = bump_curve(8.0, 24.0, 12.0);
    let c9_distance_x = CanonicalEpisodeCaseSpec {
        id: "distance_x_curb_crossing".to_owned(),
        description: "144 km/h DistanceX spatial curb crossing with cruise trim throttle".to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 9,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 144.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: false,
            },
            excitation: Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::DistanceX,
                span: 40.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::Left),
                    corners: [Some(dist_curb.clone()), None, Some(dist_curb), None],
                }),
                grip: None,
                aero: None,
                driver: None,
            }),
            driver: None,
            step_hz: 500,
            seed: 16,
            chunk_samples: 64,
        },
    };

    let grip_dip = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.05, y: 1.0 },
            CurveKeyframeV1 { x: 0.10, y: 0.72 },
            CurveKeyframeV1 { x: 0.28, y: 0.72 },
            CurveKeyframeV1 { x: 0.35, y: 1.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
        ],
        clamp_outside: Some(true),
    };
    let c10_grip_patch = CanonicalEpisodeCaseSpec {
        id: "asymmetric_grip_patch_corner".to_owned(),
        description: "140 km/h 1.0G steady corner crossing left asymmetric low-grip patch"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 10,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 140.0,
                target_lat_g: 1.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 0.40,
                road: None,
                grip: Some(DecoupledGripChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::Left),
                    corners: [Some(grip_dip.clone()), None, Some(grip_dip), None],
                }),
                aero: None,
                driver: None,
            }),
            driver: None,
            step_hz: 500,
            seed: 17,
            chunk_samples: 64,
        },
    };

    let mut aero_setup = base_setup;
    aero_setup.aero_level = 85.0;
    let mut cl_seg = CurveSegmentV1::new(CurveSegmentKind::Bump);
    cl_seg.amplitude = Some(0.25);
    let cl_gust = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.05, y: 1.0 },
            CurveKeyframeV1 { x: 0.30, y: 1.0 },
        ],
        segments: vec![cl_seg],
        clamp_outside: Some(false),
    };
    let cop_gust = bump_curve(0.05, 0.30, 4.0);
    let c11_aero_gust = CanonicalEpisodeCaseSpec {
        id: "aero_gust_and_cop_shift".to_owned(),
        description: "220 km/h straight cruise with downforce clScale gust and aero CoP shift"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 11,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: aero_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 220.0,
                target_lat_g: 0.0,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 0.40,
                road: None,
                grip: None,
                aero: Some(AeroDisturbanceChannelV1 {
                    cl_scale: Some(cl_gust),
                    cop_delta_pct: Some(cop_gust),
                }),
                driver: None,
            }),
            driver: None,
            step_hz: 500,
            seed: 18,
            chunk_samples: 64,
        },
    };

    let mut swapped_vehicle = base_vehicle;
    swapped_vehicle.front_suspension.cartridge.actuation_mode = ActuationMode::Pullrod;
    swapped_vehicle.rear_suspension.cartridge.actuation_mode = ActuationMode::Pushrod;
    let c12_pull_push_template = CanonicalEpisodeCaseSpec {
        id: "pullrod_front_pushrod_rear_template".to_owned(),
        description: "Dual-track Pushrod-F/Pullrod-R vs Pullrod-F/Pushrod-R template comparison in 160 km/h 1.2G corner"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 12,
            tracks: vec![
                CanonicalEpisodeTrackSpecJson {
                    id: "default".to_owned(),
                    label: "Pushrod-F / Pullrod-R".to_owned(),
                    vehicle: base_vehicle,
                    setup: base_setup,
                },
                CanonicalEpisodeTrackSpecJson {
                    id: "swapped".to_owned(),
                    label: "Pullrod-F / Pushrod-R".to_owned(),
                    vehicle: swapped_vehicle,
                    setup: base_setup,
                },
            ],
            boundary: BoundaryConditionV1 {
                speed_kph: 160.0,
                target_lat_g: 1.2,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(all_wheel_bump_excitation(0.35, 0.05, 0.30, 14.0)),
            driver: None,
            step_hz: 500,
            seed: 19,
            chunk_samples: 64,
        },
    };

    let f1_benchmark_driver = DriverSpecV1 {
        mode: DriverModeV1::F1Benchmark,
        params: DriverRegulatorParams::f1_benchmark(),
    };
    let c13_f1_benchmark_corner_kerb_rescue = CanonicalEpisodeCaseSpec {
        id: "c13_f1_benchmark_corner_kerb_rescue".to_owned(),
        description: "200 km/h 1.8G steady corner with 22 mm DistanceX left kerb strike rescued by F1Benchmark closed-loop driver"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 13,
            tracks: vec![CanonicalEpisodeTrackSpecJson {
                id: "base".to_owned(),
                label: "Base".to_owned(),
                vehicle: base_vehicle,
                setup: base_setup,
            }],
            boundary: BoundaryConditionV1 {
                speed_kph: 200.0,
                target_lat_g: 1.8,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(distance_left_kerb_excitation(25.0, 8.0, 11.0, 22.0)),
            driver: Some(f1_benchmark_driver),
            step_hz: 500,
            seed: 20,
            chunk_samples: 64,
        },
    };

    let mut soft_corner_setup = base_setup;
    soft_corner_setup.torsion_rate_f *= 0.85;
    soft_corner_setup.torsion_rate_r *= 0.85;
    soft_corner_setup.damper_rate_f *= 0.65;
    soft_corner_setup.damper_rate_r *= 0.65;
    let c14_kerb = bump_curve(0.08, 0.28, 14.0);
    let c14_steer_pulse = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.14, y: 0.0 },
            CurveKeyframeV1 { x: 0.28, y: 1.0 },
            CurveKeyframeV1 { x: 0.42, y: 0.0 },
            CurveKeyframeV1 { x: 0.65, y: 0.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
        ],
        clamp_outside: Some(false),
    };
    let c14_brake_pulse = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.24, y: 0.0 },
            CurveKeyframeV1 { x: 0.36, y: 0.18 },
            CurveKeyframeV1 { x: 0.48, y: 0.0 },
            CurveKeyframeV1 { x: 0.65, y: 0.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
        ],
        clamp_outside: Some(false),
    };
    let custom_driver = DriverSpecV1 {
        mode: DriverModeV1::Custom,
        params: DriverRegulatorParams {
            preview_time_s: 0.35,
            yaw_damping_ratio: 1.05,
            actuator_lag_s: 0.045,
            max_steer_rate_deg_s: 650.0,
            speed_time_constant_s: 0.75,
        },
    };
    let c14_custom_driver_dual_setup_corner = CanonicalEpisodeCaseSpec {
        id: "c14_custom_driver_dual_setup_corner".to_owned(),
        description: "Dual-track stiff vs soft custom closed-loop driver comparison in 180 km/h 1.4G corner with TimeT left kerb, steer and brake pulses"
            .to_owned(),
        core: true,
        request: CanonicalEpisodeRequestJson {
            episode_epoch: 14,
            tracks: vec![
                CanonicalEpisodeTrackSpecJson {
                    id: "stiff".to_owned(),
                    label: "Stiff".to_owned(),
                    vehicle: base_vehicle,
                    setup: stiff_setup,
                },
                CanonicalEpisodeTrackSpecJson {
                    id: "soft".to_owned(),
                    label: "Soft".to_owned(),
                    vehicle: base_vehicle,
                    setup: soft_corner_setup,
                },
            ],
            boundary: BoundaryConditionV1 {
                speed_kph: 180.0,
                target_lat_g: 1.4,
                slope_deg: 0.0,
                bank_deg: 0.0,
                surface_grip: DEFAULT_SURFACE_GRIP,
                speed_hold: true,
            },
            excitation: Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 0.65,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::Left),
                    corners: [Some(c14_kerb.clone()), None, Some(c14_kerb), None],
                }),
                grip: None,
                aero: None,
                driver: Some(DriverInputChannelV1 {
                    steer_deg: Some(c14_steer_pulse),
                    throttle: None,
                    brake: Some(c14_brake_pulse),
                }),
            }),
            driver: Some(custom_driver),
            step_hz: 500,
            seed: 21,
            chunk_samples: 64,
        },
    };

    let mut replay_input = PhysicsInputV1::f1_2026_default();
    replay_input.boundary.speed_kph = 200.0;
    replay_input.boundary.target_lat_g = 1.8;
    replay_input.boundary.speed_hold = true;
    replay_input.driver = f1_benchmark_driver;
    replay_input.excitation = Some(distance_left_kerb_excitation(25.0, 8.0, 11.0, 22.0));
    let replay_case = CanonicalReplayCaseSpec {
        id: "replay_v6_roundtrip".to_owned(),
        input: replay_input,
        step_hz: 500,
        seed: 42,
        created_at: "2026-12-10T00:00:00Z".to_owned(),
    };

    let feasibility_case = CanonicalFeasibilityCaseSpec {
        id: "feasibility_1d_slices".to_owned(),
        request: FeasibilityEvalRequest {
            input: PhysicsInputV1::f1_2026_default(),
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "setup.torsionRateF".to_owned(),
                    min: 600.0,
                    max: 3200.0,
                },
                ParameterRangeSpecV1 {
                    path: "boundary.speedKph".to_owned(),
                    min: 0.0,
                    max: 320.0,
                },
                ParameterRangeSpecV1 {
                    path: "vehicle.frontSuspension.lowerFrontInner.y".to_owned(),
                    min: 0.05,
                    max: 0.35,
                },
            ],
        },
    };

    let mut sweep_base = PhysicsInputV1::f1_2026_default();
    sweep_base.excitation = Some(all_wheel_bump_excitation(0.25, 0.0, 0.25, 10.0));
    let sweep_case = CanonicalSweepCaseSpec {
        id: "sweep_16x16_summary".to_owned(),
        run_id: "canonical-v1-sweep-16x16".to_owned(),
        base: sweep_base,
        axes: [
            CanonicalSweepAxisSpec {
                path: NumericSetupPath::TorsionRateF.as_str().to_owned(),
                start: 1000.0,
                end: 2000.0,
                count: 16,
            },
            CanonicalSweepAxisSpec {
                path: NumericSetupPath::TorsionRateR.as_str().to_owned(),
                start: 1200.0,
                end: 2200.0,
                count: 16,
            },
        ],
    };

    CanonicalCasesFile {
        schema_version: CASES_SCHEMA_VERSION.to_owned(),
        episode_cases: vec![
            c1_level,
            c2_slope,
            c3_cruise,
            c4_corner_curb,
            c5_braking,
            c6_s_curve,
            c7_dual_preset,
            c8_camber,
            c9_distance_x,
            c10_grip_patch,
            c11_aero_gust,
            c12_pull_push_template,
            c13_f1_benchmark_corner_kerb_rescue,
            c14_custom_driver_dual_setup_corner,
        ],
        replay_case,
        feasibility_case,
        sweep_case,
    }
}

fn extract_track_key_scalars(telemetry_f64: &[f64], sample_count: usize) -> CanonicalTrackKeyScalars {
    if sample_count == 0 || telemetry_f64.len() < sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT {
        return CanonicalTrackKeyScalars {
            t0_heave_mm: 0.0,
            t0_pitch_deg: 0.0,
            t0_roll_deg: 0.0,
            t0_sum_normal_n: 0.0,
            t_end_speed_kph: 0.0,
            peak_lat_g: 0.0,
            peak_long_g: 0.0,
            peak_roll_deg: 0.0,
            peak_pitch_deg: 0.0,
            max_downforce_n: 0.0,
        };
    }
    let s0 = &telemetry_f64[0..TELEMETRY_SAMPLE_SCALAR_COUNT];
    let last_off = (sample_count - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT;
    let s_end = &telemetry_f64[last_off..last_off + TELEMETRY_SAMPLE_SCALAR_COUNT];
    let t0_sum_normal_n = s0[12] + s0[13] + s0[14] + s0[15];
    let mut peak_lat_g = 0.0_f64;
    let mut peak_long_g = 0.0_f64;
    let mut peak_roll_deg = 0.0_f64;
    let mut peak_pitch_deg = 0.0_f64;
    let mut max_downforce_n = 0.0_f64;
    for idx in 0..sample_count {
        let base = idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let row = &telemetry_f64[base..base + TELEMETRY_SAMPLE_SCALAR_COUNT];
        peak_pitch_deg = peak_pitch_deg.max(row[6].abs());
        peak_roll_deg = peak_roll_deg.max(row[7].abs());
        peak_long_g = peak_long_g.max(row[49].abs());
        peak_lat_g = peak_lat_g.max(row[50].abs());
        max_downforce_n = max_downforce_n.max(row[54]);
    }
    CanonicalTrackKeyScalars {
        t0_heave_mm: s0[5],
        t0_pitch_deg: s0[6],
        t0_roll_deg: s0[7],
        t0_sum_normal_n,
        t_end_speed_kph: s_end[44],
        peak_lat_g,
        peak_long_g,
        peak_roll_deg,
        peak_pitch_deg,
        max_downforce_n,
    }
}

fn assert_closed_loop_driver_telemetry_nonzero(
    label: &str,
    telemetry_f64: &[f64],
    sample_count: usize,
) -> Result<(), String> {
    if sample_count == 0 || telemetry_f64.len() < sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT {
        return Err(format!("{label}: telemetry slice shorter than sampleCount * 87"));
    }
    let mut max_abs_steer_corr = 0.0_f64;
    let mut max_abs_pedal_corr = 0.0_f64;
    let mut max_abs_lat_drift = 0.0_f64;
    for sample_idx in 0..sample_count {
        let base = sample_idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let steer_corr = telemetry_f64[base + 84];
        let pedal_corr = telemetry_f64[base + 85];
        let lat_drift = telemetry_f64[base + 86];
        if !steer_corr.is_finite() || !pedal_corr.is_finite() || !lat_drift.is_finite() {
            return Err(format!(
                "{label}: non-finite closed-loop driver telemetry at sample {sample_idx}"
            ));
        }
        max_abs_steer_corr = max_abs_steer_corr.max(steer_corr.abs());
        max_abs_pedal_corr = max_abs_pedal_corr.max(pedal_corr.abs());
        max_abs_lat_drift = max_abs_lat_drift.max(lat_drift.abs());
    }
    if max_abs_steer_corr <= 1e-6 || max_abs_pedal_corr <= 1e-6 || max_abs_lat_drift <= 1e-6 {
        return Err(format!(
            "{label}: closed-loop telemetry slots 84..=86 must be non-zero (steer={max_abs_steer_corr:.3e}, pedal={max_abs_pedal_corr:.3e}, drift={max_abs_lat_drift:.3e})"
        ));
    }
    Ok(())
}

fn solve_episode_case(
    case: &CanonicalEpisodeCaseSpec,
) -> Result<(EpisodeBundle, Vec<u8>, bool), String> {
    let req_json = serde_json::to_string(&case.request)
        .map_err(|e| format!("{}: cannot serialize request json: {e}", case.id))?;
    let jval = json_lite::parse(&req_json)
        .map_err(|e| format!("{}: json_lite parse failed: {}", case.id, e.message))?;
    let req = parse_episode_solve_request_lite(&jval)
        .map_err(|e| format!("{}: parse_episode_solve_request_lite failed: {}", case.id, e.message))?;
    let seq = solve_episode_bundle(&req)
        .map_err(|e| format!("{}: solve_episode_bundle failed: {}", case.id, e.message))?;
    let par = solve_episode_bundle_parallel(&req)
        .map_err(|e| format!("{}: solve_episode_bundle_parallel failed: {}", case.id, e.message))?;
    let seq_bytes = encode_episode_bundle_binary(&seq);
    let par_bytes = encode_episode_bundle_binary(&par);
    let seq_eq_par = seq_bytes == par_bytes;
    if !seq_eq_par {
        return Err(format!(
            "{}: sequential vs parallel FS02 byte mismatch",
            case.id
        ));
    }
    if seq.any_diverged() {
        return Err(format!("{}: episode diverged unexpectedly", case.id));
    }
    for tr in &seq.tracks {
        if matches!(
            tr.termination_kind,
            EpisodeTerminationKind::Diverged
                | EpisodeTerminationKind::DepartedCutoff
                | EpisodeTerminationKind::UnsettledTailCap
                | EpisodeTerminationKind::GlobalTimeCap
        ) {
            return Err(format!(
                "{}/{}: unexpected termination kind {:?}",
                case.id, tr.id, tr.termination_kind
            ));
        }
        if req.driver.mode != DriverModeV1::OpenLoopHold {
            assert_closed_loop_driver_telemetry_nonzero(
                &format!("{}/{}", case.id, tr.id),
                &tr.telemetry_f64,
                tr.sample_count,
            )?;
        }
    }
    Ok((seq, seq_bytes, seq_eq_par))
}

fn build_episode_manifest_entry(
    case: &CanonicalEpisodeCaseSpec,
    bundle: &EpisodeBundle,
    fs02_bytes: &[u8],
) -> CanonicalEpisodeManifestEntry {
    let tracks = bundle
        .tracks
        .iter()
        .map(|tr| CanonicalTrackSummary {
            id: tr.id.clone(),
            sample_count: tr.sample_count,
            termination_kind: tr.termination_kind.as_str().to_owned(),
            settling_time_s: tr.settling_time_s,
            total_duration_s: tr.total_duration_s,
            key_scalars: extract_track_key_scalars(&tr.telemetry_f64, tr.sample_count),
        })
        .collect();
    CanonicalEpisodeManifestEntry {
        id: case.id.clone(),
        core: case.core,
        fs02_sha256: sha256_hex(fs02_bytes),
        fs02_byte_length: fs02_bytes.len(),
        mode: bundle.mode.as_str().to_owned(),
        track_count: bundle.tracks.len(),
        sample_hz: bundle.sample_hz,
        step_hz: bundle.step_hz,
        tracks,
    }
}

struct Fs02SingleTrackPayload<'a> {
    payload: &'a [u8],
    frame_words: usize,
    telemetry_words: usize,
    sample_hz: u32,
    step_hz: u32,
}

fn extract_fs02_single_track_payload(
    bytes: &[u8],
    require_imported_flag: bool,
) -> Result<Fs02SingleTrackPayload<'_>, String> {
    if bytes.len() < EPISODE_BUNDLE_HEADER_BYTES {
        return Err("FS02 bundle shorter than 48-byte header".to_owned());
    }
    if bytes[0..4] != EPISODE_BUNDLE_MAGIC {
        return Err("FS02 magic mismatch".to_owned());
    }
    let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    if version != EPISODE_BUNDLE_VERSION {
        return Err(format!("unexpected FS02 version {version}"));
    }
    let track_count = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
    let frame_words_per_sample = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
    let telemetry_words_per_sample = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
    let sample_hz = u32::from_le_bytes(bytes[20..24].try_into().unwrap());
    let step_hz = u32::from_le_bytes(bytes[24..28].try_into().unwrap());
    let flags = u32::from_le_bytes(bytes[28..32].try_into().unwrap());
    let payload_byte_offset = u32::from_le_bytes(bytes[36..40].try_into().unwrap()) as usize;
    let total_frame_words = u32::from_le_bytes(bytes[40..44].try_into().unwrap()) as usize;
    let total_telemetry_words = u32::from_le_bytes(bytes[44..48].try_into().unwrap()) as usize;
    if track_count != 1 {
        return Err(format!("expected single-track FS02, got {track_count}"));
    }
    if frame_words_per_sample != FRAME_PAIR_SCALAR_COUNT
        || telemetry_words_per_sample != TELEMETRY_SAMPLE_SCALAR_COUNT
    {
        return Err("FS02 frame/telemetry scalar count mismatch".to_owned());
    }
    if require_imported_flag && (flags & EPISODE_BUNDLE_FLAG_IMPORTED_FILE) == 0 {
        return Err("decoded FS02 missing imported-file flag".to_owned());
    }
    if payload_byte_offset < EPISODE_BUNDLE_HEADER_BYTES || (payload_byte_offset & 7) != 0 {
        return Err("FS02 invalid payload byte offset".to_owned());
    }
    let expected_len = payload_byte_offset
        .checked_add(
            total_frame_words
                .checked_add(total_telemetry_words)
                .and_then(|w| w.checked_mul(8))
                .ok_or_else(|| "FS02 payload size overflow".to_owned())?,
        )
        .ok_or_else(|| "FS02 total byte length overflow".to_owned())?;
    if bytes.len() != expected_len {
        return Err(format!(
            "FS02 byte length mismatch: expected {expected_len}, actual {}",
            bytes.len()
        ));
    }
    Ok(Fs02SingleTrackPayload {
        payload: &bytes[payload_byte_offset..],
        frame_words: total_frame_words,
        telemetry_words: total_telemetry_words,
        sample_hz,
        step_hz,
    })
}

fn evaluate_replay_case(
    case: &CanonicalReplayCaseSpec,
    app_version: &str,
) -> Result<CanonicalReplaySummary, String> {
    let exported = export_episode_replay_v6(
        &case.input,
        case.step_hz,
        case.seed,
        app_version,
        &case.created_at,
    )
    .map_err(|e| format!("{}: export_episode_replay_v6 failed: {}", case.id, e.message))?;
    if !exported.bytes.starts_with(&FS01_REPLAY_MAGIC) || exported.sample_count <= 1 {
        return Err(format!("{}: invalid exported FS01RPL6 container", case.id));
    }
    let (_hdr, embedded_fs02) = unwrap_fs01_replay_v6(&exported.bytes)
        .map_err(|e| format!("{}: unwrap_fs01_replay_v6 failed: {}", case.id, e.message()))?;
    let decoded = decode_replay_v6_to_episode_bundle(&exported.bytes, 99)
        .map_err(|e| format!("{}: decode_replay_v6 failed: {}", case.id, e.message))?;
    let raw = extract_fs02_single_track_payload(embedded_fs02, false)
        .map_err(|e| format!("{}: embedded FS02 invalid: {e}", case.id))?;
    let dec = extract_fs02_single_track_payload(&decoded, true)
        .map_err(|e| format!("{}: decoded FS02 invalid: {e}", case.id))?;
    if raw.frame_words != dec.frame_words
        || raw.telemetry_words != dec.telemetry_words
        || raw.sample_hz != dec.sample_hz
        || raw.step_hz != dec.step_hz
        || raw.payload != dec.payload
    {
        return Err(format!(
            "{}: embedded vs decoded FS02 payload mismatch",
            case.id
        ));
    }

    let direct_req = EpisodeSolveRequest {
        episode_epoch: 0,
        tracks: vec![EpisodeTrackSpec {
            id: "main".to_owned(),
            label: "Main".to_owned(),
            vehicle: case.input.vehicle,
            setup: case.input.setup,
        }],
        boundary: case.input.boundary.normalized(),
        excitation: case.input.excitation.clone(),
        driver: case.input.driver,
        step_hz: case.step_hz,
        seed: case.seed,
        chunk_samples: 64,
    };
    let direct = solve_episode_bundle(&direct_req)
        .map_err(|e| format!("{}: reference solve_episode_bundle failed: {}", case.id, e.message))?;
    let direct_track = direct
        .tracks
        .first()
        .ok_or_else(|| format!("{}: missing reference track", case.id))?;
    if direct_track.sample_count != exported.sample_count {
        return Err(format!(
            "{}: replay sample count {} != reference {}",
            case.id, exported.sample_count, direct_track.sample_count
        ));
    }
    let expected_f_words = direct_track.sample_count * FRAME_PAIR_SCALAR_COUNT;
    let expected_t_words = direct_track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
    if dec.frame_words != expected_f_words || dec.telemetry_words != expected_t_words {
        return Err(format!(
            "{}: decoded word counts ({}, {}) != reference ({expected_f_words}, {expected_t_words})",
            case.id, dec.frame_words, dec.telemetry_words
        ));
    }
    for sample_idx in 0..direct_track.sample_count {
        let base_word = sample_idx * FRAME_PAIR_SCALAR_COUNT;
        for slot in 0..FRAME_PAIR_SCALAR_COUNT {
            let word_idx = base_word + slot;
            let byte_off = word_idx * 8;
            let actual = f64::from_le_bytes(dec.payload[byte_off..byte_off + 8].try_into().unwrap());
            let expected = direct_track.frames_f64[word_idx];
            if actual.to_bits() != expected.to_bits() {
                return Err(format!(
                    "{}: frame payload mismatch at sample {sample_idx} slot {slot}: actual={actual:?} expected={expected:?}",
                    case.id
                ));
            }
        }
    }
    let tel_byte_base = expected_f_words * 8;
    for sample_idx in 0..direct_track.sample_count {
        let base_word = sample_idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
        for slot in 0..TELEMETRY_SAMPLE_SCALAR_COUNT {
            let word_idx = base_word + slot;
            let byte_off = tel_byte_base + word_idx * 8;
            let actual = f64::from_le_bytes(dec.payload[byte_off..byte_off + 8].try_into().unwrap());
            let expected = direct_track.telemetry_f64[word_idx];
            if actual.to_bits() != expected.to_bits() {
                return Err(format!(
                    "{}: telemetry payload mismatch at sample {sample_idx} slot {slot}: actual={actual:?} expected={expected:?}",
                    case.id
                ));
            }
        }
    }
    if case.input.driver.mode == DriverModeV1::OpenLoopHold {
        return Err(format!(
            "{}: canonical replay_case must exercise a closed-loop driver mode",
            case.id
        ));
    }
    assert_closed_loop_driver_telemetry_nonzero(
        &case.id,
        &direct_track.telemetry_f64,
        direct_track.sample_count,
    )?;
    Ok(CanonicalReplaySummary {
        id: case.id.clone(),
        app_version: app_version.to_owned(),
        input_hash: exported.input_hash,
        sample_count: exported.sample_count,
        replay_byte_length: exported.bytes.len(),
        replay_sha256: sha256_hex(&exported.bytes),
        decoded_fs02_byte_length: decoded.len(),
        decoded_fs02_sha256: sha256_hex(&decoded),
    })
}

fn evaluate_feasibility_case(
    case: &CanonicalFeasibilityCaseSpec,
) -> Result<CanonicalFeasibilitySummary, String> {
    let req_json = serde_json::to_string(&case.request)
        .map_err(|e| format!("{}: cannot serialize feasibility request: {e}", case.id))?;
    let val = json_lite::parse(&req_json)
        .map_err(|e| format!("{}: json_lite parse failed: {}", case.id, e.message))?;
    let parsed_req = wire::parse_feasibility_eval_request_lite(&val)
        .map_err(|e| format!("{}: parse_feasibility_eval_request_lite: {}", case.id, e.message))?;
    let report = evaluate_feasibility_and_slices(&parsed_req);
    let mut w = JsonWriter::with_capacity(2048);
    wire::write_feasibility_report_json(&mut w, &report);
    let wire_json = w.finish();
    Ok(CanonicalFeasibilitySummary {
        id: case.id.clone(),
        feasible: report.feasible,
        violation_ids: report.violations.iter().map(|v| v.id.clone()).collect(),
        slices: report
            .slices
            .iter()
            .map(|s| CanonicalFeasibilitySliceSummary {
                path: s.path.clone(),
                intervals: s.intervals.clone(),
                best_approach_value: s.best_approach_value,
                min_violation_margin: s.min_violation_margin,
            })
            .collect(),
        report_sha256: sha256_hex(wire_json.as_bytes()),
    })
}

fn parse_numeric_setup_path(path: &str) -> Result<NumericSetupPath, String> {
    NumericSetupPath::ALL
        .iter()
        .copied()
        .find(|p| p.as_str() == path)
        .ok_or_else(|| format!("unknown sweep NumericSetupPath: {path}"))
}

fn sweep_metrics_sha256(result: &SweepResult) -> String {
    let mut hasher = Sha256::new();
    for &st in &result.cell_status {
        hasher.update(st.to_le_bytes());
    }
    hasher.update(&result.cell_outcome);
    for series in &result.metrics {
        hasher.update(series.metric.as_str().as_bytes());
        for &val in &series.values {
            hasher.update(val.to_bits().to_le_bytes());
        }
    }
    for trim in &result.cell_trim {
        hasher.update(trim.achieved_lat_g.to_bits().to_le_bytes());
        hasher.update(trim.max_lat_g.to_bits().to_le_bytes());
    }
    hex::encode(hasher.finalize())
}

fn evaluate_sweep_case(case: &CanonicalSweepCaseSpec) -> Result<CanonicalSweepSummary, String> {
    let ax0 = SweepAxis {
        path: parse_numeric_setup_path(&case.axes[0].path)?,
        start: case.axes[0].start,
        end: case.axes[0].end,
        count: case.axes[0].count,
    };
    let ax1 = SweepAxis {
        path: parse_numeric_setup_path(&case.axes[1].path)?,
        start: case.axes[1].start,
        end: case.axes[1].end,
        count: case.axes[1].count,
    };
    let req = SweepRequest {
        run_id: case.run_id.clone(),
        base: case.base.clone(),
        axes: [ax0, ax1],
        metrics: SweepMetric::ALL.to_vec(),
        step_hz: 500,
        seed: 0,
    };
    let token = CancellationToken::new();
    let seq = sweep::run_sequential(&req, &token)
        .map_err(|e| format!("{}: run_sequential failed: {}", case.id, e.message))?;
    let par = sweep::run_native(&req, &token)
        .map_err(|e| format!("{}: run_native failed: {}", case.id, e.message))?;
    if seq.status != SweepRunStatus::Completed || par.status != SweepRunStatus::Completed {
        return Err(format!("{}: sweep did not complete", case.id));
    }
    let seq_digest = sweep_metrics_sha256(&seq);
    let par_digest = sweep_metrics_sha256(&par);
    if seq_digest != par_digest {
        return Err(format!(
            "{}: sequential vs parallel sweep metrics mismatch",
            case.id
        ));
    }
    let batch = sweep::parquet_batch(&seq)
        .map_err(|e| format!("{}: parquet_batch failed: {}", case.id, e.message))?;
    Ok(CanonicalSweepSummary {
        id: case.id.clone(),
        cells: seq.cell_status.len(),
        completed_count: seq.completed_count,
        request_hash: seq.sweep_request_hash,
        parquet_rows: batch.num_rows(),
        parquet_columns: batch.num_columns(),
        metrics_sha256: seq_digest,
    })
}

fn parse_semver_part(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if part.len() > 1 && part.starts_with('0') {
        return None;
    }
    part.parse::<u64>().ok()
}

fn parse_semver_triple(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.');
    let major = parse_semver_part(parts.next()?)?;
    let minor = parse_semver_part(parts.next()?)?;
    let patch = parse_semver_part(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn validate_blessed_version_compatibility(
    blessed_version: &str,
    replay_app_version: &str,
    current_version: &str,
) -> Result<(), String> {
    let blessed = parse_semver_triple(blessed_version)
        .ok_or_else(|| format!("invalid manifest.blessedVersion semver: {blessed_version}"))?;
    let current = parse_semver_triple(current_version)
        .ok_or_else(|| format!("invalid current package semver: {current_version}"))?;
    if blessed_version != replay_app_version {
        return Err(format!(
            "manifest.blessedVersion ({blessed_version}) must equal manifest.replaySummary.appVersion ({replay_app_version})"
        ));
    }
    if blessed.0 != current.0 || blessed.1 != current.1 {
        return Err(format!(
            "manifest.blessedVersion ({blessed_version}) contract generation differs from current ({current_version})"
        ));
    }
    if blessed > current {
        return Err(format!(
            "manifest.blessedVersion ({blessed_version}) exceeds current ({current_version})"
        ));
    }
    Ok(())
}

pub fn verify_canonical_sha256sums(canonical_dir: &Path) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let sums_path = canonical_dir.join("SHA256SUMS");
    let sums_text = fs::read_to_string(&sums_path)
        .map_err(|e| format!("cannot read {}: {e}", sums_path.display()))?;
    let expected_map = parse_sha256sums(&sums_text)?;
    for required in ["cases.json", "manifest.json"] {
        if !expected_map.contains_key(required) {
            return Err(format!("SHA256SUMS missing required entry {required}"));
        }
    }
    let mut loaded = BTreeMap::new();
    for (name, expected_hash) in expected_map {
        let file_path = canonical_dir.join(&name);
        let bytes = fs::read(&file_path)
            .map_err(|e| format!("cannot read {}: {e}", file_path.display()))?;
        let actual_hash = sha256_hex(&bytes);
        if actual_hash != expected_hash {
            return Err(format!(
                "{name}: sha256 mismatch expected={expected_hash} actual={actual_hash}"
            ));
        }
        loaded.insert(name, bytes);
    }
    Ok(loaded)
}

pub fn bless_with_gate<F1, F2>(
    options: &L3CanonicalOptions,
    run_l1: F1,
    run_l2: F2,
) -> Result<L3BlessReport, String>
where
    F1: FnOnce() -> L1TruthReport,
    F2: FnOnce() -> L2ConsistencyReport,
{
    let l1_report = run_l1();
    if l1_report.status != "pass"
        || l1_report.summary.failed_checks != 0
        || l1_report.summary.passed_checks == 0
    {
        return Err(format!(
            "bless-l3-canonical refused: L1 truth check failed ({}/{} passed, {} failed)",
            l1_report.summary.passed_checks,
            l1_report.summary.total_checks,
            l1_report.summary.failed_checks
        ));
    }

    let l2_report = run_l2();
    if l2_report.status != "pass"
        || l2_report.summary.failed_checks != 0
        || l2_report.summary.passed_checks == 0
    {
        return Err(format!(
            "bless-l3-canonical refused: L2 consistency check failed ({}/{} passed, {} failed)",
            l2_report.summary.passed_checks,
            l2_report.summary.total_checks,
            l2_report.summary.failed_checks
        ));
    }

    let default_cases = default_canonical_cases_file();
    let mut text = serde_json::to_string_pretty(&default_cases)
        .map_err(|e| format!("cannot encode default cases.json: {e}"))?;
    text.push('\n');
    let cases_bytes = text.into_bytes();

    let cases: CanonicalCasesFile = serde_json::from_slice(&cases_bytes)
        .map_err(|e| format!("invalid default cases.json: {e}"))?;
    if cases.schema_version != CASES_SCHEMA_VERSION {
        return Err(format!(
            "unexpected cases.json schemaVersion {}, expected {CASES_SCHEMA_VERSION}",
            cases.schema_version
        ));
    }
    if cases.episode_cases.len() < 14 {
        return Err(format!(
            "cases.json must define at least 14 episodeCases, found {}",
            cases.episode_cases.len()
        ));
    }

    let mut episode_entries = Vec::with_capacity(cases.episode_cases.len());
    for case in &cases.episode_cases {
        let (bundle, fs02_bytes, _) = solve_episode_case(case)?;
        episode_entries.push(build_episode_manifest_entry(case, &bundle, &fs02_bytes));
    }

    let app_version = env!("CARGO_PKG_VERSION");
    let replay_summary = evaluate_replay_case(&cases.replay_case, app_version)?;
    let feasibility_summary = evaluate_feasibility_case(&cases.feasibility_case)?;
    let sweep_summary = evaluate_sweep_case(&cases.sweep_case)?;

    let cases_sha256 = sha256_hex(&cases_bytes);
    let manifest = CanonicalManifestFile {
        schema_version: MANIFEST_SCHEMA_VERSION.to_owned(),
        blessed_version: app_version.to_owned(),
        l1_truth_passed: true,
        l1_checks_passed: l1_report.summary.passed_checks,
        l2_consistency_passed: true,
        l2_checks_passed: l2_report.summary.passed_checks,
        cases_sha256: cases_sha256.clone(),
        episode_cases: episode_entries,
        replay_summary,
        feasibility_summary,
        sweep_summary,
    };

    let mut manifest_text = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("cannot encode manifest.json: {e}"))?;
    manifest_text.push('\n');
    let manifest_bytes = manifest_text.as_bytes();
    let manifest_sha256 = sha256_hex(manifest_bytes);

    let sums_text = format!("{cases_sha256}  cases.json\n{manifest_sha256}  manifest.json\n");

    let dir = PathBuf::from(&options.canonical_dir);
    fs::create_dir_all(&dir)
        .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;

    let cases_path = dir.join("cases.json");
    fs::write(&cases_path, &cases_bytes)
        .map_err(|e| format!("cannot write {}: {e}", cases_path.display()))?;

    let manifest_path = dir.join("manifest.json");
    fs::write(&manifest_path, manifest_bytes)
        .map_err(|e| format!("cannot write {}: {e}", manifest_path.display()))?;

    let sums_path = dir.join("SHA256SUMS");
    fs::write(&sums_path, sums_text.as_bytes())
        .map_err(|e| format!("cannot write {}: {e}", sums_path.display()))?;

    Ok(L3BlessReport {
        command: "bless-l3-canonical",
        status: "pass",
        canonical_dir: options.canonical_dir.clone(),
        blessed_version: manifest.blessed_version,
        l1_checks_passed: manifest.l1_checks_passed,
        l2_checks_passed: manifest.l2_checks_passed,
        episode_cases_blessed: manifest.episode_cases.len(),
        cases_sha256,
        manifest_sha256,
    })
}

pub fn bless(options: &L3CanonicalOptions) -> Result<L3BlessReport, String> {
    let l1_opts = L1VerifyOptions {
        oracle_dir: options.oracle_dir.clone(),
    };
    bless_with_gate(
        options,
        || oracle_l1::verify(&l1_opts),
        consistency_l2::verify,
    )
}

pub fn verify(options: &L3CanonicalOptions) -> Result<L3VerifyReport, String> {
    let dir = PathBuf::from(&options.canonical_dir);
    let files = verify_canonical_sha256sums(&dir)?;
    let cases_bytes = files
        .get("cases.json")
        .ok_or_else(|| "SHA256SUMS missing cases.json".to_owned())?;
    let manifest_bytes = files
        .get("manifest.json")
        .ok_or_else(|| "SHA256SUMS missing manifest.json".to_owned())?;

    let cases: CanonicalCasesFile = serde_json::from_slice(cases_bytes)
        .map_err(|e| format!("cannot deserialize cases.json: {e}"))?;
    let manifest: CanonicalManifestFile = serde_json::from_slice(manifest_bytes)
        .map_err(|e| format!("cannot deserialize manifest.json: {e}"))?;

    if cases.schema_version != CASES_SCHEMA_VERSION {
        return Err(format!(
            "unexpected cases.json schemaVersion {}",
            cases.schema_version
        ));
    }
    if manifest.schema_version != MANIFEST_SCHEMA_VERSION {
        return Err(format!(
            "unexpected manifest.json schemaVersion {}",
            manifest.schema_version
        ));
    }
    if !manifest.l1_truth_passed || !manifest.l2_consistency_passed {
        return Err("manifest.json was not blessed with passing L1 and L2 gates".to_owned());
    }
    validate_blessed_version_compatibility(
        &manifest.blessed_version,
        &manifest.replay_summary.app_version,
        env!("CARGO_PKG_VERSION"),
    )?;
    let actual_cases_sha = sha256_hex(cases_bytes);
    if actual_cases_sha != manifest.cases_sha256 {
        return Err(format!(
            "manifest.casesSha256 mismatch: expected {} actual {actual_cases_sha}",
            manifest.cases_sha256
        ));
    }
    if cases.episode_cases.len() != manifest.episode_cases.len() {
        return Err(format!(
            "episodeCases count mismatch: cases={} manifest={}",
            cases.episode_cases.len(),
            manifest.episode_cases.len()
        ));
    }

    let mut episode_checks = Vec::with_capacity(cases.episode_cases.len());
    let mut diverged = 0_usize;
    let mut first_error: Option<String> = None;

    for (case, expected) in cases.episode_cases.iter().zip(&manifest.episode_cases) {
        if case.id != expected.id {
            return Err(format!(
                "episode case ordering mismatch: cases={} manifest={}",
                case.id, expected.id
            ));
        }
        let (bundle, fs02_bytes, seq_eq_par) = solve_episode_case(case)?;
        let actual = build_episode_manifest_entry(case, &bundle, &fs02_bytes);
        let exact_match = actual == *expected;
        if !exact_match {
            diverged += 1;
            if first_error.is_none() {
                first_error = Some(format!(
                    "episode case {} diverged: expected sha={} len={} actual sha={} len={}",
                    case.id,
                    expected.fs02_sha256,
                    expected.fs02_byte_length,
                    actual.fs02_sha256,
                    actual.fs02_byte_length
                ));
            }
        }
        episode_checks.push(L3EpisodeCaseCheck {
            id: case.id.clone(),
            core: case.core,
            passed: exact_match && seq_eq_par,
            seq_eq_par,
            fs02_sha256: actual.fs02_sha256,
            fs02_byte_length: actual.fs02_byte_length,
            tracks: actual.track_count,
        });
    }

    if let Some(err) = first_error {
        return Err(err);
    }

    let actual_replay =
        evaluate_replay_case(&cases.replay_case, &manifest.replay_summary.app_version)?;
    if actual_replay != manifest.replay_summary {
        return Err(format!(
            "replay case {} diverged: expected replay_sha={} decoded_sha={} actual replay_sha={} decoded_sha={}",
            cases.replay_case.id,
            manifest.replay_summary.replay_sha256,
            manifest.replay_summary.decoded_fs02_sha256,
            actual_replay.replay_sha256,
            actual_replay.decoded_fs02_sha256
        ));
    }

    let actual_feasibility = evaluate_feasibility_case(&cases.feasibility_case)?;
    if actual_feasibility != manifest.feasibility_summary {
        return Err(format!(
            "feasibility case {} diverged: expected sha={} actual sha={}",
            cases.feasibility_case.id,
            manifest.feasibility_summary.report_sha256,
            actual_feasibility.report_sha256
        ));
    }

    let actual_sweep = evaluate_sweep_case(&cases.sweep_case)?;
    if actual_sweep != manifest.sweep_summary {
        return Err(format!(
            "sweep case {} diverged: expected metrics_sha={} actual metrics_sha={}",
            cases.sweep_case.id,
            manifest.sweep_summary.metrics_sha256,
            actual_sweep.metrics_sha256
        ));
    }

    let v11_protocol_report = v11_canonical_parity::verify()?;
    if v11_protocol_report.status != "pass" {
        return Err("embedded v11 canonical protocol checks did not pass".to_owned());
    }

    Ok(L3VerifyReport {
        command: "verify-l3-canonical",
        status: "pass",
        canonical_dir: options.canonical_dir.clone(),
        blessed_version: manifest.blessed_version,
        sha256sums_verified: true,
        episode_cases_verified: episode_checks.len(),
        episode_cases_diverged: diverged,
        replay_roundtrip_verified: true,
        feasibility_verified: true,
        sweep_verified: true,
        v11_protocol_checks_passed: v11_protocol_report.checks_passed,
        episode_checks,
        v11_protocol_report,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::consistency_l2::L2Summary;
    use crate::oracle_l1::L1Summary;

    fn mock_l1(pass: bool) -> L1TruthReport {
        L1TruthReport {
            command: "verify-l1-truth",
            status: if pass { "pass" } else { "fail" },
            oracle_dir: DEFAULT_ORACLE_DIR.to_owned(),
            summary: L1Summary {
                total_checks: 17,
                passed_checks: if pass { 17 } else { 16 },
                failed_checks: if pass { 0 } else { 1 },
                oracle_sha256_verified: true,
                kinematics_rigs_checked: 6,
                kinematics_points_checked: 188,
                plucker_cases_checked: 120,
                lagrangian_trajectories_checked: 2,
            },
            checks: Vec::new(),
        }
    }

    fn mock_l2(pass: bool) -> L2ConsistencyReport {
        L2ConsistencyReport {
            command: "verify-l2-consistency",
            status: if pass { "pass" } else { "fail" },
            summary: L2Summary {
                total_checks: 31,
                passed_checks: if pass { 31 } else { 30 },
                failed_checks: if pass { 0 } else { 1 },
                asymptotic_passed: if pass { 7 } else { 6 },
                asymptotic_total: 7,
                causal_passed: 24,
                causal_total: 24,
            },
            asymptotic: Vec::new(),
            causal: Vec::new(),
        }
    }

    #[test]
    fn bless_refuses_when_l1_or_l2_gate_fails_and_writes_no_files() {
        let base = std::env::temp_dir().join(format!(
            "fs01_l3_gate_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let opts = L3CanonicalOptions {
            canonical_dir: base.to_string_lossy().into_owned(),
            oracle_dir: DEFAULT_ORACLE_DIR.to_owned(),
        };

        let err_l1 = bless_with_gate(&opts, || mock_l1(false), || mock_l2(true))
            .expect_err("failing L1 must block bless");
        assert!(err_l1.contains("L1 truth check failed"));
        assert!(!base.join("cases.json").exists());
        assert!(!base.join("manifest.json").exists());
        assert!(!base.join("SHA256SUMS").exists());

        let err_l2 = bless_with_gate(&opts, || mock_l1(true), || mock_l2(false))
            .expect_err("failing L2 must block bless");
        assert!(err_l2.contains("L2 consistency check failed"));
        assert!(!base.join("cases.json").exists());
        assert!(!base.join("manifest.json").exists());
        assert!(!base.join("SHA256SUMS").exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn default_canonical_cases_parse_strictly_through_json_lite_and_increasing_epochs() {
        let cases = default_canonical_cases_file();
        assert_eq!(cases.schema_version, CASES_SCHEMA_VERSION);
        assert_eq!(cases.episode_cases.len(), 14);
        assert!(cases
            .episode_cases
            .iter()
            .any(|c| c.request.excitation.as_ref().is_some_and(|e| e.domain == ExcitationDomain::DistanceX)));
        assert!(cases
            .episode_cases
            .iter()
            .any(|c| c.request.excitation.as_ref().is_some_and(|e| e.grip.is_some())));
        assert!(cases
            .episode_cases
            .iter()
            .any(|c| c.request.excitation.as_ref().is_some_and(|e| e.aero.is_some())));
        assert!(cases.episode_cases.iter().any(|c| {
            c.request.tracks.iter().any(|t| {
                t.vehicle.front_suspension.cartridge.actuation_mode == ActuationMode::Pullrod
                    && t.vehicle.rear_suspension.cartridge.actuation_mode == ActuationMode::Pushrod
            })
        }));
        assert!(cases.episode_cases.iter().any(|c| {
            c.id == "c13_f1_benchmark_corner_kerb_rescue"
                && c.request
                    .driver
                    .is_some_and(|d| d.mode == DriverModeV1::F1Benchmark)
        }));
        assert!(cases.episode_cases.iter().any(|c| {
            c.id == "c14_custom_driver_dual_setup_corner"
                && c.request
                    .driver
                    .is_some_and(|d| d.mode == DriverModeV1::Custom)
                && c.request.tracks.len() == 2
        }));
        assert_eq!(cases.replay_case.input.driver.mode, DriverModeV1::F1Benchmark);
        let (replay_feasible, replay_violations) =
            fs01_physics::feasibility::evaluate_feasibility_only(&cases.replay_case.input);
        assert!(
            replay_feasible,
            "canonical replay_case must be feasible, got {replay_violations:?}"
        );
        let mut prev_epoch = 0_u64;
        for case in &cases.episode_cases {
            assert!(case.request.episode_epoch > prev_epoch);
            prev_epoch = case.request.episode_epoch;
            let raw = serde_json::to_string(&case.request).expect("serialize request");
            let val = json_lite::parse(&raw).expect("json_lite parse");
            let parsed = parse_episode_solve_request_lite(&val).expect("parse episode request");
            assert_eq!(parsed.episode_epoch, case.request.episode_epoch);
            assert_eq!(parsed.tracks.len(), case.request.tracks.len());
            for tr in &parsed.tracks {
                let inp = PhysicsInputV1 {
                    vehicle: tr.vehicle,
                    setup: tr.setup,
                    boundary: parsed.boundary,
                    excitation: None,
                    driver: parsed.driver,
                };
                let (feasible, violations) =
                    fs01_physics::feasibility::evaluate_feasibility_only(&inp);
                assert!(
                    feasible,
                    "canonical case {}/{} must be feasible, got {:?}",
                    case.id, tr.id, violations
                );
            }
        }
        let feas_raw =
            serde_json::to_string(&cases.feasibility_case.request).expect("serialize feasibility");
        let feas_val = json_lite::parse(&feas_raw).expect("json_lite feasibility");
        let _ = wire::parse_feasibility_eval_request_lite(&feas_val).expect("parse feasibility");
    }

    #[test]
    fn sha256sums_verifier_detects_manifest_tampering() {
        let base = std::env::temp_dir().join(format!(
            "fs01_l3_sha_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("mkdir");
        let c_bytes = b"{\"schemaVersion\":\"fs01.l3_canonical_cases.v1\"}\n";
        let m_bytes = b"{\"schemaVersion\":\"fs01.l3_canonical_manifest.v1\"}\n";
        fs::write(base.join("cases.json"), c_bytes).expect("write cases");
        fs::write(base.join("manifest.json"), m_bytes).expect("write manifest");
        let sums = format!(
            "{}  cases.json\n{}  manifest.json\n",
            sha256_hex(c_bytes),
            sha256_hex(m_bytes)
        );
        fs::write(base.join("SHA256SUMS"), sums).expect("write sums");
        assert!(verify_canonical_sha256sums(&base).is_ok());

        fs::write(base.join("manifest.json"), b"{}\n").expect("tamper manifest");
        assert!(verify_canonical_sha256sums(&base).is_err());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn real_canonical_v1_snapshot_passes_sha256sums_and_schema() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("golden/canonical-v1");
        let files = verify_canonical_sha256sums(&dir).expect("canonical-v1 SHA256SUMS must pass");
        let cases: CanonicalCasesFile =
            serde_json::from_slice(files.get("cases.json").expect("cases.json present"))
                .expect("cases.json deserializes");
        let manifest: CanonicalManifestFile =
            serde_json::from_slice(files.get("manifest.json").expect("manifest.json present"))
                .expect("manifest.json deserializes");
        assert_eq!(cases.schema_version, CASES_SCHEMA_VERSION);
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION);
        assert!(manifest.l1_truth_passed && manifest.l2_consistency_passed);
        assert_eq!(cases.episode_cases.len(), manifest.episode_cases.len());
        assert!(cases.episode_cases.len() >= 14);
        validate_blessed_version_compatibility(
            &manifest.blessed_version,
            &manifest.replay_summary.app_version,
            env!("CARGO_PKG_VERSION"),
        )
        .expect("canonical-v1 blessedVersion must be compatible with current package version");
    }

    #[test]
    fn blessed_version_compatibility_enforces_contract_generation_and_patch_upgrade() {
        assert!(validate_blessed_version_compatibility("0.12.0", "0.12.0", "0.12.0").is_ok());
        assert!(validate_blessed_version_compatibility("0.12.0", "0.12.0", "0.12.1").is_ok());
        assert!(validate_blessed_version_compatibility("0.12.0", "0.12.0", "0.12.9").is_ok());
        assert!(validate_blessed_version_compatibility("0.12.1", "0.12.1", "0.12.0").is_err());
        assert!(validate_blessed_version_compatibility("0.11.0", "0.11.0", "0.12.0").is_err());
        assert!(validate_blessed_version_compatibility("1.12.0", "1.12.0", "0.12.0").is_err());
        assert!(validate_blessed_version_compatibility("0.12.0", "0.12.1", "0.12.1").is_err());
        assert!(validate_blessed_version_compatibility("0.12", "0.12", "0.12.0").is_err());
        assert!(
            validate_blessed_version_compatibility("0.12.0-rc1", "0.12.0-rc1", "0.12.0").is_err()
        );
        assert!(validate_blessed_version_compatibility("0.012.0", "0.012.0", "0.12.0").is_err());
    }

    #[test]
    fn default_canonical_cases_all_settle_cleanly() {
        let cases = default_canonical_cases_file();
        for case in &cases.episode_cases {
            let (bundle, _, seq_eq_par) = solve_episode_case(case)
                .unwrap_or_else(|err| panic!("canonical case {} failed: {err}", case.id));
            assert!(seq_eq_par, "canonical case {} seq != par", case.id);
            for tr in &bundle.tracks {
                assert!(
                    matches!(
                        tr.termination_kind,
                        EpisodeTerminationKind::SteadyPoint
                            | EpisodeTerminationKind::Settled
                            | EpisodeTerminationKind::StoppedAndSettled
                    ),
                    "canonical case {}/{} ended with {:?}",
                    case.id,
                    tr.id,
                    tr.termination_kind
                );
            }
        }
        let _ = evaluate_replay_case(&cases.replay_case, env!("CARGO_PKG_VERSION"))
            .unwrap_or_else(|err| panic!("canonical replay_case failed: {err}"));
    }
}

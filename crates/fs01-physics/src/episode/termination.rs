use fs01_math::{scalar, Scalar};

use crate::{
    config::{DEG, GRAVITY, RAD},
    dynamics::{Evaluation, Sim},
    telemetry::compute_sideslip_deg,
};

use super::{EPISODE_BUNDLE_MAX_SAMPLES, EPISODE_BUNDLE_SAMPLE_HZ};

pub const DWELL_HOLD_SAMPLES: usize = 25;
pub const DEPARTURE_OBSERVATION_SAMPLES: usize = 50;
pub const MAX_DECAY_TAIL_S: Scalar = 5.0;
pub const GLOBAL_MAX_DURATION_S: Scalar = 60.0;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum EpisodeTerminationKind {
    #[cfg_attr(feature = "std", serde(rename = "steady_point"))]
    SteadyPoint,
    #[cfg_attr(feature = "std", serde(rename = "settled"))]
    Settled,
    #[cfg_attr(feature = "std", serde(rename = "stopped_and_settled"))]
    StoppedAndSettled,
    #[cfg_attr(feature = "std", serde(rename = "departed_cutoff"))]
    DepartedCutoff,
    #[cfg_attr(feature = "std", serde(rename = "unsettled_tail_cap"))]
    UnsettledTailCap,
    #[cfg_attr(feature = "std", serde(rename = "global_time_cap"))]
    GlobalTimeCap,
    #[cfg_attr(feature = "std", serde(rename = "diverged"))]
    Diverged,
}

impl EpisodeTerminationKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SteadyPoint => "steady_point",
            Self::Settled => "settled",
            Self::StoppedAndSettled => "stopped_and_settled",
            Self::DepartedCutoff => "departed_cutoff",
            Self::UnsettledTailCap => "unsettled_tail_cap",
            Self::GlobalTimeCap => "global_time_cap",
            Self::Diverged => "diverged",
        }
    }

    #[allow(clippy::should_implement_trait)]
    #[must_use]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "steady_point" => Some(Self::SteadyPoint),
            "settled" => Some(Self::Settled),
            "stopped_and_settled" => Some(Self::StoppedAndSettled),
            "departed_cutoff" => Some(Self::DepartedCutoff),
            "unsettled_tail_cap" => Some(Self::UnsettledTailCap),
            "global_time_cap" => Some(Self::GlobalTimeCap),
            "diverged" => Some(Self::Diverged),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct DwellPrevSample {
    loads: [Scalar; 4],
    beta_rad: Scalar,
    omega_body: [Scalar; 3],
    kappa: [Scalar; 4],
    sigma_y: [Scalar; 4],
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct EndogenousDetector {
    prev: Option<DwellPrevSample>,
    dwell_streak: usize,
    spin_streak: usize,
    airborne_streak: usize,
    attitude_streak: usize,
    departed_at_sample: Option<usize>,
    departure_reason: Option<&'static str>,
    settled_at_sample: Option<usize>,
}

impl EndogenousDetector {
    pub(crate) const fn departure_reason(&self) -> Option<&'static str> {
        self.departure_reason
    }

    pub(crate) fn check_sample(
        &mut self,
        sample_idx: usize,
        sim: &Sim,
        eval: &Evaluation,
        t_exc_s: Scalar,
        initial_speed_kph: Scalar,
        truncated_by_stop: bool,
    ) -> Option<(EpisodeTerminationKind, Option<Scalar>)> {
        let dt_s = 1.0 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ);
        let t_s = sample_idx as Scalar * dt_s;
        let speed_ms = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        let speed_kph = speed_ms * 3.6;
        let beta_deg = compute_sideslip_deg(eval);
        let beta_rad = beta_deg * DEG;
        let pitch_deg = eval.euler.y * RAD;
        let roll_deg = eval.euler.z * RAD;
        let all_airborne = eval.corners.iter().all(|c| c.force <= 1.0);

        if speed_kph > 15.0 && beta_deg.abs() > 60.0 {
            self.spin_streak += 1;
        } else {
            self.spin_streak = 0;
        }
        if all_airborne {
            self.airborne_streak += 1;
        } else {
            self.airborne_streak = 0;
        }
        if pitch_deg.abs() > 45.0 || roll_deg.abs() > 45.0 {
            self.attitude_streak += 1;
        } else {
            self.attitude_streak = 0;
        }

        if self.departed_at_sample.is_none() {
            let reason = if self.spin_streak >= 3 {
                Some("spin")
            } else if self.airborne_streak >= 10 {
                Some("airborne")
            } else if self.attitude_streak >= 3 {
                Some("attitude")
            } else if sim.flags.boundary {
                Some("boundary")
            } else {
                None
            };
            if let Some(reason) = reason {
                self.departed_at_sample = Some(sample_idx);
                self.departure_reason = Some(reason);
            }
        }

        let cur = DwellPrevSample {
            loads: [
                eval.corners[0].force,
                eval.corners[1].force,
                eval.corners[2].force,
                eval.corners[3].force,
            ],
            beta_rad,
            omega_body: [
                sim.state.omega_body.x,
                sim.state.omega_body.y,
                sim.state.omega_body.z,
            ],
            kappa: sim.tire_state.kappa,
            sigma_y: sim.tire_state.sigma_y,
        };

        let mut outcome: Option<(EpisodeTerminationKind, Option<Scalar>)> = None;

        if let Some(dep_idx) = self.departed_at_sample {
            if sample_idx >= dep_idx + DEPARTURE_OBSERVATION_SAMPLES {
                outcome = Some((EpisodeTerminationKind::DepartedCutoff, None));
            }
        } else if t_s - dt_s >= t_exc_s - 1e-9 {
            if let Some(prev) = self.prev {
                let mut max_corner_vel = 0.0;
                for c in &eval.corners {
                    max_corner_vel = scalar::js_max(max_corner_vel, c.corner_rel_vel_y.abs());
                }

                let df_aero_dt = if eval.aero.downforce_n > 1.0 && speed_ms > 5.0 {
                    let (sin_beta, cos_beta) = scalar::sin_cos(beta_rad);
                    let a_tan_ms2 =
                        (eval.accel_long_g * cos_beta + eval.accel_lat_g * sin_beta) * GRAVITY;
                    2.0 * eval.aero.downforce_n * (a_tan_ms2 / speed_ms)
                } else {
                    0.0
                };
                let aero_f = scalar::clamp(eval.aero.aero_balance_pct / 100.0, 0.1, 0.9);
                let secular_rate = [
                    0.5 * df_aero_dt * aero_f,
                    0.5 * df_aero_dt * aero_f,
                    0.5 * df_aero_dt * (1.0 - aero_f),
                    0.5 * df_aero_dt * (1.0 - aero_f),
                ];

                let mut max_load_rate = 0.0;
                for (i, &secular) in secular_rate.iter().enumerate() {
                    let raw_rate = (cur.loads[i] - prev.loads[i]) / dt_s;
                    let osc_rate = (raw_rate - secular).abs();
                    max_load_rate = scalar::js_max(max_load_rate, osc_rate);
                }

                let (sin_phi, cos_phi) = scalar::sin_cos(eval.euler.z);
                let (sin_theta, cos_theta) = scalar::sin_cos(eval.euler.y);
                let omega_pitch =
                    (sin_phi * sim.state.omega_body.y + cos_phi * sim.state.omega_body.z).abs();
                let omega_roll = if cos_theta.abs() > 1e-3 {
                    let cos_theta_psi_dot =
                        cos_phi * sim.state.omega_body.y - sin_phi * sim.state.omega_body.z;
                    (sim.state.omega_body.x - (sin_theta / cos_theta) * cos_theta_psi_dot).abs()
                } else {
                    sim.state.omega_body.x.abs()
                };
                let beta_dot = if speed_ms > 1.0 {
                    ((cur.beta_rad - prev.beta_rad) / dt_s).abs()
                } else {
                    0.0
                };
                let d_ox = (cur.omega_body[0] - prev.omega_body[0]) / dt_s;
                let d_oy = (cur.omega_body[1] - prev.omega_body[1]) / dt_s;
                let d_oz = (cur.omega_body[2] - prev.omega_body[2]) / dt_s;
                let omega_dot_norm = scalar::js_hypot3(d_ox, d_oy, d_oz);

                let mut max_slip_dot = 0.0;
                for i in 0..4 {
                    let dk = ((cur.kappa[i] - prev.kappa[i]) / dt_s).abs();
                    let ds = ((cur.sigma_y[i] - prev.sigma_y[i]) / dt_s).abs();
                    max_slip_dot = scalar::js_max(max_slip_dot, scalar::js_max(dk, ds));
                }

                let quasi_steady = max_corner_vel <= 0.015
                    && max_load_rate <= 180.0
                    && omega_pitch <= 0.02
                    && omega_roll <= 0.02
                    && beta_dot <= 0.03
                    && omega_dot_norm <= 0.25
                    && max_slip_dot <= 0.12;

                if quasi_steady {
                    self.dwell_streak += 1;
                    if self.dwell_streak >= DWELL_HOLD_SAMPLES {
                        self.settled_at_sample = Some(sample_idx);
                        let settling_s = scalar::js_max(0.0, t_s - t_exc_s);
                        let stopped =
                            truncated_by_stop || (initial_speed_kph > 5.0 && speed_kph < 0.5);
                        let kind = if stopped {
                            EpisodeTerminationKind::StoppedAndSettled
                        } else {
                            EpisodeTerminationKind::Settled
                        };
                        outcome = Some((kind, Some(settling_s)));
                    }
                } else {
                    self.dwell_streak = 0;
                }
            }
        }

        self.prev = Some(cur);

        if outcome.is_none() {
            if sample_idx + 1 >= EPISODE_BUNDLE_MAX_SAMPLES || t_s >= GLOBAL_MAX_DURATION_S - 1e-9 {
                outcome = Some((EpisodeTerminationKind::GlobalTimeCap, None));
            } else if t_s >= t_exc_s + MAX_DECAY_TAIL_S - 1e-9 {
                outcome = Some((EpisodeTerminationKind::UnsettledTailCap, None));
            }
        }

        outcome
    }
}

#[cfg(test)]
mod tests {
    extern crate alloc;

    use alloc::{string::ToString, vec};
    use fs01_math::scalar;

    use super::*;
    #[cfg(feature = "wire")]
    use super::super::encode_episode_bundle_binary;
    use super::super::tests::{
        assert_f64_slices_bit_eq, flat_curve, neutral_zero_driver, single_track_req,
    };
    use super::super::{solve_episode_bundle, EpisodeMode, EpisodeStepper, EpisodeTrackSpec};
    use crate::{
        config::{BoundaryConditionV1, SetupV1, VehicleSpecV1, DEG},
        curve::{
            AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
            DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1,
            PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
        },
        telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
    };

    #[test]
    fn scenario_1_kerb_strike_settles_endogenously() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
                CurveKeyframeV1 { x: 11.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(28.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 20.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Left),
                corners: [Some(bump.clone()), None, Some(bump), None],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 144.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
        let settle = t.settling_time_s.expect("settling_time_s recorded");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
        assert!(t.total_duration_s > t.active_excitation_duration_s);
    }

    #[test]
    fn scenario_2_step_steer_hold_settles_in_steady_corner() {
        let steer = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 3.0 },
                CurveKeyframeV1 { x: 1.0, y: 3.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(steer),
                throttle: None,
                brake: None,
            }),
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 140.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
        let settle = t.settling_time_s.expect("step steer settles");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
        let last_off = (t.sample_count - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let final_ay_g = t.telemetry_f64[last_off + 50].abs();
        assert!(final_ay_g > 0.5, "steady turn must stay held: ay={final_ay_g}");
    }

    #[test]
    fn scenario_3_high_speed_liftoff_coast_settles_despite_aero_decay() {
        let throttle = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.6 },
                CurveKeyframeV1 { x: 0.15, y: 0.0 },
                CurveKeyframeV1 { x: 0.8, y: 0.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.8,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(throttle),
                brake: None,
            }),
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 260.0,
                speed_hold: false,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
        let settle = t.settling_time_s.expect("coast settles");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
    }

    #[test]
    fn scenario_4_heavy_brake_to_stop_rebound_terminates_stopped_and_settled() {
        let brake = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.85 },
                CurveKeyframeV1 { x: 200.0, y: 0.85 },
            ],
            segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 200.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 200.0, 0.0)),
                brake: Some(brake),
            }),
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 108.0,
                speed_hold: false,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(
            t.termination_kind,
            EpisodeTerminationKind::StoppedAndSettled
        );
        let settle = t.settling_time_s.expect("brake rebound settles");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
        assert!(t.truncated_distance_m.is_some_and(|d| d < 100.0));
    }

    #[test]
    fn scenario_5_ultra_soft_underdamped_hits_unsettled_tail_cap() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.1, y: 0.0 },
                CurveKeyframeV1 { x: 0.4, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(12.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.5,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let mut setup = SetupV1::f1_2026_default();
        setup.torsion_rate_f = 950.0;
        setup.torsion_rate_r = 1100.0;
        setup.damper_rate_f = 15.0;
        setup.damper_rate_r = 18.0;

        let req = single_track_req(BoundaryConditionV1::default(), setup, Some(exc));
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(
            t.termination_kind,
            EpisodeTerminationKind::UnsettledTailCap,
            "reason={:?}, dur={}",
            t.failure_reason,
            t.total_duration_s
        );
        assert_eq!(t.settling_time_s, None);
        assert!((t.total_duration_s - (0.5 + MAX_DECAY_TAIL_S)).abs() <= 0.02);
    }

    #[test]
    fn high_speed_high_g_steady_cornering_settles_without_unsettled_tail_cap() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(8.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.35,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let boundary = BoundaryConditionV1 {
            speed_kph: 200.0,
            target_lat_g: 1.5,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let req = single_track_req(boundary, SetupV1::f1_2026_default(), Some(exc));
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(
            t.termination_kind,
            EpisodeTerminationKind::Settled,
            "high-G cornering must settle naturally instead of hitting UnsettledTailCap: dur={}, reason={:?}",
            t.total_duration_s,
            t.failure_reason
        );
        let settle = t.settling_time_s.expect("settling time present");
        assert!(
            settle < 2.5,
            "expected rapid cornering settle, got {settle}s"
        );
    }

    #[test]
    fn neutral_one_second_excitation_settles_at_exact_0_250s_and_126_frames() {
        let flat_1s = flat_curve(1.0, 0.0, false);
        let exc_1s = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(flat_1s.clone()),
                    Some(flat_1s.clone()),
                    Some(flat_1s.clone()),
                    Some(flat_1s),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };

        let boundaries = [
            BoundaryConditionV1::default(),
            BoundaryConditionV1 {
                speed_kph: 200.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            BoundaryConditionV1 {
                speed_kph: 200.0,
                target_lat_g: 1.8,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
        ];

        for boundary in boundaries {
            let req = single_track_req(boundary, SetupV1::f1_2026_default(), Some(exc_1s.clone()));
            let bundle = solve_episode_bundle(&req).unwrap();
            let t = &bundle.tracks[0];
            assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
            assert_eq!(
                t.sample_count, 126,
                "1.00 s neutral excitation must require 126 frames (speed={}, lat_g={})",
                boundary.speed_kph, boundary.target_lat_g
            );
            assert!((t.active_excitation_duration_s - 1.0).abs() <= 1e-12);
            assert!((t.total_duration_s - 1.25).abs() <= 1e-12);
            let settle = t.settling_time_s.expect("settling_time_s present");
            assert!(
                settle >= 0.25 && (settle - 0.25).abs() <= 1e-12,
                "expected exact 0.250 s post-excitation dwell, got {settle}"
            );
        }

        let flat_unaligned = flat_curve(0.354, 0.0, false);
        let exc_unaligned = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.354,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(flat_unaligned.clone()),
                    Some(flat_unaligned.clone()),
                    Some(flat_unaligned.clone()),
                    Some(flat_unaligned),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let req_unaligned = single_track_req(
            BoundaryConditionV1::default(),
            SetupV1::f1_2026_default(),
            Some(exc_unaligned),
        );
        let bundle_unaligned = solve_episode_bundle(&req_unaligned).unwrap();
        let tu = &bundle_unaligned.tracks[0];
        assert_eq!(tu.termination_kind, EpisodeTerminationKind::Settled);
        assert_eq!(tu.sample_count, 62);
        let settle_u = tu.settling_time_s.expect("unaligned settling_time_s present");
        assert!(
            settle_u >= 0.25,
            "post-excitation dwell must never be < 0.250 s, got {settle_u}"
        );
    }

    #[test]
    fn open_loop_zero_excitation_equivalence_and_sub_1e12_internal_state_drift() {
        let regimes = [
            (
                "straight_200kph",
                BoundaryConditionV1 {
                    speed_kph: 200.0,
                    target_lat_g: 0.0,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
            ),
            (
                "corner_200kph_1p8g",
                BoundaryConditionV1 {
                    speed_kph: 200.0,
                    target_lat_g: 1.8,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
            ),
        ];

        for (label, boundary) in regimes {
            let flat_road_1s = flat_curve(1.0, 0.0, true);
            let flat_grip_1s = flat_curve(1.0, 1.0, true);
            let exc_driver_none = ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 1.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                    ],
                }),
                grip: None,
                aero: None,
                driver: None,
            };
            let exc_all_zero = ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 1.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s),
                    ],
                }),
                grip: Some(DecoupledGripChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_grip_1s.clone()),
                        Some(flat_grip_1s.clone()),
                        Some(flat_grip_1s.clone()),
                        Some(flat_grip_1s),
                    ],
                }),
                aero: Some(AeroDisturbanceChannelV1 {
                    cl_scale: Some(flat_curve(1.0, 1.0, true)),
                    cop_delta_pct: Some(flat_curve(1.0, 0.0, true)),
                }),
                driver: Some(neutral_zero_driver(1.0, true)),
            };

            let b_none = solve_episode_bundle(&single_track_req(
                boundary,
                SetupV1::f1_2026_default(),
                Some(exc_driver_none),
            ))
            .unwrap();
            let b_zero = solve_episode_bundle(&single_track_req(
                boundary,
                SetupV1::f1_2026_default(),
                Some(exc_all_zero),
            ))
            .unwrap();

            assert_eq!(b_none.tracks[0].sample_count, 126, "{label}: sample_count");
            assert_eq!(b_zero.tracks[0].sample_count, 126, "{label}: sample_count");
            assert_eq!(b_none.tracks[0].termination_kind, EpisodeTerminationKind::Settled);
            assert_eq!(b_zero.tracks[0].termination_kind, EpisodeTerminationKind::Settled);
            assert_f64_slices_bit_eq(
                &b_none.tracks[0].frames_f64,
                &b_zero.tracks[0].frames_f64,
                label,
            );
            assert_f64_slices_bit_eq(
                &b_none.tracks[0].telemetry_f64,
                &b_zero.tracks[0].telemetry_f64,
                label,
            );
            #[cfg(feature = "wire")]
            {
                let fs02_none = encode_episode_bundle_binary(&b_none);
                let fs02_zero = encode_episode_bundle_binary(&b_zero);
                let off_none = u32::from_le_bytes(fs02_none[36..40].try_into().unwrap()) as usize;
                let off_zero = u32::from_le_bytes(fs02_zero[36..40].try_into().unwrap()) as usize;
                assert_eq!(&fs02_none[0..32], &fs02_zero[0..32], "{label}: FS02 header must match");
                assert_eq!(&fs02_none[40..48], &fs02_zero[40..48], "{label}: FS02 word counts must match");
                assert_eq!(
                    &fs02_none[off_none..],
                    &fs02_zero[off_zero..],
                    "{label}: FS02 binary payload must be bit-identical"
                );
            }

            let spec = EpisodeTrackSpec {
                id: "main".to_string(),
                label: "Main".to_string(),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: SetupV1::f1_2026_default(),
            };
            let exc_zero_2s = ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 2.0,
                road: None,
                grip: None,
                aero: None,
                driver: Some(neutral_zero_driver(2.0, true)),
            };

            let mut stepper_none = EpisodeStepper::new(
                &spec,
                boundary,
                None,
                EpisodeMode::Dynamic,
                500,
                false,
            )
            .unwrap();
            let mut stepper_zero = EpisodeStepper::new(
                &spec,
                boundary,
                Some(&exc_zero_2s),
                EpisodeMode::Dynamic,
                500,
                false,
            )
            .unwrap();
            assert!(stepper_none.begin_alignment_extension(201));
            assert!(stepper_zero.begin_alignment_extension(201));

            let _ = stepper_none.step_samples(1);
            let _ = stepper_zero.step_samples(1);
            let y0 = stepper_none.sim.state.position.y;
            let euler0 = crate::dynamics::euler_from_quat(stepper_none.sim.state.quaternion);
            let omega0 = stepper_none.sim.state.omega_body;
            let wheel_omega0 = stepper_none.sim.state.wheel_omega;
            let kappa0 = stepper_none.sim.tire_state.kappa;
            let sigma_y0 = stepper_none.sim.tire_state.sigma_y;
            let speed0 = scalar::js_hypot2(
                stepper_none.sim.state.velocity.x,
                stepper_none.sim.state.velocity.z,
            );
            let vx0 = stepper_none.sim.state.velocity.x;
            let vz0 = stepper_none.sim.state.velocity.z;
            let v_fwd0 = stepper_none.eval.body_forward_speed;
            let v_lat0 = stepper_none.eval.velocity.x * stepper_none.eval.body_right[0]
                + stepper_none.eval.velocity.z * stepper_none.eval.body_right[1];
            let beta0_rad = compute_sideslip_deg(&stepper_none.eval) * DEG;
            let yaw_rate0 = stepper_none.eval.omega_road.y;

            let mut max_drift = 0.0_f64;
            for _ in 1..201 {
                let _ = stepper_none.step_samples(1);
                let _ = stepper_zero.step_samples(1);
                for st in [&stepper_none, &stepper_zero] {
                    let e = crate::dynamics::euler_from_quat(st.sim.state.quaternion);
                    let speed =
                        scalar::js_hypot2(st.sim.state.velocity.x, st.sim.state.velocity.z);
                    let v_lat = st.eval.velocity.x * st.eval.body_right[0]
                        + st.eval.velocity.z * st.eval.body_right[1];
                    let beta_rad = compute_sideslip_deg(&st.eval) * DEG;
                    let mut d = (st.sim.state.position.y - y0).abs();
                    d = d.max((e.y - euler0.y).abs());
                    d = d.max((e.z - euler0.z).abs());
                    d = d.max((st.sim.state.omega_body.x - omega0.x).abs());
                    d = d.max((st.sim.state.omega_body.y - omega0.y).abs());
                    d = d.max((st.sim.state.omega_body.z - omega0.z).abs());
                    d = d.max((st.eval.omega_road.y - yaw_rate0).abs());
                    d = d.max((speed - speed0).abs());
                    d = d.max((st.eval.body_forward_speed - v_fwd0).abs());
                    d = d.max((v_lat - v_lat0).abs());
                    d = d.max((beta_rad - beta0_rad).abs());
                    if boundary.target_lat_g.abs() <= 1e-12 {
                        d = d.max((st.sim.state.velocity.x - vx0).abs());
                        d = d.max((st.sim.state.velocity.z - vz0).abs());
                    }
                    for i in 0..4 {
                        d = d.max((st.sim.state.wheel_omega[i] - wheel_omega0[i]).abs());
                        d = d.max((st.sim.tire_state.kappa[i] - kappa0[i]).abs());
                        d = d.max((st.sim.tire_state.sigma_y[i] - sigma_y0[i]).abs());
                    }
                    max_drift = max_drift.max(d);
                }
            }
            assert!(
                max_drift < 1e-12,
                "{label}: internal state drift over 2.0 s exceeded 1e-12: max_drift={max_drift:.3e}"
            );

            let t_none = stepper_none.finish();
            let t_zero = stepper_zero.finish();
            assert_eq!(t_none.sample_count, 201);
            assert_eq!(t_zero.sample_count, 201);
            assert_f64_slices_bit_eq(&t_none.frames_f64, &t_zero.frames_f64, label);
            assert_eq!(t_none.telemetry_f64.len(), t_zero.telemetry_f64.len());
            for (idx, (a, b)) in t_none
                .telemetry_f64
                .iter()
                .zip(t_zero.telemetry_f64.iter())
                .enumerate()
            {
                if idx % TELEMETRY_SAMPLE_SCALAR_COUNT == 4 {
                    let fa = *a as u32;
                    let fb = *b as u32;
                    assert_eq!(fa & !4, fb & !4, "{label}: flags mismatch at slot {idx}");
                } else {
                    assert_eq!(
                        a.to_bits(),
                        b.to_bits(),
                        "{label}: telemetry[{idx}] mismatch ({a:?} != {b:?})"
                    );
                }
            }
        }
    }
}

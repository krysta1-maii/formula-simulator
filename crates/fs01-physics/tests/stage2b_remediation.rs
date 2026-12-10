use fs01_math::{scalar, Quat, Vec3};
use fs01_physics::{
    aero,
    config::{
        inboard_cartridge_template, ActuationMode, AxleMechanismSpecV1, BoundaryConditionV1,
        MotionClassification, PhysicsInputV1, SetupV1, TireCompound, VehicleSpecV1,
        AERO_BALANCE_PCT_CLAMP, DEFAULT_SURFACE_GRIP, DEG, EFFECTIVE_ZERO_SPEED_KPH,
        MIN_SURFACE_GRIP, RAD, STATIC_SPEED_KPH_EPS, STRAIGHT_LINE_LAT_G_EPS,
    },
    dynamics::{
        cg_from_body_point, quat_from_euler, quat_normalize, rotate, Evaluation, RatioStatus, Sim,
        StepOverride, SIM_DT,
    },
    episode::compile_track_geometry_snapshot,
    feasibility::{
        evaluate_feasibility_and_slices, evaluate_feasibility_only, FeasibilityEvalRequest,
        ParameterRangeSpecV1,
    },
    frame_pack::{
        is_degraded_nan_allowed_frame_pair_slot, CORE_FRAME_SCALAR_COUNT,
        CORE_MOTION_RATIO_OFFSET, EXTENSION_ROCKER_RESIDUAL_MM_OFFSET, FRAME_PAIR_SCALAR_COUNT,
    },
    static_solver::compute_static,
    suspension::{
        derive_axle_assembly_pose, kinematics_sweep, solve_corner, suspension_build_from_spec,
        wheel_steer,
    },
    sweep::{self, CancellationToken, NumericSetupPath, SweepAxis, SweepMetric, SweepRequest},
    tire::{
        self, effective_mu, effective_mu_with_camber, evaluate_corner, peak_force_with_camber,
        TireParams, TireStatus, COMPOUNDS, TIRE_N_REF, TIRE_WIDTH_REF,
    },
};

fn arr3_to_vec3(v: [f64; 3]) -> Vec3 {
    Vec3::new(v[0], v[1], v[2])
}

fn vec3_dist(a: Vec3, b: Vec3) -> f64 {
    let d = a.sub(b);
    scalar::js_hypot3(d.x, d.y, d.z)
}

fn retarget_axle_inner_pivots(
    axle: &AxleMechanismSpecV1,
    wheel_radius: f64,
    dlf: [f64; 3],
    dlr: [f64; 3],
    duf: [f64; 3],
    dur: [f64; 3],
    dtr: [f64; 3],
) -> AxleMechanismSpecV1 {
    let pose = derive_axle_assembly_pose(axle, wheel_radius, 0.0, 0.0)
        .expect("baseline axle assembly pose must succeed");
    let mut next = *axle;
    for k in 0..3 {
        next.lower_front_inner[k] += dlf[k];
        next.lower_rear_inner[k] += dlr[k];
        next.upper_front_inner[k] += duf[k];
        next.upper_rear_inner[k] += dur[k];
        next.tie_rod_inner[k] += dtr[k];
    }
    next.lower_front_len = vec3_dist(
        pose.lower_ball_joint_chassis,
        arr3_to_vec3(next.lower_front_inner),
    );
    next.lower_rear_len = vec3_dist(
        pose.lower_ball_joint_chassis,
        arr3_to_vec3(next.lower_rear_inner),
    );
    next.upper_front_len = vec3_dist(
        pose.upper_ball_joint_chassis,
        arr3_to_vec3(next.upper_front_inner),
    );
    next.upper_rear_len = vec3_dist(
        pose.upper_ball_joint_chassis,
        arr3_to_vec3(next.upper_rear_inner),
    );
    next.tie_rod_len = vec3_dist(
        pose.tie_rod_ball_joint_chassis,
        arr3_to_vec3(next.tie_rod_inner),
    );
    next
}

#[test]
fn tire_camber_sin_gamma_ellipse_and_zero_speed_passivity() {
    let loads: [f64; 5] = [0.0, 1.0, 500.0, 2000.0, 6000.0];
    let slips: [f64; 5] = [-0.25, -0.08, 0.0, 0.08, 0.25];
    let sin_gammas: [f64; 4] = [-0.14, -0.06, 0.06, 0.14];
    let mut checked = 0_usize;

    for compound in COMPOUNDS {
        for &normal_n in &loads {
            for &kappa in &slips {
                for &sigma_y in &slips {
                    for &sin_gamma in &sin_gammas {
                        let v_long: f64 = if kappa < 0.0 {
                            20.0
                        } else {
                            20.0 * (1.0 - kappa)
                        };
                        let v_wheel: f64 = if kappa < 0.0 {
                            20.0 * (1.0 + kappa)
                        } else {
                            20.0
                        };
                        let v_lat = -sigma_y * scalar::js_max(v_long.abs(), 0.8);
                        let params = TireParams {
                            normal_n,
                            surface_grip: DEFAULT_SURFACE_GRIP,
                            compound,
                            tire_width: TIRE_WIDTH_REF,
                            v_patch_x: v_long,
                            v_patch_z: v_lat,
                            wheel_omega: v_wheel / 0.355,
                            wheel_radius: 0.355,
                            dt: 0.0,
                            braking: kappa < 0.0,
                            driving: kappa > 0.0,
                            sin_gamma,
                            ..TireParams::default()
                        };
                        let res = evaluate_corner(&params);
                        let mag = scalar::js_hypot2(res.fx, res.fy);
                        assert!(res.fx.is_finite() && res.fy.is_finite() && res.f_max.is_finite());
                        assert!(
                            mag <= res.f_max + 1e-9,
                            "cambered friction ellipse violated: mag={mag} f_max={} sin_gamma={sin_gamma}",
                            res.f_max
                        );
                        assert!(res.usage <= 1.0);
                        if normal_n <= 1e-6 {
                            assert_eq!((res.fx, res.fy, res.f_max), (0.0, 0.0, 0.0));
                            assert_eq!(res.status, TireStatus::Lift);
                        } else {
                            let expected_max = peak_force_with_camber(
                                normal_n,
                                params.surface_grip,
                                compound,
                                params.tire_width,
                                sin_gamma,
                            );
                            assert_eq!(res.f_max.to_bits(), expected_max.to_bits());
                        }
                        checked += 1;
                    }
                }
            }
        }
        let mu_zero =
            effective_mu_with_camber(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, TIRE_WIDTH_REF, 0.0);
        let mu_camber =
            effective_mu_with_camber(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, TIRE_WIDTH_REF, 0.12);
        assert!(mu_camber < mu_zero);
    }
    assert_eq!(checked, 2000);

    for &sg in &[-0.08, 0.08] {
        let rest = evaluate_corner(&TireParams {
            normal_n: TIRE_N_REF,
            surface_grip: DEFAULT_SURFACE_GRIP,
            compound: TireCompound::C3,
            tire_width: TIRE_WIDTH_REF,
            v_patch_x: 0.0,
            v_patch_z: 0.0,
            wheel_omega: 0.0,
            wheel_radius: 0.355,
            dt: 0.0,
            sin_gamma: sg,
            ..TireParams::default()
        });
        assert!(
            rest.fy.abs() < 1e-12,
            "stationary cambered tire must have zero lateral creep force, got {}",
            rest.fy
        );
        for &v_lat in &[-0.005, 0.005] {
            let slow = evaluate_corner(&TireParams {
                normal_n: TIRE_N_REF,
                surface_grip: DEFAULT_SURFACE_GRIP,
                compound: TireCompound::C3,
                tire_width: TIRE_WIDTH_REF,
                v_patch_x: 0.0,
                v_patch_z: v_lat,
                wheel_omega: 0.0,
                wheel_radius: 0.355,
                dt: 0.0,
                sin_gamma: sg,
                ..TireParams::default()
            });
            assert!(
                -slow.fy * v_lat >= 0.0,
                "stationary cambered tire must stay passive: fy={} v_lat={v_lat}",
                slow.fy
            );
        }
    }
}

#[test]
fn camber_shim_tilted_disc_heading_and_bump_steer_polarity() {
    let vehicle = VehicleSpecV1::f1_2026_default();
    let mut setup = SetupV1::f1_2026_default();
    setup.camber_shim_deg_f = -3.5;
    setup.camber_shim_deg_r = -2.0;

    let (geom, _) =
        suspension_build_from_spec(&vehicle, &setup).expect("shimmed suspension must build");
    let body_pos = Vec3::new(0.0, -0.005, 0.0);
    let body_quat = quat_from_euler(0.18, 0.02, -0.02);
    let rack_shift = 0.012;

    for (corner_idx, corner) in geom.corners.iter().enumerate() {
        let eff_rack = if corner_idx < 2 { rack_shift } else { 0.0 };
        let sol = solve_corner(corner, body_pos, body_quat, eff_rack, None, true, 0.0);
        assert!(sol.ok, "corner {corner_idx} must converge");

        let q_road = body_quat.multiply(sol.wheel_quat);
        let a_road = rotate(q_road, Vec3::new(0.0, 0.0, 1.0));
        let h_len = scalar::js_hypot2(a_road.z, -a_road.x);
        let exp_fwd_x = a_road.z / h_len;
        let exp_fwd_z = -a_road.x / h_len;
        let heading = tire::wheel_heading(body_quat, Some(sol.wheel_quat));
        assert!(
            (heading.fwd_x - exp_fwd_x).abs() < 1e-12
                && (heading.fwd_z - exp_fwd_z).abs() < 1e-12
                && (heading.right_x + exp_fwd_z).abs() < 1e-12
                && (heading.right_z - exp_fwd_x).abs() < 1e-12,
            "corner {corner_idx} heading mismatch: got {:?} vs ({exp_fwd_x}, {exp_fwd_z})",
            heading
        );

        let a_body = rotate(sol.wheel_quat, Vec3::new(0.0, 0.0, 1.0));
        let exp_steer = scalar::atan2(a_body.x, a_body.z);
        assert!(
            (wheel_steer(sol.wheel_quat) - exp_steer).abs() < 1e-12,
            "corner {corner_idx} wheel_steer mismatch"
        );
    }

    let q_pitched_cambered = quat_from_euler(0.0, 0.12, 0.0)
        .multiply(Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), -3.5 * DEG));
    let naive_x = rotate(q_pitched_cambered, Vec3::new(1.0, 0.0, 0.0));
    let naive_steer = scalar::atan2(-naive_x.z, naive_x.x);
    let disc_steer = wheel_steer(q_pitched_cambered);
    assert!(
        (disc_steer - naive_steer).abs() > 1e-3,
        "tilted-disc intersection must differ from naive +x projection under pitch+camber"
    );

    let sweep_samples: Vec<_> = kinematics_sweep(&geom.corners, 30.0, 6).collect();
    assert_eq!(sweep_samples.len(), 14);
    for sample in &sweep_samples {
        assert!(sample.ok);
        let corner = &geom.corners[sample.corner];
        let rest_sol = solve_corner(corner, Vec3::zero(), Quat::identity(), 0.0, None, false, 0.0);
        assert!(rest_sol.ok);
        let rest_steer = wheel_steer(rest_sol.wheel_quat);
        let expected_bump_steer =
            (wheel_steer(sample.solution.wheel_quat) - rest_steer) * RAD * corner.z_sign;
        assert!(
            (sample.bump_steer_deg - expected_bump_steer).abs() < 1e-12,
            "bump_steer_deg polarity mismatch on corner {}",
            sample.corner
        );
    }

    let mut input = PhysicsInputV1::f1_2026_default();
    input.setup = setup;
    let snap = compile_track_geometry_snapshot(&input, false).expect("geometry snapshot");
    let expected_shims = [3.5 * DEG, -3.5 * DEG, 2.0 * DEG, -2.0 * DEG];
    for (idx, (&exp, corner)) in expected_shims.iter().zip(&snap.corners).enumerate() {
        assert!(
            (corner.camber_shim_rad - exp).abs() < 1e-15,
            "corner {idx} camber_shim_rad mismatch: {} vs {exp}",
            corner.camber_shim_rad
        );
    }
}

#[test]
fn spragging_light_load_full_lock_normalized_ids_and_involved_paths_order() {
    let mut front_extreme = PhysicsInputV1::f1_2026_default();
    front_extreme.boundary.surface_grip = 2.0;
    front_extreme.setup.tire_compound = TireCompound::C5;
    let rw = front_extreme.vehicle.wheel_radius;
    front_extreme.vehicle.front_suspension = retarget_axle_inner_pivots(
        &front_extreme.vehicle.front_suspension,
        rw,
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
    );
    let (feasible_f, violations_f) = evaluate_feasibility_only(&front_extreme);
    assert!(!feasible_f);
    let vf = violations_f
        .iter()
        .find(|v| v.id == "vehicle.frontSuspension.friction_spragging" && v.margin > 0.0)
        .expect("normalized front friction_spragging violation must be present");
    let first_readonly_f = vf
        .involved_paths
        .iter()
        .position(|p| p.starts_with("vehicle."))
        .expect("front spragging violation must include vehicle hardpoint paths");
    for editable in [
        "setup.tireCompound",
        "boundary.surfaceGrip",
        "setup.rodLengthDeltaMmF",
    ] {
        let pos = vf
            .involved_paths
            .iter()
            .position(|p| p == editable)
            .unwrap_or_else(|| panic!("missing editable path {editable}"));
        assert!(
            pos < first_readonly_f,
            "editable path {editable} at {pos} must precede readonly vehicle path at {first_readonly_f}"
        );
    }

    let mut rear_extreme = PhysicsInputV1::f1_2026_default();
    rear_extreme.boundary.surface_grip = 2.0;
    rear_extreme.setup.tire_compound = TireCompound::C5;
    rear_extreme.vehicle.rear_suspension = retarget_axle_inner_pivots(
        &rear_extreme.vehicle.rear_suspension,
        rw,
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
        [0.0, 0.075, 0.0],
    );
    let (feasible_r, violations_r) = evaluate_feasibility_only(&rear_extreme);
    assert!(!feasible_r);
    let vr = violations_r
        .iter()
        .find(|v| v.id == "vehicle.rearSuspension.friction_spragging" && v.margin > 0.0)
        .expect("normalized rear friction_spragging violation must be present");
    let first_readonly_r = vr
        .involved_paths
        .iter()
        .position(|p| p.starts_with("vehicle."))
        .expect("rear spragging violation must include vehicle hardpoint paths");
    for editable in [
        "setup.tireCompound",
        "boundary.surfaceGrip",
        "setup.rodLengthDeltaMmR",
    ] {
        let pos = vr
            .involved_paths
            .iter()
            .position(|p| p == editable)
            .unwrap_or_else(|| panic!("missing editable path {editable}"));
        assert!(
            pos < first_readonly_r,
            "editable path {editable} at {pos} must precede readonly vehicle path at {first_readonly_r}"
        );
    }

    let mut light_load_case = PhysicsInputV1::f1_2026_default();
    light_load_case.setup.tire_compound = TireCompound::C5;
    light_load_case.vehicle.front_suspension = retarget_axle_inner_pivots(
        &light_load_case.vehicle.front_suspension,
        rw,
        [0.0, 0.060, 0.0],
        [0.0, 0.060, 0.0],
        [0.0, 0.060, 0.0],
        [0.0, 0.060, 0.0],
        [0.0, 0.060, 0.0],
    );
    let (geom_ll, _) =
        suspension_build_from_spec(&light_load_case.vehicle, &light_load_case.setup)
            .expect("light-load test suspension builds");
    let mut k_mag_zero_rack = 0.0_f64;
    for h in [-0.045, -0.022, 0.0, 0.022] {
        let sol = solve_corner(
            &geom_ll.corners[1],
            Vec3::new(0.0, h, 0.0),
            Quat::identity(),
            0.0,
            None,
            true,
            0.0,
        );
        if sol.ok {
            k_mag_zero_rack = k_mag_zero_rack.max(scalar::js_hypot2(sol.k_x, sol.k_z));
        }
    }
    assert!(k_mag_zero_rack > 0.2);
    let mu_nom_unit = effective_mu(
        1800.0,
        1.0,
        TireCompound::C5,
        light_load_case.vehicle.tire_width_f,
    );
    let mu_light_unit = effective_mu(
        0.0,
        1.0,
        TireCompound::C5,
        light_load_case.vehicle.tire_width_f,
    );
    assert!(mu_light_unit > mu_nom_unit * 1.08);
    light_load_case.boundary.surface_grip =
        0.90 / (0.5 * (mu_nom_unit + mu_light_unit) * k_mag_zero_rack);
    let (feas_light_0, viol_light_0) = evaluate_feasibility_only(&light_load_case);
    assert!(
        !feas_light_0
            && viol_light_0
                .iter()
                .any(|v| v.id == "vehicle.frontSuspension.friction_spragging"),
        "light-load lower bound must reject spragging even when nominal load passes"
    );
    let mut ballasted = light_load_case.clone();
    ballasted.setup.fuel_mass = 110.0;
    let (feas_ballast, viol_ballast) = evaluate_feasibility_only(&ballasted);
    assert!(
        !feas_ballast
            && viol_ballast
                .iter()
                .any(|v| v.id == "vehicle.frontSuspension.friction_spragging"),
        "adding fuel ballast must not falsely cure light-load friction spragging"
    );

    let sweep_req = SweepRequest {
        run_id: "stage2b-sprag-parity".to_owned(),
        base: front_extreme,
        axes: [
            SweepAxis {
                path: NumericSetupPath::FuelMass,
                start: 0.0,
                end: 100.0,
                count: 2,
            },
            SweepAxis {
                path: NumericSetupPath::FrontWeightPct,
                start: 44.0,
                end: 48.0,
                count: 2,
            },
        ],
        metrics: vec![SweepMetric::CplvN],
        step_hz: 500,
        seed: 0,
    };
    let sweep_res =
        sweep::run_sequential(&sweep_req, &CancellationToken::new()).expect("sweep runs");
    assert_eq!(sweep_res.cell_status.len(), 4);
    assert!(
        sweep_res.cell_status.iter().all(|&st| st != 0),
        "non-geometry 2D sweep fast-path must reject spragging cells matching feasibility: {:?}",
        sweep_res.cell_status
    );
}

#[test]
fn outboard_caliper_continuity_across_zero_omega_threshold() {
    let mut input = PhysicsInputV1::f1_2026_default();
    input.boundary.speed_kph = 5.0;
    input.boundary.speed_hold = false;
    let mut sim = Sim::new(input);
    sim.state.velocity = Vec3::new(0.01, 0.0, 0.0);
    let ov = StepOverride {
        brake: Some(0.85),
        throttle: Some(0.0),
        speed_hold: Some(false),
        maneuver_active: true,
        ..StepOverride::default()
    };
    sim.set_step_override(Some(ov));

    let omegas = [
        -1e-4, -1e-8, -2e-9, -5e-10, 0.0, 5e-10, 2e-9, 1e-8, 1e-4,
    ];
    let mut loads = Vec::with_capacity(omegas.len());
    let mut eval = Evaluation::default();
    for &om in &omegas {
        sim.state.wheel_omega = [om; 4];
        sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
        assert!(sim.flags.finite);
        let corner_loads: [f64; 4] = core::array::from_fn(|i| eval.corners[i].force);
        for (i, &n) in corner_loads.iter().enumerate() {
            assert!(
                n.is_finite() && n > 100.0,
                "false wheel lift at omega={om:e} corner={i}: N={n}"
            );
        }
        loads.push(corner_loads);
    }

    for pair in loads.windows(2) {
        for (i, (&a, &b)) in pair[0].iter().zip(&pair[1]).enumerate() {
            let jump = (b - a).abs();
            assert!(
                jump < 25.0,
                "outboard caliper normal-load discontinuity on corner {i}: jump={jump:.2}N"
            );
        }
    }

    let mut slope_in = PhysicsInputV1::f1_2026_default();
    slope_in.boundary.slope_deg = 8.0;
    let stat = compute_static(&slope_in);
    assert!(stat.assembly_ok);
    let mut slope_sim = Sim::new(slope_in);
    slope_sim.capture_committed_into(&mut eval);
    assert!(slope_sim.flags.finite);
    for (i, (c, &sf)) in eval.corners.iter().zip(&stat.loads).enumerate() {
        assert!(
            (c.force - sf).abs() < 5.0,
            "slope parking corner {i} static={sf} vs sim={}",
            c.force
        );
    }
}

#[test]
fn bump_stop_3d_virtual_work_conjugacy() {
    let mut input = PhysicsInputV1::f1_2026_default();
    input.boundary.surface_grip = 0.0;
    input.setup.damper_rate_f = 0.0;
    input.setup.damper_rate_r = 0.0;
    input.setup.aero_level = 0.0;
    input.setup.bump_stop_gap_f = 12.0;
    input.setup.bump_stop_gap_r = 12.0;

    let mut sim = Sim::new(input);
    sim.full_speed_rig = true;
    let q0 = quat_from_euler(0.12, 0.003, -0.004);
    let pos0 = cg_from_body_point(
        Vec3::new(0.0, sim.reference.heave - 0.008, 0.0),
        q0,
        sim.reference.cg_body,
    );
    let vel0 = Vec3::new(0.8, -0.22, -0.5);
    let omega0 = Vec3::new(0.32, -0.18, 0.28);
    let road_y0 = [0.008, 0.008, 0.008, 0.008];
    let road_vel_y0 = [0.10, -0.08, 0.09, -0.06];

    sim.state.quaternion = q0;
    sim.state.position = pos0;
    sim.state.velocity = vel0;
    sim.state.omega_body = omega0;
    sim.rack_vel = 0.0;
    sim.corner_ratio = [None; 4];
    sim.corner_seed = [None; 4];
    sim.set_step_override(Some(StepOverride {
        road_y: road_y0,
        road_vel_y: road_vel_y0,
        ..StepOverride::default()
    }));
    let mut eval0 = Evaluation::default();
    sim.capture_committed_with_dt_into(SIM_DT, &mut eval0);
    assert!(sim.flags.finite);
    assert!(eval0.ratio_status.iter().all(|&s| s == RatioStatus::Ok));
    assert!(eval0.corners.iter().all(|c| c.force > 0.0));
    assert!(
        eval0
            .corners
            .iter()
            .any(|c| c.remaining_gap_mm < 0.0 && c.bump_stop_force > 100.0),
        "12 mm bump stop must engage at 3D rolled/pitched pose"
    );

    let eps = 1e-6_f64;
    let omega_norm = scalar::js_hypot3(omega0.x, omega0.y, omega0.z);
    let omega_axis = omega0.scale(1.0 / omega_norm);
    let dq_pos = Quat::from_axis_angle(omega_axis, omega_norm * eps);
    let dq_neg = Quat::from_axis_angle(omega_axis, -omega_norm * eps);

    let mut eval_pos = Evaluation::default();
    sim.state.quaternion = quat_normalize(q0.multiply(dq_pos));
    sim.state.position = pos0.add(vel0.scale(eps));
    sim.corner_ratio = [None; 4];
    sim.set_step_override(Some(StepOverride {
        road_y: core::array::from_fn(|i| road_y0[i] + road_vel_y0[i] * eps),
        road_vel_y: road_vel_y0,
        ..StepOverride::default()
    }));
    sim.capture_committed_with_dt_into(SIM_DT, &mut eval_pos);

    let mut eval_neg = Evaluation::default();
    sim.state.quaternion = quat_normalize(q0.multiply(dq_neg));
    sim.state.position = pos0.sub(vel0.scale(eps));
    sim.corner_ratio = [None; 4];
    sim.set_step_override(Some(StepOverride {
        road_y: core::array::from_fn(|i| road_y0[i] - road_vel_y0[i] * eps),
        road_vel_y: road_vel_y0,
        ..StepOverride::default()
    }));
    sim.capture_committed_with_dt_into(SIM_DT, &mut eval_neg);

    let omega_road0 = rotate(q0, omega0);
    for (i, &rvy) in road_vel_y0.iter().enumerate() {
        let c0 = &eval0.corners[i];
        if c0.remaining_gap_mm >= 0.0 {
            continue;
        }
        let row = &sim.reference.spring_design[i];
        let mr0 = if row.motion_ratio.is_finite() && row.motion_ratio.abs() > 1e-6 {
            row.motion_ratio.abs()
        } else {
            row.d_ld_delta.abs().max(0.5)
        };
        let pen_pos = -eval_pos.corners[i].remaining_gap_mm * 0.001;
        let pen_neg = -eval_neg.corners[i].remaining_gap_mm * 0.001;
        let dpen_dt_fd = (pen_pos - pen_neg) / (2.0 * eps);
        let pen_dot_analytic = -c0.length_dot / mr0;
        assert!(
            (dpen_dt_fd - pen_dot_analytic).abs() < 1e-5,
            "corner {i} 3D bump-stop pen_dot mismatch: fd={dpen_dt_fd:.6e} analytic={pen_dot_analytic:.6e}"
        );
        let pen0 = -c0.remaining_gap_mm * 0.001;
        let ratio = pen0 / (pen0 + 0.012);
        let f_el_eq = 420_000.0 * pen0 * ratio;
        let f_visc_eq = 4_500.0 * ratio * pen_dot_analytic;
        let f_bump_eq = (f_el_eq + f_visc_eq).max(0.0);
        let v_rigid = vel0.add(omega_road0.cross(c0.contact.sub(pos0)));
        let yc_dot = rvy - v_rigid.y;
        let p_contact = c0.bump_stop_force * yc_dot;
        let p_shaft = f_bump_eq * dpen_dt_fd;
        assert!(
            (p_contact - p_shaft).abs() < 1e-2,
            "corner {i} 3D bump-stop virtual-work mismatch: contact={p_contact:.4}W shaft={p_shaft:.4}W"
        );
    }
}

#[test]
fn frame_pack_degraded_nan_slot_predicate_matches_offsets() {
    for slot in 0..FRAME_PAIR_SCALAR_COUNT {
        let expected = (CORE_MOTION_RATIO_OFFSET..CORE_MOTION_RATIO_OFFSET + 4).contains(&slot)
            || (CORE_FRAME_SCALAR_COUNT + EXTENSION_ROCKER_RESIDUAL_MM_OFFSET
                ..CORE_FRAME_SCALAR_COUNT + EXTENSION_ROCKER_RESIDUAL_MM_OFFSET + 4)
                .contains(&slot);
        assert_eq!(is_degraded_nan_allowed_frame_pair_slot(slot), expected);
    }
}

#[cfg(feature = "wire")]
#[test]
fn fs01rpl6_degraded_nan_label_override_and_camber_shim_rad() {
    use fs01_physics::{
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain,
            ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
        },
        episode::{
            decode_replay_v6_to_episode_bundle, decode_replay_v6_to_episode_bundle_with_label,
            export_episode_replay_v6, EPISODE_BUNDLE_HEADER_BYTES,
        },
        json_lite::{self, JVal},
        replay::{unwrap_fs01_replay_v6, wrap_fs01_replay_v6},
    };

    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.05, y: 0.0 },
            CurveKeyframeV1 { x: 0.20, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(14.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let mut input = PhysicsInputV1::f1_2026_default();
    input.setup.camber_shim_deg_f = -2.5;
    input.setup.camber_shim_deg_r = -1.5;
    input.boundary.speed_kph = 120.0;
    input.boundary.speed_hold = true;
    input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.25,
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
    });

    let exported =
        export_episode_replay_v6(&input, 500, 7, "0.12.0", "2026-12-10T00:00:00Z").expect("export");
    let decoded_default =
        decode_replay_v6_to_episode_bundle(&exported.bytes, 11).expect("decode default");
    let decoded_labeled = decode_replay_v6_to_episode_bundle_with_label(
        &exported.bytes,
        11,
        Some("Custom Replay Track"),
    )
    .expect("decode labeled");

    let payload_off_def = u32::from_le_bytes(decoded_default[36..40].try_into().unwrap()) as usize;
    let payload_off_lbl = u32::from_le_bytes(decoded_labeled[36..40].try_into().unwrap()) as usize;
    assert_eq!(
        &decoded_default[payload_off_def..],
        &decoded_labeled[payload_off_lbl..]
    );

    let meta_len = u32::from_le_bytes(decoded_labeled[32..36].try_into().unwrap()) as usize;
    let meta_str = core::str::from_utf8(
        &decoded_labeled[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
    )
    .expect("utf8 meta");
    let meta = json_lite::parse(meta_str).expect("parse meta");
    assert!(matches!(
        meta.get("stepHz"),
        Some(JVal::Uint(500) | JVal::Int(500))
    ));
    let track0 = meta
        .get("tracks")
        .and_then(JVal::as_array)
        .and_then(|a| a.first())
        .expect("track 0");
    assert_eq!(
        track0.get("label").and_then(JVal::as_str),
        Some("Custom Replay Track")
    );
    let corners = track0
        .get("geometrySnapshot")
        .and_then(|g| g.get("corners"))
        .and_then(JVal::as_array)
        .expect("corners");
    let expected_shims = [2.5 * DEG, -2.5 * DEG, 1.5 * DEG, -1.5 * DEG];
    for (idx, (&exp, c)) in expected_shims.iter().zip(corners).enumerate() {
        let got = c
            .get("camberShimRad")
            .and_then(JVal::as_f64)
            .expect("camberShimRad present");
        assert!(
            (got - exp).abs() < 1e-15,
            "corner {idx} camberShimRad {got} != {exp}"
        );
    }

    let (hdr_str, embedded_fs02) = unwrap_fs01_replay_v6(&exported.bytes).expect("unwrap");
    let emb_payload_off = u32::from_le_bytes(embedded_fs02[36..40].try_into().unwrap()) as usize;

    let mut degraded_fs02 = embedded_fs02.to_vec();
    for slot in [86_usize, 87, 88, 89, 157, 158, 159, 160] {
        let off = emb_payload_off + slot * 8;
        degraded_fs02[off..off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
    }
    let degraded_replay = wrap_fs01_replay_v6(hdr_str.as_bytes(), &degraded_fs02).expect("wrap");
    let decoded_degraded =
        decode_replay_v6_to_episode_bundle(&degraded_replay, 12).expect("degraded NaN allowed");
    let deg_off = u32::from_le_bytes(decoded_degraded[36..40].try_into().unwrap()) as usize;
    for slot in [86_usize, 89, 157, 160] {
        let off = deg_off + slot * 8;
        let val = f64::from_le_bytes(decoded_degraded[off..off + 8].try_into().unwrap());
        assert!(val.is_nan(), "allowed degraded slot {slot} must preserve NaN");
    }

    let mut bad_nan_fs02 = embedded_fs02.to_vec();
    let bad_off = emb_payload_off + 5 * 8;
    bad_nan_fs02[bad_off..bad_off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
    let bad_nan_replay = wrap_fs01_replay_v6(hdr_str.as_bytes(), &bad_nan_fs02).expect("wrap");
    assert!(decode_replay_v6_to_episode_bundle(&bad_nan_replay, 13).is_err());

    let mut bad_inf_fs02 = embedded_fs02.to_vec();
    let inf_off = emb_payload_off + 157 * 8;
    bad_inf_fs02[inf_off..inf_off + 8].copy_from_slice(&f64::INFINITY.to_le_bytes());
    let bad_inf_replay = wrap_fs01_replay_v6(hdr_str.as_bytes(), &bad_inf_fs02).expect("wrap");
    assert!(decode_replay_v6_to_episode_bundle(&bad_inf_replay, 14).is_err());

    let proto_hdr = hdr_str.replacen('{', "{\"__proto__\":{},", 1);
    let proto_replay = wrap_fs01_replay_v6(proto_hdr.as_bytes(), embedded_fs02).expect("wrap");
    assert!(decode_replay_v6_to_episode_bundle(&proto_replay, 15).is_err());
}

#[test]
fn config_shared_hard_boundary_constants_align_across_modules() {
    assert_eq!(MIN_SURFACE_GRIP, 0.05);
    assert_eq!(AERO_BALANCE_PCT_CLAMP, (5.0, 95.0));
    assert_eq!(STATIC_SPEED_KPH_EPS, 1e-9);
    assert_eq!(EFFECTIVE_ZERO_SPEED_KPH, 0.1);
    assert_eq!(STRAIGHT_LINE_LAT_G_EPS, 1e-4);

    let mu_ice = effective_mu(2000.0, MIN_SURFACE_GRIP, TireCompound::C3, TIRE_WIDTH_REF);
    let mu_015 = effective_mu(2000.0, 0.15, TireCompound::C3, TIRE_WIDTH_REF);
    assert!(
        mu_ice < mu_015 * 0.5,
        "MIN_SURFACE_GRIP=0.05 must not be floored to 0.15: mu_ice={mu_ice} mu_015={mu_015}"
    );

    let mut low_grip = PhysicsInputV1::f1_2026_default();
    low_grip.boundary.speed_kph = 120.0;
    low_grip.boundary.surface_grip = MIN_SURFACE_GRIP - 0.01;
    let (low_ok, low_viols) = evaluate_feasibility_only(&low_grip);
    assert!(!low_ok);
    assert!(low_viols
        .iter()
        .any(|v| v.id == "boundary.surface_grip_positive"));
    let slice_report = evaluate_feasibility_and_slices(&FeasibilityEvalRequest {
        input: low_grip,
        parameter_ranges: vec![
            ParameterRangeSpecV1 {
                path: "boundary.speedKph".to_owned(),
                min: 20.0,
                max: 240.0,
            },
            ParameterRangeSpecV1 {
                path: "setup.aeroLevel".to_owned(),
                min: 0.0,
                max: 100.0,
            },
        ],
    });
    assert!(!slice_report.feasible);
    assert_eq!(slice_report.slices.len(), 2);
    for slice in &slice_report.slices {
        assert!(
            slice.intervals.is_empty(),
            "slice {} must stay empty when surfaceGrip < MIN_SURFACE_GRIP",
            slice.path
        );
    }

    let mut ice_cruise = PhysicsInputV1::f1_2026_default();
    ice_cruise.boundary.speed_kph = 50.0;
    ice_cruise.boundary.surface_grip = MIN_SURFACE_GRIP;
    let (ice_ok, ice_viols) = evaluate_feasibility_only(&ice_cruise);
    assert!(
        ice_ok,
        "50 km/h straight cruise at MIN_SURFACE_GRIP must be feasible, got {ice_viols:?}"
    );

    let mut nan_lat = PhysicsInputV1::f1_2026_default();
    nan_lat.boundary.target_lat_g = f64::NAN;
    assert!(!evaluate_feasibility_only(&nan_lat).0);

    let mut nan_cglat = PhysicsInputV1::f1_2026_default();
    nan_cglat.setup.cg_lateral = f64::NAN;
    assert!(!evaluate_feasibility_only(&nan_cglat).0);

    for &(raw_bal, expected_bal) in &[
        (2.0, AERO_BALANCE_PCT_CLAMP.0),
        (8.0, 8.0),
        (92.0, 92.0),
        (99.0, AERO_BALANCE_PCT_CLAMP.1),
    ] {
        let mut aero_in = PhysicsInputV1::f1_2026_default();
        aero_in.setup.aero_balance = raw_bal;
        let cfg = aero::config_from_input(&aero_in, 3.4);
        assert!(
            (cfg.aero_balance_pct - expected_bal).abs() < 1e-12,
            "aero_balance {raw_bal} -> {} expected {expected_bal}",
            cfg.aero_balance_pct
        );
    }

    let bc_static = BoundaryConditionV1 {
        speed_kph: 0.5 * STATIC_SPEED_KPH_EPS,
        target_lat_g: 1.5,
        ..BoundaryConditionV1::f1_2026_default()
    };
    assert_eq!(bc_static.classification(), MotionClassification::Static);
    assert_eq!(bc_static.normalized().speed_kph, 0.0);
    assert_eq!(bc_static.normalized().target_lat_g, 0.0);

    let bc_cruise = BoundaryConditionV1 {
        speed_kph: 100.0,
        target_lat_g: 0.5 * STRAIGHT_LINE_LAT_G_EPS,
        ..BoundaryConditionV1::f1_2026_default()
    };
    assert_eq!(bc_cruise.classification(), MotionClassification::Cruise);

    let bc_corner = BoundaryConditionV1 {
        speed_kph: 100.0,
        target_lat_g: 2.0 * STRAIGHT_LINE_LAT_G_EPS,
        ..BoundaryConditionV1::f1_2026_default()
    };
    assert_eq!(bc_corner.classification(), MotionClassification::Corner);

    let f_push = inboard_cartridge_template(true, ActuationMode::Pushrod);
    let f_pull = inboard_cartridge_template(true, ActuationMode::Pullrod);
    let r_pull = inboard_cartridge_template(false, ActuationMode::Pullrod);
    let r_push = inboard_cartridge_template(false, ActuationMode::Pushrod);
    assert!((f_push.nominal_rocker_gain_rad_per_m - f_pull.nominal_rocker_gain_rad_per_m).abs() > 0.01);
    assert!((r_pull.nominal_rocker_gain_rad_per_m - r_push.nominal_rocker_gain_rad_per_m).abs() > 1.0);
}

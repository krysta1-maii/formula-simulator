use fs01_math::{Quat, Scalar, Vec3};
use fs01_physics::{
    config::FlatStateV08,
    road::RoadFrame,
    static_solver::{
        AeroConfig, Frequencies, Pair, SpringDesign, StaticFeatures, StaticReference,
        ARB_MAX_RATE_FRONT, ARB_MAX_RATE_REAR,
    },
};
use serde_json::{json, Value};

pub fn number(value: Scalar) -> Value {
    if value.is_nan() {
        json!({"$f64":"NaN"})
    } else if value == Scalar::INFINITY {
        json!({"$f64":"+Infinity"})
    } else if value == Scalar::NEG_INFINITY {
        json!({"$f64":"-Infinity"})
    } else if value == 0.0 && value.is_sign_negative() {
        json!({"$f64":"-0"})
    } else {
        Value::from(value)
    }
}
fn numbers(values: &[Scalar]) -> Value {
    Value::Array(values.iter().map(|v| number(*v)).collect())
}
fn vec3(value: Vec3) -> Value {
    json!({"x":number(value.x),"y":number(value.y),"z":number(value.z)})
}
fn pair(value: Pair) -> Value {
    json!({"front":number(value.front),"rear":number(value.rear)})
}
fn frequencies(value: Frequencies) -> Value {
    json!({"heave":number(value.heave),"roll":number(value.roll),"pitch":number(value.pitch)})
}
fn quat(value: Quat) -> Value {
    json!({"w":number(value.w),"x":number(value.x),"y":number(value.y),"z":number(value.z)})
}
pub fn road_frame_json(frame: &RoadFrame) -> Value {
    json!({
        "q":quat(frame.q_road_to_world), "forward":vec3(frame.forward), "normal":vec3(frame.normal),
        "right":vec3(frame.right), "gravityWorld":vec3(frame.gravity_world),
        "gravityLocal":vec3(frame.gravity_local), "beta":number(frame.beta),
        "betaDeg":number(frame.beta_deg), "cosBeta":number(frame.cos_beta),
        "sinBeta":number(frame.sin_beta), "frictionDemand":number(frame.friction_demand),
    })
}
fn design_json(row: &SpringDesign) -> Value {
    json!({
        "length0":number(row.length0),"refLength":number(row.ref_length),
        "motionRatio":number(row.motion_ratio),"dLdDelta":number(row.d_ld_delta),
        "rockerAngle0":number(row.rocker_angle0),"dThetaDy":number(row.d_theta_dy),
        "d2ThetaDy2":number(row.d2_theta_dy2),"refAngle":number(row.ref_angle),
        "torsionRate":number(row.torsion_rate),"torsionRateDeg":number(row.torsion_rate_deg),
        "coilRate":number(row.coil_rate),"coilDamping":number(row.coil_damping),
        "designCornerY":number(row.design_corner_y),"bumpStopGap":number(row.bump_stop_gap),
    })
}
fn aero_json(aero: &AeroConfig) -> Value {
    json!({
        "enabled":aero.enabled,"rho":number(aero.rho),"refClA":number(aero.ref_cl_a),
        "refCdA":number(aero.ref_cd_a),"clA":number(aero.cl_a),"cdA":number(aero.cd_a),
        "aeroLevel":number(aero.aero_level),"aeroBalancePct":number(aero.aero_balance_pct),
        "frontShare":number(aero.front_share),"xCoP":number(aero.x_cop),"yCoP":number(aero.y_cop),
        "zCoP":number(aero.z_cop),"copBody":vec3(aero.cop_body),
    })
}
fn features_json(features: &StaticFeatures) -> Value {
    json!({
        "frontWeightPct":number(features.front_weight_pct),
        "frontRollStiffnessPct":number(features.front_roll_stiffness_pct),
        "aeroBalancePct":number(features.aero_balance_pct),"aeroLevel":number(features.aero_level),
        "aeroClA":number(features.aero_cl_a),"aeroCdA":number(features.aero_cd_a),
        "downforceAt300N":number(features.downforce_at300_n),"dragAt300N":number(features.drag_at300_n),
        "frequencies":frequencies(features.frequencies),
        "heaveDampingRatio":number(features.heave_damping_ratio),
        "dampingRatio":pair(features.damping_ratio),
        "rideHeightStaticMm":pair(features.ride_height_static_mm),
        "bumpStopGapMm":pair(features.bump_stop_gap_mm),
    })
}

pub fn static_json(model: &StaticReference) -> Value {
    let d = model.dims;
    let level_loads = model.level_loads;
    let level_front = level_loads[0] + level_loads[1];
    let level_rear = level_loads[2] + level_loads[3];
    let level_left = level_loads[0] + level_loads[2];
    let level_right = level_loads[1] + level_loads[3];
    let designs: Vec<Value> = model.spring_design.iter().map(design_json).collect();
    json!({
        "mass":number(model.mass),"totalWeight":number(model.total_weight),"totalNormal":number(model.total_normal),
        "xCG":number(model.x_cg),"zCG":number(model.z_cg),"hCG":number(model.h_cg),
        "px":number(model.px),"pz":number(model.pz),
        "projection":json!({"x":number(model.projection.x),"z":number(model.projection.z),
            "dx":number(model.projection.dx),"dz":number(model.projection.dz)}),
        "referencePoint":vec3(model.reference_point),"cgBody":vec3(model.cg_body),
        "dims":json!({"L":number(d.l),"tf":number(d.tf),"tr":number(d.tr),"R":number(d.r),
            "wF":number(d.w_f),"wR":number(d.w_r),"xF":number(d.x_f),"xR":number(d.x_r),
            "zF":number(d.z_f),"zR":number(d.z_r),"xCG":number(d.x_cg)}),
        "frame":road_frame_json(&model.frame),
        "heave":number(model.heave),"pitch":number(model.pitch),"roll":number(model.roll),
        "designPose":json!({"heave":number(model.design_pose.heave),"pitch":number(model.design_pose.pitch),"roll":number(model.design_pose.roll)}),
        "poseDeg":json!({"pitch":number(model.pose_deg.front),"roll":number(model.pose_deg.rear)}),
        "cornerY":numbers(&model.corner_y),"travelMm":numbers(&model.travel_mm),
        "baseLoads":numbers(&model.base_loads),"levelLoads":numbers(&model.level_loads),
        "level":json!({"loads":numbers(&level_loads),"front":number(level_front),"rear":number(level_rear),
            "left":number(level_left),"right":number(level_right)}),
        "rawLoads":numbers(&model.raw_loads),"loads":numbers(&model.loads),
        "liftedCount":model.lifted_count,"minRawLoad":number(model.min_raw_load),"sumLoads":number(model.sum_loads),
        "frontLoad":number(model.front_load),"rearLoad":number(model.rear_load),
        "leftLoad":number(model.left_load),"rightLoad":number(model.right_load),
        "maxLoad":number(model.max_load),"minLoad":number(model.min_load),
        "frontShare":number(model.front_share),"rearShare":number(model.rear_share),
        "leftShare":number(model.left_share),"rightShare":number(model.right_share),
        "normalMomentX":number(model.normal_moment_x),"normalMomentZ":number(model.normal_moment_z),
        "forceError":number(model.force_error),"momentXError":number(model.moment_x_error),
        "momentZError":number(model.moment_z_error),"frictionOk":model.friction_ok,
        "frictionDemand":number(model.friction_demand),"frictionCapacity":number(model.friction_capacity),
        "equilibriumOk":model.equilibrium_ok,"contactOk":model.contact_ok,
        "springType":"torsion-bar","springRates":numbers(&model.spring_rates),
        "springRateCoil":numbers(&model.spring_rate_coil),"cornerMass":numbers(&model.corner_mass),
        "dampingRatio":pair(model.damping_ratio),"criticalDamping":numbers(&model.critical_damping),
        "damperRateWheel":numbers(&model.damper_rate_wheel),"damperRateShaft":numbers(&model.damper_rate_shaft),
        "torsionBarRate":numbers(&model.torsion_bar_rate),"torsionBarRateDeg":numbers(&model.torsion_bar_rate_deg),
        "torsionTwistDeg":numbers(&model.torsion_twist_deg),"motionRatio":pair(model.motion_ratio),
        "torsionRatio":pair(model.torsion_ratio),"suspension":json!({"design":designs}),
        "inertia":json!({"Ixx":number(model.inertia.ixx),"Iyy":number(model.inertia.iyy),"Izz":number(model.inertia.izz)}),
        "stiffness":json!({"heave":number(model.stiffness.heave),"rollSpring":number(model.stiffness.roll_spring),
            "roll":number(model.stiffness.roll),"pitch":number(model.stiffness.pitch),
            "rollFront":number(model.stiffness.roll_front),"rollRear":number(model.stiffness.roll_rear)}),
        "frequencies":frequencies(model.frequencies),"heaveDampingRatio":number(model.heave_damping_ratio),
        "frontRollStiffnessPct":number(model.front_roll_stiffness_pct),
        "rideHeightStaticMm":pair(model.ride_height_static_mm),"bumpStopGapMm":pair(model.bump_stop_gap_mm),
        "arbRate":pair(model.arb_rate),"arbMaxRate":json!({"front":number(ARB_MAX_RATE_FRONT),"rear":number(ARB_MAX_RATE_REAR)}),
        "arbRollStiffness":number(model.arb_roll_stiffness),"arbForce":numbers(&model.arb_force),
        "arbMoment":number(model.arb_moment),"arbBladeAngleDeg":pair(model.arb_blade_angle_deg),
        "aero":aero_json(&model.aero),"staticFeatures":features_json(&model.static_features),
    })
}

pub fn parse_flat(value: &Value) -> Result<FlatStateV08, String> {
    let mut adjusted = value.clone();
    if let Some(object) = adjusted.as_object_mut() {
        let rate = object
            .get("playbackRate")
            .and_then(Value::as_f64)
            .unwrap_or(1.0);
        let name = match rate {
            value if (value - 0.05).abs() < f64::EPSILON => "0.05",
            value if (value - 0.1).abs() < f64::EPSILON => "0.1",
            value if (value - 0.25).abs() < f64::EPSILON => "0.25",
            value if (value - 0.5).abs() < f64::EPSILON => "0.5",
            value if (value - 2.0).abs() < f64::EPSILON => "2",
            _ => "1",
        };
        object.insert("playbackRate".to_owned(), Value::String(name.to_owned()));
    }
    serde_json::from_value(adjusted)
        .map_err(|error| format!("invalid FlatStateV08 source: {error}"))
}

pub fn patched_flat(patch: &Value) -> Result<FlatStateV08, String> {
    let mut base =
        serde_json::to_value(FlatStateV08::default()).map_err(|error| error.to_string())?;
    let patch_object = patch
        .as_object()
        .ok_or_else(|| "case patch must be an object".to_owned())?;
    let object = base
        .as_object_mut()
        .ok_or_else(|| "default flat state is not an object".to_owned())?;
    for (key, value) in patch_object {
        object.insert(key.clone(), value.clone());
    }
    parse_flat(&base)
}

pub fn corner_seed_json(seed: Option<fs01_physics::suspension::CornerSeed>) -> Value {
    match seed {
        None => json!({"thL":null,"thU":null,"spin":null,"rockerAngle":null}),
        Some(seed) => json!({
            "thL":number(seed.th_l),"thU":number(seed.th_u),
            "spin":number(seed.spin),"rockerAngle":number(seed.rocker_angle),
        }),
    }
}

fn vec3_array(value: Vec3) -> Value {
    Value::Array(vec![number(value.x), number(value.y), number(value.z)])
}
fn optional_number(value: Option<Scalar>) -> Value {
    value.map_or(Value::Null, number)
}

/// Exact public shape of JS suspSolveCorner's cloned result.
pub fn corner_solution_json(solution: &fs01_physics::suspension::CornerSolution) -> Value {
    let rocker = solution.rocker;
    json!({
        "thL":number(solution.th_l),"thU":number(solution.th_u),"spin":number(solution.spin),
        "frame":{"converged":solution.converged,"error":number(solution.error)},
        "rocker":{"angle":number(rocker.angle),"residual":number(rocker.residual),
            "feasible":rocker.feasible,"branch":rocker.branch},
        "coilLength":number(solution.coil_length),
        "motionRatio":optional_number(solution.motion_ratio),
        "dThetaDy":optional_number(solution.d_theta_dy),
        "motionRatioState":if solution.motion_ratio_ok { "ok" } else { "unavailable" },
        "ok":solution.ok,"seed":corner_seed_json(Some(solution.seed)),
        "converged":solution.converged,"error":number(solution.error),
        "wheelPos":vec3(solution.wheel_pos_body),
        "wheelQuat":json!({"x":number(solution.wheel_quat.x),"y":number(solution.wheel_quat.y),
            "z":number(solution.wheel_quat.z),"w":number(solution.wheel_quat.w)}),
        "contact":vec3(solution.contact_body),"contactBody":vec3(solution.contact_body),
        "wheelPosBody":vec3(solution.wheel_pos_body),
        "contactRoad":vec3(solution.contact_road),"wheelPosRoad":vec3(solution.wheel_pos_road),
        "pushPoint":vec3(solution.push_point),"rockerAngle":number(solution.rocker_angle),
        "roadY":number(solution.road_y),
    })
}

pub fn contact_array(value: Vec3) -> Value {
    vec3_array(value)
}

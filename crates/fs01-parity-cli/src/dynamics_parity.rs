use crate::{
    actual,
    legacy_v08::{
        advance_legacy_runtime, preset, sim_from_flat, sync_step_override, ExcitationKind,
        ExcitationRuntime,
    },
    package::{verify_suite_compared_count, VerifiedV080Golden, V080_EXPECTED_COMPARED_DYNAMICS},
    physics_parity::{compare_suite, FieldError, StaticVerifyOptions, SuiteReport},
    table::Table,
};
use fs01_math::Vec3;
use fs01_physics::dynamics::{Evaluation, Sim, SIM_DT};
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;

fn table_at(golden: &VerifiedV080Golden, path: &str) -> Result<Table, String> {
    golden.table(path)
}
fn json_at(golden: &VerifiedV080Golden, path: &str) -> Result<Value, String> {
    golden.json(path)
}
fn number(value: f64) -> Value {
    actual::number(value)
}
fn vec(value: Vec3) -> Value {
    json!([number(value.x), number(value.y), number(value.z)])
}
fn array4(values: &[f64; 4]) -> Value {
    Value::Array(values.iter().map(|value| number(*value)).collect())
}

fn state_row(sim: &Sim, evaluation: &Evaluation) -> Value {
    let state = sim.state;
    json!({
        "step":sim.step_count,
        "time":number(sim.time),
        "state":{
            "x":number(state.position.x),"y":number(state.position.y),"z":number(state.position.z),
            "vx":number(state.velocity.x),"vy":number(state.velocity.y),"vz":number(state.velocity.z),
            "qw":number(state.quaternion.w),"qx":number(state.quaternion.x),
            "qy":number(state.quaternion.y),"qz":number(state.quaternion.z),
            "wx":number(state.omega_body.x),"wy":number(state.omega_body.y),"wz":number(state.omega_body.z),
            "wheelOmega":array4(&state.wheel_omega),
        },
        "contact":{"mode":sim.contact.mode.as_str(),"branch":sim.contact.branch.as_str()},
        "ev":{"demand":number(evaluation.demand),"capacity":number(evaluation.capacity),
            "sumNormal":number(evaluation.sum_normal)},
        "flags":{"finite":sim.flags.finite,"solverDegraded":sim.solver_degraded},
    })
}

fn detail_row(sim: &Sim, evaluation: &Evaluation) -> Value {
    let corners: Vec<Value> = evaluation.corners.iter().map(|corner| {
        let tire = corner.tire;
        json!({
            "debugContact":vec(corner.contact),"debugWheel":vec(corner.wheel_pos),
            "debugContactBody":corner.solved.map_or(Value::Null, |value| vec(value.contact_body)),
            "debugWheelBody":corner.solved.map_or(Value::Null, |value| vec(value.wheel_pos_body)),
            "roadY":number(corner.road_y),"roadVelY":number(corner.road_vel_y),
            "cornerRelY":number(corner.corner_rel_y),"cornerRelVelY":number(corner.corner_rel_vel_y),
            "springForce":number(corner.spring_force),"dampingForce":number(corner.damping_force),
            "bumpStopForce":number(corner.bump_stop_force),"remainingGapMm":number(corner.remaining_gap_mm),
            "arbForce":number(corner.arb_force),"force":number(corner.force),
            "coilLength":number(corner.coil_length),"motionRatio":number(corner.motion_ratio),
            "coilSource":corner.coil_source,
            "fallbackReason":corner.fallback_reason.map_or(Value::Null, |value| Value::String(value.to_owned())),
            "tire":{
                "nextKappa":number(tire.next_kappa),"nextSigmaY":number(tire.next_sigma_y),
                "fMax":number(tire.f_max),"fx":number(tire.fx),"fy":number(tire.fy),
                "usage":number(tire.usage),"status":tire.status.as_str(),
            }
        })
    }).collect();
    json!({
        "step":sim.step_count,"time":number(sim.time),
        "state":{"wheelAngle":array4(&sim.state.wheel_angle)},
        "ev":{
            "force":vec(evaluation.force),"moment":vec(evaluation.moment),
            "momentParts":{
                "normal":vec(evaluation.moment_parts.normal),"friction":vec(evaluation.moment_parts.friction),
                "impulse":vec(evaluation.moment_parts.impulse),"aero":vec(evaluation.moment_parts.aero),
            },
            "aero":{"downforceN":number(evaluation.aero.downforce_n),"dragN":number(evaluation.aero.drag_n)},
            "corners":corners,
            "refPos":{"x":number(evaluation.ref_pos.x),"y":number(evaluation.ref_pos.y),"z":number(evaluation.ref_pos.z)},
            "euler":{"yaw":number(evaluation.euler.x),"pitch":number(evaluation.euler.y),"roll":number(evaluation.euler.z)},
            "sumNormal":number(evaluation.sum_normal),"demand":number(evaluation.demand),
            "capacity":number(evaluation.capacity),"accelLongG":number(evaluation.accel_long_g),
            "accelLatG":number(evaluation.accel_lat_g),"throttleEff":number(evaluation.throttle_eff),
            "brakeEff":number(evaluation.brake_eff),
        }
    })
}

fn full_state_row(sim: &Sim) -> Value {
    let state = sim.state;
    json!({
        "x":number(state.position.x),"y":number(state.position.y),"z":number(state.position.z),
        "vx":number(state.velocity.x),"vy":number(state.velocity.y),"vz":number(state.velocity.z),
        "qw":number(state.quaternion.w),"qx":number(state.quaternion.x),
        "qy":number(state.quaternion.y),"qz":number(state.quaternion.z),
        "wx":number(state.omega_body.x),"wy":number(state.omega_body.y),"wz":number(state.omega_body.z),
        "wheelOmega":array4(&state.wheel_omega),"wheelAngle":array4(&state.wheel_angle),
    })
}

fn contact_json(sim: &Sim) -> Value {
    let contact = sim.contact;
    json!({
        "mode":contact.mode.as_str(),"branch":contact.branch.as_str(),
        "dwell":contact.dwell,"since":number(contact.since),"changes":contact.changes,
        "lastChangeStep":contact.last_change_step,
        "reason":contact.reason.map_or(Value::Null, |reason| Value::String(reason.as_str().to_owned())),
        "slipSpeed":number(contact.slip_speed),"usage":number(contact.usage),
    })
}

fn final_row(sim: &Sim, evaluation: &Evaluation) -> Value {
    let corners: Vec<Value> = evaluation.corners.iter().enumerate().map(|(index, corner)| {
        let tire = corner.tire;
        let key = ["FL","FR","RL","RR"][index];
        json!({
            "key":key,
            "contact":vec(corner.contact),"roadY":number(corner.road_y),"roadVelY":number(corner.road_vel_y),
            "cornerRelY":number(corner.corner_rel_y),"cornerRelVelY":number(corner.corner_rel_vel_y),
            "springForce":number(corner.spring_force),"dampingForce":number(corner.damping_force),
            "bumpStopForce":number(corner.bump_stop_force),"remainingGapMm":number(corner.remaining_gap_mm),
            "arbForce":number(corner.arb_force),"rawForce":number(corner.raw_force),"force":number(corner.force),
            "coilLength":number(corner.coil_length),"lengthDot":number(corner.length_dot),
            "motionRatio":number(corner.motion_ratio),"coilSource":corner.coil_source,
            "fallbackReason":corner.fallback_reason.map_or(Value::Null, |value| Value::String(value.to_owned())),
            "slipVelocity":[number(corner.slip_velocity[0]),number(corner.slip_velocity[1])],
            "tire":{
                "vLong":number(tire.v_long),"vLat":number(tire.v_lat),"vWheel":number(tire.v_wheel),
                "kappaSS":Value::Null,"sigmaYSS":Value::Null,
                "nextKappa":number(tire.next_kappa),"nextSigmaY":number(tire.next_sigma_y),
                "alphaDeg":number(tire.alpha_deg),"muEff":number(tire.mu_eff),
                "fMax":number(tire.f_max),"fx":number(tire.fx),"fy":number(tire.fy),
                "forceRoadX":Value::Null,"forceRoadZ":Value::Null,
                "usage":number(tire.usage),"dFxDomega":number(tire.d_fx_domega),"status":tire.status.as_str(),
            }
        })
    }).collect();
    let aero = evaluation.aero;
    json!({
        "step":sim.step_count,"time":number(sim.time),"state":full_state_row(sim),
        "tireState":{"kappa":array4(&sim.tire_state.kappa),"sigmaY":array4(&sim.tire_state.sigma_y)},
        "contact":contact_json(sim),
        "ev":{
            "force":vec(evaluation.force),"moment":vec(evaluation.moment),
            "momentParts":{
                "normal":vec(evaluation.moment_parts.normal),"friction":vec(evaluation.moment_parts.friction),
                "impulse":vec(evaluation.moment_parts.impulse),"aero":vec(evaluation.moment_parts.aero),
            },
            "aero":{
                "speed":number(aero.speed),"qBar":number(aero.q_bar),"clA":number(aero.cl_a),"cdA":number(aero.cd_a),
                "xCoP":number(aero.x_cop),"downforceN":number(aero.downforce_n),"dragN":number(aero.drag_n),
                "downforceRoad":vec(aero.downforce_road),"dragRoad":vec(aero.drag_road),"copRoad":vec(aero.cop_road),
            },
            "corners":corners,
            "torques":evaluation.torques.map_or_else(|| json!({
                "throttleEff":null,"brakeEff":null,"drive":[null,null,null,null],
                "brakeCap":[null,null,null,null],
            }), |torques| json!({
                "throttleEff":number(torques.throttle_eff),"brakeEff":number(torques.brake_eff),
                "drive":array4(&torques.drive),"brakeCap":array4(&torques.brake_cap),
            })),
            "refPos":{"x":number(evaluation.ref_pos.x),"y":number(evaluation.ref_pos.y),"z":number(evaluation.ref_pos.z)},
            "euler":{"yaw":number(evaluation.euler.x),"pitch":number(evaluation.euler.y),"roll":number(evaluation.euler.z)},
            "omegaRoad":vec(evaluation.omega_road),
            "sumNormal":number(evaluation.sum_normal),"demand":number(evaluation.demand),
            "capacity":number(evaluation.capacity),"accelLongG":number(evaluation.accel_long_g),
            "accelLatG":number(evaluation.accel_lat_g),"throttleEff":number(evaluation.throttle_eff),
            "brakeEff":number(evaluation.brake_eff),
        },
        "flags":{
            "holding":sim.flags.holding,"sliding":sim.flags.sliding,"finite":sim.flags.finite,
            "boundary":sim.flags.boundary,"recovered":sim.flags.recovered,
            "solverDegraded":sim.solver_degraded,"solverFailed":sim.solver_failed,
        }
    })
}

#[derive(Default)]
struct DynamicSummary {
    finite: bool,
    min_normal: f64,
    min_gap: f64,
    max_usage: f64,
    degraded_steps: usize,
    contact_transitions: usize,
    tire_transitions: usize,
    anomalies: Vec<Value>,
}
impl DynamicSummary {
    fn new() -> Self {
        Self {
            finite: true,
            min_normal: f64::INFINITY,
            min_gap: f64::INFINITY,
            ..Self::default()
        }
    }
    fn update(&mut self, sim: &Sim, evaluation: &Evaluation) {
        for corner in &evaluation.corners {
            self.min_normal = self.min_normal.min(corner.force);
            self.min_gap = self.min_gap.min(corner.remaining_gap_mm);
            if corner.tire.usage.is_finite() {
                self.max_usage = self.max_usage.max(corner.tire.usage);
            }
        }
        if sim.solver_degraded {
            self.degraded_steps += 1;
        }
        if !sim.flags.finite || !state_finite(sim) {
            self.finite = false;
        }
    }
    fn json(&self) -> Value {
        json!({
            "finite":self.finite,"minNormalN":number(self.min_normal),
            "minRemainingGapMm":number(self.min_gap),"maxTireUsage":number(self.max_usage),
            "solverDegradedSteps":self.degraded_steps,"contactTransitions":self.contact_transitions,
            "tireStatusTransitions":self.tire_transitions,"anomalies":self.anomalies,
        })
    }
}

fn state_finite(sim: &Sim) -> bool {
    let state = sim.state;
    [
        state.position.x,
        state.position.y,
        state.position.z,
        state.velocity.x,
        state.velocity.y,
        state.velocity.z,
        state.quaternion.w,
        state.quaternion.x,
        state.quaternion.y,
        state.quaternion.z,
        state.omega_body.x,
        state.omega_body.y,
        state.omega_body.z,
    ]
    .into_iter()
    .all(f64::is_finite)
        && state
            .wheel_omega
            .into_iter()
            .chain(state.wheel_angle)
            .all(f64::is_finite)
}

struct DynamicRun {
    states: Vec<Value>,
    details: Vec<Value>,
    events: Vec<Value>,
    summary: DynamicSummary,
    final_row: Value,
}

fn dynamic_envelopes(case: &Value, steps: usize) -> Result<DynamicRun, String> {
    let source = case
        .get("source")
        .ok_or_else(|| "dynamic case missing source".to_owned())?;
    let source = actual::parse_flat(source)?;
    let mut sim = sim_from_flat(&source);
    let mut runtime = if let Some(kind) = case
        .get("kind")
        .and_then(Value::as_str)
        .filter(|kind| !kind.is_empty())
    {
        let kind = ExcitationKind::from_str(kind)
            .ok_or_else(|| "unknown dynamic excitation".to_owned())?;
        let cg = sim.reference.cg_body;
        Some(ExcitationRuntime::new(
            preset(kind, sim.time),
            sim.time,
            [cg.x, cg.y, cg.z],
        ))
    } else {
        None
    };
    sync_step_override(&mut sim, runtime.as_ref());
    let mut states = Vec::with_capacity(steps + 1);
    let mut details = Vec::with_capacity(steps / 5 + 1);
    let mut trace = Vec::new();
    let mut evaluation = sim.capture_committed();
    states.push(state_row(&sim, &evaluation));
    details.push(detail_row(&sim, &evaluation));
    if std::env::var_os("FS01_DUMP_ACTUAL").is_some() {
        trace.push(detail_row(&sim, &evaluation));
    }
    let mut events = Vec::new();
    let mut summary = DynamicSummary::new();
    summary.update(&sim, &evaluation);
    let mut previous_tire = evaluation.corners.map(|corner| corner.tire.status.as_str());
    let mut previous_finite = sim.flags.finite;
    let mut previous_solver = sim.solver_degraded;
    for index in 0..steps {
        let before = sim.contact;
        sim.step(SIM_DT);
        advance_legacy_runtime(&mut sim, &mut runtime);
        evaluation = sim.capture_committed();
        states.push(state_row(&sim, &evaluation));
        if (index + 1) % 5 == 0 {
            details.push(detail_row(&sim, &evaluation));
        }
        if std::env::var_os("FS01_DUMP_ACTUAL").is_some() {
            trace.push(detail_row(&sim, &evaluation));
        }
        summary.update(&sim, &evaluation);
        if before.mode != sim.contact.mode || before.branch != sim.contact.branch {
            summary.contact_transitions += 1;
            events.push(json!({
                "type":"contact","step":sim.step_count,"time":number(sim.time),
                "from":{"mode":before.mode.as_str(),"branch":before.branch.as_str()},
                "to":{"mode":sim.contact.mode.as_str(),"branch":sim.contact.branch.as_str()},
                "reason":sim.contact.reason.map_or(Value::Null, |value| Value::String(value.as_str().to_owned())),
                "dwell":sim.contact.dwell,"demand":number(evaluation.demand),"capacity":number(evaluation.capacity),
                "slipSpeed":number(sim.contact.slip_speed),
            }));
        }
        for (corner_index, previous_status) in previous_tire.iter().enumerate() {
            let status = evaluation.corners[corner_index].tire.status.as_str();
            if status != *previous_status {
                summary.tire_transitions += 1;
                events.push(
                    json!({"type":"tireStatus","step":sim.step_count,"time":number(sim.time),
                    "cornerIndex":corner_index,"from":*previous_status,"to":status}),
                );
            }
        }
        previous_tire = evaluation.corners.map(|corner| corner.tire.status.as_str());
        if previous_finite != sim.flags.finite {
            let anomaly = json!({"type":"finiteFlag","step":sim.step_count,
                "from":previous_finite,"to":sim.flags.finite});
            summary.anomalies.push(anomaly.clone());
            let mut event = anomaly.as_object().expect("anomaly object").clone();
            event.insert("time".to_owned(), number(sim.time));
            events.push(Value::Object(event));
            previous_finite = sim.flags.finite;
        }
        if previous_solver != sim.solver_degraded {
            events.push(
                json!({"type":"solverDegraded","step":sim.step_count,"time":number(sim.time),
                "from":previous_solver,"to":sim.solver_degraded}),
            );
            previous_solver = sim.solver_degraded;
        }
    }
    if std::env::var_os("FS01_DUMP_ACTUAL").is_some() {
        let id = case.get("id").and_then(Value::as_str).unwrap_or("dynamic");
        let path = format!(
            "{}/target/reports/{id}-trace.json",
            env!("CARGO_MANIFEST_DIR")
        );
        fs::write(path, serde_json::to_vec(&trace).expect("trace json"))
            .map_err(|error| error.to_string())?;
    }
    let final_row = final_row(&sim, &evaluation);
    Ok(DynamicRun {
        states,
        details,
        events,
        summary,
        final_row,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSuiteReport {
    pub suite: String,
    pub compared: u64,
    pub divergences: u64,
    pub max_abs: Option<f64>,
    pub first_divergence: Option<Value>,
    pub errors: Vec<Value>,
}

fn event_error(
    report: &mut EventSuiteReport,
    path: &str,
    expected: &Value,
    actual: &Value,
    abs: Option<f64>,
    options: &StaticVerifyOptions,
) {
    report.divergences += 1;
    let error = json!({"path":path,"expected":expected,"actual":actual,"absError":abs});
    if report.first_divergence.is_none() {
        report.first_divergence = Some(error.clone());
    }
    if report.errors.len() < options.max_errors {
        report.errors.push(error);
    }
}

fn compare_event_values(
    report: &mut EventSuiteReport,
    path: &str,
    expected: &Value,
    actual: &Value,
    options: &StaticVerifyOptions,
) {
    if options.first_divergence && report.divergences > 0 {
        return;
    }
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => {
            let keys: std::collections::BTreeSet<_> =
                expected.keys().chain(actual.keys()).collect();
            for key in keys {
                let path = format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
                match (expected.get(key), actual.get(key)) {
                    (Some(expected), Some(actual)) => {
                        compare_event_values(report, &path, expected, actual, options)
                    }
                    (Some(expected), None) => {
                        report.compared += 1;
                        event_error(report, &path, expected, &Value::Null, None, options);
                    }
                    (None, Some(actual)) => {
                        report.compared += 1;
                        event_error(report, &path, &Value::Null, actual, None, options);
                    }
                    _ => unreachable!(),
                }
                if options.first_divergence && report.divergences > 0 {
                    return;
                }
            }
        }
        (Value::Array(expected), Value::Array(actual)) => {
            if expected.len() != actual.len() {
                report.compared += 1;
                event_error(
                    report,
                    path,
                    &Value::from(expected.len()),
                    &Value::from(actual.len()),
                    None,
                    options,
                );
                return;
            }
            for (index, (expected, actual)) in expected.iter().zip(actual).enumerate() {
                compare_event_values(
                    report,
                    &format!("{path}/{index}"),
                    expected,
                    actual,
                    options,
                );
                if options.first_divergence && report.divergences > 0 {
                    return;
                }
            }
        }
        _ => {
            report.compared += 1;
            let numeric = match (expected.as_f64(), actual.as_f64()) {
                (Some(expected), Some(actual)) => Some((actual - expected).abs()),
                _ => None,
            };
            if let Some(difference) = numeric {
                report.max_abs = Some(report.max_abs.map_or(difference, |old| old.max(difference)));
                if difference > 1e-9 {
                    event_error(report, path, expected, actual, Some(difference), options);
                }
            } else if expected != actual {
                event_error(report, path, expected, actual, None, options);
            }
        }
    }
}

fn compare_events(
    suite: String,
    expected: &Value,
    actual: &Value,
    options: &StaticVerifyOptions,
) -> EventSuiteReport {
    let mut report = EventSuiteReport {
        suite,
        compared: 0,
        divergences: 0,
        max_abs: None,
        first_divergence: None,
        errors: Vec::new(),
    };
    compare_event_values(&mut report, "", expected, actual, options);
    report
}

struct RandomRun {
    checkpoints: Vec<Value>,
    finals: Vec<Value>,
    document: Value,
}

fn random_envelopes(golden: &VerifiedV080Golden, steps: usize) -> Result<RandomRun, String> {
    let document = json_at(golden, "random/cases.json")?;
    let cases = document
        .get("cases")
        .and_then(Value::as_array)
        .ok_or_else(|| "random cases missing".to_owned())?;
    if cases.len() != 1000 {
        return Err(format!("random case count {} != 1000", cases.len()));
    }
    let expected_events = json_at(golden, "random/events.json")?;
    let checkpoint_steps = document
        .get("checkpointSteps")
        .cloned()
        .unwrap_or_else(|| json!([0, 500, 1000, 1500, 2000, 2500, 3000]));
    let mut checkpoints = Vec::with_capacity(cases.len() * 7);
    let mut finals = Vec::with_capacity(cases.len());
    let mut events = Vec::new();
    let mut actual_cases = Vec::with_capacity(cases.len());
    for (index, case) in cases.iter().enumerate() {
        let case_id = case
            .get("caseId")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("random case {index} missing caseId"))?;
        let source = actual::parse_flat(
            case.get("source")
                .ok_or_else(|| format!("{case_id} missing source"))?,
        )?;
        let mut sim = sim_from_flat(&source);
        let mut runtime = if let Some(excitation) =
            case.get("excitation").filter(|value| !value.is_null())
        {
            let kind = excitation
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("{case_id} missing excitation kind"))?;
            let kind = ExcitationKind::from_str(kind)
                .ok_or_else(|| format!("{case_id} unknown kind {kind}"))?;
            let mut spec = preset(kind, sim.time);
            if let Some(speed) = excitation
                .pointer("/params/speedKph")
                .and_then(Value::as_f64)
            {
                spec.params.speed_kph = speed;
            }
            let cg = sim.reference.cg_body;
            Some(ExcitationRuntime::new(spec, sim.time, [cg.x, cg.y, cg.z]))
        } else {
            None
        };
        sync_step_override(&mut sim, runtime.as_ref());
        let mut sample = sim.capture_committed();
        checkpoints.push(json!({"caseIndex":index,"sample":state_row(&sim,&sample)}));
        let mut previous_finite = sim.flags.finite;
        let mut previous_solver = sim.solver_degraded;
        let mut anomalies: Vec<Value> = Vec::new();
        let mut min_normal = sample.sum_normal;
        let mut min_gap = sample.corners.iter().fold(f64::INFINITY, |value, corner| {
            value.min(corner.remaining_gap_mm)
        });
        let mut max_usage: f64 = 0.0;
        let mut degraded_steps = 0;
        let mut contact_transitions = 0;
        for _ in 0..steps {
            let before = sim.contact;
            let step_evaluation = sim.step(SIM_DT);
            advance_legacy_runtime(&mut sim, &mut runtime);
            for corner in &step_evaluation.corners {
                min_normal = min_normal.min(corner.force);
                min_gap = min_gap.min(corner.remaining_gap_mm);
                if corner.tire.usage.is_finite() {
                    max_usage = max_usage.max(corner.tire.usage);
                }
            }
            if sim.solver_degraded {
                degraded_steps += 1;
            }
            let contact_changed =
                before.mode != sim.contact.mode || before.branch != sim.contact.branch;
            let checkpoint = sim.step_count % 500 == 0;
            if contact_changed || checkpoint {
                sample = sim.capture_committed();
            }
            if checkpoint {
                checkpoints.push(json!({"caseIndex":index,"sample":state_row(&sim,&sample)}));
            }
            if contact_changed {
                contact_transitions += 1;
                events.push(json!({
                    "caseIndex":index,"caseId":case_id,"type":"contact","step":sim.step_count,"time":number(sim.time),
                    "from":{"mode":before.mode.as_str(),"branch":before.branch.as_str()},
                    "to":{"mode":sim.contact.mode.as_str(),"branch":sim.contact.branch.as_str()},
                    "reason":sim.contact.reason.map_or(Value::Null, |value| Value::String(value.as_str().to_owned())),
                    "dwell":sim.contact.dwell,"demand":number(sample.demand),"capacity":number(sample.capacity),
                }));
            }
            let finite = state_finite(&sim);
            if previous_finite != sim.flags.finite || !finite {
                let anomaly = json!({"caseIndex":index,"caseId":case_id,"type":"finite","step":sim.step_count,
                    "flagBefore":previous_finite,"flagAfter":sim.flags.finite,"stateFinite":finite});
                if anomalies
                    .last()
                    .and_then(|value| value.get("step"))
                    .and_then(Value::as_u64)
                    != Some(sim.step_count as u64)
                {
                    anomalies.push(anomaly.clone());
                    let mut event = anomaly.as_object().expect("anomaly object").clone();
                    event.insert("time".to_owned(), number(sim.time));
                    events.push(Value::Object(event));
                }
                previous_finite = sim.flags.finite;
            }
            if previous_solver != sim.solver_degraded {
                events.push(json!({"caseIndex":index,"caseId":case_id,"type":"solverDegraded","step":sim.step_count,
                    "time":number(sim.time),"from":previous_solver,"to":sim.solver_degraded}));
                previous_solver = sim.solver_degraded;
            }
        }
        sample = sim.capture_committed();
        finals.push(json!({
            "caseIndex":index,"sample":detail_row(&sim,&sample),
            "finalState":full_state_row(&sim),
            "finalTireState":{"kappa":array4(&sim.tire_state.kappa),"sigmaY":array4(&sim.tire_state.sigma_y)},
        }));
        if !sim.flags.finite {
            anomalies.push(json!({"caseIndex":index,"caseId":case_id,"type":"finalFiniteFlag","step":sim.step_count}));
        }
        actual_cases.push(json!({
            "caseIndex":index,"caseId":case_id,
            "summary":{
                "finite":anomalies.is_empty() && sim.flags.finite,"minNormalN":number(min_normal),
                "minRemainingGapMm":number(min_gap),"maxTireUsage":number(max_usage),
                "solverDegradedSteps":degraded_steps,"contactTransitions":contact_transitions,
            },
            "anomalies":anomalies,
        }));
    }
    if checkpoints.len() != 7000 {
        return Err(format!(
            "random checkpoint rows {} != 7000",
            checkpoints.len()
        ));
    }
    let expected_cases: Vec<Value> = cases
        .iter()
        .map(|case| {
            json!({
                "caseIndex":case.get("caseIndex"),"caseId":case.get("caseId"),
                "summary":case.get("summary"),"anomalies":case.get("anomalies"),
            })
        })
        .collect();
    let expected_document = json!({
        "count":cases.len(),"dynamicStepsPerCase":steps,"checkpointSteps":checkpoint_steps,
        "eventCount":expected_events.get("count"),"events":expected_events.get("events"),"cases":expected_cases,
    });
    let actual_document = json!({
        "count":cases.len(),"dynamicStepsPerCase":steps,"checkpointSteps":checkpoint_steps,
        "eventCount":events.len(),"events":events,"cases":actual_cases,
    });
    Ok(RandomRun {
        checkpoints,
        finals,
        document: json!({"expected":expected_document,"actual":actual_document}),
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicsVerifyReport {
    pub command: &'static str,
    pub status: &'static str,
    pub physics_parity: &'static str,
    pub compared: u64,
    pub divergences: u64,
    pub max_abs: Option<f64>,
    pub max_rel: Option<f64>,
    pub first_divergence: Option<FieldError>,
    pub first_event_divergence: Option<Value>,
    pub suites: Vec<SuiteReport>,
    pub event_suites: Vec<EventSuiteReport>,
    pub directed_cases: usize,
    pub random_cases: usize,
    pub checkpoint_rows: usize,
    pub complete: bool,
}

pub fn verify_dynamics(options: &StaticVerifyOptions) -> Result<DynamicsVerifyReport, String> {
    let golden = VerifiedV080Golden::open(&options.golden)?;
    let document = json_at(&golden, "dynamics/cases.json")?;
    let steps = document
        .get("stepsPerCase")
        .and_then(Value::as_u64)
        .unwrap_or(3000) as usize;
    let cases = document
        .get("cases")
        .and_then(Value::as_array)
        .ok_or_else(|| "dynamics cases missing".to_owned())?;
    let all = options.suite == "all";
    let directed_all = all || options.suite == "dynamics";
    let include_random = all || options.suite == "random";
    let mut suites = Vec::new();
    let mut event_suites = Vec::new();
    let mut directed_cases = 0;
    for case in cases {
        let id = case
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "dynamic case missing id".to_owned())?;
        let group = if id.starts_with("contact-") {
            "contact"
        } else if id.starts_with("impulse") {
            "impulse"
        } else {
            "maneuver"
        };
        if !(directed_all || options.suite == group || options.suite == id) {
            continue;
        }
        directed_cases += 1;
        let run = dynamic_envelopes(case, steps)?;
        if std::env::var_os("FS01_DUMP_ACTUAL").is_some() {
            let path = format!(
                "{}/target/reports/{id}-actual.json",
                env!("CARGO_MANIFEST_DIR")
            );
            fs::write(path, serde_json::to_vec(&json!({
                "states":&run.states,"details":&run.details,"events":&run.events,"final":&run.final_row,
            })).expect("dump actual")).map_err(|error| error.to_string())?;
        }
        let state_path = case
            .get("stateFile")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing stateFile".to_owned())?;
        let state = table_at(&golden, state_path)?;
        suites.push(compare_suite(
            &format!("{id}.state"),
            &state,
            "/dynamicState",
            &run.states,
            options,
        )?);
        if let Some(detail_path) = case.get("detailFile").and_then(Value::as_str) {
            let detail = table_at(&golden, detail_path)?;
            suites.push(compare_suite(
                &format!("{id}.detail"),
                &detail,
                "/dynamicDetail",
                &run.details,
                options,
            )?);
        }
        let events_path = case
            .get("eventsFile")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{id} missing eventsFile"))?;
        let expected_events = json_at(&golden, events_path)?;
        let expected = json!({
            "count":expected_events.get("count"),"events":expected_events.get("events"),
            "summary":case.get("summary"),"final":case.get("final"),
        });
        let actual = json!({
            "count":run.events.len(),"events":run.events,
            "summary":run.summary.json(),"final":run.final_row,
        });
        event_suites.push(compare_events(
            format!("{id}.events"),
            &expected,
            &actual,
            options,
        ));
    }
    let mut random_cases = 0;
    let mut checkpoint_rows = 0;
    if include_random {
        let random_document = json_at(&golden, "random/cases.json")?;
        let random_steps = random_document
            .get("dynamicStepsPerCase")
            .and_then(Value::as_u64)
            .unwrap_or(3000) as usize;
        let run = random_envelopes(&golden, random_steps)?;
        if std::env::var_os("FS01_DUMP_ACTUAL").is_some() {
            let path = format!(
                "{}/target/reports/random-actual.json",
                env!("CARGO_MANIFEST_DIR")
            );
            fs::write(
                path,
                serde_json::to_vec(&json!({
                    "checkpoints":&run.checkpoints,"finals":&run.finals,
                    "actual":run.document.get("actual"),
                }))
                .expect("dump random actual"),
            )
            .map_err(|error| error.to_string())?;
        }
        random_cases = 1000;
        checkpoint_rows = run.checkpoints.len();
        let checkpoint = table_at(&golden, "random/checkpoints.fsgv")?;
        suites.push(compare_suite(
            "randomCheckpoint",
            &checkpoint,
            "/randomCheckpoint",
            &run.checkpoints,
            options,
        )?);
        let final_table = table_at(&golden, "random/final.fsgv")?;
        suites.push(compare_suite(
            "randomFinal",
            &final_table,
            "/randomFinal",
            &run.finals,
            options,
        )?);
        event_suites.push(compare_events(
            "randomEvents".to_owned(),
            run.document
                .get("expected")
                .expect("expected random document"),
            run.document.get("actual").expect("actual random document"),
            options,
        ));
    }
    if directed_cases == 0 && random_cases == 0 {
        return Err(format!("unknown dynamics suite {:?}", options.suite));
    }
    let mut compared: u64 = suites.iter().map(|suite| suite.summary().0).sum();
    compared += event_suites.iter().map(|suite| suite.compared).sum::<u64>();
    let mut divergences = suites.iter().map(|suite| suite.summary().1).sum::<u64>();
    divergences += event_suites
        .iter()
        .map(|suite| suite.divergences)
        .sum::<u64>();
    if all && (!options.first_divergence || divergences == 0) {
        verify_suite_compared_count(
            "verify-dynamics",
            compared,
            V080_EXPECTED_COMPARED_DYNAMICS,
        )?;
    }
    let max_abs = suites
        .iter()
        .filter_map(|suite| suite.summary().2)
        .chain(event_suites.iter().filter_map(|suite| suite.max_abs))
        .fold(None, |old: Option<f64>, value| {
            Some(old.map_or(value, |v| v.max(value)))
        });
    let max_rel = suites
        .iter()
        .filter_map(|suite| suite.summary().3)
        .fold(None, |old: Option<f64>, value| {
            Some(old.map_or(value, |v| v.max(value)))
        });
    let first_divergence = suites.iter().find_map(|suite| suite.first());
    let first_event_divergence = event_suites
        .iter()
        .find_map(|suite| suite.first_divergence.clone());
    let pass = compared > 0 && divergences == 0;
    Ok(DynamicsVerifyReport {
        command: "verify-dynamics",
        status: if pass { "pass" } else { "fail" },
        physics_parity: if pass { "pass" } else { "fail" },
        compared,
        divergences,
        max_abs,
        max_rel,
        first_divergence,
        first_event_divergence,
        suites,
        event_suites,
        directed_cases,
        random_cases,
        checkpoint_rows,
        complete: !options.first_divergence || divergences == 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn impulse_heave_real_dynamics() {
        let report = verify_dynamics(&StaticVerifyOptions {
            golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
            suite: "impulseHeave".to_owned(),
            first_divergence: false,
            max_errors: 100000,
        })
        .expect("dynamic report");
        if report.divergences > 0 {
            println!(
                "first={}",
                serde_json::to_string_pretty(&report.first_divergence).expect("first")
            );
            for suite in &report.suites {
                let value = serde_json::to_value(suite).expect("suite json");
                let mut errors = value
                    .get("errors")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                errors.sort_by(|a, b| {
                    b.get("absError")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                        .total_cmp(&a.get("absError").and_then(Value::as_f64).unwrap_or(0.0))
                });
                println!(
                    "{}",
                    serde_json::to_string_pretty(&errors[..errors.len().min(3)]).expect("errors")
                );
                let selected: Vec<Value> = errors
                    .iter()
                    .filter(|error| {
                        let path = error.get("path").and_then(Value::as_str).unwrap_or("");
                        path.contains("/state/")
                            || path.contains("springForce")
                            || path.contains("coilLength")
                    })
                    .take(12)
                    .cloned()
                    .collect();
                println!(
                    "selected={}",
                    serde_json::to_string_pretty(&selected).expect("selected")
                );
            }
        }
        assert_eq!(report.divergences, 0);
    }
}

#![recursion_limit = "256"]

pub mod actual;
pub mod canonical;
pub mod compare;
pub mod consistency_l2;
pub mod dynamics_parity;
pub mod excitation_driveline_parity;
pub mod json_compare;
pub mod legacy_v08;
pub mod oracle_l1;
pub mod package;
pub mod physics_parity;
pub mod suspension_parity;
pub mod sweep_parity;
pub mod table;
pub mod tire_aero_parity;
pub mod trim_parity;
pub mod v11_canonical_parity;

use compare::CompareOptions;
use fs01_physics::{Axle, Corner};
use package::GoldenPackage;

pub const CONTRACT_ID: &str = "fs01.contracts.v5-nextgen";

const HELP: &str = r#"fs01-parity-cli

Usage:
  fs01-parity-cli [--help | --version]
  fs01-parity-cli inspect --golden DIRECTORY
  fs01-parity-cli verify-static [--golden DIRECTORY] [--suite all|static|random|road|curvature|fallback] [--first-divergence] [--max-errors N]
  fs01-parity-cli verify-suspension [--golden DIRECTORY] [--suite all|grid|degraded] [--first-divergence] [--max-errors N]
  fs01-parity-cli verify-excitation-driveline [--golden DIRECTORY] [--suite all|road|torques|step] [--first-divergence] [--max-errors N]
  fs01-parity-cli verify-tire-aero [--golden DIRECTORY] [--suite all|ellipse|focused|aero] [--first-divergence] [--max-errors N]
  fs01-parity-cli verify-trim [--golden DIRECTORY] [--suite all|trim|drift|random] [--first-divergence] [--max-errors N]
  fs01-parity-cli verify-dynamics [--golden DIRECTORY] [--suite all|maneuver|impulse|contact|random] [--first-divergence] [--max-errors N]
  fs01-parity-cli verify-sweep
  fs01-parity-cli verify-v11-canonical
  fs01-parity-cli verify-l1-truth [--oracle DIRECTORY]
  fs01-parity-cli verify-l2-consistency
  fs01-parity-cli benchmark-sweep [--threads N]
  fs01-parity-cli verify --expected DIRECTORY --actual DIRECTORY [OPTIONS]
  fs01-parity-cli compare --expected DIRECTORY --actual DIRECTORY [OPTIONS]

Without arguments, prints scaffold and frozen-order status. compare is an alias
for verify. Both packages are checked against SHA256SUMS, canonical JSON, their
manifest, and every FS01GV01 schema before comparison. Every canonical JSON
document (including cases, events, inputs, and manifest) is compared recursively.
Each --case selector must select at least one row; zero compared fields is a failure.

Options for verify/compare:
  --case ID                 Select a numeric case/row, table id, or file stem;
                            repeat the option to select multiple cases.
  --first-divergence        Stop after the first field or structural divergence.
  --max-errors N            Return at most N detailed field errors (default 100).
  --transport-self-check    Required when expected and actual have identical content;
                            reports transport_self_check and does not claim physics parity.

Numeric gate:
  Finite f64 fields pass only when abs(actual - expected) <= the expected column's
  absolute tolerance (default 1e-12). Relative error is diagnostic only. Null,
  NaN, infinities, and negative zero are compared by their explicit value class.
  A same-directory self-check tests transport only; it is not a physics PASS.
"#;

#[derive(Debug, Eq, PartialEq)]
pub struct CommandOutput {
    pub text: String,
    pub exit_code: i32,
}

pub fn run_with_status<I, S>(args: I) -> Result<CommandOutput, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let args: Vec<String> = args.into_iter().map(Into::into).collect();
    match args.as_slice() {
        [] => Ok(text_output(status(), 0)),
        [flag] if flag == "--help" || flag == "-h" || flag == "help" => {
            Ok(text_output(HELP.to_owned(), 0))
        }
        [flag] if flag == "--version" || flag == "-V" => Ok(text_output(
            format!("fs01-parity-cli {}", env!("CARGO_PKG_VERSION")),
            0,
        )),
        [command, rest @ ..] if command == "inspect" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let root = parse_inspect(rest)?;
            let package = GoldenPackage::load(&root)?;
            Ok(text_output(json(&package.inspect())?, 0))
        }
        [command, rest @ ..] if command == "verify-sweep" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            if !rest.is_empty() {
                return Err("verify-sweep takes no arguments".to_owned());
            }
            Ok(text_output(json(&sweep_parity::verify()?)?, 0))
        }
        [command, rest @ ..] if command == "verify-v11-canonical" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            if !rest.is_empty() {
                return Err("verify-v11-canonical takes no arguments".to_owned());
            }
            Ok(text_output(json(&v11_canonical_parity::verify()?)?, 0))
        }
        [command, rest @ ..] if command == "verify-l1-truth" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_l1(rest)?;
            let report = oracle_l1::verify(&options);
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-l2-consistency" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            if !rest.is_empty() {
                return Err("verify-l2-consistency takes no arguments".to_owned());
            }
            let report = consistency_l2::verify();
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "benchmark-sweep" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let threads = parse_benchmark_threads(rest)?;
            let report = sweep_parity::benchmark_with_threads(threads)?;
            let exit_code = if report.status == "completed" && report.target_met {
                0
            } else {
                1
            };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-dynamics" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_static(rest)?;
            let report = dynamics_parity::verify_dynamics(&options)?;
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-trim" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_static(rest)?;
            let report = trim_parity::verify_trim(&options)?;
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-tire-aero" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_static(rest)?;
            let report = tire_aero_parity::verify_tire_aero(&options)?;
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-excitation-driveline" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_static(rest)?;
            let report = excitation_driveline_parity::verify_excitation_driveline(&options)?;
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-suspension" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_static(rest)?;
            let report = suspension_parity::verify_suspension(&options)?;
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify-static" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify_static(rest)?;
            let report = physics_parity::verify_static(&options)?;
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "verify" || command == "compare" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_verify(rest)?;
            let expected = options.expected.as_deref().ok_or_else(|| {
                "verify requires --expected DIRECTORY and explicit --actual DIRECTORY".to_owned()
            })?;
            let actual = options.actual.as_deref().ok_or_else(|| {
                "verify requires explicit --actual DIRECTORY; no Rust or empty default is used"
                    .to_owned()
            })?;
            let expected_root =
                std::fs::canonicalize(expected).map_err(|error| format!("{expected}: {error}"))?;
            let actual_root =
                std::fs::canonicalize(actual).map_err(|error| format!("{actual}: {error}"))?;
            let same_package = expected_root == actual_root;
            if same_package && !options.compare.transport_self_check {
                return Err(
                    "same-directory comparison requires --transport-self-check; physics parity is not claimed"
                        .to_owned(),
                );
            }
            let expected = GoldenPackage::load(expected)?;
            let actual = GoldenPackage::load(actual)?;
            let same_content = expected.package_sha256 == actual.package_sha256;
            if same_content && !options.compare.transport_self_check {
                return Err(
                    "identical golden content requires --transport-self-check; physics parity is not claimed"
                        .to_owned(),
                );
            }
            if options.compare.transport_self_check && !same_content {
                return Err(
                    "--transport-self-check requires byte-identical expected/actual package content"
                        .to_owned(),
                );
            }
            let report = compare::compare(&expected, &actual, options.compare);
            let exit_code = if report.status == "pass" { 0 } else { 1 };
            Ok(text_output(json(&report)?, exit_code))
        }
        _ => Err(format!(
            "invalid arguments; try --help

{HELP}"
        )),
    }
}

pub fn run<I, S>(args: I) -> Result<String, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    Ok(run_with_status(args)?.text)
}

fn status() -> String {
    format!(
        "fs01-parity-cli {}
contract: {CONTRACT_ID}
corners: {:?}
axles: {:?}
status: golden reader installed; parity requires an explicit actual package",
        env!("CARGO_PKG_VERSION"),
        Corner::ALL,
        Axle::ALL,
    )
}

fn json(value: &impl serde::Serialize) -> Result<String, String> {
    serde_json::to_string_pretty(value).map_err(|error| format!("cannot encode report: {error}"))
}

fn text_output(text: String, exit_code: i32) -> CommandOutput {
    CommandOutput { text, exit_code }
}

fn parse_verify_l1(args: &[String]) -> Result<oracle_l1::L1VerifyOptions, String> {
    let mut options = oracle_l1::L1VerifyOptions::default();
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = split_option(&args[index]);
        match flag {
            "--oracle" => {
                options.oracle_dir = option_value(args, &mut index, inline, "--oracle")?;
            }
            _ => return Err(format!("verify-l1-truth: unknown argument {}", args[index])),
        }
        index += 1;
    }
    Ok(options)
}

fn parse_benchmark_threads(args: &[String]) -> Result<usize, String> {
    let mut threads = 8;
    let mut index = 0;
    while index < args.len() {
        if args[index] != "--threads" || index + 1 >= args.len() {
            return Err(format!("benchmark-sweep: invalid argument {}", args[index]));
        }
        threads = args[index + 1]
            .parse::<usize>()
            .map_err(|_| "benchmark-sweep: --threads requires a positive integer".to_owned())?;
        if threads == 0 {
            return Err("benchmark-sweep: --threads requires a positive integer".to_owned());
        }
        index += 2;
    }
    Ok(threads)
}

fn parse_inspect(args: &[String]) -> Result<String, String> {
    let mut golden = None;
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = split_option(&args[index]);
        match flag {
            "--golden" => {
                if golden.is_some() {
                    return Err("inspect received more than one golden directory".to_owned());
                }
                golden = Some(option_value(args, &mut index, inline, "--golden")?);
            }
            _ if !flag.starts_with('-') && inline.is_none() => {
                if golden.is_some() {
                    return Err("inspect received more than one golden directory".to_owned());
                }
                golden = Some(flag.to_owned());
            }
            _ => return Err(format!("inspect: unknown argument {}", args[index])),
        }
        index += 1;
    }
    golden.ok_or_else(|| "inspect requires --golden DIRECTORY".to_owned())
}

fn parse_verify_static(args: &[String]) -> Result<physics_parity::StaticVerifyOptions, String> {
    let mut options = physics_parity::StaticVerifyOptions {
        golden: "crates/fs01-parity-cli/golden/v0.8.0".to_owned(),
        suite: "all".to_owned(),
        first_divergence: false,
        max_errors: 100,
    };
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = split_option(&args[index]);
        match flag {
            "--golden" | "--suite" | "--max-errors" => {
                let value = option_value(args, &mut index, inline, flag)?;
                match flag {
                    "--golden" => options.golden = value,
                    "--suite" => options.suite = value,
                    "--max-errors" => {
                        options.max_errors = value.parse::<usize>().map_err(|_| {
                            format!("--max-errors requires a non-negative integer, got {value:?}")
                        })?
                    }
                    _ => unreachable!(),
                }
            }
            "--first-divergence" => {
                reject_inline(inline, flag)?;
                options.first_divergence = true;
            }
            _ => return Err(format!("verify-static: unknown argument {}", args[index])),
        }
        index += 1;
    }
    Ok(options)
}

#[derive(Default)]
struct VerifyArguments {
    expected: Option<String>,
    actual: Option<String>,
    compare: CompareOptions,
}

impl Default for CompareOptions {
    fn default() -> Self {
        Self {
            cases: Vec::new(),
            first_divergence: false,
            max_errors: 100,
            transport_self_check: false,
        }
    }
}

fn parse_verify(args: &[String]) -> Result<VerifyArguments, String> {
    let mut parsed = VerifyArguments::default();
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = split_option(&args[index]);
        match flag {
            "--expected" | "--actual" | "--case" | "--max-errors" => {
                let value = option_value(args, &mut index, inline, flag)?;
                match flag {
                    "--expected" => set_once(&mut parsed.expected, value, flag)?,
                    "--actual" => set_once(&mut parsed.actual, value, flag)?,
                    "--case" => parsed.compare.cases.push(value),
                    "--max-errors" => {
                        parsed.compare.max_errors = value.parse::<usize>().map_err(|_| {
                            format!("--max-errors requires a non-negative integer, got {value:?}")
                        })?;
                    }
                    _ => unreachable!(),
                }
            }
            "--first-divergence" => {
                reject_inline(inline, flag)?;
                parsed.compare.first_divergence = true;
            }
            "--transport-self-check" => {
                reject_inline(inline, flag)?;
                parsed.compare.transport_self_check = true;
            }
            _ => return Err(format!("verify: unknown argument {}", args[index])),
        }
        index += 1;
    }
    Ok(parsed)
}

fn split_option(argument: &str) -> (&str, Option<&str>) {
    argument
        .split_once('=')
        .map_or((argument, None), |(flag, value)| (flag, Some(value)))
}

fn option_value(
    args: &[String],
    index: &mut usize,
    inline: Option<&str>,
    flag: &str,
) -> Result<String, String> {
    if let Some(value) = inline {
        if value.is_empty() {
            return Err(format!("{flag} requires a non-empty value"));
        }
        return Ok(value.to_owned());
    }
    *index += 1;
    let value = args
        .get(*index)
        .ok_or_else(|| format!("{flag} requires a value"))?;
    if value.starts_with('-') {
        return Err(format!("{flag} requires a value, got {value}"));
    }
    Ok(value.clone())
}

fn reject_inline(inline: Option<&str>, flag: &str) -> Result<(), String> {
    if inline.is_some() {
        Err(format!("{flag} does not take a value"))
    } else {
        Ok(())
    }
}

fn set_once(slot: &mut Option<String>, value: String, flag: &str) -> Result<(), String> {
    if slot.is_some() {
        return Err(format!("{flag} may only be specified once"));
    }
    *slot = Some(value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{run, run_with_status, CONTRACT_ID};

    #[test]
    fn status_exposes_the_contract_and_frozen_orders() {
        let output = run(Vec::<String>::new()).expect("empty invocation succeeds");
        assert!(output.contains(CONTRACT_ID));
        assert!(output.contains("FrontLeft, FrontRight, RearLeft, RearRight"));
        assert!(output.contains("Front, Rear"));
        assert!(output.contains("explicit actual package"));
    }

    #[test]
    fn help_and_version_are_real_cli_entry_points() {
        let help = run(["--help"]).expect("help succeeds");
        assert!(help.contains("Usage:"));
        assert!(help.contains("inspect --golden"));
        assert!(help.contains("verify --expected"));
        assert!(run(["--version"])
            .expect("version succeeds")
            .contains(env!("CARGO_PKG_VERSION")));
        for (command, flag) in [
            ("verify-static", "--help"),
            ("verify-static", "-h"),
            ("verify-suspension", "--help"),
            ("verify-suspension", "-h"),
            ("verify-v11-canonical", "--help"),
            ("verify-v11-canonical", "-h"),
            ("verify-l1-truth", "--help"),
            ("verify-l1-truth", "-h"),
            ("verify-l2-consistency", "--help"),
            ("verify-l2-consistency", "-h"),
        ] {
            let output =
                run_with_status([command, flag]).expect("verify-static help is a valid command");
            assert_eq!(output.exit_code, 0);
            assert!(output.text.contains(command));
        }
        let v11_out = run_with_status(["verify-v11-canonical"]).expect("verify-v11-canonical cli");
        assert_eq!(v11_out.exit_code, 0);
        let parsed: serde_json::Value =
            serde_json::from_str(&v11_out.text).expect("valid v11 canonical json");
        assert_eq!(parsed["command"], "verify-v11-canonical");
        assert_eq!(parsed["status"], "pass");
        assert_eq!(parsed["crossRunBitExact"], true);
    }

    #[test]
    fn verify_never_defaults_to_an_empty_actual() {
        let error = run_with_status(["verify", "--expected", "somewhere"])
            .expect_err("missing actual is rejected before loading files");
        assert!(error.contains("explicit --actual"));
        assert!(run_with_status(["verify-l1-truth", "--bogus"]).is_err());
        assert!(run_with_status(["verify-l2-consistency", "--bogus"]).is_err());
    }
}

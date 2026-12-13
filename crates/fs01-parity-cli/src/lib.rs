#![recursion_limit = "256"]

pub mod canonical_l3;
pub mod consistency_l2;
pub mod oracle_l1;
pub mod sweep_frames;
pub mod sweep_parity;
pub mod v11_canonical_parity;

use fs01_physics::{Axle, Corner};

pub const CONTRACT_ID: &str = "fs01.contracts.v5-nextgen";

const HELP: &str = r#"fs01-parity-cli

Usage:
  fs01-parity-cli [--help | --version]
  fs01-parity-cli verify-l1-truth [--oracle DIRECTORY]
  fs01-parity-cli verify-l2-consistency
  fs01-parity-cli bless-l3-canonical [--canonical-dir DIRECTORY] [--oracle DIRECTORY]
  fs01-parity-cli verify-l3-canonical [--canonical-dir DIRECTORY]
  fs01-parity-cli verify-v11-canonical
  fs01-parity-cli verify-sweep
  fs01-parity-cli benchmark-sweep [--threads N] [--max-overhead-pct PCT]
  fs01-parity-cli run-sweep-frames [--threads N]

Without arguments, prints contract and frozen-order status.

Options:
  --oracle DIRECTORY        Override the L1 Wolfram oracle directory
                            (default: crates/fs01-parity-cli/oracle).
  --canonical-dir DIRECTORY Override the L3 canonical snapshot directory
                            (default: crates/fs01-parity-cli/golden/canonical-v1).
  --threads N               Thread count for benchmark-sweep (default: 8) or run-sweep-frames.
  --max-overhead-pct PCT    Opt-in per-step F1Benchmark overhead limit (%) for benchmark-sweep.
"#;

#[must_use]
pub const fn help_text() -> &'static str {
    HELP
}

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
        [command, rest @ ..] if command == "bless-l3-canonical" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_l3_options(rest, true)?;
            let report = canonical_l3::bless(&options)?;
            Ok(text_output(json(&report)?, 0))
        }
        [command, rest @ ..] if command == "verify-l3-canonical" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_l3_options(rest, false)?;
            let report = canonical_l3::verify(&options)?;
            Ok(text_output(json(&report)?, 0))
        }
        [command, rest @ ..] if command == "benchmark-sweep" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let options = parse_benchmark_options(rest)?;
            let report = sweep_parity::benchmark_with_options(options)?;
            let exit_code = if report.status == "completed" && report.target_met {
                0
            } else {
                1
            };
            Ok(text_output(json(&report)?, exit_code))
        }
        [command, rest @ ..] if command == "run-sweep-frames" => {
            if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
                return Ok(text_output(HELP.to_owned(), 0));
            }
            let _ = sweep_frames::parse_threads(rest).map_err(|error| error.message)?;
            Err("run-sweep-frames streams binary frames over stdio and must be run via the CLI binary".to_owned())
        }
        _ => Err(format!(
            "invalid arguments; try --help\n\n{HELP}"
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
        "fs01-parity-cli {}\ncontract: {CONTRACT_ID}\ncorners: {:?}\naxles: {:?}\nstatus: L1/L2/canonical physics verifier ready",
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

fn parse_l3_options(
    args: &[String],
    allow_oracle: bool,
) -> Result<canonical_l3::L3CanonicalOptions, String> {
    let mut options = canonical_l3::L3CanonicalOptions::default();
    let cmd = if allow_oracle {
        "bless-l3-canonical"
    } else {
        "verify-l3-canonical"
    };
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = split_option(&args[index]);
        match flag {
            "--canonical-dir" => {
                options.canonical_dir = option_value(args, &mut index, inline, "--canonical-dir")?;
            }
            "--oracle" if allow_oracle => {
                options.oracle_dir = option_value(args, &mut index, inline, "--oracle")?;
            }
            _ => return Err(format!("{cmd}: unknown argument {}", args[index])),
        }
        index += 1;
    }
    Ok(options)
}

fn parse_benchmark_options(args: &[String]) -> Result<sweep_parity::SweepBenchmarkOptions, String> {
    let mut options = sweep_parity::SweepBenchmarkOptions::default();
    let mut index = 0;
    while index < args.len() {
        let (flag, inline) = split_option(&args[index]);
        match flag {
            "--threads" => {
                let raw = option_value(args, &mut index, inline, "--threads")?;
                let threads = raw
                    .parse::<usize>()
                    .map_err(|_| "benchmark-sweep: --threads requires a positive integer".to_owned())?;
                if threads == 0 {
                    return Err("benchmark-sweep: --threads requires a positive integer".to_owned());
                }
                options.threads = threads;
            }
            "--max-overhead-pct" => {
                let raw = option_value(args, &mut index, inline, "--max-overhead-pct")?;
                let pct = raw.parse::<f64>().map_err(|_| {
                    "benchmark-sweep: --max-overhead-pct requires a non-negative finite number"
                        .to_owned()
                })?;
                if !pct.is_finite() || pct < 0.0 {
                    return Err(
                        "benchmark-sweep: --max-overhead-pct requires a non-negative finite number"
                            .to_owned(),
                    );
                }
                options.max_overhead_pct = Some(pct);
            }
            _ => return Err(format!("benchmark-sweep: invalid argument {}", args[index])),
        }
        index += 1;
    }
    Ok(options)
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

#[cfg(test)]
mod tests {
    use super::{run, run_with_status, CONTRACT_ID};

    #[test]
    fn status_exposes_the_contract_and_frozen_orders() {
        let output = run(Vec::<String>::new()).expect("empty invocation succeeds");
        assert!(output.contains(CONTRACT_ID));
        assert!(output.contains("FrontLeft, FrontRight, RearLeft, RearRight"));
        assert!(output.contains("Front, Rear"));
    }

    #[test]
    fn help_and_version_are_real_cli_entry_points() {
        let help = run(["--help"]).expect("help succeeds");
        assert!(help.contains("Usage:"));
        assert!(help.contains("verify-l1-truth"));
        assert!(help.contains("verify-l2-consistency"));
        assert!(help.contains("bless-l3-canonical"));
        assert!(help.contains("verify-l3-canonical"));
        assert!(help.contains("verify-v11-canonical"));
        assert!(help.contains("verify-sweep"));
        assert!(help.contains("benchmark-sweep"));
        assert!(help.contains("run-sweep-frames"));
        assert!(run(["--version"])
            .expect("version succeeds")
            .contains(env!("CARGO_PKG_VERSION")));
        for (command, flag) in [
            ("verify-l1-truth", "--help"),
            ("verify-l1-truth", "-h"),
            ("verify-l2-consistency", "--help"),
            ("verify-l2-consistency", "-h"),
            ("bless-l3-canonical", "--help"),
            ("bless-l3-canonical", "-h"),
            ("verify-l3-canonical", "--help"),
            ("verify-l3-canonical", "-h"),
            ("verify-v11-canonical", "--help"),
            ("verify-v11-canonical", "-h"),
            ("verify-sweep", "--help"),
            ("verify-sweep", "-h"),
            ("benchmark-sweep", "--help"),
            ("benchmark-sweep", "-h"),
            ("run-sweep-frames", "--help"),
            ("run-sweep-frames", "-h"),
        ] {
            let output = run_with_status([command, flag]).expect("subcommand help is valid");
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
    fn rejects_retired_legacy_commands_and_unknown_flags() {
        for legacy in [
            "inspect",
            "verify",
            "compare",
            "verify-static",
            "verify-suspension",
            "verify-excitation-driveline",
            "verify-tire-aero",
            "verify-trim",
            "verify-dynamics",
        ] {
            assert!(run_with_status([legacy]).is_err(), "{legacy} must be retired");
        }
        assert!(run_with_status(["verify-l1-truth", "--bogus"]).is_err());
        assert!(run_with_status(["verify-l2-consistency", "--bogus"]).is_err());
        assert!(run_with_status(["bless-l3-canonical", "--bogus"]).is_err());
        assert!(run_with_status(["verify-l3-canonical", "--bogus"]).is_err());
        assert!(run_with_status(["verify-l3-canonical", "--oracle", "x"]).is_err());
        assert!(run_with_status(["verify-v11-canonical", "--bogus"]).is_err());
        assert!(run_with_status(["verify-sweep", "--bogus"]).is_err());
        assert!(run_with_status(["benchmark-sweep", "--threads", "0"]).is_err());
        assert!(run_with_status(["benchmark-sweep", "--max-overhead-pct", "-1"]).is_err());
        assert!(run_with_status(["benchmark-sweep", "--max-overhead-pct", "abc"]).is_err());
        assert!(run_with_status(["benchmark-sweep", "--bogus"]).is_err());
        assert!(run_with_status(["run-sweep-frames", "--threads", "0"]).is_err());
        assert!(run_with_status(["run-sweep-frames", "--bogus"]).is_err());
    }

    #[test]
    fn parse_benchmark_options_supports_threads_and_opt_in_overhead_limit() {
        let parsed = super::parse_benchmark_options(&[
            "--threads".to_owned(),
            "4".to_owned(),
            "--max-overhead-pct=5.0".to_owned(),
        ])
        .expect("valid benchmark options");
        assert_eq!(parsed.threads, 4);
        assert_eq!(parsed.max_overhead_pct, Some(5.0));
    }
}

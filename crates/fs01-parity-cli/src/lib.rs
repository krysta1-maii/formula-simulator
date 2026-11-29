//! Command-line boundary for the future golden-vector parity runner.
//!
//! Golden-vector loading and numerical comparison belong to a later stage.

use fs01_physics::{Axle, Corner};

/// Frozen contract implemented by this workspace scaffold.
pub const CONTRACT_ID: &str = "fs01.contracts.v5-nextgen";

const HELP: &str = "fs01-parity-cli

Usage:
  fs01-parity-cli [--help | --version]

Without arguments, prints scaffold and frozen-order status.
Golden-vector comparison is not installed yet.";

/// Runs the dependency-free scaffold CLI and returns text for standard output.
///
/// Unknown or extra arguments are errors. No files are read and no parity
/// algorithm is run.
pub fn run<I, S>(args: I) -> Result<String, String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let args: Vec<String> = args.into_iter().map(Into::into).collect();
    match args.as_slice() {
        [] => Ok(format!(
            "fs01-parity-cli {}\ncontract: {CONTRACT_ID}\ncorners: {:?}\naxles: {:?}\nstatus: scaffold only; parity comparison not installed",
            env!("CARGO_PKG_VERSION"),
            Corner::ALL,
            Axle::ALL,
        )),
        [flag] if flag == "--help" || flag == "-h" => Ok(HELP.to_owned()),
        [flag] if flag == "--version" || flag == "-V" => {
            Ok(format!("fs01-parity-cli {}", env!("CARGO_PKG_VERSION")))
        }
        _ => Err(format!("invalid arguments; try --help\n\n{HELP}")),
    }
}

#[cfg(test)]
mod tests {
    use super::{run, CONTRACT_ID};

    #[test]
    fn status_exposes_the_contract_and_frozen_orders() {
        let output = run(Vec::<String>::new()).expect("empty invocation succeeds");
        assert!(output.contains(CONTRACT_ID));
        assert!(output.contains("FrontLeft, FrontRight, RearLeft, RearRight"));
        assert!(output.contains("Front, Rear"));
        assert!(output.contains("parity comparison not installed"));
    }

    #[test]
    fn help_and_version_are_real_cli_entry_points() {
        assert!(run(["--help"]).expect("help succeeds").contains("Usage:"));
        assert!(run(["--version"])
            .expect("version succeeds")
            .contains(env!("CARGO_PKG_VERSION")));
    }

    #[test]
    fn unknown_arguments_do_not_invoke_parity_work() {
        let error = run(["compare"]).expect_err("comparison is outside this stage");
        assert!(error.contains("invalid arguments"));
    }
}

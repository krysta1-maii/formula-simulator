fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if matches!(args.first().map(String::as_str), Some("run-sweep-frames")) {
        let rest = &args[1..];
        if rest.len() == 1 && (rest[0] == "--help" || rest[0] == "-h") {
            println!("{}", fs01_parity_cli::help_text());
            return;
        }
        match fs01_parity_cli::sweep_frames::run_stdio(rest) {
            Ok(exit_code) => {
                if exit_code != 0 {
                    std::process::exit(exit_code);
                }
            }
            Err(error) => {
                eprintln!("{}", error.to_json_line());
                std::process::exit(2);
            }
        }
        return;
    }

    match fs01_parity_cli::run_with_status(args) {
        Ok(output) => {
            println!("{}", output.text);
            if output.exit_code != 0 {
                std::process::exit(output.exit_code);
            }
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    }
}

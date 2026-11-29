fn main() {
    match fs01_parity_cli::run_with_status(std::env::args().skip(1)) {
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

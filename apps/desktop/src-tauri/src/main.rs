#![cfg_attr(
    all(not(debug_assertions), not(feature = "desktop-smoke")),
    windows_subsystem = "windows"
)]

use std::time::Instant;

fn main() {
    let started_at = Instant::now();
    fs01_desktop_lib::run_with_start_time(started_at);
}

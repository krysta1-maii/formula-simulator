#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::time::Instant;

fn main() {
    let started_at = Instant::now();
    fs01_desktop_lib::run_with_start_time(started_at);
}

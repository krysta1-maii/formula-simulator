use fs01_parity_cli::sweep_parity;

use fs01_physics::{
    dynamics::Sim,
    sweep::{self, config_for_cell, execute_cell},
    trim::{compute_trim, TrimInput},
};
use serde_json::json;
use std::time::Instant;

fn milliseconds(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

#[test]
#[ignore = "release-only sweep performance decomposition"]
fn profile_native_sweep() {
    let single = sweep_parity::benchmark_with_threads(1).unwrap();
    let eight = sweep_parity::benchmark_with_threads(8).unwrap();
    println!("SINGLE {}", serde_json::to_string(&single).unwrap());
    println!("EIGHT {}", serde_json::to_string(&eight).unwrap());

    let request = sweep_parity::benchmark_request();
    let grid = sweep::SweepGrid::new(&request).unwrap();
    let cells = grid.len();

    let started = Instant::now();
    let configs: Vec<_> = (0..cells)
        .map(|index| config_for_cell(&request, &grid, index).unwrap())
        .collect();
    let config_ms = milliseconds(started);
    std::hint::black_box(&configs);

    let started = Instant::now();
    let mut sims: Vec<Sim> = configs
        .iter()
        .map(|config| Sim::new(config.to_flat_v08()))
        .collect();
    let init_ms = milliseconds(started);
    std::hint::black_box(&sims);

    let started = Instant::now();
    let trims: Vec<_> = sims
        .iter()
        .map(|sim| {
            let source = sim.reference.source;
            compute_trim(&TrimInput::new(&source).with_reference(&sim.reference))
        })
        .collect();
    let trim_ms = milliseconds(started);
    std::hint::black_box(&trims);

    let started = Instant::now();
    for (sim, trim) in sims.iter_mut().zip(&trims) {
        sim.apply_trim(trim);
        sim.apply_input(request.base.input.clone());
    }
    let apply_ms = milliseconds(started);
    std::hint::black_box(&sims);

    let started = Instant::now();
    for sim in &mut sims {
        for _ in 0..grid.total_steps {
            sim.step(grid.dt);
        }
    }
    let step_ms = milliseconds(started);
    let checksum: f64 = sims.iter().map(|sim| sim.state.position.y).sum();
    std::hint::black_box(checksum);

    let started = Instant::now();
    let full_cells: Vec<_> = (0..cells)
        .map(|index| execute_cell(&request, &grid, index))
        .collect();
    let full_sequential_ms = milliseconds(started);
    let full_checksum: f64 = full_cells
        .iter()
        .flat_map(|cell| cell.metrics.iter())
        .filter(|value| value.is_finite())
        .sum();
    std::hint::black_box(full_checksum);

    println!(
        "BREAKDOWN {}",
        json!({
            "cells": cells,
            "stepsPerCell": grid.total_steps,
            "configForCellMs": config_ms,
            "simNewMs": init_ms,
            "computeTrimMs": trim_ms,
            "applyTrimAndInputMs": apply_ms,
            "pureStepMs": step_ms,
            "fullSequentialCellMs": full_sequential_ms,
            "singleSpeedupFromSteps": single.elapsed_ms / step_ms,
            "eightThreadEfficiency": single.elapsed_ms / (8.0 * eight.elapsed_ms),
            "requestOrConfigDeepClonePerCell": 0,
            "note": "components are separate passes; cache effects prevent strict additive accounting"
        })
    );
}

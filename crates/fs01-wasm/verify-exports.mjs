import fs from 'node:fs';

const [wasmPath, mode = 'raw'] = process.argv.slice(2);
if (!wasmPath) {
  throw new Error('用法：node verify-exports.mjs <wasm-path> [raw|bound]');
}
const module = new WebAssembly.Module(fs.readFileSync(wasmPath));
const present = new Set(WebAssembly.Module.exports(module).map((entry) => entry.name));
const required = [
  'init', 'create_instance', 'instance_info', 'static_features', 'run_self_tests',
  'pending_telemetry_sample_count', 'live_sample_count', 'drain_telemetry_samples',
  'export_replay', 'open_replay_bytes', 'replay_sample_count', 'read_replay_series',
  'trim', 'configure', 'set_input', 'step',
  'plan_step', 'export_frame', 'capture_snapshot', 'run_sweep', 'run_sweep_cell',
  'sweep_template', 'open_replay', 'seek_replay', 'close_replay', 'step_forward',
  'step_backward', 'sweep_apply', 'reset', 'resetDynamics', 'sweep_template_standalone',
  'run_sweep_cell_standalone', 'sweep_template_detached', 'run_sweep_cell_detached',
  'register_sweep_result', 'prepare_sweep_cell', 'prepare_sweep_cell_detached',
  'prepare_sweep_grid_detached', 'run_sweep_cell_into', 'dispose_sweep_grid',
  'run_preset_comparison',
  'create_episode_job', 'step_episode_job', 'finish_episode_job', 'cancel_episode_job',
  'decode_replay_to_episode_bundle', 'run_self_tests_for_config',
  'cancel', 'dispose',
];
const names = [...present];
const matches = (name) => present.has(name)
  || (mode === 'raw' && names.some((candidate) => candidate.startsWith(name + '_')));
const missing = required.filter((name) => !matches(name));
if (missing.length) {
  throw new Error('WASM 缺少真实导出：' + missing.join(', '));
}
console.log('WASM ' + mode + ' 导出核验通过：' + required.join(', '));

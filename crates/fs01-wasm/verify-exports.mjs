import fs from 'node:fs';

const [wasmPath, mode = 'raw'] = process.argv.slice(2);
if (!wasmPath) {
  throw new Error('用法：node verify-exports.mjs <wasm-path> [raw|bound]');
}
const module = new WebAssembly.Module(fs.readFileSync(wasmPath));
const present = new Set(WebAssembly.Module.exports(module).map((entry) => entry.name));
const required = [
  'init',
  'evaluate_feasibility_and_slices',
  'evaluate_plant_feasibility',
  'evaluate_excitation_preview',
  'compute_input_hash',
  'create_episode_job',
  'step_episode_job',
  'finish_episode_job',
  'cancel_episode_job',
  'export_episode_replay',
  'decode_replay_to_episode_bundle',
  'run_self_tests',
];
const forbidden = [
  'run_preset_comparison',
  'create_instance',
  'instance_info',
  'static_features',
  'configure',
  'set_input',
  'step',
  'plan_step',
  'export_frame',
  'trim',
  'capture_snapshot',
  'open_replay',
  'open_replay_bytes',
  'export_replay',
  'seek_replay',
  'close_replay',
  'step_forward',
  'step_backward',
  'sweep_apply',
  'reset',
  'resetDynamics',
  'register_sweep_result',
  'dispose',
  'run_sweep',
  'sweep_template',
  'prepare_sweep_grid',
  'run_sweep_cell_into',
  'dispose_sweep_grid',
  'cancel_sweep',
];
const names = [...present];
const matches = (name) => present.has(name)
  || (mode === 'raw' && names.some((candidate) => candidate.startsWith(name + '_')));
const missing = required.filter((name) => !matches(name));
if (missing.length) {
  throw new Error('WASM 缺少真实导出：' + missing.join(', '));
}
const leaked = forbidden.filter((name) => present.has(name));
if (leaked.length) {
  throw new Error('WASM 残留历史导出：' + leaked.join(', '));
}
console.log('WASM ' + mode + ' 导出核验通过：' + required.join(', '));

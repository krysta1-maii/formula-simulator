/* =========================================================================
   30-ui.js — controls, telemetry, annotations, panels and interaction
   ========================================================================= */

const UI = {
  initialized: false,
  lastModel: null,
  selfTests: [],
  selfTestCache: {
    revision: 0,
    staticTests: null,
    dynamicTests: null,
    dynamicRevision: 0,
    dynamicSetupRevision: 0,
    dynamicRunning: false,
    dynamicJob: null,
    dynamicToken: 0,
    runs: { static: 0, dynamic: 0 }
  },
  checkRows: {},
  toastTimer: 0,
  labelLayer: null,
  cornerLabels: [],
  cgLabel: null,
  copLabel: null,
  projLabel: null,
  partLabels: [],
  inspectIndex: -1,
  elements: {},
  modalReturnFocus: null,
  modalInert: null,
  solverState: 'ok',
  listeners: [],
  mediaListeners: [],
  modalFocusTimer: 0,
  resizeTimer: 0,
  staticTestTimer: 0,
  deferStaticSelfTests: false,
  activeTab: 'run',
  oscDockCollapsed: false,
  oscDockUserSet: false,
  zenMode: false,
  zenPrevPanels: null,
  savedUserSetupBeforePreset: null,
  prevHasWarn: false,
  disposed: false
};

const PANEL_TABINDEX = new WeakMap();

const SETUP_KEYS = [
  'mass', 'dryMass', 'fuelMass', 'inertiaScale',
  'maxDriveTorque', 'maxBrakeTorque', 'aeroRefClA', 'aeroRefCdA',
  'frontWeightPct', 'cgHeight', 'cgLateral',
  'wheelbase', 'trackFront', 'trackRear', 'wheelRadius', 'tireWidthF', 'tireWidthR',
  'wheelRateF', 'wheelRateR', 'dampingF', 'dampingR', 'arbFront', 'arbRear',
  'rideHeightF', 'rideHeightR', 'bumpStopGapF', 'bumpStopGapR',
  'tireCompound', 'brakeBias', 'aeroLevel', 'aeroBalance',
  'slope', 'bank', 'friction'
];
let SETUP_REVISION = 0;
let SETUP_SIGNATURE = '';

function setupSignature(source = state) {
  return SETUP_KEYS.map((key) => {
    const raw = source[key];
    if (typeof raw === 'string') return raw;
    const value = Number(raw);
    return Number.isFinite(value) ? value.toPrecision(10) : '0';
  }).join('|');
}

function noteSetupChange(source = state) {
  const signature = setupSignature(source);
  if (signature !== SETUP_SIGNATURE) {
    SETUP_SIGNATURE = signature;
    SETUP_REVISION += 1;
  }
  return SETUP_REVISION;
}

const INSPECT_VIEWS = [
  { preset: 'inspectSteering', label: '转向', toast: '转向机、转向拉杆与转向柱' },
  { preset: 'inspectDrivetrain', label: '传动', toast: '差速器与后轮半轴' },
  { preset: 'inspectArb', label: '前防倾杆', toast: '前内悬架：同轴钛合金扭杆、水平液压减震筒与前防倾杆' },
  { preset: 'inspectArbRear', label: '后防倾杆', toast: '后内悬架：拉杆摇臂、同轴扭杆、液压减震筒与后防倾杆' }
];

const $ = (selector, parent = document) => parent.querySelector(selector);
const $$ = (selector, parent = document) => Array.from(parent.querySelectorAll(selector));
const _partWorld = new THREE.Vector3();

function listenUI(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  UI.listeners.push({ target, type, handler, options });
}

function listenUIMedia(query, handler) {
  if (query.addEventListener) query.addEventListener('change', handler);
  else if (query.addListener) query.addListener(handler);
  UI.mediaListeners.push({ query, handler });
}

function formatOutputValue(param, value) {
  switch (param) {
    case 'slope':
    case 'bank':
    case 'steer':
      return (Math.abs(value) < 0.05 ? '0.0' : formatSigned(value, 1)) + '°';
    case 'friction':
      return Number(value).toFixed(2);
    case 'mass':
    case 'dryMass':
    case 'fuelMass':
      return formatInt(value) + ' kg';
    case 'inertiaScale':
      return Number(value).toFixed(2) + '×';
    case 'frontWeightPct':
    case 'brakeBias':
    case 'aeroBalance':
      return Number(value).toFixed(1) + '%';
    case 'aeroLevel':
      return formatInt(value) + '%';
    case 'aeroRefClA':
    case 'aeroRefCdA':
      return Number(value).toFixed(2) + ' m²';
    case 'targetLatG':
      return (Math.abs(value) < 0.05 ? '0.0' : formatSigned(value, 1)) + ' G';
    case 'turnRadiusM':
      return formatInt(value) + ' m';
    case 'throttle':
    case 'brake':
      return formatInt(Number(value) * 100) + '%';
    case 'speedKph':
      return formatInt(value) + ' km/h';
    case 'maxDriveTorque':
    case 'maxBrakeTorque':
      return formatInt(value) + ' N·m';
    case 'cgHeight':
    case 'wheelbase':
    case 'trackFront':
    case 'trackRear':
    case 'wheelRadius':
      return Number(value).toFixed(3) + ' m';
    case 'cgLateral':
      return formatSigned(value, 3) + ' m';
    case 'wheelRateF':
    case 'wheelRateR':
      return formatInt(value) + ' N/mm';
    case 'dampingF':
    case 'dampingR':
      return Number(value).toFixed(2) + ' ζ';
    case 'arbFront':
    case 'arbRear':
      return formatInt(value) + '%';
    case 'rideHeightF':
    case 'rideHeightR':
    case 'bumpStopGapF':
    case 'bumpStopGapR':
      return formatInt(value) + ' mm';
    default:
      return String(value);
  }
}

function refreshSliderFill(input) {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = Number(input.value);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max === min) return;
  const percent = clamp(((value - min) / (max - min)) * 100, 0, 100);
  input.style.setProperty('--fill', percent.toFixed(2) + '%');
}

function syncParamOutput(param) {
  const input = document.querySelector(`[data-param="${param}"]`);
  if (!input) return;
  const outputId = param + 'Out';
  const output = document.getElementById(outputId);
  if (output) output.textContent = formatOutputValue(param, state[param]);
  if (input.type === 'range') {
    input.value = state[param];
    refreshSliderFill(input);
    input.setAttribute('aria-valuetext', formatOutputValue(param, state[param]));
  } else if (input.type === 'checkbox') {
    input.checked = Boolean(state[param]);
  }
}

function syncControlsFromState() {
  $$('[data-param]').forEach((input) => {
    const param = input.dataset.param;
    if (!(param in state)) return;
    if (input.type === 'range') {
      input.value = state[param];
      refreshSliderFill(input);
    } else if (input.type === 'checkbox') {
      input.checked = Boolean(state[param]);
    }
    const output = document.getElementById(param + 'Out');
    if (output) output.textContent = formatOutputValue(param, state[param]);
    if (input.type === 'range') input.setAttribute('aria-valuetext', formatOutputValue(param, state[param]));
  });
  $$('.unit-toggle button').forEach((button) => {
    const selected = button.dataset.units === state.units;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  const xrayButton = document.getElementById('btnXray');
  if (xrayButton) {
    xrayButton.classList.toggle('is-active', Boolean(state.xray));
    xrayButton.setAttribute('aria-pressed', String(Boolean(state.xray)));
  }
  const partLabelsButton = document.getElementById('btnPartLabels');
  if (partLabelsButton) {
    const showParts = Boolean(state.showParts);
    partLabelsButton.classList.toggle('is-active', showParts);
    partLabelsButton.setAttribute('aria-pressed', String(showParts));
  }
  const tiresButton = document.getElementById('btnTires');
  if (tiresButton) {
    const showTires = state.showTires !== false;
    tiresButton.classList.toggle('is-active', showTires);
    tiresButton.setAttribute('aria-pressed', String(showTires));
  }
  updateRoadChips();
  updateChassisPresetChips();
  updatePlaybackButtons();
  updateCompoundChips();
  updateVenueAndRegimeChips();
  updateCameraModeChips();
  syncExcitationLoopUI(UI.lastModel);
}

function updateCompoundChips() {
  const active = state.tireCompound || 'C3';
  $$('[data-compound]').forEach((button) => {
    const matches = button.dataset.compound === active;
    button.classList.toggle('is-active', matches);
    button.setAttribute('aria-pressed', String(matches));
  });
}

function updateVenueAndRegimeChips() {
  const venue = state.venue || 'rig';
  const regime = state.regime || 'static';
  $$('[data-venue]').forEach((button) => {
    const matches = button.dataset.venue === venue;
    button.classList.toggle('is-active', matches);
    button.setAttribute('aria-pressed', String(matches));
  });
  $$('[data-regime]').forEach((button) => {
    const matches = button.dataset.regime === regime;
    button.classList.toggle('is-active', matches);
    button.setAttribute('aria-pressed', String(matches));
  });
  const tabRun = document.getElementById('tabRun');
  if (tabRun) {
    tabRun.classList.toggle('is-venue-rig', venue !== 'provingGround');
    tabRun.classList.toggle('is-venue-pg', venue === 'provingGround');
  }
}

function updateCameraModeChips() {
  const mode = (typeof CAMERA !== 'undefined' && CAMERA.mode) ? CAMERA.mode : (state.cameraMode || 'preset');
  $$('[data-camera-mode]').forEach((button) => {
    const matches = button.dataset.cameraMode === mode;
    button.classList.toggle('is-active', matches);
    button.setAttribute('aria-pressed', String(matches));
  });
}

function applyCompoundUI(compound) {
  applyRigPatch('setup', { tireCompound: compound });
  syncControlsFromState();
  persistRigLayers(['setup']);
  refreshAll({ rebuild: false, reason: 'params' });
  const comp = typeof tireGetCompound === 'function' ? tireGetCompound(compound) : { label: compound };
  showToast('已切换轮胎配方：' + comp.label);
}

function applyVenueUI(venue) {
  const patch = { venue };
  if (venue === 'rig') {
    patch.regime = 'static';
    patch.speedKph = 0;
    patch.speedHold = false;
  } else {
    patch.slope = 0;
    patch.bank = 0;
    if (isLowGripPresetActive()) {
      patch.friction = DEFAULTS.friction;
      patch.surfaceGrip = DEFAULTS.surfaceGrip;
    }
  }
  applyRigPatch('condition', patch);
  syncControlsFromState();
  persistRigLayers(['condition']);
  if (venue === 'provingGround') {
    const onDefaultPreset = CAMERA.mode === 'preset' && (!CAMERA.preset || CAMERA.preset === 'threeQuarter' || CAMERA.preset === 'portrait');
    if (onDefaultPreset && typeof setCameraMode === 'function') {
      setCameraMode('followOrbit', { immediate: true });
    } else if (typeof snapCameraToCar === 'function') {
      snapCameraToCar({ snapChaseYaw: true });
    }
  } else if (venue === 'rig' && typeof setCameraPreset === 'function') {
    setCameraPreset('threeQuarter', true);
  }
  simulationReset({ settle: 0, toast: venue === 'provingGround' ? '已切换至开阔试验场（无界沥青 + 跟随相机）' : '已切回七柱倾斜试验台' });
}

function applyRegimeUI(regime) {
  const patch = { regime };
  if (regime === 'cruise') {
    patch.venue = 'provingGround';
    patch.targetLatG = 0;
    if (!state.speedKph || state.speedKph < 20) patch.speedKph = 240;
  } else if (regime === 'corner') {
    patch.venue = 'provingGround';
    if (!state.speedKph || state.speedKph < 40) patch.speedKph = 180;
    if (!Number.isFinite(state.targetLatG) || Math.abs(state.targetLatG) < 0.2) patch.targetLatG = 1.6;
  } else {
    patch.speedKph = 0;
    patch.targetLatG = 0;
    patch.speedHold = false;
  }
  applyRigPatch('condition', patch);
  syncControlsFromState();
  persistRigLayers(['condition']);
  const msg = regime === 'corner'
    ? `已配平稳态定弯：${Math.round(state.speedKph)} km/h · ${formatSigned(state.targetLatG, 1)} G`
    : regime === 'cruise'
      ? `已配平直线巡航起点：${Math.round(state.speedKph)} km/h`
      : '已切回静止起点';
  simulationReset({ settle: 0, toast: msg, preserveRunning: true });
}

const MANEUVER_SETUP_PRESETS = Object.freeze({
  aeroHighSpeedKerb: Object.freeze({
    rideHeightF: 24,
    rideHeightR: 38,
    bumpStopGapF: 30,
    bumpStopGapR: 35,
    aeroLevel: 80,
    aeroBalance: 46
  })
});

function updatePresetOverrideBanner(label) {
  const banner = document.getElementById('presetOverrideBanner');
  const text = document.getElementById('presetOverrideText');
  if (!banner) return;
  const active = Boolean(UI.savedUserSetupBeforePreset);
  banner.hidden = !active;
  if (active && text) {
    text.textContent = label ? `已套用「${label}」推荐调校` : '已临时套用实验推荐调校';
  }
}

function restoreUserSetupAfterPreset() {
  if (!UI.savedUserSetupBeforePreset) return;
  const saved = UI.savedUserSetupBeforePreset;
  UI.savedUserSetupBeforePreset = null;
  applyRigPatch('setup', saved);
  syncControlsFromState();
  persistRigLayers(['setup']);
  updatePresetOverrideBanner();
  refreshAll({ rebuild: false, reason: 'params' });
  showToast('已还原你的原车房调校');
}

function bindSimulationLoopHook(sim) {
  if (!sim) return;
  sim.onExcitationCycle = (exc, info = {}) => {
    if (!exc) return;
    RIG_CONFIG.input.excitation = {
      kind: exc.kind,
      label: exc.label,
      startTime: exc.startTime,
      duration: exc.duration,
      loop: Boolean(exc.loop),
      loopMode: exc.loopMode || 'continuous',
      cycleCount: exc.cycleCount || 1
    };
    if (typeof oscBeginRun === 'function') {
      oscBeginRun(exc.kind, exc.startTime, {
        label: exc.label,
        duration: exc.duration,
        tailDuration: exc.tailDuration
      });
    }
    if (info.reset && typeof stampReference === 'function') {
      stampReference(sim, state);
    }
    if (info.reset && typeof snapCameraToCar === 'function') {
      snapCameraToCar({ snapChaseYaw: true });
    }
  };
}

function syncExcitationLoopLive(enabled) {
  const on = Boolean(enabled);
  if (typeof SIM !== 'undefined' && SIM && SIM.excitation) {
    SIM.excitation.loop = on;
    if (!on && SIM.time >= SIM.excitation.startTime + SIM.excitation.duration) {
      if (typeof simStopExcitation === 'function') simStopExcitation(SIM);
      RIG_CONFIG.input.excitation = null;
    } else if (RIG_CONFIG.input.excitation) {
      RIG_CONFIG.input.excitation.loop = on;
    }
  }
  syncExcitationLoopUI(UI.lastModel);
}

function syncExcitationLoopUI(model = UI.lastModel) {
  const checkbox = document.getElementById('excitationLoop');
  if (checkbox) checkbox.checked = Boolean(state.excitationLoop);
  const statusEl = document.getElementById('excitationLoopStatus');
  const stopBtn = document.getElementById('btnStopLoop');
  const exc = (typeof SIM !== 'undefined' && SIM && SIM.excitation)
    ? SIM.excitation
    : (model && model.excitation ? model.excitation : null);
  const loopingNow = Boolean(exc && exc.loop);
  if (stopBtn) stopBtn.hidden = !loopingNow;
  if (!statusEl) return;
  statusEl.classList.toggle('is-continuous', loopingNow && exc.loopMode !== 'reset');
  statusEl.classList.toggle('is-reset', loopingNow && exc.loopMode === 'reset');
  if (loopingNow) {
    const modeText = exc.loopMode === 'reset' ? '复位重播' : '连续循环';
    statusEl.textContent = `${modeText} · 第 ${exc.cycleCount || 1} 轮`;
  } else if (state.excitationLoop) {
    statusEl.textContent = '已启用 · 点击下方工况即循环';
  } else {
    statusEl.textContent = '单次触发';
  }
}

function stopActiveExcitationUI({ toast = true } = {}) {
  const activeLabel = (SIM && SIM.excitation && SIM.excitation.label) ? SIM.excitation.label : '';
  const wasReplay = typeof getReplayState === 'function' && getReplayState().active;
  if (SIM && typeof simStopExcitation === 'function') simStopExcitation(SIM);
  RIG_CONFIG.input.excitation = null;
  if (typeof oscEndRun === 'function') oscEndRun();
  if (wasReplay && typeof exitReplay === 'function') {
    exitReplay({ resume: false, silent: true });
  } else {
    const model = typeof liveModel === 'function' ? liveModel() : UI.lastModel;
    if (model) {
      refreshTelemetry(model);
    } else {
      syncSimControls(UI.lastModel);
    }
  }
  if (toast && activeLabel) showToast(`已停止循环工况：${activeLabel}`);
}

function simulationManeuver(kind, params = {}) {
  cancelPendingConditionReset();
  const fromUI = Boolean(params && params._fromUI);
  const preset = typeof EXCITATION_PRESETS !== 'undefined' ? EXCITATION_PRESETS[kind] : null;
  if (!preset || preset.category !== 'maneuver') return null;
  if (fromUI && SIM && SIM.excitation && SIM.excitation.loop && SIM.excitation.kind === kind) {
    stopActiveExcitationUI();
    return null;
  }
  const speedKph = Number.isFinite(params.speedKph) ? params.speedKph : (preset.defaultSpeedKph || 0);
  const regime = params.regime || preset.defaultRegime || (speedKph > 0 ? 'cruise' : 'static');
  const speedHold = typeof params.speedHold === 'boolean' ? params.speedHold : Boolean(preset.defaultSpeedHold);
  const loop = typeof params.loop === 'boolean' ? params.loop : Boolean(state.excitationLoop);
  const setupPatch = MANEUVER_SETUP_PRESETS[kind] || null;
  if (setupPatch) {
    if (!UI.savedUserSetupBeforePreset) {
      const snap = {};
      for (const key of Object.keys(setupPatch)) snap[key] = state[key];
      UI.savedUserSetupBeforePreset = snap;
    }
    applyRigPatch('setup', setupPatch);
    updatePresetOverrideBanner(preset.label);
  }
  const condPatch = {
    venue: 'provingGround',
    regime,
    speedKph,
    speedHold,
    slope: 0,
    bank: 0
  };
  if (isLowGripPresetActive()) {
    condPatch.friction = DEFAULTS.friction;
    condPatch.surfaceGrip = DEFAULTS.surfaceGrip;
  }
  applyRigPatch('condition', condPatch);
  applyRigPatch('input', { steerDeg: 0, throttle: 0, brake: 0 });
  syncControlsFromState();
  // Keep user's persisted garage setup intact when an experiment temporarily overrides setup fields.
  persistRigLayers(['condition']);
  if (!SIM) SIM = simCreate(state);
  resetSimulationExperiment(SIM, state, { settle: 0 });
  bindSimulationLoopHook(SIM);
  SIM.running = true;
  if (typeof stampReference === 'function') stampReference(SIM, state);
  const excParams = Object.assign({}, params || {}, { loop });
  delete excParams._fromUI;
  const exc = simStartExcitation(SIM, kind, excParams);
  if (exc) {
    RIG_CONFIG.input.excitation = {
      kind: exc.kind,
      label: exc.label,
      startTime: exc.startTime,
      duration: exc.duration,
      loop: Boolean(exc.loop),
      loopMode: exc.loopMode || 'reset',
      cycleCount: exc.cycleCount || 1
    };
    if (typeof oscBeginRun === 'function') {
      oscBeginRun(exc.kind, exc.startTime, { label: exc.label, duration: exc.duration, tailDuration: exc.tailDuration });
    }
    if ((kind === 'heavyBrake' || kind === 'aeroHeavyBrake' || kind === 'launch') && typeof oscSetChannel === 'function') {
      oscSetChannel('wheelSpeed');
      $$('[data-osc-channel]').forEach((b) => {
        const active = b.dataset.oscChannel === 'wheelSpeed';
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
    } else if (kind === 'aeroHighSpeedKerb' && typeof oscSetChannel === 'function') {
      oscSetChannel('attitude');
      $$('[data-osc-channel]').forEach((b) => {
        const active = b.dataset.oscChannel === 'attitude';
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
    }
  }
  const model = simBuildModel(SIM, state);
  updateSceneFromModel(model);
  if (typeof snapCameraToCar === 'function') snapCameraToCar({ snapChaseYaw: true });
  refreshTelemetry(model);
  syncSimControls(model);
  const setupNotice = kind === 'aeroHighSpeedKerb'
    ? '；已应用车高 24/38 mm、限位间隙 30/35 mm、翼片 80%、气动平衡 46%'
    : '';
  const loopNotice = exc && exc.loop
    ? (exc.loopMode === 'reset' ? ' · 复位重播循环（再次点击停止）' : ' · 连续循环（再次点击停止）')
    : '';
  showToast(`已启动机动：${preset.label}${speedKph > 0 ? '（初速 ' + Math.round(speedKph) + ' km/h）' : ''}${loopNotice}${setupNotice}`);
  return exc;
}

function updateChassisPresetChips() {
  const active = state.chassisPreset || 'modern';
  $$('[data-chassis-preset]').forEach((button) => {
    const matches = button.dataset.chassisPreset === active;
    button.classList.toggle('is-active', matches);
    button.setAttribute('aria-pressed', String(matches));
  });
}

function applyChassisPresetUI(name) {
  if (typeof CHASSIS_PRESETS === 'undefined' || !CHASSIS_PRESETS[name]) return;
  applyRigPatch('spec', { chassisPreset: name });
  syncControlsFromState();
  persistRigLayers(['setup']);
  refreshAll({ rebuild: true, reason: 'geometry' });
  showToast('已切换底盘原型：' + CHASSIS_PRESETS[name].label);
}

function playbackRateList() {
  return (typeof PLAYBACK_RATES !== 'undefined' && Array.isArray(PLAYBACK_RATES) && PLAYBACK_RATES.length)
    ? PLAYBACK_RATES
    : [0.05, 0.1, 0.25, 0.5, 1, 2];
}

function updatePlaybackButtons() {
  const rate = Number.isFinite(state.playbackRate) ? state.playbackRate : 1;
  const rates = playbackRateList();
  $$('[data-playback-rate]').forEach((button) => {
    const matches = Math.abs(Number(button.dataset.playbackRate) - rate) < 1e-3;
    button.classList.toggle('is-active', matches);
    button.setAttribute('aria-pressed', String(matches));
  });
  const topCycle = document.getElementById('btnTopSpeedCycle');
  if (topCycle) {
    topCycle.textContent = rate + '×';
    topCycle.setAttribute('aria-label', `当前播放倍率 ${rate}×，点击循环切换`);
  }
  const idx = rates.findIndex((r) => Math.abs(r - rate) < 1e-3);
  const topDown = document.getElementById('btnTopSpeedDown');
  const topUp = document.getElementById('btnTopSpeedUp');
  if (topDown) topDown.disabled = idx <= 0;
  if (topUp) topUp.disabled = idx >= 0 && idx >= rates.length - 1;
}

function applyPlaybackRate(rate) {
  applyRigPatch('view', { playbackRate: Number(rate) });
  updatePlaybackButtons();
  persistRigLayers(['view']);
  showToast('回放倍率：' + state.playbackRate + '×');
}

function stepPlaybackRate(direction) {
  const rates = playbackRateList();
  const rate = Number.isFinite(state.playbackRate) ? state.playbackRate : 1;
  let idx = rates.findIndex((r) => Math.abs(r - rate) < 1e-3);
  if (idx < 0) {
    idx = rates.findIndex((r) => Math.abs(r - 1) < 1e-3);
    if (idx < 0) idx = 0;
  }
  const nextIdx = clamp(idx + (direction >= 0 ? 1 : -1), 0, rates.length - 1);
  if (nextIdx === idx) return state.playbackRate;
  applyPlaybackRate(rates[nextIdx]);
  return state.playbackRate;
}

function cyclePlaybackRate() {
  const rates = playbackRateList();
  const rate = Number.isFinite(state.playbackRate) ? state.playbackRate : 1;
  const idx = rates.findIndex((r) => Math.abs(r - rate) < 1e-3);
  const nextIdx = idx < 0 ? 0 : (idx + 1) % rates.length;
  applyPlaybackRate(rates[nextIdx]);
  return state.playbackRate;
}

function simulationExcitation(kind, params = {}) {
  const fromUI = Boolean(params && params._fromUI);
  const preset = typeof EXCITATION_PRESETS !== 'undefined' ? EXCITATION_PRESETS[kind] : null;
  if (preset && preset.category === 'maneuver') {
    return simulationManeuver(kind, params);
  }
  if (typeof exitReplay === 'function') exitReplay({ resume: false, silent: true, skipRender: true });
  if (fromUI && SIM && SIM.excitation && SIM.excitation.loop && SIM.excitation.kind === kind) {
    stopActiveExcitationUI();
    return null;
  }
  if (state.venue !== 'rig') {
    applyRigPatch('condition', { venue: 'rig', regime: 'static', speedKph: 0 });
    syncControlsFromState();
    persistRigLayers(['condition']);
    if (typeof setCameraPreset === 'function') setCameraPreset('threeQuarter', true);
    if (SIM) resetSimulationExperiment(SIM, state, { settle: 0 });
  }
  if (!SIM) SIM = simCreate(state);
  bindSimulationLoopHook(SIM);
  const loop = typeof params.loop === 'boolean' ? params.loop : Boolean(state.excitationLoop);
  const excParams = Object.assign({}, params || {}, { loop });
  delete excParams._fromUI;
  const exc = simStartExcitation(SIM, kind, excParams);
  if (!exc) return null;
  RIG_CONFIG.input.excitation = {
    kind: exc.kind,
    label: exc.label,
    startTime: exc.startTime,
    duration: exc.duration,
    loop: Boolean(exc.loop),
    loopMode: exc.loopMode || 'continuous',
    cycleCount: exc.cycleCount || 1
  };
  if (typeof oscBeginRun === 'function') {
    oscBeginRun(exc.kind, exc.startTime, { label: exc.label, duration: exc.duration, tailDuration: exc.tailDuration });
  }
  syncSimControls(UI.lastModel);
  showToast(exc.loop ? `已启动连续循环激励：${exc.label}（再次点击停止）` : `已触发七柱激励：${exc.label}`);
  return exc;
}

function roadPresetTable() {
  return {
    level: { slope: 0, bank: 0 },
    slope: { slope: 8, bank: 0 },
    bank: { slope: 0, bank: 7 },
    mixed: { slope: 6, bank: 5 },
    lowGrip: { slope: 10, bank: 10, friction: 0.2 }
  };
}

function updateRoadChips() {
  const presets = roadPresetTable();
  $$('[data-road-preset]').forEach((button) => {
    const target = presets[button.dataset.roadPreset];
    const matches = target &&
      Math.abs(state.slope - target.slope) < 0.001 &&
      Math.abs(state.bank - target.bank) < 0.001 &&
      (target.friction == null || Math.abs(state.friction - target.friction) < 0.001);
    button.classList.toggle('is-active', Boolean(matches));
    button.setAttribute('aria-pressed', String(Boolean(matches)));
  });
}

function rigLayerForParam(param) {
  if (typeof INPUT_KEYS !== 'undefined' && INPUT_KEYS.has(param)) return 'input';
  if (typeof VIEW_KEYS !== 'undefined' && VIEW_KEYS.has(param)) return 'view';
  if (typeof CONDITION_KEYS !== 'undefined' && CONDITION_KEYS.has(param)) return 'condition';
  if (typeof SPEC_KEYS !== 'undefined' && SPEC_KEYS.has(param)) return 'spec';
  return 'setup';
}

function cancelPendingConditionReset() {
  if (UI.conditionResetFrame) {
    window.cancelAnimationFrame(UI.conditionResetFrame);
    UI.conditionResetFrame = 0;
  }
}

function isLowGripPresetActive() {
  return Math.abs(state.slope - 10) < 0.001 &&
    Math.abs(state.bank - 10) < 0.001 &&
    Math.abs(state.friction - 0.2) < 0.001;
}

function applyRoadPreset(name) {
  const target = roadPresetTable()[name];
  if (!target) return;
  const leavingLowGrip = name !== 'lowGrip' && isLowGripPresetActive();
  const patch = { slope: target.slope, bank: target.bank };
  if (target.friction != null) {
    patch.friction = target.friction;
    patch.surfaceGrip = target.friction;
  } else if (leavingLowGrip) {
    patch.friction = DEFAULTS.friction;
    patch.surfaceGrip = DEFAULTS.surfaceGrip;
  }
  if (typeof applyRigPatch === 'function') {
    applyRigPatch('condition', patch);
  } else {
    Object.assign(state, patch);
  }
  syncParamOutput('slope');
  syncParamOutput('bank');
  if (target.friction != null || leavingLowGrip) syncParamOutput('friction');
  updateRoadChips();
  if (typeof persistRigLayers === 'function') persistRigLayers(['condition']);
  else persistState(['condition']);
  refreshAll({ rebuild: false });
}

function applyUnit(unit) {
  if (unit !== 'N' && unit !== 'kg') return;
  if (typeof applyRigPatch === 'function') applyRigPatch('view', { units: unit });
  else state.units = unit;
  $$('.unit-toggle button').forEach((button) => {
    const selected = button.dataset.units === unit;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
  else persistState(['view']);
  if (typeof OSC !== 'undefined' && OSC) {
    OSC.yRange = null;
    OSC.dirty = true;
  }
  refreshAll({ rebuild: false });
  if (typeof oscDraw === 'function') oscDraw(true);
  if (typeof oscRenderSummaryDOM === 'function') oscRenderSummaryDOM();
}

function persistLayerForParam(param) {
  if (typeof INPUT_KEYS !== 'undefined' && INPUT_KEYS.has(param)) return;
  if (typeof VIEW_KEYS !== 'undefined' && VIEW_KEYS.has(param)) {
    if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
    else persistState(['view']);
    return;
  }
  if (typeof CONDITION_KEYS !== 'undefined' && CONDITION_KEYS.has(param)) {
    if (typeof persistRigLayers === 'function') persistRigLayers(['condition']);
    else persistState(['condition']);
    return;
  }
  if (typeof persistRigLayers === 'function') persistRigLayers(['setup']);
  else persistState(['setup']);
}

function applyStateChange(param, value, { rebuild = false } = {}) {
  if (typeof applyRigPatch === 'function') {
    applyRigPatch(rigLayerForParam(param), { [param]: value });
  } else {
    state[param] = value;
    if (param === 'friction') state.surfaceGrip = value;
    if (param === 'steer') state.steerDeg = value;
    if (typeof syncRigFromFlat === 'function') syncRigFromFlat(state);
  }
  syncParamOutput(param);
  updateRoadChips();
  persistLayerForParam(param);
  refreshAll({ rebuild });
}

function setXray(enabled) {
  const next = Boolean(enabled);
  if (typeof applyRigPatch === 'function') applyRigPatch('view', { xray: next });
  else state.xray = next;
  const checkbox = document.getElementById('xray');
  if (checkbox) checkbox.checked = state.xray;
  const button = document.getElementById('btnXray');
  if (button) {
    button.classList.toggle('is-active', state.xray);
    button.setAttribute('aria-pressed', String(state.xray));
  }
  if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
  else persistState(['view']);
  applyXray();
  refreshAll({ rebuild: false });
}

function setShowParts(enabled, { toast = true } = {}) {
  const next = Boolean(enabled);
  if (typeof applyRigPatch === 'function') applyRigPatch('view', { showParts: next });
  else state.showParts = next;
  const checkbox = document.getElementById('showParts');
  if (checkbox) checkbox.checked = Boolean(state.showParts);
  const button = document.getElementById('btnPartLabels');
  if (button) {
    button.classList.toggle('is-active', Boolean(state.showParts));
    button.setAttribute('aria-pressed', String(Boolean(state.showParts)));
  }
  if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
  else persistState(['view']);
  refreshAll({ rebuild: false });
  if (toast) {
    showToast(state.showParts
      ? (state.xray ? '已显示机构名称标签' : '已开启机构名称标签（开启透视后显示）')
      : '已隐藏机构名称标签');
  }
}

function setShowTires(enabled, { toast = true } = {}) {
  const next = Boolean(enabled);
  if (typeof applyRigPatch === 'function') applyRigPatch('view', { showTires: next });
  else state.showTires = next;
  const showTires = state.showTires !== false;
  const checkbox = document.getElementById('showTires');
  if (checkbox) checkbox.checked = showTires;
  const button = document.getElementById('btnTires');
  if (button) {
    button.classList.toggle('is-active', showTires);
    button.setAttribute('aria-pressed', String(showTires));
  }
  if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
  else persistState(['view']);
  if (typeof applyWheelVisibility === 'function') applyWheelVisibility();
  refreshAll({ rebuild: false });
  if (toast) {
    showToast(showTires ? '已恢复渲染轮胎' : '已隐藏轮胎与轮辋（保留悬架、立柱与制动盘）');
  }
}

function setAutoRotate(enabled) {
  if (enabled && REDUCED_MOTION) {
    showToast('系统已开启“减少动态效果”，环绕动画保持关闭');
    autoRotate = false;
  } else {
    autoRotate = Boolean(enabled);
  }
  if (autoRotate) clearCameraPreset();
  const button = document.getElementById('btnAutoRotate');
  if (button) {
    button.classList.toggle('is-active', autoRotate);
    button.setAttribute('aria-pressed', String(autoRotate));
  }
}

function simulationReset({ settle = 0, toast = '姿态已重置到平衡位置', preserveRunning = false } = {}) {
  cancelPendingConditionReset();
  if (!SIM) SIM = simCreate(state);
  if (SIM.geometryRevision !== geometryRevisionFor(state)) {
    refreshAll({ rebuild: true, reason: 'geometry' });
    if (toast) showToast('几何参数已变化，重建完成后再重置');
    return;
  }
  const wasRunning = SIM.running;
  resetSimulationExperiment(SIM, state, { settle });
  SIM.running = preserveRunning ? wasRunning : true;
  if (typeof resetHealthHysteresis === 'function') resetHealthHysteresis();
  if (typeof stampReference === 'function') stampReference(SIM, state);
  const model = simBuildModel(SIM, state);
  updateSceneFromModel(model);
  if (typeof snapCameraToCar === 'function') snapCameraToCar({ snapChaseYaw: true });
  refreshTelemetry(model);
  syncSimControls(model);
  if (toast) showToast(toast);
}

function simulationToggle() {
  if (!SIM) SIM = simCreate(state);
  const replay = typeof getReplayState === 'function' ? getReplayState() : null;
  if (replay && replay.active && typeof exitReplay === 'function') {
    exitReplay({ resume: true, silent: true });
    showToast('已退出回放定格，动力学仿真继续');
    return;
  }
  SIM.running = !SIM.running;
  syncSimControls(UI.lastModel);
  showToast(SIM.running ? '动力学仿真继续' : '动力学仿真已暂停');
}

function simulationImpulse(kind, { fromUI = false } = {}) {
  if (!SIM) SIM = simCreate(state);
  if (typeof exitReplay === 'function') exitReplay({ resume: false, silent: true, skipRender: true });
  const labels = { heave: '垂向脉冲', roll: '侧倾脉冲', pitch: '俯仰脉冲' };
  const excKind = 'impulse' + kind.charAt(0).toUpperCase() + kind.slice(1);
  if (fromUI && SIM.excitation && SIM.excitation.loop && SIM.excitation.kind === excKind) {
    stopActiveExcitationUI();
    return;
  }
  bindSimulationLoopHook(SIM);
  const loop = Boolean(state.excitationLoop);
  const exc = typeof simStartExcitation === 'function' ? simStartExcitation(SIM, excKind, { loop }) : null;
  if (!exc && !simApplyImpulse(SIM, kind)) return;
  if (exc) {
    RIG_CONFIG.input.excitation = {
      kind: exc.kind,
      label: exc.label,
      startTime: exc.startTime,
      duration: exc.duration,
      loop: Boolean(exc.loop),
      loopMode: exc.loopMode || 'continuous',
      cycleCount: exc.cycleCount || 1
    };
  }
  if (typeof oscBeginRun === 'function') {
    oscBeginRun(excKind, SIM.time, {
      label: labels[kind] || '脉冲',
      duration: SIM_IMPULSE_SECONDS,
      tailDuration: exc && Number.isFinite(exc.tailDuration) ? exc.tailDuration : 1.6
    });
  }
  syncSimControls(UI.lastModel);
  showToast(loop
    ? `已启动连续循环${labels[kind] || '脉冲'}（再次点击停止）`
    : `已施加${labels[kind] || '脉冲'}，观察扭杆—液压阻尼器响应`);
}

function resetAll() {
  cancelPendingConditionReset();
  copyDefaults();
  UI.savedUserSetupBeforePreset = null;
  updatePresetOverrideBanner();
  autoRotate = false;
  if (SIM) {
    SIM.running = true;
  }
  if (typeof resetFrictionTrails === 'function') resetFrictionTrails();
  syncControlsFromState();
  setAutoRotate(false);
  applyXray();
  if (typeof applyWheelVisibility === 'function') applyWheelVisibility();
  persistState();
  resetCamera(false);
  resetInspectButton();
  refreshAll({ rebuild: true, reason: 'reset' });
  showToast('已恢复默认标定与相机');
}

function buildConfigPayload() {
  const model = UI.lastModel;
  return {
    app: 'FS-01 Formula Simulator',
    version: APP_VERSION,
    stage: 'dynamic-rig-stage-2',
    exportedAt: new Date().toISOString(),
    setup: cloneState(state),
    summary: model ? {
      totalNormalN: Number(model.sumLoads.toFixed(3)),
      cornerLoadsN: model.loads.map((value) => Number(value.toFixed(3))),
      planeBetaDeg: Number(model.frame.betaDeg.toFixed(4)),
      frictionDemand: Number(model.frictionDemand.toFixed(4)),
      bodyPitchDeg: Number(model.poseDeg.pitch.toFixed(5)),
      bodyRollDeg: Number(model.poseDeg.roll.toFixed(5)),
      bodyYawDeg: Number(model.poseDeg.yaw.toFixed(5)),
      heaveMm: Number((model.heave * 1000).toFixed(4)),
      travelMm: model.travelMm.map((value) => Number(value.toFixed(4))),
      bodyVelocity: model.bodyVelocity ? {
        x: Number(model.bodyVelocity.x.toFixed(5)),
        y: Number(model.bodyVelocity.y.toFixed(5)),
        z: Number(model.bodyVelocity.z.toFixed(5))
      } : null,
      inertia: model.inertia ? {
        Ixx: Number(model.inertia.Ixx.toFixed(3)),
        Iyy: Number(model.inertia.Iyy.toFixed(3)),
        Izz: Number(model.inertia.Izz.toFixed(3))
      } : null,
      frequenciesHz: model.frequencies ? {
        heave: Number(model.frequencies.heave.toFixed(4)),
        roll: Number(model.frequencies.roll.toFixed(4)),
        pitch: Number(model.frequencies.pitch.toFixed(4))
      } : null,
      sim: model.sim ? {
        timeS: Number(model.sim.time.toFixed(4)),
        running: model.sim.running,
        holding: model.sim.holding,
        sliding: model.sim.sliding,
        stepHz: model.sim.stepHz
      } : null,
      arbFrontRateNPerM: Number(model.arbRate.front.toFixed(3)),
      arbRearRateNPerM: Number(model.arbRate.rear.toFixed(3)),
      arbTwistDeg: Number((getCarDiagnostics().arbTwistDeg || 0).toFixed(4))
    } : null
  };
}

async function copyConfig() {
  const text = JSON.stringify(buildConfigPayload(), null, 2);
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (_error) {
    const previousFocus = document.activeElement;
    let textarea = null;
    try {
      textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      ok = document.execCommand('copy');
    } catch (_second) {
      ok = false;
    } finally {
      if (textarea && textarea.parentNode) textarea.parentNode.removeChild(textarea);
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus({ preventScroll: true }); } catch (_focusError) { /* The original node may no longer be focusable. */ }
      }
    }
  }
  showToast(ok ? '当前参数已复制为 JSON' : '浏览器未允许剪贴板访问，可改用截图');
}

function showToast(message) {
  if (UI.disposed) return;
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('is-visible');
  window.clearTimeout(UI.toastTimer);
  UI.toastTimer = window.setTimeout(() => {
    UI.toastTimer = 0;
    if (!UI.disposed) toast.classList.remove('is-visible');
  }, 2400);
}

function isCompact() {
  return window.innerWidth <= 980;
}

function isNarrowDesktop() {
  return window.innerWidth > 980 && window.innerWidth <= 1180;
}

function isShortViewport() {
  return window.innerHeight <= 620;
}

function setPanelInert(panel, inert) {
  if (!panel) return;
  if ('inert' in panel) {
    panel.inert = inert;
  } else if (inert) {
    const saved = [];
    $$('button, [href], input, select, textarea, summary, [tabindex]', panel).forEach((element) => {
      saved.push([element, element.getAttribute('tabindex')]);
      element.setAttribute('tabindex', '-1');
    });
    PANEL_TABINDEX.set(panel, saved);
  } else {
    const saved = PANEL_TABINDEX.get(panel) || [];
    saved.forEach(([element, value]) => {
      if (value === null) element.removeAttribute('tabindex');
      else element.setAttribute('tabindex', value);
    });
    PANEL_TABINDEX.delete(panel);
  }
  if (inert) panel.setAttribute('aria-hidden', 'true');
  else panel.removeAttribute('aria-hidden');
}

function modalFocusables(modal) {
  return $$('button, [href], input, select, textarea, summary, [tabindex]', modal).filter((element) => {
    if (element.disabled) return false;
    if (element.getAttribute('tabindex') === '-1') return false;
    if (element.closest('[inert]')) return false;
    return element.offsetParent !== null;
  });
}

function setModalBackgroundInert() {
  if (UI.modalInert) return;
  UI.modalInert = new Map();
  $$('#viewport, .topbar, .panel, .osc-dock, .bottom-bar, .viewport-hint, #mobileScrim').forEach((element) => {
    UI.modalInert.set(element, element.inert);
    element.inert = true;
  });
}

function restoreModalBackgroundInert() {
  if (!UI.modalInert) return;
  UI.modalInert.forEach((value, element) => {
    element.inert = value;
  });
  UI.modalInert = null;
}

function trapModalFocus(event) {
  const modal = document.getElementById('modelModal');
  if (!modal || modal.hidden) return;
  const items = modalFocusables(modal);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    last.focus();
    event.preventDefault();
  } else if (!event.shiftKey && document.activeElement === last) {
    first.focus();
    event.preventDefault();
  }
}

function syncOscDockLayout({ skipSafeArea = false, immediate = false } = {}) {
  const dock = document.getElementById('oscDock');
  if (!dock) return;

  const compactOrShort = isCompact() || isShortViewport();
  const hideForCompact = compactOrShort && !UI.oscDockUserSet;
  const dockHidden = hideForCompact || Boolean(UI.zenMode);
  dock.classList.toggle('is-compact-hidden', hideForCompact);
  dock.classList.toggle('is-zen-hidden', Boolean(UI.zenMode));
  if (dockHidden && dock.contains(document.activeElement)) {
    const fallback = document.getElementById(UI.zenMode ? 'btnToggleZen' : 'btnToggleOscDock') ||
      document.getElementById('btnToggleControls');
    if (fallback && typeof fallback.focus === 'function') fallback.focus({ preventScroll: true });
  }
  setPanelInert(dock, dockHidden);

  const collapsed = UI.oscDockCollapsed || (compactOrShort && !UI.oscDockUserSet);
  dock.classList.toggle('is-collapsed', collapsed);
  const toggleBtn = document.getElementById('btnOscDockToggle');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    toggleBtn.title = collapsed ? '展开示波坞' : '收起示波坞';
    const lbl = toggleBtn.querySelector('.dock-toggle-label');
    if (lbl) lbl.textContent = collapsed ? '展开' : '收起';
  }

  if (!isCompact()) {
    const left = document.getElementById('panelControls');
    const right = document.getElementById('panelTelemetry');
    const leftEdge = (left && left.classList.contains('is-open'))
      ? (left.offsetLeft + left.offsetWidth + 14)
      : 16;
    const rightEdge = (right && right.classList.contains('is-open'))
      ? (right.offsetLeft - 14)
      : (window.innerWidth - 16);
    const span = Math.max(320, rightEdge - leftEdge);
    const center = leftEdge + span * 0.5;
    const targetWidth = Math.min(860, Math.max(320, span - 4));
    document.documentElement.style.setProperty('--dock-center', center.toFixed(1) + 'px');
    document.documentElement.style.setProperty('--dock-width', targetWidth.toFixed(1) + 'px');
  } else {
    document.documentElement.style.removeProperty('--dock-center');
    document.documentElement.style.removeProperty('--dock-width');
  }

  const dockVisible = !dockHidden && getComputedStyle(dock).display !== 'none';
  const dockHeight = dockVisible ? (collapsed ? 38 : Math.max(168, dock.offsetHeight || 192)) : 0;
  document.documentElement.style.setProperty('--dock-height', dockHeight + 'px');

  const entryBtn = document.getElementById('btnToggleOscDock');
  if (entryBtn) {
    const oscExpanded = dockVisible && !collapsed;
    entryBtn.classList.toggle('is-active', oscExpanded);
    entryBtn.setAttribute('aria-expanded', String(oscExpanded));
  }

  if (!collapsed && dockVisible && typeof OSC !== 'undefined' && OSC) {
    OSC.dirty = true;
    if (typeof oscDraw === 'function') oscDraw(true);
  }
  if (!skipSafeArea && S.initialized && !UI.disposed) {
    if (typeof syncPanelSafeArea === 'function') syncPanelSafeArea({ immediate });
    else resizeScene();
  }
}

function setOscDockCollapsed(collapsed, { user = true, immediate = false } = {}) {
  UI.oscDockCollapsed = Boolean(collapsed);
  if (user) UI.oscDockUserSet = true;
  else UI.oscDockUserSet = false;
  if (!UI.oscDockCollapsed && UI.zenMode) {
    UI.zenMode = false;
    const zenBtn = document.getElementById('btnToggleZen');
    if (zenBtn) {
      zenBtn.classList.remove('is-active');
      zenBtn.setAttribute('aria-pressed', 'false');
    }
  }
  syncOscDockLayout({ skipSafeArea: false, immediate });
}

function setActiveControlTab(tabId, { focus = false } = {}) {
  const valid = ['run', 'setup', 'spec'];
  const next = valid.includes(tabId) ? tabId : 'run';
  UI.activeTab = next;
  const panelMap = { run: 'tabRun', setup: 'tabSetup', spec: 'tabSpec' };
  $$('[data-panel-tab]').forEach((btn) => {
    const active = btn.dataset.panelTab === next;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
    if (active && focus) btn.focus();
  });
  for (const [key, id] of Object.entries(panelMap)) {
    const panel = document.getElementById(id);
    if (panel) panel.hidden = key !== next;
  }
}

function setZenMode(enabled) {
  const next = Boolean(enabled);
  if (next === UI.zenMode) return;
  const btn = document.getElementById('btnToggleZen');
  const left = document.getElementById('panelControls');
  const right = document.getElementById('panelTelemetry');
  if (next) {
    UI.zenPrevPanels = {
      left: Boolean(left && left.classList.contains('is-open')),
      right: Boolean(right && right.classList.contains('is-open'))
    };
    setPanel('panelControls', false);
    setPanel('panelTelemetry', false);
    UI.zenMode = true;
    if (btn) {
      btn.classList.add('is-active');
      btn.setAttribute('aria-pressed', 'true');
    }
    syncOscDockLayout({ skipSafeArea: false, immediate: false });
    showToast('已进入纯净视口（按 Z 恢复面板）');
  } else {
    UI.zenMode = false;
    if (btn) {
      btn.classList.remove('is-active');
      btn.setAttribute('aria-pressed', 'false');
    }
    const prev = UI.zenPrevPanels || { left: window.innerWidth > 1180, right: window.innerWidth > 1180 };
    UI.zenPrevPanels = null;
    if (!isCompact()) {
      if (isNarrowDesktop()) {
        setPanel('panelTelemetry', prev.right, { exclusive: true });
        if (!prev.right && prev.left) setPanel('panelControls', true, { exclusive: true });
      } else {
        setPanel('panelControls', prev.left, { exclusive: false });
        setPanel('panelTelemetry', prev.right, { exclusive: false });
      }
    }
    syncOscDockLayout({ skipSafeArea: false, immediate: false });
    showToast('已恢复交互面板');
  }
}

function updatePanelUI() {
  const left = document.getElementById('panelControls');
  const right = document.getElementById('panelTelemetry');
  const leftOpen = left && left.classList.contains('is-open');
  const rightOpen = right && right.classList.contains('is-open');
  const leftButton = document.getElementById('btnToggleControls');
  const rightButton = document.getElementById('btnToggleTelemetry');
  if (leftButton) {
    leftButton.classList.toggle('is-active', Boolean(leftOpen));
    leftButton.setAttribute('aria-expanded', String(Boolean(leftOpen)));
  }
  if (rightButton) {
    rightButton.classList.toggle('is-active', Boolean(rightOpen));
    rightButton.setAttribute('aria-expanded', String(Boolean(rightOpen)));
  }
  const scrim = document.getElementById('mobileScrim');
  if (scrim) scrim.hidden = !(isCompact() && (leftOpen || rightOpen));
  if (UI.zenMode && (leftOpen || rightOpen)) {
    UI.zenMode = false;
    const zenBtn = document.getElementById('btnToggleZen');
    if (zenBtn) {
      zenBtn.classList.remove('is-active');
      zenBtn.setAttribute('aria-pressed', 'false');
    }
  }
  syncOscDockLayout({ skipSafeArea: true });
}

function setPanel(panelId, open, { exclusive = false } = {}) {
  const panel = document.getElementById(panelId);
  if (!panel) return;
  if (open && exclusive) {
    const otherId = panelId === 'panelControls' ? 'panelTelemetry' : 'panelControls';
    const other = document.getElementById(otherId);
    if (other) {
      other.classList.remove('is-open');
      setPanelInert(other, true);
    }
  }
  if (!open && panel.contains(document.activeElement)) {
    const toggleId = panelId === 'panelControls' ? 'btnToggleControls' : 'btnToggleTelemetry';
    const toggle = document.getElementById(toggleId);
    if (toggle) toggle.focus({ preventScroll: true });
  }
  panel.classList.toggle('is-open', open);
  setPanelInert(panel, !open);
  updatePanelUI();
  if (S.initialized && !UI.disposed) {
    if (typeof syncPanelSafeArea === 'function') syncPanelSafeArea({ immediate: false });
    else resizeScene();
  }
}

function togglePanel(panelId) {
  const panel = document.getElementById(panelId);
  if (!panel) return;
  const open = !panel.classList.contains('is-open');
  setPanel(panelId, open, { exclusive: isCompact() || isNarrowDesktop() });
}

function openModelModal() {
  if (UI.disposed) return;
  const modal = document.getElementById('modelModal');
  if (!modal) return;
  UI.modalReturnFocus = document.activeElement;
  modal.hidden = false;
  setModalBackgroundInert();
  document.body.classList.add('modal-open');
  refreshSelfTests();
  window.clearTimeout(UI.modalFocusTimer);
  UI.modalFocusTimer = window.setTimeout(() => {
    UI.modalFocusTimer = 0;
    if (UI.disposed || modal.hidden) return;
    const items = modalFocusables(modal);
    const target = modal.querySelector('button[data-close-modal]') || items[0];
    if (target) target.focus();
  }, 20);
}

function closeModelModal() {
  const modal = document.getElementById('modelModal');
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  document.body.classList.remove('modal-open');
  restoreModalBackgroundInert();
  if (UI.modalReturnFocus && typeof UI.modalReturnFocus.focus === 'function') {
    UI.modalReturnFocus.focus();
  }
}

function cancelDynamicSelfTests() {
  const cache = UI.selfTestCache;
  cache.dynamicToken += 1;
  if (cache.dynamicJob) cache.dynamicJob.cancel();
  cache.dynamicJob = null;
  cache.dynamicRunning = false;
  cache.dynamicTests = null;
  cache.dynamicRevision = 0;
  UI.dynamicTests = [];
}

function startDynamicSelfTestJob(setup, { isCurrent, onDone, onDiscard }) {
  const iterator = simDynamicSelfTestSteps(setup);
  const tests = [];
  let timer = 0;
  let stopped = false;
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    if (typeof iterator.return === 'function') iterator.return();
  };
  const discard = () => {
    cancel();
    if (onDiscard) onDiscard();
  };
  const pump = () => {
    timer = 0;
    if (stopped) return;
    if (!isCurrent()) {
      discard();
      return;
    }
    const startedAt = performance.now();
    try {
      while (!stopped) {
        if (!isCurrent()) {
          discard();
          return;
        }
        const step = iterator.next();
        if (step.done) {
          stopped = true;
          if (onDone) onDone(step.value || tests);
          return;
        }
        tests.push(step.value);
        if (performance.now() - startedAt >= 16) {
          timer = window.setTimeout(pump, 16);
          return;
        }
      }
    } catch (error) {
      console.error('[FS-01] dynamic self-test failed:', error);
      discard();
    }
  };
  pump();
  return { cancel };
}

function ensureStaticSelfTests({ force = false, defer = false } = {}) {
  const revision = noteSetupChange(state);
  const stale = force || UI.selfTestCache.revision !== revision || !UI.selfTestCache.staticTests;
  if (stale) {
    if (UI.selfTestCache.dynamicRevision !== revision || UI.selfTestCache.dynamicRunning) {
      cancelDynamicSelfTests();
    }
    if (defer && UI.selfTestCache.staticTests && !UI.disposed) {
      if (!UI.staticTestTimer) {
        UI.staticTestTimer = window.setTimeout(() => {
          UI.staticTestTimer = 0;
          if (!UI.disposed) {
            ensureStaticSelfTests({ force: false, defer: false });
            if (UI.lastModel) {
              refreshChecks(UI.lastModel);
              refreshHealthBar(UI.lastModel);
            }
          }
        }, 220);
      }
      UI.selfTests = UI.selfTestCache.staticTests;
      return UI.selfTests;
    }
    if (UI.staticTestTimer) {
      window.clearTimeout(UI.staticTestTimer);
      UI.staticTestTimer = 0;
    }
    UI.selfTestCache.staticTests = runSelfTests(state);
    UI.selfTestCache.revision = revision;
    UI.selfTestCache.runs.static += 1;
  }
  UI.selfTests = UI.selfTestCache.staticTests;
  return UI.selfTests;
}

function ensureDynamicSelfTests({ force = false, onDone = null } = {}) {
  if (UI.disposed) return null;
  const cache = UI.selfTestCache;
  const revision = noteSetupChange(state);
  if (!force && cache.dynamicTests && cache.dynamicRevision === revision) {
    if (onDone) onDone(cache.dynamicTests);
    return cache.dynamicTests;
  }
  if (!force && cache.dynamicRunning && cache.dynamicJob && cache.dynamicJob.revision === revision) return null;
  if (cache.dynamicJob || cache.dynamicTests) cancelDynamicSelfTests();
  const setup = Object.assign(cloneState(state), {
    venue: 'rig',
    regime: 'static',
    speedKph: 0,
    targetLatG: 0,
    turnRadiusM: 0,
    speedHold: false,
    throttle: 0,
    brake: 0,
    steer: 0,
    steerDeg: 0,
    slope: 0,
    bank: 0
  });
  const startedRevision = revision;
  const token = cache.dynamicToken + 1;
  cache.dynamicToken = token;
  cache.dynamicRunning = true;
  cache.dynamicSetupRevision = startedRevision;
  cache.dynamicTests = null;
  cache.dynamicRevision = 0;
  UI.dynamicTests = [];
  const isCurrent = () => !UI.disposed && cache.dynamicToken === token && noteSetupChange(state) === startedRevision;
  const discard = () => {
    if (cache.dynamicToken !== token) return;
    cache.dynamicJob = null;
    cache.dynamicRunning = false;
    cache.dynamicTests = null;
    cache.dynamicRevision = 0;
    UI.dynamicTests = [];
  };
  const job = startDynamicSelfTestJob(setup, {
    isCurrent,
    onDiscard: discard,
    onDone: (tests) => {
      if (!isCurrent()) {
        discard();
        return;
      }
      cache.dynamicJob = null;
      cache.dynamicRunning = false;
      cache.dynamicTests = tests;
      cache.dynamicRevision = startedRevision;
      cache.runs.dynamic += 1;
      UI.dynamicTests = tests;
      if (onDone) onDone(tests);
      else refreshSelfTests({ dynamic: false });
    }
  });
  job.revision = startedRevision;
  if (cache.dynamicRunning && cache.dynamicToken === token) cache.dynamicJob = job;
  return null;
}

function refreshSelfTests({ dynamic = true, force = false } = {}) {
  if (UI.disposed) return UI.selfTests;
  const staticTests = ensureStaticSelfTests({ force });
  if (dynamic && (force || !UI.selfTestCache.dynamicTests || UI.selfTestCache.dynamicRevision !== UI.selfTestCache.revision)) {
    ensureDynamicSelfTests({ force, onDone: () => refreshSelfTests({ dynamic: false }) });
  }
  const dynamicTests = UI.selfTestCache.dynamicTests || [];
  UI.dynamicTests = dynamicTests;
  const tests = staticTests.concat(dynamicTests);
  const passed = tests.filter((test) => test.ok).length;
  const total = tests.length;

  const dynamicState = dynamicTests.length
    ? `动态 ${dynamicTests.filter((test) => test.ok).length} / ${dynamicTests.length}`
    : (UI.selfTestCache.dynamicRunning ? '动态运行中' : '动态待运行');
  const rightStatus = document.getElementById('selfTestStatus');
  if (rightStatus) rightStatus.textContent = `静力 ${staticTests.filter((test) => test.ok).length} / ${staticTests.length} · ${dynamicState}`;

  const solverState = UI.lastModel ? solverStateOf(UI.lastModel) : 'ok';
  const solverWarn = solverState !== 'ok';
  const solverText = solverState === 'failed' ? '求解失败' : solverState === 'degraded' ? '求解降级' : '求解正常';
  const summary = document.getElementById('selfTestSummary');
  if (summary) {
    summary.textContent = `${passed} / ${total} 项通过 · 静态 ${staticTests.length} / ${dynamicState}${solverWarn ? ' · ' + solverText : ''}`;
    summary.style.color = passed === total && !solverWarn && dynamicTests.length ? 'var(--ok)' : 'var(--warn)';
  }

  const list = document.getElementById('selfTestList');
  if (list) {
    list.textContent = '';
    const labelled = staticTests.map((test) => ({ ...test, group: '静态' }))
      .concat(dynamicTests.map((test) => ({ ...test, group: '动态' })));
    labelled.forEach((test) => {
      const item = document.createElement('li');
      if (!test.ok) item.className = 'is-fail';
      const mark = document.createElement('span');
      mark.className = 'st-mark';
      mark.textContent = test.ok ? '✓' : '!';
      const name = document.createElement('span');
      name.textContent = test.group + ' · ' + test.name;
      const detail = document.createElement('span');
      detail.className = 'st-detail';
      detail.textContent = test.detail;
      item.append(mark, name, detail);
      list.appendChild(item);
    });
  }

  if (UI.lastModel) refreshChecks(UI.lastModel);
}

/* ------------------------------ annotations ------------------------------ */

function createAnnotationLabels() {
  UI.labelLayer = document.getElementById('labelLayer');
  if (!UI.labelLayer) return;
  UI.labelLayer.textContent = '';

  UI.cornerLabels = CORNERS.map((corner) => {
    const element = document.createElement('div');
    element.className = 'scene-label load-label is-hidden';
    element.innerHTML = `<span class="sl-code">${corner.key}</span><span class="sl-val">—</span><span class="sl-unit">N</span>`;
    UI.labelLayer.appendChild(element);
    return {
      key: corner.key,
      element,
      value: element.querySelector('.sl-val'),
      unit: element.querySelector('.sl-unit'),
      halfW: 36,
      halfH: 11,
      dirtySize: true,
      lastTextLen: 1,
      hidden: true,
      lastTransform: ''
    };
  });

  UI.cgLabel = document.createElement('div');
  UI.cgLabel.className = 'scene-label cg-label is-hidden';
  UI.cgLabel.innerHTML = '<span class="sl-code">CG</span><span class="sl-val">0.300 m</span>';
  UI.cgLabelVal = UI.cgLabel.querySelector('.sl-val');
  UI.cgLabelState = { hidden: true, lastTransform: '' };
  UI.labelLayer.appendChild(UI.cgLabel);

  UI.copLabel = document.createElement('div');
  UI.copLabel.className = 'scene-label cop-label is-hidden';
  UI.copLabel.innerHTML = '<span class="sl-code">CoP</span><span class="sl-val">44.0%</span>';
  UI.copLabelVal = UI.copLabel.querySelector('.sl-val');
  UI.copLabelState = { hidden: true, lastTransform: '' };
  UI.labelLayer.appendChild(UI.copLabel);

  UI.projLabel = document.createElement('div');
  UI.projLabel.className = 'scene-label proj-label is-hidden';
  UI.projLabel.innerHTML = '<span class="sl-code">CG′</span>';
  UI.projLabelState = { hidden: true, lastTransform: '' };
  UI.labelLayer.appendChild(UI.projLabel);

  const partSpecs = [
    { code: 'STEER', text: '转向机 / 拉杆', offset: -150, offsetX: 70, anchor: () => CAR.mechanics.steeringPoint },
    { code: 'COLUMN', text: '转向柱', offset: -260, offsetX: 40, anchor: () => CAR.mechanics.columnPoint },
    { code: 'DRIVE', text: '差速器 / 半轴', offset: -150, offsetX: 80, anchor: () => CAR.mechanics.diffPoint },
    { code: 'ARB-F', text: '前防倾杆', offset: -160, offsetX: -90, anchor: () => CAR.mechanics.arbPoints.front },
    { code: 'ARB-R', text: '后防倾杆', offset: -160, offsetX: -70, anchor: () => CAR.mechanics.arbPoints.rear }
  ];
  UI.partLabels = partSpecs.map((spec) => {
    const element = document.createElement('div');
    element.className = 'scene-label part-label is-hidden';
    element.innerHTML = `<span class="sl-code">${spec.code}</span><span class="sl-text">${spec.text}</span>`;
    UI.labelLayer.appendChild(element);
    return {
      element,
      anchor: spec.anchor,
      offset: spec.offset,
      offsetX: spec.offsetX || 0,
      halfW: 52,
      dirtySize: true,
      hidden: true,
      lastTransform: ''
    };
  });
}

function invalidateLabelSizes() {
  for (const label of UI.cornerLabels) label.dirtySize = true;
  for (const label of UI.partLabels) label.dirtySize = true;
}

function refreshLabelContent(model) {
  const units = state.units;
  const unit = loadUnitLabel(units);
  if (!model || !UI.cornerLabels.length) return;
  for (let index = 0; index < UI.cornerLabels.length; index += 1) {
    const label = UI.cornerLabels[index];
    const nextVal = formatLoadValue(model.loads[index], units);
    setNodeText(label.value, nextVal);
    setNodeText(label.unit, unit);
    if (nextVal.length !== label.lastTextLen) {
      label.lastTextLen = nextVal.length;
      label.dirtySize = true;
    }
  }
  if (UI.cgLabelVal) {
    setNodeText(UI.cgLabelVal, `${Number(state.cgHeight).toFixed(3)} m`);
  }
  if (UI.copLabelVal) {
    const df = model.aero && Number.isFinite(model.aero.downforceN) ? model.aero.downforceN : 0;
    const text = df > 15 ? `${(df / 1000).toFixed(2)} kN` : `${Number(state.aeroBalance).toFixed(1)}%`;
    setNodeText(UI.copLabelVal, text);
  }
}

const _labelProj = { x: 0, y: 0, visible: false };

function setLabelVisibility(el, stateObj, hidden) {
  if (stateObj.hidden === hidden) return;
  stateObj.hidden = hidden;
  el.classList.toggle('is-hidden', hidden);
}

function setLabelTransform(el, stateObj, transform) {
  if (stateObj.lastTransform === transform) return;
  stateObj.lastTransform = transform;
  el.style.transform = transform;
}

function updateLabelPositions() {
  if (!UI.cornerLabels.length || !S.initialized) return;
  const showLoadLabels = Boolean(state.showLoads && state.showLabels);
  const showParts = Boolean(state.xray && state.showParts);
  const anchors = S.labelAnchors || [];
  const safe = typeof activeSafeArea === 'function' ? activeSafeArea() : cameraSafeArea();

  // Upfront read pass: measure only labels whose text length or viewport changed,
  // before any style/class writes, preventing read-after-write layout thrashing.
  if (showLoadLabels) {
    for (let i = 0; i < UI.cornerLabels.length; i += 1) {
      const label = UI.cornerLabels[i];
      if (label.dirtySize) {
        const w = label.element.offsetWidth;
        const h = label.element.offsetHeight;
        if (w > 0) label.halfW = w * 0.5;
        if (h > 0) label.halfH = h * 0.5;
        label.dirtySize = false;
      }
    }
  }
  if (showParts) {
    for (let i = 0; i < UI.partLabels.length; i += 1) {
      const label = UI.partLabels[i];
      if (label.dirtySize) {
        const w = label.element.offsetWidth;
        if (w > 0) label.halfW = w * 0.5;
        label.dirtySize = false;
      }
    }
  }

  for (let i = 0; i < UI.cornerLabels.length; i += 1) {
    const label = UI.cornerLabels[i];
    const anchor = anchors[i];
    if (!showLoadLabels || !anchor) {
      setLabelVisibility(label.element, label, true);
      continue;
    }
    const projected = projectWorld(anchor.world, _labelProj);
    if (!projected.visible) {
      setLabelVisibility(label.element, label, true);
      continue;
    }
    setLabelVisibility(label.element, label, false);
    const x = clamp(projected.x, safe.left + label.halfW + 3, safe.right - label.halfW - 3);
    const y = clamp(projected.y, safe.top + label.halfH + 3, safe.bottom - label.halfH - 3);
    setLabelTransform(label.element, label, `translate(-50%, -50%) translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`);
  }

  if (UI.cgLabel) {
    if (!state.showCG || !S.cgWorld) {
      setLabelVisibility(UI.cgLabel, UI.cgLabelState, true);
    } else {
      const projected = projectWorld(S.cgWorld, _labelProj);
      if (projected.visible) {
        setLabelVisibility(UI.cgLabel, UI.cgLabelState, false);
        setLabelTransform(UI.cgLabel, UI.cgLabelState, `translate(-108%, -132%) translate3d(${projected.x.toFixed(1)}px, ${projected.y.toFixed(1)}px, 0)`);
      } else {
        setLabelVisibility(UI.cgLabel, UI.cgLabelState, true);
      }
    }
  }

  if (UI.copLabel) {
    if (!state.showAeroCoP || !S.aeroCopWorld) {
      setLabelVisibility(UI.copLabel, UI.copLabelState, true);
    } else {
      const projected = projectWorld(S.aeroCopWorld, _labelProj);
      if (projected.visible) {
        setLabelVisibility(UI.copLabel, UI.copLabelState, false);
        setLabelTransform(UI.copLabel, UI.copLabelState, `translate(18%, -238%) translate3d(${projected.x.toFixed(1)}px, ${projected.y.toFixed(1)}px, 0)`);
      } else {
        setLabelVisibility(UI.copLabel, UI.copLabelState, true);
      }
    }
  }

  if (UI.projLabel) {
    if (!state.showCG || !S.projWorld) {
      setLabelVisibility(UI.projLabel, UI.projLabelState, true);
    } else {
      const projected = projectWorld(S.projWorld, _labelProj);
      if (projected.visible) {
        setLabelVisibility(UI.projLabel, UI.projLabelState, false);
        setLabelTransform(UI.projLabel, UI.projLabelState, `translate(-50%, 10%) translate3d(${projected.x.toFixed(1)}px, ${projected.y.toFixed(1)}px, 0)`);
      } else {
        setLabelVisibility(UI.projLabel, UI.projLabelState, true);
      }
    }
  }

  for (let i = 0; i < UI.partLabels.length; i += 1) {
    const label = UI.partLabels[i];
    if (!showParts) {
      setLabelVisibility(label.element, label, true);
      continue;
    }
    const anchor = label.anchor();
    if (!anchor) {
      setLabelVisibility(label.element, label, true);
      continue;
    }
    _partWorld.copy(anchor).applyMatrix4(S.bodyPivot.matrixWorld);
    const projected = projectWorld(_partWorld, _labelProj);
    if (!projected.visible) {
      setLabelVisibility(label.element, label, true);
      continue;
    }
    setLabelVisibility(label.element, label, false);
    const x = clamp(projected.x + label.offsetX, safe.left + label.halfW + 3, safe.right - label.halfW - 3);
    setLabelTransform(label.element, label, `translate(-50%, ${label.offset}%) translate3d(${x.toFixed(1)}px, ${projected.y.toFixed(1)}px, 0)`);
  }
}

/* ------------------------------ telemetry ------------------------------ */

function loadDisplay(value) {
  return formatLoadValue(value, state.units);
}

function unitDisplay() {
  return loadUnitLabel(state.units);
}

function setText(id, text) {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

function setNodeText(element, text) {
  if (!element) return;
  const first = element.firstChild;
  if (first && first.nodeType === 3) {
    if (first.nodeValue !== text) first.nodeValue = text;
    return;
  }
  element.textContent = text;
}

function solverStateOf(model) {
  const sim = model && model.sim;
  if (sim && sim.solverFailed) return 'failed';
  if (sim && sim.solverDegraded) return 'degraded';
  if (model && model.solverOk === true) return 'ok';
  if (sim) return 'failed';
  return 'ok';
}

function refreshSolverBadge(model) {
  const state = solverStateOf(model);
  if (UI.solverState === state) return;
  UI.solverState = state;
  const badge = document.getElementById('solverBadge');
  if (!badge) return;
  badge.dataset.state = state;
  if (state === 'ok') {
    badge.hidden = true;
    return;
  }
  badge.hidden = false;
  badge.textContent = state === 'degraded' ? '求解降级' : '求解失败';
}

function refreshChecks(model) {
  const container = document.getElementById('checkList');
  if (!container || !model) return;
  const diag = getCarDiagnostics();
  const tests = UI.selfTests || [];
  const dynamicTests = (UI.selfTestCache && UI.selfTestCache.dynamicTests) || UI.dynamicTests || [];
  const passed = tests.filter((test) => test.ok).length;
  const dynamicPassed = dynamicTests.filter((test) => test.ok).length;
  const fallbackSim = {
    time: 0, running: true, holding: true, sliding: false, finite: true,
    recovered: false, stepHz: 500, substeps: 0, backlog: 0, droppedTime: 0, timeScale: 1
  };
  const sim = model.sim || fallbackSim;
  const linksOk = diag.linkCount > 0 && diag.maxSuspLinkStretchMm < 1 && diag.rockerSolveOk;
  const steerOk = diag.tieRodStretchMm < 5 && diag.rockerSolveOk;
  const arbOk = diag.arbCount === 2 && diag.arbFront && diag.arbRear && diag.arbStretchMm < 0.5;
  const contactOk = model.contactOk;
  const frictionOk = model.frictionDemand <= model.frictionCapacity + 1e-9;
  const testsOk = tests.length > 0 && passed === tests.length;
  const dynamicOk = dynamicTests.length > 0 && dynamicPassed === dynamicTests.length;
  const frictionState = sim.sliding ? '滑移' : sim.holding ? '静摩擦' : '—';
  const timeScale = Number.isFinite(sim.timeScale) ? sim.timeScale : 1;
  const dropped = Number.isFinite(sim.droppedTime) ? sim.droppedTime : 0;
  const solverState = solverStateOf(model);
  const solverOk = model.solverOk === true;
  const residuals = Array.isArray(model.rockerResidualMm) ? model.rockerResidualMm : [];
  const feasible = Array.isArray(model.rockerFeasible) ? model.rockerFeasible : [];
  const residualMaxMm = residuals.length ? Math.max.apply(null, residuals) : NaN;
  const failedCorners = feasible.filter((value) => !value).length;
  const residualOk = feasible.length === 4 && feasible.every(Boolean) && Number.isFinite(residualMaxMm) && residualMaxMm < 0.1;
  const ratioStates = Array.isArray(model.motionRatioState) ? model.motionRatioState : [];
  const unavailableCorners = ratioStates.filter((value) => value !== 'ok').length;
  const motionOk = ratioStates.length === 4 && unavailableCorners === 0;
  const solverLabel = solverState === 'failed' ? '失败' : solverState === 'degraded' ? '降级' : '正常';

  const rows = [
    { id: 'sim', ok: sim.finite && !sim.recovered && solverOk, name: '六自由度积分与求解', value: `t ${sim.time.toFixed(2)} s · ${sim.stepHz} Hz · ${sim.substeps} 子步 · ${timeScale.toFixed(2)}× · 丢 ${dropped.toFixed(2)} s · 求解 ${solverLabel}` },
    { id: 'contact', ok: contactOk, name: '四轮接地', value: `${diag.contactCount} / 4 · 最小 ${loadDisplay(model.minLoad)} ${unitDisplay()}` },
    { id: 'links', ok: linksOk, name: '悬架杆长偏差', value: `${diag.linkCount} 根 / ${diag.jointCount} 点 · ${diag.maxSuspLinkStretchMm.toFixed(3)} mm` },
    { id: 'steer', ok: steerOk, name: '齿条 / 横拉杆', value: `齿条 ${formatSigned(diag.rackTravelMm, 1)} mm · 横拉杆 ${diag.tieRodStretchMm.toFixed(3)} mm` },
    { id: 'arb', ok: arbOk, name: '防倾杆连接', value: `${diag.arbCount} 套 · 扭转 ${diag.arbTwistDeg.toFixed(2)}° · 伸长 ${diag.arbStretchMm.toFixed(2)} mm` },
    { id: 'friction', ok: frictionOk, name: '坡面摩擦', value: `μ_req ${model.frictionDemand.toFixed(3)} / ${model.frictionCapacity.toFixed(2)} · ${frictionState}` },
    { id: 'rockerResidual', ok: residualOk, error: solverState === 'failed', name: '摇臂闭合残差', value: Number.isFinite(residualMaxMm) ? `${residualMaxMm.toFixed(3)} / 0.100 mm · 失败 ${failedCorners} 角` : '—' },
    { id: 'motionRatio', ok: motionOk, error: solverState === 'failed', name: '运动比连续性', value: ratioStates.length ? `不可用 ${unavailableCorners} 角 · 求解${solverLabel}` : '—' },
    { id: 'staticTests', ok: testsOk, name: '静力自检', value: tests.length ? `${passed} / ${tests.length} 通过` : '待运行' },
    { id: 'dynamicTests', ok: dynamicOk, name: '动态自检', value: dynamicTests.length ? `${dynamicPassed} / ${dynamicTests.length} 通过` : '待运行' }
  ];

  rows.forEach((row) => {
    const className = 'check-item ' + (row.ok ? 'is-ok' : row.error ? 'is-error' : 'is-warn');
    let cached = UI.checkRows[row.id];
    if (!cached || !cached.item || cached.item.parentNode !== container) {
      const item = document.createElement('div');
      item.className = className;
      item.dataset.checkId = row.id;
      const icon = document.createElement('span');
      icon.className = 'check-icon';
      icon.textContent = row.ok ? '✓' : '!';
      const name = document.createElement('span');
      name.className = 'check-name';
      name.textContent = row.name;
      const value = document.createElement('span');
      value.className = 'check-val';
      value.textContent = row.value;
      item.append(icon, name, value);
      container.appendChild(item);
      cached = { item, icon, name, value, ok: row.ok, className, text: row.name, valueText: row.value };
      UI.checkRows[row.id] = cached;
      return;
    }
    if (cached.className !== className) {
      cached.className = className;
      cached.ok = row.ok;
      cached.item.className = className;
      setNodeText(cached.icon, row.ok ? '✓' : '!');
    }
    if (cached.text !== row.name) {
      cached.text = row.name;
      setNodeText(cached.name, row.name);
    }
    if (cached.valueText !== row.value) {
      cached.valueText = row.value;
      setNodeText(cached.value, row.value);
    }
  });
}

function renderSimStatus(model = UI.lastModel) {
  const sim = model && model.sim ? model.sim : null;
  if (!sim && !SIM) {
    setText('simDetail', '静态参考');
    return;
  }
  const replay = typeof getReplayState === 'function' ? getReplayState() : null;
  const isReplay = Boolean((model && model.replay && model.replay.active) || (replay && replay.active));
  const running = !isReplay && (SIM ? SIM.running : sim ? sim.running : true);
  const time = isReplay
    ? (sim && Number.isFinite(sim.time) ? sim.time : (replay ? replay.time : 0))
    : (SIM ? SIM.time : sim ? sim.time : 0);
  const sliding = isReplay ? Boolean(sim && sim.sliding) : (SIM ? SIM.flags.sliding : Boolean(sim && sim.sliding));
  const holding = isReplay ? Boolean(sim && sim.holding) : (SIM ? SIM.flags.holding : Boolean(sim && sim.holding));
  const stateText = isReplay ? '回放定格' : (sliding ? '切向滑移' : holding ? '静摩擦保持' : '瞬态');
  const backlogMs = (Number.isFinite(sim && sim.backlog) ? sim.backlog : (Number.isFinite(sim && sim.accumulator) ? sim.accumulator : 0)) * 1000;
  const dropped = Number.isFinite(sim && sim.droppedTime) ? sim.droppedTime : 0;
  const stepHz = sim && sim.stepHz ? sim.stepHz : Math.round(1 / SIM_DT);
  setText('simDetail', `${running ? '运行' : '暂停'} · t ${time.toFixed(3)} s · ${stepHz} Hz · ${stateText} · 积压 ${backlogMs.toFixed(1)} ms · 丢 ${dropped.toFixed(2)} s`);
}

function syncSimControls(model = UI.lastModel) {
  const sim = model && model.sim ? model.sim : null;
  const replay = typeof getReplayState === 'function' ? getReplayState() : null;
  const isReplay = Boolean((model && model.replay && model.replay.active) || (replay && replay.active));
  const running = !isReplay && (SIM ? SIM.running : sim ? sim.running : true);
  const simTime = isReplay
    ? (sim && Number.isFinite(sim.time) ? sim.time : (replay ? replay.time : 0))
    : (SIM ? SIM.time : sim ? sim.time : 0);
  const substeps = running ? (SIM ? SIM.lastSubsteps : sim ? sim.substeps : 0) : 0;
  const sliding = isReplay ? Boolean(sim && sim.sliding) : (SIM ? SIM.flags.sliding : Boolean(sim && sim.sliding));
  const sampleCount = replay ? replay.count : 0;
  const replayIndex = replay ? replay.index : -1;

  setText('simStatus', running ? '运行' : '暂停');
  setText('simClock', `${simTime.toFixed(3)} s`);
  const toggle = document.getElementById('btnSimToggle');
  if (toggle) toggle.textContent = running ? '暂停' : '继续';

  const transportCard = document.querySelector('.sim-transport-card');
  if (transportCard) transportCard.classList.toggle('is-replay', isReplay);

  const readout = document.querySelector('.sim-readout');
  if (readout) {
    readout.classList.toggle('is-paused', !running);
    readout.classList.toggle('is-replay', isReplay);
    readout.classList.toggle('is-sliding', !isReplay && sliding);
  }
  const modeBadge = document.getElementById('replayModeBadge');
  if (modeBadge) {
    modeBadge.textContent = isReplay ? '回放定格' : (running ? '实时' : '暂停定格');
    modeBadge.classList.toggle('is-replay', isReplay);
    modeBadge.classList.toggle('is-paused', !running && !isReplay);
  }

  const topbarTransport = document.getElementById('topbarTransport');
  if (topbarTransport) {
    topbarTransport.classList.toggle('is-paused', !running && !isReplay);
    topbarTransport.classList.toggle('is-replay', isReplay);
  }
  const topToggle = document.getElementById('btnTopSimToggle');
  if (topToggle) {
    topToggle.textContent = running ? '暂停' : '继续';
    topToggle.setAttribute('aria-label', isReplay ? '退出回放定格并继续仿真 (Space)' : (running ? '暂停仿真 (Space)' : '继续仿真 (Space)'));
  }
  setText('topSimClock', `${simTime.toFixed(3)} s`);
  const topReplayBadge = document.getElementById('topReplayBadge');
  if (topReplayBadge) topReplayBadge.hidden = !isReplay;
  const topLiveBtn = document.getElementById('btnTopReplayLive');
  if (topLiveBtn) topLiveBtn.hidden = !isReplay;
  const liveBtn = document.getElementById('btnReplayLive');
  if (liveBtn) liveBtn.hidden = !isReplay;
  const oscLiveBtn = document.getElementById('btnOscReplayLive');
  if (oscLiveBtn) oscLiveBtn.hidden = !isReplay;

  const stepBackDisabled = sampleCount === 0;
  const btnStepBack = document.getElementById('btnStepBack');
  if (btnStepBack) btnStepBack.disabled = stepBackDisabled;
  const btnTopStepBack = document.getElementById('btnTopStepBack');
  if (btnTopStepBack) btnTopStepBack.disabled = stepBackDisabled;

  const scrubber = document.getElementById('replayScrubber');
  if (scrubber) {
    scrubber.max = String(Math.max(0, sampleCount - 1));
    scrubber.disabled = sampleCount < 2;
    const val = sampleCount > 0
      ? clamp(isReplay ? replayIndex : sampleCount - 1, 0, sampleCount - 1)
      : 0;
    scrubber.value = String(val);
    if (sampleCount < 2) {
      scrubber.style.setProperty('--fill', '0%');
    } else {
      refreshSliderFill(scrubber);
    }
    scrubber.setAttribute('aria-valuetext', `${isReplay ? '回放定格' : '实时'} t = ${simTime.toFixed(3)} s`);
  }
  setText('replayTimeReadout', `${isReplay ? '定格 ' : ''}t = ${simTime.toFixed(3)} s`);

  const telemetryReadout = document.querySelector('.sim-readout-telemetry');
  if (telemetryReadout) {
    telemetryReadout.classList.toggle('is-paused', !running);
    telemetryReadout.classList.toggle('is-sliding', !isReplay && sliding);
  }
  setText('telemetrySimState', sim || SIM ? (running ? '运行' : '暂停') : '静态');
  setText('telemetrySimTime', `${simTime.toFixed(3)} s`);
  const timeScale = SIM && Number.isFinite(SIM.timeScale) ? SIM.timeScale : (sim && Number.isFinite(sim.timeScale) ? sim.timeScale : 1);
  const stepLabel = isReplay
    ? `回放定格 · 帧 ${replayIndex + 1}/${sampleCount}`
    : `${sim ? sim.stepHz : Math.round(1 / SIM_DT)} Hz · ${substeps} 子步/帧 · ${timeScale.toFixed(2)}×`;
  setText('telemetrySimSteps', sim || SIM ? stepLabel : '—');
  updatePlaybackButtons();
  renderSimStatus(model);
  syncExcitationLoopUI(model);
}

function refreshGarageCard(model) {
  if (!model || !model.staticFeatures) return;
  const f = model.staticFeatures;
  const weightPct = clamp(f.frontWeightPct, 0, 100);
  const rollPct = clamp(f.frontRollStiffnessPct, 0, 100);
  const wBar = document.getElementById('rulerWeightBar');
  if (wBar) wBar.style.width = weightPct.toFixed(1) + '%';
  setText('rulerWeightVal', weightPct.toFixed(1) + '%');
  const rBar = document.getElementById('rulerRollBar');
  if (rBar) rBar.style.width = rollPct.toFixed(1) + '%';
  setText('rulerRollVal', rollPct.toFixed(1) + '%');

  const aeroPct = Number.isFinite(f.aeroBalancePct) ? clamp(f.aeroBalancePct, 0, 100) : 44.0;
  const aBar = document.getElementById('rulerAeroBar');
  if (aBar) aBar.style.width = aeroPct.toFixed(1) + '%';
  setText('rulerAeroVal', aeroPct.toFixed(1) + '%');

  const tag = document.getElementById('garageBalanceTag');
  if (tag) {
    const delta = rollPct - weightPct;
    const aeroDelta = aeroPct - weightPct;
    tag.classList.toggle('is-oversteer', delta < -1.5);
    const mechLabel = delta > 2.5 ? '机械推头' : delta < -1.5 ? '机械甩尾' : '机械中性';
    const aeroLabel = aeroDelta > 1.5 ? '气动前偏' : aeroDelta < -1.5 ? '气动后稳' : '气动中性';
    tag.textContent = `${mechLabel} ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}% · ${aeroLabel} ${aeroDelta >= 0 ? '+' : ''}${aeroDelta.toFixed(1)}%`;
    tag.title = `机械平衡 = 前侧倾刚度比例 (${rollPct.toFixed(1)}%) − 前轴静配重 (${weightPct.toFixed(1)}%) = ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%；气动平衡 = 压心前比例 (${aeroPct.toFixed(1)}%) − 前轴静配重 (${weightPct.toFixed(1)}%) = ${aeroDelta >= 0 ? '+' : ''}${aeroDelta.toFixed(1)}%`;
  }

  if (f.frequencies) {
    setText('garageFreq', `${f.frequencies.heave.toFixed(1)} / ${f.frequencies.roll.toFixed(1)} / ${f.frequencies.pitch.toFixed(1)}`);
  }
  if (Number.isFinite(f.heaveDampingRatio)) {
    setText('garageDamp', `${f.heaveDampingRatio.toFixed(2)} ζ`);
  }
  if (Number.isFinite(f.downforceAt300N)) {
    setText('garageAero300', `${(f.downforceAt300N / 1000).toFixed(2)} kN`);
  }

  const kinDetails = document.getElementById('kinematicsDetails');
  if (kinDetails && kinDetails.open && typeof drawKinematicsCanvas === 'function' && typeof suspKinematicsSweep === 'function') {
    const geomRev = model.geometryRevision || 0;
    if (UI.lastKinematicsRevision !== geomRev && model.suspension && model.suspension.corners) {
      UI.lastKinematicsRevision = geomRev;
      drawKinematicsCanvas(suspKinematicsSweep(model.suspension.corners, 30, 12));
    }
  }
}

function setHealthDrawerOpen(open, userTriggered = false) {
  const drawer = document.getElementById('healthDrawer');
  const btn = document.getElementById('btnHealthToggle');
  if (!drawer) return;
  if (userTriggered) UI.healthManualOverride = open;
  if (!open && drawer.contains(document.activeElement) && btn) btn.focus({ preventScroll: true });
  drawer.classList.toggle('is-collapsed', !open);
  setPanelInert(drawer, !open);
  drawer.setAttribute('aria-hidden', String(!open));
  if (btn) {
    btn.setAttribute('aria-expanded', String(Boolean(open)));
    btn.textContent = open ? '收起' : '详情';
  }
}

function resetHealthHysteresis() {
  UI.healthLastWarnAt = 0;
  UI.prevHasWarn = false;
}

function parkingSlipStatus(model) {
  const sim = model && model.sim ? model.sim : null;
  if (!sim || !sim.sliding || sim.branch === 'tire') {
    return { active: false, slopeShortfall: false };
  }
  const slopeShortfall = Number.isFinite(model.frictionDemand) && Number.isFinite(model.frictionCapacity) &&
    model.frictionDemand > model.frictionCapacity + 1e-6;
  const demandExceeded = Number.isFinite(sim.demand) && Number.isFinite(sim.capacity) &&
    sim.demand > sim.capacity + 1e-3;
  const movingSlip = Number.isFinite(sim.slipSpeed) && sim.slipSpeed > 0.01;
  return { active: slopeShortfall || demandExceeded || movingSlip, slopeShortfall };
}

function refreshHealthBar(model) {
  const bar = document.getElementById('healthBar');
  const dot = document.getElementById('healthDot');
  if (!bar || !model) return;
  const sim = model.sim || null;
  const solverState = solverStateOf(model);
  const residuals = Array.isArray(model.rockerResidualMm) ? model.rockerResidualMm : [];
  const maxRes = residuals.length ? Math.max.apply(null, residuals) : 0;
  const tests = UI.selfTests || [];
  const passed = tests.filter((t) => t.ok).length;
  const dropped = sim && Number.isFinite(sim.droppedTime) ? sim.droppedTime : 0;
  const hasError = solverState === 'failed' || (sim && (!sim.finite || sim.recovered));
  const isSlopeSlip = parkingSlipStatus(model).active;
  const trimOverLimit = Boolean(model.trim && model.trim.feasible === false);
  const hasWarn = hasError || solverState === 'degraded' || model.liftedCount > 0 || model.bottomed || isSlopeSlip || trimOverLimit || (tests.length > 0 && passed < tests.length);

  bar.classList.toggle('is-error', hasError);
  bar.classList.toggle('is-warn', !hasError && hasWarn);
  if (dot) {
    dot.className = 'health-dot ' + (hasError ? 'is-error' : hasWarn ? 'is-warn' : 'is-ok');
  }
  const solverLabel = solverState === 'failed' ? '求解失败' : solverState === 'degraded' ? '求解降级' : '求解正常';
  const extras = [];
  if (trimOverLimit) extras.push('配平超包线');
  if (model.bottomed) extras.push('触底限位');
  if (model.liftedCount > 0) extras.push(`${model.liftedCount}轮卸载`);
  if (dropped > 0.25) extras.push(`丢帧 ${dropped.toFixed(1)}s`);
  const summaryText = `${sim ? sim.stepHz : 500} Hz · 残差 ${Number.isFinite(maxRes) ? maxRes.toFixed(3) : '0.000'} mm · ${solverLabel} · 自检 ${passed}/${tests.length}${extras.length ? ' · ' + extras.join(' · ') : ''}`;
  setText('healthSummary', summaryText);

  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const wasWarn = Boolean(UI.prevHasWarn);
  UI.prevHasWarn = hasWarn;
  if (hasWarn) {
    UI.healthLastWarnAt = now;
    if (!wasWarn) {
      if (UI.healthManualOverride === false) UI.healthManualOverride = null;
      setHealthDrawerOpen(true, false);
    }
  } else if (UI.healthManualOverride !== true) {
    // Hold the drawer open briefly after a transient kerb/lift alert so it
    // does not flap open and shut repeatedly during live maneuvers.
    if (!UI.healthLastWarnAt || (now - UI.healthLastWarnAt) >= 2400) {
      UI.healthLastWarnAt = 0;
      setHealthDrawerOpen(false, false);
    }
  }
}

function refreshFrictionCard(model) {
  if (!model) return;
  setText('dynSpeedKph', (Number.isFinite(model.speedKph) ? model.speedKph : 0).toFixed(1));
  if (model.accelG) {
    setText('dynAccelLong', formatSigned(model.accelG.long, 2));
    setText('dynAccelLat', formatSigned(model.accelG.lat, 2));
  }
  if (model.balance) {
    const b = model.balance;
    // Left = understeer (+understeerDeg), Right = oversteer (-understeerDeg).
    const posPct = clamp(50 - (b.understeerDeg || 0) * 6.5, 6, 94);
    const marker = document.getElementById('balanceMarker');
    if (marker) {
      marker.style.left = posPct.toFixed(1) + '%';
      marker.classList.toggle('is-understeer', b.turningActive && b.understeerDeg > 0.6);
      marker.classList.toggle('is-oversteer', b.turningActive && b.understeerDeg < -0.6);
    }
    setText('balanceTag', b.turningActive ? `${b.understeerDeg > 0.6 ? '推头' : b.understeerDeg < -0.6 ? '甩尾' : '中性'} ${formatSigned(b.understeerDeg, 1)}°` : '直行');
  }
  if (typeof drawFrictionCirclesCanvas === 'function') {
    drawFrictionCirclesCanvas(model);
  }
}

function refreshElasticCard(model) {
  const card = document.getElementById('elasticCard');
  if (!card || !model) return;
  const isReplay = Boolean(model.replay && model.replay.active);
  const sim = model.sim || null;
  const running = !isReplay && (sim ? sim.running : (SIM ? SIM.running : true));
  const t = sim && Number.isFinite(sim.time) ? sim.time : 0;
  const units = state.units === 'kg' ? 'kg' : 'N';
  const fUnit = unitDisplay();
  const formatSignedForce = (newtons) => {
    if (!Number.isFinite(newtons)) return '—';
    return units === 'kg' ? formatSigned(newtons / GRAVITY, 1) : formatSigned(newtons, 0);
  };
  const formatPositiveForce = (newtons) => {
    if (!Number.isFinite(newtons)) return '—';
    if (units === 'kg') {
      const kg = newtons / GRAVITY;
      return formatFixed(Math.abs(kg) < 0.05 ? 0 : kg, 1);
    }
    return String(Math.abs(newtons) < 0.5 ? 0 : Math.round(newtons));
  };
  card.classList.toggle('is-replay', isReplay);

  const steerDeg = sim && Number.isFinite(sim.steerApplied)
    ? sim.steerApplied
    : (Number.isFinite(state.steer) ? state.steer : 0);
  setText('elasticSteer', `${formatSigned(steerDeg, 1)}°`);
  setText('elasticClockTag', isReplay ? `定格 ${t.toFixed(3)}s` : (running ? '实时' : `暂停 ${t.toFixed(3)}s`));

  const twistArr = Array.isArray(model.torsionTwistDeg) ? model.torsionTwistDeg : [0, 0, 0, 0];
  const torqueArr = Array.isArray(model.torsionTorqueNm) ? model.torsionTorqueNm : [0, 0, 0, 0];
  const dampArr = Array.isArray(model.dampingForce) ? model.dampingForce : [0, 0, 0, 0];
  const strokeArr = Array.isArray(model.springCompressionMm) ? model.springCompressionMm : [0, 0, 0, 0];
  const bumpArr = Array.isArray(model.bumpStopForce) ? model.bumpStopForce : [0, 0, 0, 0];

  for (let i = 0; i < CORNERS.length; i += 1) {
    const key = CORNERS[i].key;
    const twistDeg = Number.isFinite(twistArr[i]) ? twistArr[i] : 0;
    const torqueNm = Number.isFinite(torqueArr[i]) ? torqueArr[i] : 0;
    const dampN = Number.isFinite(dampArr[i]) ? dampArr[i] : 0;
    const strokeMm = Number.isFinite(strokeArr[i]) ? strokeArr[i] : 0;
    const bumpN = Number.isFinite(bumpArr[i]) ? bumpArr[i] : 0;
    const cleanTorque = Math.abs(torqueNm) < 0.5 ? 0 : Math.round(torqueNm);

    setText('elTb' + key, `${cleanTorque}N·m · ${formatSigned(twistDeg, 1)}°`);
    setText('elDamp' + key, `${formatSignedForce(dampN)}${fUnit} · ${formatSigned(strokeMm, 1)}mm`);
    const bumpEl = document.getElementById('elBump' + key);
    if (bumpEl) {
      bumpEl.textContent = `${formatPositiveForce(bumpN)} ${fUnit}`;
      bumpEl.classList.toggle('is-active-bump', bumpN > 1);
    }
  }

  const arbForceArr = Array.isArray(model.arbForce) ? model.arbForce : [0, 0, 0, 0];
  const arbPairs = [
    { axle: 'front', rightIdx: 1, leftIdx: 0, ratio: 0.03945 / 0.105, arm: 0.105, linkRatio: 0.4747, valId: 'elArbFront', boxId: 'elArbFrontBox' },
    { axle: 'rear', rightIdx: 3, leftIdx: 2, ratio: 0.04025 / 0.135, arm: 0.135, linkRatio: 0.3695, valId: 'elArbRear', boxId: 'elArbRearBox' }
  ];
  for (const row of arbPairs) {
    // Always read exact physics-model values (never alpha-interpolated CAR.arbs).
    const signedTwist = ((Number(twistArr[row.leftIdx]) || 0) - (Number(twistArr[row.rightIdx]) || 0)) * row.ratio;
    const transferN = (model.arbForceTransferN && Number.isFinite(model.arbForceTransferN[row.axle]))
      ? model.arbForceTransferN[row.axle]
      : (Number.isFinite(arbForceArr[row.rightIdx]) ? arbForceArr[row.rightIdx] : 0);
    const torqueNm = (model.arbTorqueNm && Number.isFinite(model.arbTorqueNm[row.axle]))
      ? model.arbTorqueNm[row.axle]
      : (Math.abs(transferN) < 1e-6 ? 0 : (transferN * row.arm / row.linkRatio));
    setText(
      row.valId,
      `${formatSigned(signedTwist, 1)}° · ${formatSigned(torqueNm, 0)} N·m · ${formatSignedForce(transferN)} ${fUnit}`
    );
    const box = document.getElementById(row.boxId);
    if (box) {
      // Strictly neutral when ARB stiffness is 0% (|T_arb| < 1e-3 N·m or |F_arb| < 1e-3 N).
      const arbActive = Math.abs(torqueNm) >= 1e-3 && Math.abs(transferN) >= 1e-3 &&
        (Math.abs(torqueNm) >= 1 || Math.abs(transferN) >= 15);
      const polarity = Math.abs(torqueNm) >= 1e-3 ? torqueNm : transferN;
      box.classList.toggle('is-arb-pos', arbActive && polarity > 0);
      box.classList.toggle('is-arb-neg', arbActive && polarity < 0);
    }
  }
}

function refreshTelemetry(model) {
  UI.lastModel = model;
  if (!model) return;
  ensureStaticSelfTests({ defer: Boolean(UI.deferStaticSelfTests) });
  refreshGarageCard(model);
  refreshElasticCard(model);
  refreshFrictionCard(model);
  const sim = model.sim || null;
  const loads = model.loads.slice();
  const sumLoads = loads.reduce((acc, value) => acc + value, 0);

  setText('topBeta', model.frame.betaDeg.toFixed(1) + '°');
  setText('topNormal', `${loadDisplay(sumLoads)} ${unitDisplay()}`);
  setText('topFrontShare', (model.frontShare * 100).toFixed(1) + '%');

  if (model.rideHeightDynamicMm) {
    setText('dynRhF', model.rideHeightDynamicMm.front.toFixed(1));
    setText('dynRhR', model.rideHeightDynamicMm.rear.toFixed(1));
  }
  const bumpBadge = document.getElementById('bumpBadge');
  if (bumpBadge) bumpBadge.hidden = !(model.bumpStopActive || model.bottomed);

  if (model.aero) {
    setText('dynAeroDown', formatInt(model.aero.downforceN));
    setText('dynAeroDrag', formatInt(model.aero.dragN));
  }
  const trimLine = document.getElementById('trimStatusLine');
  if (trimLine) {
    const tr = model.trim;
    if (tr && tr.regime !== 'static' && tr.speedKph > 0.1) {
      trimLine.hidden = false;
      trimLine.classList.toggle('is-limit', tr.feasible === false);
      if (tr.feasible) {
        const cornerPart = tr.regime === 'corner'
          ? ` · ${formatSigned(tr.achievedLatG, 2)}G · δ ${formatSigned(tr.u0.steerDeg, 2)}°`
          : '';
        trimLine.textContent = `配平 ${Math.round(tr.speedKph)} km/h${cornerPart} · 油门 ${(tr.u0.throttle * 100).toFixed(0)}% · D ${(tr.aero.downforceN / 1000).toFixed(2)} kN`;
      } else {
        trimLine.textContent = `超包线：${tr.limitLabel}`;
      }
    } else {
      trimLine.hidden = true;
    }
  }

  const maxLoad = Math.max(...loads, 1);
  const avgLoad = sumLoads / 4;
  CORNERS.forEach((corner, index) => {
    const load = loads[index];
    const levelLoad = model.levelLoads[index];
    const delta = load - levelLoad;
    const card = document.getElementById('corner' + corner.key);
    const value = document.getElementById('load' + corner.key);
    const sub = document.getElementById('massEq' + corner.key);
    const deltaEl = document.getElementById('delta' + corner.key);
    const bar = document.getElementById('bar' + corner.key);
    const gapEl = document.getElementById('gap' + corner.key);
    const unitLabel = card ? card.querySelector('[data-unit-label]') : null;

    if (value) value.textContent = loadDisplay(load);
    if (unitLabel) unitLabel.textContent = unitDisplay();
    if (gapEl && Array.isArray(model.remainingGapMm)) {
      const rem = model.remainingGapMm[index];
      const bumpF = model.bumpStopForce ? model.bumpStopForce[index] : 0;
      gapEl.textContent = rem <= 0 || bumpF > 1 ? `触底 ${Math.abs(rem).toFixed(1)}mm` : `余 ${Math.round(rem)} mm`;
    }
    if (sub) {
      sub.textContent = state.units === 'kg'
        ? `≈ ${formatInt(load)} N`
        : `≈ ${formatFixed(massEquivalentKg(load), 1)} kg 等效`;
    }
    if (deltaEl) {
      if (Math.abs(delta) < 0.05) {
        deltaEl.textContent = '±0';
        deltaEl.className = 'corner-delta';
      } else {
        const shownDelta = state.units === 'kg' ? delta / GRAVITY : delta;
        deltaEl.textContent = `Δ ${formatSigned(shownDelta, state.units === 'kg' ? 1 : 0)} ${unitDisplay()}`;
        deltaEl.className = 'corner-delta ' + (delta >= 0 ? 'is-up' : 'is-down');
      }
    }
    if (bar) {
      const scale = clamp(load / maxLoad, load > 0 ? 0.02 : 0, 1);
      bar.style.transform = `scaleX(${scale.toFixed(3)})`;
    }
    if (card) {
      card.classList.toggle('is-max', load === maxLoad && load > 0);
      card.classList.toggle('is-low', load < avgLoad * 0.78);
      const isBottomed = Array.isArray(model.remainingGapMm) && model.remainingGapMm[index] <= 0;
      card.classList.toggle('is-bottomed', isBottomed);
    }
  });

  setText('frontShare', (model.frontShare * 100).toFixed(1) + '%');
  setText('rearShare', (model.rearShare * 100).toFixed(1) + '%');
  setText('leftShare', (model.leftShare * 100).toFixed(1) + '%');
  setText('rightShare', (model.rightShare * 100).toFixed(1) + '%');
  const frontBar = document.getElementById('frontShareBar');
  if (frontBar) frontBar.style.transform = `scaleX(${clamp(model.frontShare, 0, 1).toFixed(3)})`;
  const leftBar = document.getElementById('leftShareBar');
  if (leftBar) leftBar.style.transform = `scaleX(${clamp(model.leftShare, 0, 1).toFixed(3)})`;

  setText('totalNormal', `${loadDisplay(sumLoads)} ${unitDisplay()}`);
  setText('totalWeight', `${loadDisplay(model.totalWeight)} ${unitDisplay()}`);
  setText('frictionDemand', model.frictionDemand.toFixed(3));

  setText('dynHeave', formatSigned(model.heave * 1000, 1));
  setText('dynPitch', formatSigned(model.poseDeg.pitch, 2));
  setText('dynRoll', formatSigned(model.poseDeg.roll, 2));
  setText('dynYaw', formatSigned(model.poseDeg.yaw, 2));

  setText('planeTilt', model.frame.betaDeg.toFixed(2) + '°');
  setText('cgLong', `${formatSigned(model.xCG * 1000, 0)} mm`);
  setText('cgProjection', `Δx ${formatSigned((model.px - model.xCG) * 1000, 1)} / Δz ${formatSigned((model.pz - model.zCG) * 1000, 1)} mm`);
  setText('bodyAttitude', `${formatSigned(model.heave * 1000, 2)} mm / ${formatSigned(model.poseDeg.pitch, 2)}° / ${formatSigned(model.poseDeg.roll, 2)}°`);
  const bodyPos = model.bodyPos || { x: 0, y: 0, z: 0 };
  setText('bodyPosition', `${formatSigned(bodyPos.x * 1000, 1)} / ${formatSigned(bodyPos.y * 1000, 1)} / ${formatSigned(bodyPos.z * 1000, 1)} mm`);
  if (model.bodyRatesDeg) {
    setText('bodyRates', `φ̇ ${formatSigned(model.bodyRatesDeg.roll, 2)} · ψ̇ ${formatSigned(model.bodyRatesDeg.yaw, 2)} · θ̇ ${formatSigned(model.bodyRatesDeg.pitch, 2)} °/s`);
  } else {
    setText('bodyRates', '—');
  }
  setText('cornerTravel', model.travelMm.map((value) => formatSigned(value, 2)).join(' / ') + ' mm');
  if (model.springCompressionMm && model.dampingForce && model.arbForce) {
    const maxDamping = Math.max(...model.dampingForce.map((value) => Math.abs(value)));
    const maxArb = Math.max(...model.arbForce.map((value) => Math.abs(value)));
    const twistArr = Array.isArray(model.torsionTwistDeg) ? model.torsionTwistDeg : null;
    const twistText = twistArr ? `扭杆 ${twistArr.map((value) => formatSigned(value, 1)).join('/')}° · ` : '';
    setText(
      'cornerForces',
      `${twistText}减震 ${model.springCompressionMm.map((value) => value.toFixed(1)).join(' / ')} mm · 阻尼 ${formatInt(maxDamping)} N · ARB ${formatInt(maxArb)} N`
    );
  } else {
    setText('cornerForces', '—');
  }
  if (model.motionRatioInstant && model.motionRatioInstant.length === 4) {
    const instant = model.motionRatioInstant;
    setText('dynRatio', `${((instant[0] + instant[1]) / 2).toFixed(2)} / ${((instant[2] + instant[3]) / 2).toFixed(2)}`);
  } else if (model.motionRatio) {
    setText('dynRatio', `${model.motionRatio.front.toFixed(2)} / ${model.motionRatio.rear.toFixed(2)}`);
  }
  if (model.frequencies) {
    setText('dynFreq', `${model.frequencies.heave.toFixed(2)} / ${model.frequencies.roll.toFixed(2)} / ${model.frequencies.pitch.toFixed(2)} Hz`);
  }
  if (model.inertia) {
    setText('dynInertia', `${model.inertia.Ixx.toFixed(0)} / ${model.inertia.Iyy.toFixed(0)} / ${model.inertia.Izz.toFixed(0)} kg·m²`);
  }
  const diag = getCarDiagnostics();
  setText('linkStatus', `${diag.linkCount} 根 · ${diag.jointCount} 点 · 悬架杆长偏差 ${diag.maxSuspLinkStretchMm.toFixed(3)} mm`);
  setText(
    'steerStatus',
    `齿条 ${formatSigned(diag.rackTravelMm, 1)} mm · 横拉杆 ${diag.tieRodStretchMm.toFixed(3)} mm · 推杆 ${diag.pushRodStretchMm.toFixed(3)} mm`
  );
  setText(
    'arbStatus',
    `${formatInt(model.arbRate.front / 1000)} / ${formatInt(model.arbRate.rear / 1000)} N/mm · 扭转 ${diag.arbTwistDeg.toFixed(2)}° · 叶片 ${diag.arbBladeFrontDeg.toFixed(0)}° / ${diag.arbBladeRearDeg.toFixed(0)}°`
  );
  const tests = UI.selfTests;
  const dynamicTests = UI.dynamicTests || [];
  if (tests.length) {
    const passed = tests.filter((test) => test.ok).length;
    const dynamicPassed = dynamicTests.filter((test) => test.ok).length;
    const dynamicText = dynamicTests.length
      ? ` · 动态 ${dynamicPassed} / ${dynamicTests.length}`
      : (UI.selfTestCache && UI.selfTestCache.dynamicRunning ? ' · 动态运行中' : ' · 动态待运行');
    setText(
      'selfTestStatus',
      `静力 ${passed} / ${tests.length}${dynamicText} · ${solverStateOf(model) === 'failed' ? '求解失败' : solverStateOf(model) === 'degraded' ? '求解降级' : '求解正常'}`
    );
  }

  ['FL', 'FR', 'RL', 'RR'].forEach((key, index) => {
    setText('level' + key, `${loadDisplay(model.levelLoads[index])} ${unitDisplay()}`);
  });

  const warning = document.getElementById('solverWarning');
  if (warning) {
    const title = warning.querySelector('b');
    const detail = warning.querySelector('span');
    const solverState = solverStateOf(model);
    const residuals = Array.isArray(model.rockerResidualMm) ? model.rockerResidualMm : [];
    const residualMax = residuals.length ? Math.max.apply(null, residuals) : NaN;
    const feasible = Array.isArray(model.rockerFeasible) ? model.rockerFeasible : [];
    const failedCorners = feasible.filter((value) => !value).length;
    const ratioStates = Array.isArray(model.motionRatioState) ? model.motionRatioState : [];
    const unavailable = ratioStates.filter((value) => value !== 'ok').length;
    warning.classList.toggle('is-error', solverState === 'failed');
    if (solverState !== 'ok') {
      warning.hidden = false;
      title.textContent = solverState === 'failed' ? `求解失败：${failedCorners} 个角点不可达` : `求解降级：${failedCorners} 个角点不可达`;
      detail.textContent = `最大残差 ${Number.isFinite(residualMax) ? residualMax.toFixed(3) : '—'} mm（判据 0.100 mm）· 运动比不可用 ${unavailable} 角；载荷按降级分支计算。`;
    } else if (model.liftedCount > 0) {
      warning.hidden = false;
      title.textContent = `${model.liftedCount} 个车轮卸载`;
      detail.textContent = '等效悬挂力已截断为 0；请减小倾角、质心高度或横向偏移，或提高轮心率。';
    } else if (sim && sim.boundary) {
      warning.hidden = false;
      title.textContent = '车辆到达试验台边界';
      detail.textContent = '平面自由度已停在台面边界，按“重置姿态”回到中心。';
    } else if (model.trim && model.trim.feasible === false) {
      warning.hidden = false;
      const invalidTrim = model.trim.reason === 'unsupported' || model.trim.reason === 'residual';
      title.textContent = model.trim.reason === 'unsupported' ? '当前工况不支持直道巡航配平'
        : (model.trim.reason === 'residual' ? '稳态配平残差未收敛' : '稳态配平超出当前包线');
      detail.textContent = invalidTrim
        ? `${model.trim.limitLabel}；当前结果不能作为稳态初值。`
        : `${model.trim.limitLabel}；已按安全极限 ${model.trim.achievedLatG.toFixed(2)} G 输出有效稳态初值。`;
    } else {
      const slipStatus = parkingSlipStatus(model);
      if (slipStatus.active) {
        warning.hidden = false;
        if (slipStatus.slopeShortfall) {
          title.textContent = '切向摩擦不足，车辆滑移';
          detail.textContent = `μ_req ${model.frictionDemand.toFixed(3)} > μ ${model.frictionCapacity.toFixed(2)}；台架静驻车使用库仑摩擦，按“重置姿态”可回到台面中心。`;
        } else {
          title.textContent = '车辆切向滑移';
          detail.textContent = '车体相对台面存在切向滑移，静摩擦恢复后自动驻停；按“重置姿态”可回到台面中心。';
        }
      } else {
        warning.hidden = true;
      }
    }
  }

  refreshSolverBadge(model);
  const solveResiduals = Array.isArray(model.rockerResidualMm) ? model.rockerResidualMm : [];
  const solveMax = solveResiduals.length ? Math.max.apply(null, solveResiduals) : NaN;
  const solveRatios = Array.isArray(model.motionRatioState) ? model.motionRatioState : [];
  const solveUnavailable = solveRatios.filter((value) => value !== 'ok').length;
  const solveState = solverStateOf(model);
  setText('cornerSolveStatus', Number.isFinite(solveMax) ? `max ${solveMax.toFixed(3)} / 0.100 mm · 不可用 ${solveUnavailable} 角 · ${solveState === 'failed' ? '求解失败' : solveState === 'degraded' ? '求解降级' : '求解正常'}` : '—');
  syncSimControls(model);
  refreshChecks(model);
  refreshHealthBar(model);
  refreshLabelContent(model);
  if (typeof oscDraw === 'function') oscDraw(false);
  if (typeof oscRenderSummaryDOM === 'function') oscRenderSummaryDOM();
  const activeKind = model.excitation && (model.excitation.active || model.excitation.loop) ? model.excitation.kind : '';
  $$('[data-excitation], [data-maneuver], [data-impulse-kind]').forEach((btn) => {
    const kind = btn.dataset.excitation || btn.dataset.maneuver || btn.dataset.impulseKind;
    btn.classList.toggle('is-running', Boolean(activeKind) && kind === activeKind);
  });
}

/* ------------------------------ screenshot ------------------------------ */

function syncCameraButtonActive(name) {
  $$('[data-camera]').forEach((button) => {
    const selected = button.dataset.camera === name;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function syncCameraModeButtons() {
  const button = document.getElementById('btnOrtho');
  if (!button) return;
  const ortho = CAMERA.projection === 'orthographic';
  button.classList.toggle('is-active', ortho);
  button.setAttribute('aria-pressed', String(ortho));
}

function setOrtho(enabled) {
  const ortho = Boolean(enabled);
  if ((CAMERA.projection === 'orthographic') === ortho) return;
  setCameraProjection(ortho ? 'orthographic' : 'perspective');
  showToast(ortho ? '正交投影：平行线保持平行，无透视收敛' : '透视投影：恢复近大远小');
}

function resetInspectButton() {
  UI.inspectIndex = -1;
  const button = document.getElementById('btnInspect');
  if (button) {
    button.classList.remove('is-active');
    button.setAttribute('aria-pressed', 'false');
    button.innerHTML = '<span class="tool-glyph">⌬</span>机构';
  }
}

function cycleInspectView() {
  UI.inspectIndex = UI.inspectIndex < 0 ? 0 : (UI.inspectIndex + 1) % INSPECT_VIEWS.length;
  const view = INSPECT_VIEWS[UI.inspectIndex];
  if (!state.xray) setXray(true);
  setPanel('panelControls', false);
  setPanel('panelTelemetry', false);
  setCameraPreset(view.preset);
  syncCameraButtonActive('');
  const button = document.getElementById('btnInspect');
  if (button) {
    button.classList.add('is-active');
    button.setAttribute('aria-pressed', 'true');
    button.innerHTML = `<span class="tool-glyph">⌬</span>机构 · ${view.label}`;
  }
  showToast(`${view.toast} · 按 R 返回总览`);
}

function requestScreenshot() {
  try {
    const ok = exportScreenshot();
    if (ok) showToast('截图已保存为 PNG');
  } catch (error) {
    console.error(error);
    showToast('截图失败：浏览器未允许导出画布');
  }
}

/* ------------------------------ bindings ------------------------------ */

function bindControls() {
  $$('[data-param]').forEach((input) => {
    const param = input.dataset.param;
    if (input.type === 'checkbox') {
      listenUI(input, 'change', () => {
        applyStateChange(param, input.checked, { rebuild: false });
        if (param === 'xray') {
          if (typeof applyXray === 'function') applyXray();
          const button = document.getElementById('btnXray');
          if (button) {
            button.classList.toggle('is-active', state.xray);
            button.setAttribute('aria-pressed', String(state.xray));
          }
        } else if (param === 'showParts') {
          const button = document.getElementById('btnPartLabels');
          if (button) {
            button.classList.toggle('is-active', Boolean(state.showParts));
            button.setAttribute('aria-pressed', String(Boolean(state.showParts)));
          }
        } else if (param === 'showTires') {
          const showTires = state.showTires !== false;
          if (typeof applyWheelVisibility === 'function') applyWheelVisibility();
          const button = document.getElementById('btnTires');
          if (button) {
            button.classList.toggle('is-active', showTires);
            button.setAttribute('aria-pressed', String(showTires));
          }
        } else if (param === 'excitationLoop') {
          syncExcitationLoopLive(state.excitationLoop);
          showToast(state.excitationLoop
            ? '已开启工况循环：七柱激励 / S 弯翻身 / 290 吃路肩无缝续接，变速与阶跃机动自动复位重播'
            : '已关闭工况循环：当前工况跑完后恢复单次触发');
        }
      });
      return;
    }
    listenUI(input, 'input', () => {
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      const rebuild = input.dataset.rebuild === '1';
      if (param === 'fuelMass') {
        applyRigPatch('setup', { fuelMass: value });
        syncParamOutput('mass');
      } else if (param === 'mass') {
        applyRigPatch('setup', { mass: value });
        syncParamOutput('fuelMass');
      } else if (param === 'speedKph') {
        const prevVenue = state.venue;
        const nextVenue = value > 0 ? 'provingGround' : state.venue;
        const nextRegime = value > 0 ? (state.regime === 'corner' ? 'corner' : 'cruise') : 'static';
        const condPatch = {
          speedKph: value,
          regime: nextRegime,
          venue: nextVenue
        };
        if (value <= 0) condPatch.speedHold = false;
        if (prevVenue !== 'provingGround' && nextVenue === 'provingGround') {
          condPatch.slope = 0;
          condPatch.bank = 0;
        }
        applyRigPatch('condition', condPatch);
        if (prevVenue !== 'provingGround' && nextVenue === 'provingGround') {
          syncParamOutput('slope');
          syncParamOutput('bank');
        }
        updateVenueAndRegimeChips();
      } else if (param === 'targetLatG') {
        const prevVenue = state.venue;
        const activeCorner = Math.abs(value) > 0.05;
        const nextSpeed = activeCorner && state.speedKph < 40 ? 180 : state.speedKph;
        const nextRegime = activeCorner ? 'corner' : (nextSpeed > 0 ? 'cruise' : 'static');
        const nextVenue = activeCorner ? 'provingGround' : state.venue;
        const condPatch = {
          targetLatG: value,
          speedKph: nextSpeed,
          regime: nextRegime,
          venue: nextVenue
        };
        if (prevVenue !== 'provingGround' && nextVenue === 'provingGround') {
          condPatch.slope = 0;
          condPatch.bank = 0;
        }
        applyRigPatch('condition', condPatch);
        if (prevVenue !== 'provingGround' && nextVenue === 'provingGround') {
          syncParamOutput('slope');
          syncParamOutput('bank');
        }
        syncParamOutput('speedKph');
        updateVenueAndRegimeChips();
      } else if (param === 'throttle' || param === 'brake') {
        applyRigPatch('input', { [param]: value });
        if (SIM && typeof simSetDriverInput === 'function') simSetDriverInput(SIM, { [param]: value });
        if (typeof getReplayState === 'function' && getReplayState().active && typeof exitReplay === 'function') {
          exitReplay({ resume: false, silent: true });
        }
      } else if (typeof applyRigPatch === 'function') {
        applyRigPatch(rigLayerForParam(param), { [param]: value });
      } else {
        state[param] = value;
        if (param === 'friction') state.surfaceGrip = value;
        if (param === 'steer') state.steerDeg = value;
        if (typeof syncRigFromFlat === 'function') syncRigFromFlat(state);
      }
      refreshSliderFill(input);
      const output = document.getElementById(param + 'Out');
      if (output) output.textContent = formatOutputValue(param, state[param]);
      input.setAttribute('aria-valuetext', formatOutputValue(param, state[param]));
      updateRoadChips();
      updateChassisPresetChips();
      persistLayerForParam(param);
      if (param === 'speedKph' || param === 'targetLatG') {
        if (!UI.conditionResetFrame) {
          UI.conditionResetFrame = window.requestAnimationFrame(() => {
            UI.conditionResetFrame = 0;
            if (!UI.disposed) simulationReset({ settle: 0, toast: '', preserveRunning: true });
          });
        }
      } else {
        UI.deferStaticSelfTests = true;
        try {
          refreshAll({ rebuild });
        } finally {
          UI.deferStaticSelfTests = false;
        }
      }
    });
    listenUI(input, 'change', () => {
      if (UI.staticTestTimer) {
        ensureStaticSelfTests({ force: false, defer: false });
        if (UI.lastModel) {
          refreshChecks(UI.lastModel);
          refreshHealthBar(UI.lastModel);
        }
      }
    });
    listenUI(input, 'dblclick', () => {
      if (typeof DEFAULTS === 'undefined' || !(param in DEFAULTS)) return;
      const defVal = DEFAULTS[param];
      if (typeof defVal !== 'number') return;
      input.value = String(defVal);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      showToast(`已恢复默认：${formatOutputValue(param, defVal)}`);
    });
    const outputEl = document.getElementById(param + 'Out');
    if (outputEl) {
      outputEl.title = '点击或按回车输入精确数值（双击滑块重置默认）';
      outputEl.tabIndex = 0;
      outputEl.setAttribute('role', 'button');
      const openInlineEditor = () => {
        if (outputEl.querySelector('input')) return;
        const editor = document.createElement('input');
        editor.type = 'number';
        editor.className = 'inline-num-edit';
        editor.step = input.step || 'any';
        editor.min = input.min;
        editor.max = input.max;
        const isPctUnit = param === 'throttle' || param === 'brake';
        editor.value = isPctUnit ? String(Math.round(Number(state[param]) * 100)) : String(state[param]);
        if (isPctUnit) {
          editor.min = '0';
          editor.max = '100';
          editor.step = '1';
        }
        outputEl.textContent = '';
        outputEl.appendChild(editor);
        editor.focus();
        editor.select();
        let committed = false;
        const finish = (apply) => {
          if (committed) return;
          committed = true;
          const trimmed = String(editor.value || '').trim();
          const raw = trimmed === '' ? NaN : Number(trimmed);
          if (apply && Number.isFinite(raw)) {
            const mapped = isPctUnit ? raw / 100 : raw;
            const lo = Number(input.min);
            const hi = Number(input.max);
            const nextVal = clamp(mapped, Number.isFinite(lo) ? lo : mapped, Number.isFinite(hi) ? hi : mapped);
            input.value = String(nextVal);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            outputEl.textContent = formatOutputValue(param, state[param]);
          }
        };
        editor.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            finish(true);
            outputEl.focus({ preventScroll: true });
          } else if (e.key === 'Escape') {
            e.preventDefault();
            finish(false);
            outputEl.focus({ preventScroll: true });
          }
        });
        editor.addEventListener('blur', () => finish(true));
      };
      listenUI(outputEl, 'click', openInlineEditor);
      listenUI(outputEl, 'keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          openInlineEditor();
        }
      });
    }
    if (param === 'steer') {
      const springBack = () => {
        if (state.steerHold) return;
        if (Math.abs(state.steer) < 1e-6) return;
        applyRigPatch('input', { steerDeg: 0 });
        syncParamOutput('steer');
        refreshAll({ rebuild: false });
      };
      listenUI(input, 'pointerup', springBack);
      listenUI(input, 'change', springBack);
    }
  });

  const panelTabs = $$('[data-panel-tab]');
  panelTabs.forEach((btn, idx) => {
    listenUI(btn, 'click', () => setActiveControlTab(btn.dataset.panelTab));
    listenUI(btn, 'keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const dir = event.key === 'ArrowRight' ? 1 : -1;
        const target = panelTabs[(idx + dir + panelTabs.length) % panelTabs.length];
        if (target) setActiveControlTab(target.dataset.panelTab, { focus: true });
      } else if (event.key === 'Home') {
        event.preventDefault();
        if (panelTabs[0]) setActiveControlTab(panelTabs[0].dataset.panelTab, { focus: true });
      } else if (event.key === 'End') {
        event.preventDefault();
        const last = panelTabs[panelTabs.length - 1];
        if (last) setActiveControlTab(last.dataset.panelTab, { focus: true });
      }
    });
  });

  const btnRestoreSetup = document.getElementById('btnRestoreUserSetup');
  if (btnRestoreSetup) listenUI(btnRestoreSetup, 'click', restoreUserSetupAfterPreset);

  const btnToggleZen = document.getElementById('btnToggleZen');
  if (btnToggleZen) listenUI(btnToggleZen, 'click', () => setZenMode(!UI.zenMode));

  const btnToggleOscDock = document.getElementById('btnToggleOscDock');
  if (btnToggleOscDock) {
    listenUI(btnToggleOscDock, 'click', () => {
      const dock = document.getElementById('oscDock');
      const currentlyShown = Boolean(dock && !dock.classList.contains('is-compact-hidden') && !dock.classList.contains('is-zen-hidden') && !dock.classList.contains('is-collapsed'));
      if (currentlyShown) {
        setOscDockCollapsed(true, { user: !(isCompact() || isShortViewport()) });
      } else {
        setOscDockCollapsed(false, { user: true });
      }
    });
  }

  const btnOscDockToggle = document.getElementById('btnOscDockToggle');
  if (btnOscDockToggle) {
    listenUI(btnOscDockToggle, 'click', () => {
      const dock = document.getElementById('oscDock');
      const currentlyCollapsed = Boolean(dock ? dock.classList.contains('is-collapsed') : UI.oscDockCollapsed);
      setOscDockCollapsed(!currentlyCollapsed, { user: true });
    });
  }

  $$('[data-chassis-preset]').forEach((button) => {
    listenUI(button, 'click', () => applyChassisPresetUI(button.dataset.chassisPreset));
  });

  $$('[data-playback-rate]').forEach((button) => {
    listenUI(button, 'click', () => applyPlaybackRate(button.dataset.playbackRate));
  });

  $$('[data-excitation]').forEach((button) => {
    listenUI(button, 'click', () => simulationExcitation(button.dataset.excitation, { _fromUI: true }));
  });

  $$('[data-maneuver]').forEach((button) => {
    listenUI(button, 'click', () => simulationManeuver(button.dataset.maneuver, { _fromUI: true }));
  });

  const btnStopLoop = document.getElementById('btnStopLoop');
  if (btnStopLoop) listenUI(btnStopLoop, 'click', () => stopActiveExcitationUI());

  $$('[data-compound]').forEach((button) => {
    listenUI(button, 'click', () => applyCompoundUI(button.dataset.compound));
  });

  $$('[data-venue]').forEach((button) => {
    listenUI(button, 'click', () => applyVenueUI(button.dataset.venue));
  });

  $$('[data-regime]').forEach((button) => {
    listenUI(button, 'click', () => applyRegimeUI(button.dataset.regime));
  });

  $$('[data-camera-mode]').forEach((button) => {
    listenUI(button, 'click', () => {
      const mode = button.dataset.cameraMode;
      if (mode === 'preset') {
        setCameraPreset(CAMERA.preset || 'threeQuarter');
      } else if (typeof setCameraMode === 'function') {
        setCameraMode(mode);
      }
      updateCameraModeChips();
      persistRigLayers(['view']);
    });
  });

  const btnHealthToggle = document.getElementById('btnHealthToggle');
  if (btnHealthToggle) {
    listenUI(btnHealthToggle, 'click', () => {
      const drawer = document.getElementById('healthDrawer');
      const currentlyOpen = drawer && !drawer.classList.contains('is-collapsed');
      setHealthDrawerOpen(!currentlyOpen, true);
    });
  }

  const kinDetails = document.getElementById('kinematicsDetails');
  if (kinDetails) {
    listenUI(kinDetails, 'toggle', () => {
      if (kinDetails.open && UI.lastModel && UI.lastModel.suspension && typeof drawKinematicsCanvas === 'function') {
        UI.lastKinematicsRevision = UI.lastModel.geometryRevision || 0;
        drawKinematicsCanvas(suspKinematicsSweep(UI.lastModel.suspension.corners, 30, 12));
      }
    });
  }

  if (typeof bindOscilloscopeUI === 'function') bindOscilloscopeUI();

  $$('[data-road-preset]').forEach((button) => {
    listenUI(button, 'click', () => applyRoadPreset(button.dataset.roadPreset));
  });

  $$('.unit-toggle button').forEach((button) => {
    listenUI(button, 'click', () => applyUnit(button.dataset.units));
  });

  const btnScreenshot = document.getElementById('btnScreenshot');
  if (btnScreenshot) listenUI(btnScreenshot, 'click', requestScreenshot);
  const btnScreenshotBottom = document.getElementById('btnScreenshotBottom');
  if (btnScreenshotBottom) listenUI(btnScreenshotBottom, 'click', requestScreenshot);

  const btnReset = document.getElementById('btnResetAll');
  if (btnReset) listenUI(btnReset, 'click', resetAll);
  const btnCopy = document.getElementById('btnCopyConfig');
  if (btnCopy) listenUI(btnCopy, 'click', copyConfig);
  const btnLevel = document.getElementById('btnLevelSnapshot');
  if (btnLevel) listenUI(btnLevel, 'click', () => applyRoadPreset('level'));

  const btnXray = document.getElementById('btnXray');
  if (btnXray) listenUI(btnXray, 'click', () => setXray(!state.xray));
  const btnPartLabels = document.getElementById('btnPartLabels');
  if (btnPartLabels) listenUI(btnPartLabels, 'click', () => setShowParts(!state.showParts));
  const btnTires = document.getElementById('btnTires');
  if (btnTires) listenUI(btnTires, 'click', () => setShowTires(!state.showTires));
  const btnAuto = document.getElementById('btnAutoRotate');
  if (btnAuto) listenUI(btnAuto, 'click', () => setAutoRotate(!autoRotate));
  const btnInspect = document.getElementById('btnInspect');
  if (btnInspect) listenUI(btnInspect, 'click', cycleInspectView);

  const btnSimToggle = document.getElementById('btnSimToggle');
  if (btnSimToggle) listenUI(btnSimToggle, 'click', simulationToggle);
  const btnTopSimToggle = document.getElementById('btnTopSimToggle');
  if (btnTopSimToggle) listenUI(btnTopSimToggle, 'click', simulationToggle);
  const stepBackHandler = () => {
    if (typeof stepSimulation === 'function') stepSimulation(-0.01);
  };
  const stepForwardHandler = () => {
    if (typeof stepSimulation === 'function') stepSimulation(0.01);
  };
  const exitReplayLiveHandler = () => {
    if (typeof exitReplay === 'function') exitReplay({ resume: true });
  };
  for (const id of ['btnStepBack', 'btnTopStepBack']) {
    const el = document.getElementById(id);
    if (el) listenUI(el, 'click', stepBackHandler);
  }
  for (const id of ['btnStepForward', 'btnTopStepForward']) {
    const el = document.getElementById(id);
    if (el) listenUI(el, 'click', stepForwardHandler);
  }
  for (const id of ['btnReplayLive', 'btnTopReplayLive', 'btnOscReplayLive']) {
    const el = document.getElementById(id);
    if (el) listenUI(el, 'click', exitReplayLiveHandler);
  }
  const btnTopSpeedDown = document.getElementById('btnTopSpeedDown');
  if (btnTopSpeedDown) listenUI(btnTopSpeedDown, 'click', () => stepPlaybackRate(-1));
  const btnTopSpeedUp = document.getElementById('btnTopSpeedUp');
  if (btnTopSpeedUp) listenUI(btnTopSpeedUp, 'click', () => stepPlaybackRate(1));
  const btnTopSpeedCycle = document.getElementById('btnTopSpeedCycle');
  if (btnTopSpeedCycle) listenUI(btnTopSpeedCycle, 'click', () => cyclePlaybackRate());
  const replayScrubber = document.getElementById('replayScrubber');
  if (replayScrubber) {
    listenUI(replayScrubber, 'input', (event) => {
      if (typeof seekReplay === 'function') seekReplay(Number(event.target.value));
    });
  }
  const btnSimReset = document.getElementById('btnSimReset');
  if (btnSimReset) listenUI(btnSimReset, 'click', () => simulationReset({ settle: 0 }));
  const btnSimSettle = document.getElementById('btnSimSettle');
  if (btnSimSettle) listenUI(btnSimSettle, 'click', () => simulationReset({ settle: 2, toast: '已回到静力平衡姿态' }));
  const impulseButtons = [
    ['btnImpulseHeave', 'heave'],
    ['btnImpulseRoll', 'roll'],
    ['btnImpulsePitch', 'pitch']
  ];
  for (const [id, kind] of impulseButtons) {
    const button = document.getElementById(id);
    if (button) listenUI(button, 'click', () => simulationImpulse(kind, { fromUI: true }));
  }

  const btnResetView = document.getElementById('btnResetView');
  if (btnResetView) listenUI(btnResetView, 'click', () => {
    resetCamera();
    resetInspectButton();
    showToast('相机已重置');
  });

  const btnOrtho = document.getElementById('btnOrtho');
  if (btnOrtho) listenUI(btnOrtho, 'click', () => {
    setOrtho(CAMERA.projection !== 'orthographic');
  });

  $$('[data-camera]').forEach((button) => {
    listenUI(button, 'click', () => {
      resetInspectButton();
      setCameraPreset(button.dataset.camera);
    });
  });

  const btnToggleControls = document.getElementById('btnToggleControls');
  if (btnToggleControls) listenUI(btnToggleControls, 'click', () => togglePanel('panelControls'));
  const btnToggleTelemetry = document.getElementById('btnToggleTelemetry');
  if (btnToggleTelemetry) listenUI(btnToggleTelemetry, 'click', () => togglePanel('panelTelemetry'));
  $$('[data-close-panel]').forEach((button) => {
    listenUI(button, 'click', () => setPanel(button.dataset.closePanel, false));
  });
  const scrim = document.getElementById('mobileScrim');
  if (scrim) listenUI(scrim, 'click', () => {
    setPanel('panelControls', false);
    setPanel('panelTelemetry', false);
  });

  const btnHelp = document.getElementById('btnHelp');
  if (btnHelp) listenUI(btnHelp, 'click', openModelModal);
  $$('[data-close-modal]').forEach((element) => {
    listenUI(element, 'click', closeModelModal);
  });

  bindKeyboard();
  bindWindowChrome();
}

const SHORTCUT_BLOCK_SELECTOR = 'button, a[href], summary, label, input, select, textarea, [contenteditable=""], [contenteditable="true"], [role="button"], [role="slider"], [role="switch"], [role="checkbox"]';
function shortcutTargetBlocked(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return Boolean(target.closest(SHORTCUT_BLOCK_SELECTOR));
}

function bindKeyboard() {
  listenUI(window, 'keydown', (event) => {
    const tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : '';
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';
    const modal = document.getElementById('modelModal');
    const modalOpen = modal && !modal.hidden;

    if (event.key === 'Tab' && modalOpen) {
      trapModalFocus(event);
      return;
    }
    if (event.key === 'Escape') {
      if (modalOpen) {
        closeModelModal();
        event.preventDefault();
        return;
      }
      if (typeof getReplayState === 'function' && getReplayState().active && typeof exitReplay === 'function') {
        exitReplay({ restoreRunning: true });
        event.preventDefault();
        return;
      }
      if (isCompact()) {
        setPanel('panelControls', false);
        setPanel('panelTelemetry', false);
      }
      return;
    }
    if (isTyping || modalOpen) return;
    if (event.defaultPrevented || shortcutTargetBlocked(event.target)) return;
    // Leave browser and OS shortcuts (Ctrl+R, Cmd+O, Alt+...) alone.
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const key = event.key.toLowerCase();
    if (event.key === ' ' || event.code === 'Space') {
      simulationToggle();
      event.preventDefault();
    } else if (event.key === ',' || event.key === '[') {
      if (typeof stepSimulation === 'function') stepSimulation(-0.01);
      event.preventDefault();
    } else if (event.key === '.' || event.key === ']') {
      if (typeof stepSimulation === 'function') stepSimulation(0.01);
      event.preventDefault();
    } else if (event.key === '-' || event.key === '_') {
      stepPlaybackRate(-1);
      event.preventDefault();
    } else if (event.key === '=' || event.key === '+') {
      stepPlaybackRate(1);
      event.preventDefault();
    } else if (key === 'i') {
      simulationImpulse('heave');
      event.preventDefault();
    } else if (key === 'r') {
      resetCamera();
      resetInspectButton();
      showToast('视角已重置');
      event.preventDefault();
    } else if (key === 'o') {
      setOrtho(CAMERA.projection !== 'orthographic');
      event.preventDefault();
    } else if (key === 'm') {
      cycleInspectView();
      event.preventDefault();
    } else if (key === 'h') {
      if (typeof applyRigPatch === 'function') applyRigPatch('condition', { slope: 0, bank: 0 });
      else { state.slope = 0; state.bank = 0; }
      syncParamOutput('slope');
      syncParamOutput('bank');
      updateRoadChips();
      if (typeof persistRigLayers === 'function') persistRigLayers(['condition']);
      else persistState(['condition']);
      refreshAll({ rebuild: false });
      event.preventDefault();
    } else if (key === 'x') {
      setXray(!state.xray);
      event.preventDefault();
    } else if (key === 'l') {
      setShowParts(!state.showParts);
      event.preventDefault();
    } else if (key === 't') {
      setShowTires(!state.showTires);
      event.preventDefault();
    } else if (key === 'f') {
      if (typeof applyRigPatch === 'function') applyRigPatch('view', { showLoads: !state.showLoads });
      else state.showLoads = !state.showLoads;
      syncParamOutput('showLoads');
      if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
      else persistState(['view']);
      refreshAll({ rebuild: false });
      event.preventDefault();
    } else if (key === 'g') {
      if (typeof applyRigPatch === 'function') applyRigPatch('view', { showCG: !state.showCG });
      else state.showCG = !state.showCG;
      syncParamOutput('showCG');
      if (typeof persistRigLayers === 'function') persistRigLayers(['view']);
      else persistState(['view']);
      refreshAll({ rebuild: false });
      event.preventDefault();
    } else if (key === 'z') {
      setZenMode(!UI.zenMode);
      event.preventDefault();
    } else if (key === '?') {
      openModelModal();
      event.preventDefault();
    } else if (['1', '2', '3', '4', '5'].includes(key)) {
      const presets = ['threeQuarter', 'side', 'front', 'rear', 'top'];
      resetInspectButton();
      setCameraPreset(presets[Number(key) - 1]);
      event.preventDefault();
    }
  });
}

function bindWindowChrome() {
  const applyInitialPanels = () => {
    const wide = window.innerWidth > 1180;
    setPanel('panelControls', wide, { exclusive: false });
    setPanel('panelTelemetry', wide, { exclusive: false });
    if (isCompact()) {
      setPanel('panelControls', false);
      setPanel('panelTelemetry', false);
    }
    UI.oscDockCollapsed = false;
    updatePanelUI();
  };
  applyInitialPanels();

  // Viewport resizes do not consistently dispatch a window resize event in all
  // embedded browsers, so use the same media query as the CSS layout.
  const compactQuery = window.matchMedia('(max-width: 980px)');
  const onCompactChange = (event) => {
    if (event.matches) {
      setPanel('panelControls', false);
      setPanel('panelTelemetry', false);
    }
    updatePanelUI();
  };
  listenUIMedia(compactQuery, onCompactChange);

  // Guard 981–1180 px medium-narrow desktops: never allow both side panels open simultaneously.
  const narrowDesktopQuery = window.matchMedia('(max-width: 1180px)');
  const onNarrowDesktopChange = (event) => {
    if (event.matches && !isCompact()) {
      const left = document.getElementById('panelControls');
      const right = document.getElementById('panelTelemetry');
      if (left && right && left.classList.contains('is-open') && right.classList.contains('is-open')) {
        setPanel('panelControls', false);
      }
    }
    updatePanelUI();
  };
  listenUIMedia(narrowDesktopQuery, onNarrowDesktopChange);

  ['panelControls', 'panelTelemetry'].forEach((id) => {
    const panel = document.getElementById(id);
    if (!panel) return;
    listenUI(panel, 'transitionend', (event) => {
      if (event.target !== panel || event.propertyName !== 'transform') return;
      if (S.initialized && !UI.disposed && typeof syncPanelSafeArea === 'function') {
        syncPanelSafeArea({ immediate: true });
      }
    });
  });

  listenUI(window, 'resize', () => {
    window.clearTimeout(UI.resizeTimer);
    UI.resizeTimer = window.setTimeout(() => {
      UI.resizeTimer = 0;
      if (!UI.disposed) {
        if (isNarrowDesktop()) {
          const left = document.getElementById('panelControls');
          const right = document.getElementById('panelTelemetry');
          if (left && right && left.classList.contains('is-open') && right.classList.contains('is-open')) {
            setPanel('panelControls', false);
          }
        }
        updatePanelUI();
        if (S.initialized && typeof syncPanelSafeArea === 'function') syncPanelSafeArea({ immediate: true });
      }
    }, 80);
  });
}

function initUI() {
  if (UI.initialized || UI.disposed) return;
  createAnnotationLabels();
  setActiveControlTab('run');
  bindControls();
  syncControlsFromState();
  refreshSelfTests({ dynamic: false });
  syncSimControls();
  CAMERA.onChange = (reason) => {
    if (reason === 'preset') {
      syncCameraButtonActive(CAMERA.preset || '');
    } else if (reason === 'manual' || reason === 'orbit' || reason === 'mode') {
      syncCameraButtonActive('');
    }
    syncCameraModeButtons();
    updateCameraModeChips();
    if (reason === 'preset' || reason === 'manual') setAutoRotate(false);
  };
  syncCameraButtonActive(CAMERA.preset || '');
  syncCameraModeButtons();
  UI.initialized = true;
}

function teardownUI() {
  if (UI.disposed) return;
  UI.disposed = true;
  cancelDynamicSelfTests();
  window.clearTimeout(UI.toastTimer);
  window.clearTimeout(UI.modalFocusTimer);
  window.clearTimeout(UI.resizeTimer);
  window.clearTimeout(UI.staticTestTimer);
  if (UI.conditionResetFrame) window.cancelAnimationFrame(UI.conditionResetFrame);
  UI.toastTimer = 0;
  UI.modalFocusTimer = 0;
  UI.resizeTimer = 0;
  UI.staticTestTimer = 0;
  UI.deferStaticSelfTests = false;
  UI.conditionResetFrame = 0;
  UI.healthLastWarnAt = 0;
  UI.prevHasWarn = false;
  for (const entry of UI.listeners.splice(0)) {
    entry.target.removeEventListener(entry.type, entry.handler, entry.options);
  }
  for (const entry of UI.mediaListeners.splice(0)) {
    if (entry.query.removeEventListener) entry.query.removeEventListener('change', entry.handler);
    else if (entry.query.removeListener) entry.query.removeListener(entry.handler);
  }
  const modal = document.getElementById('modelModal');
  if (modal) modal.hidden = true;
  document.body.classList.remove('modal-open');
  restoreModalBackgroundInert();
  UI.modalReturnFocus = null;
  CAMERA.onChange = null;
  if (UI.labelLayer) UI.labelLayer.textContent = '';
  UI.labelLayer = null;
  UI.cornerLabels = [];
  UI.partLabels = [];
  UI.cgLabel = null;
  UI.cgLabelVal = null;
  UI.copLabel = null;
  UI.copLabelVal = null;
  UI.copLabelState = null;
  UI.projLabel = null;
  UI.checkRows = {};
  UI.initialized = false;
}

UI.refreshTelemetry = refreshTelemetry;
UI.refreshLabelContent = refreshLabelContent;
UI.updateLabelPositions = updateLabelPositions;
UI.invalidateLabelSizes = invalidateLabelSizes;
UI.resetHealthHysteresis = resetHealthHysteresis;
UI.refreshSelfTests = refreshSelfTests;
UI.openModelModal = openModelModal;
UI.closeModelModal = closeModelModal;
UI.syncControls = syncControlsFromState;
UI.syncSimControls = syncSimControls;
UI.applyStateChange = applyStateChange;
UI.copyConfig = copyConfig;
UI.resetAll = resetAll;
UI.setActiveControlTab = setActiveControlTab;
UI.setOscDockCollapsed = setOscDockCollapsed;
UI.setZenMode = setZenMode;
UI.syncOscDockLayout = syncOscDockLayout;

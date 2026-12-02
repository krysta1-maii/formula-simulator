/* =========================================================================
   FS-01 · F1 Dynamic Test Rig
   00-core.js — constants, five-layer state schema, road frame and static solver
   ========================================================================= */

const GRAVITY = 9.80665;
const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const STORAGE_KEY = 'fs01.dynamic.setup.v1';
const STORAGE_KEY_SETUP = 'fs01.rig.setup.v2';
const STORAGE_KEY_CONDITION = 'fs01.rig.condition.v2';
const STORAGE_KEY_VIEW = 'fs01.rig.view.v2';
const STORAGE_SCHEMA_VERSION = 2;
const APP_VERSION = '0.8.0';

const LEGACY_MODERN_V07 = Object.freeze({
  wheelbase: 3.55,
  trackFront: 1.62,
  trackRear: 1.58,
  wheelRadius: 0.36,
  tireWidthF: 0.305,
  tireWidthR: 0.405
});

// Internal module registry to converge cross-file exports without external bundlers.
const FS = {
  version: APP_VERSION,
  core: {},
  excitation: {},
  suspension: {},
  tire: {},
  driveline: {},
  aero: {},
  trim: {},
  dynamics: {},
  scene: {},
  car: {},
  ui: {},
  osc: {},
  app: {}
};

const DESIGN_RIDE_HEIGHT_F = 30;
const DESIGN_RIDE_HEIGHT_R = 45;

const CORNERS = [
  { key: 'FL', zh: '左前', axle: 'front', side: 'left', zSign: -1 },
  { key: 'FR', zh: '右前', axle: 'front', side: 'right', zSign: 1 },
  { key: 'RL', zh: '左后', axle: 'rear', side: 'left', zSign: -1 },
  { key: 'RR', zh: '右后', axle: 'rear', side: 'right', zSign: 1 }
];

const CHASSIS_PRESETS = Object.freeze({
  modern: Object.freeze({
    id: 'modern',
    label: '2026 新规 F1',
    wheelbase: 3.40,
    trackFront: 1.60,
    trackRear: 1.51,
    wheelRadius: 0.355,
    tireWidthF: 0.280,
    tireWidthR: 0.375,
    dryMass: 798,
    inertiaScale: 1.00,
    maxDriveTorque: 4200,
    maxBrakeTorque: 14000,
    aeroRefClA: 3.60,
    aeroRefCdA: 1.10
  }),
  lightweight: Object.freeze({
    id: 'lightweight',
    label: '轻量化短轴 F1',
    wheelbase: 3.30,
    trackFront: 1.54,
    trackRear: 1.50,
    wheelRadius: 0.33,
    tireWidthF: 0.285,
    tireWidthR: 0.385,
    dryMass: 660,
    inertiaScale: 0.90,
    maxDriveTorque: 3600,
    maxBrakeTorque: 12000,
    aeroRefClA: 3.00,
    aeroRefCdA: 0.95
  })
});

const TIRE_COMPOUND_IDS = Object.freeze(['C1', 'C3', 'C5', 'Inter']);
const VENUE_IDS = Object.freeze(['rig', 'provingGround']);
const REGIME_IDS = Object.freeze(['static', 'cruise', 'corner']);
const CAMERA_MODE_IDS = Object.freeze(['preset', 'followOrbit', 'chase']);

const NUM_LIMITS = {
  slope: [-10, 10],
  bank: [-10, 10],
  friction: [0.2, 1.8],
  surfaceGrip: [0.2, 1.8],
  mass: [580, 1110],
  dryMass: [580, 1000],
  fuelMass: [0, 110],
  inertiaScale: [0.8, 1.2],
  maxDriveTorque: [2000, 6000],
  maxBrakeTorque: [8000, 22000],
  aeroRefClA: [1.0, 6.0],
  aeroRefCdA: [0.4, 2.0],
  frontWeightPct: [40, 55],
  cgHeight: [0.15, 0.6],
  cgLateral: [-0.12, 0.12],
  wheelbase: [3.2, 3.9],
  trackFront: [1.45, 1.75],
  trackRear: [1.4, 1.72],
  wheelRadius: [0.31, 0.39],
  wheelRateF: [50, 320],
  wheelRateR: [50, 320],
  dampingF: [0.05, 1.2],
  dampingR: [0.05, 1.2],
  arbFront: [0, 100],
  arbRear: [0, 100],
  rideHeightF: [15, 60],
  rideHeightR: [20, 80],
  bumpStopGapF: [15, 55],
  bumpStopGapR: [15, 55],
  brakeBias: [48, 68],
  aeroLevel: [0, 100],
  aeroBalance: [38, 52],
  speedKph: [0, 330],
  targetLatG: [-4.5, 4.5],
  turnRadiusM: [0, 2000],
  steer: [-18, 18],
  steerDeg: [-18, 18],
  throttle: [0, 1],
  brake: [0, 1]
};

// Maximum equivalent wheel-rate contribution of each anti-roll bar at 100 %
// blade stiffness. The blade is treated as an ideal rectangular section whose
// bending stiffness follows cos^2(theta), so the UI percentage maps directly to
// the effective wheel rate while the visible blade rotates by acos(sqrt(p)).
const ARB_MAX_RATE = { front: 70000, rear: 90000 };

const RIG_DEFAULTS = Object.freeze({
  spec: Object.freeze({
    chassisPreset: 'modern',
    wheelbase: 3.40,
    trackFront: 1.60,
    trackRear: 1.51,
    wheelRadius: 0.355,
    tireWidthF: 0.280,
    tireWidthR: 0.375,
    dryMass: 798,
    inertiaScale: 1.00,
    maxDriveTorque: 4200,
    maxBrakeTorque: 14000,
    aeroRefClA: 3.60,
    aeroRefCdA: 1.10
  }),
  setup: Object.freeze({
    fuelMass: 0,
    frontWeightPct: 45.5,
    cgHeight: 0.30,
    cgLateral: 0.0,
    wheelRateF: 140,
    wheelRateR: 160,
    dampingF: 0.35,
    dampingR: 0.38,
    arbFront: 60,
    arbRear: 60,
    rideHeightF: DESIGN_RIDE_HEIGHT_F,
    rideHeightR: DESIGN_RIDE_HEIGHT_R,
    bumpStopGapF: 50,
    bumpStopGapR: 55,
    tireCompound: 'C3',
    brakeBias: 56,
    aeroLevel: 65,
    aeroBalance: 44.0
  }),
  condition: Object.freeze({
    venue: 'rig',
    regime: 'static',
    slope: 0,
    bank: 0,
    surfaceGrip: 1.4,
    speedKph: 0,
    targetLatG: 0,
    turnRadiusM: 0,
    speedHold: false
  }),
  input: Object.freeze({
    steerDeg: 0,
    steerHold: true,
    throttle: 0,
    brake: 0,
    excitationLoop: false,
    excitation: null
  }),
  view: Object.freeze({
    units: 'N',
    xray: false,
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    showLabels: false,
    showParts: true,
    showTires: true,
    cameraMode: 'preset',
    playbackRate: 1
  })
});

const DEFAULTS = Object.freeze({
  chassisPreset: RIG_DEFAULTS.spec.chassisPreset,
  dryMass: RIG_DEFAULTS.spec.dryMass,
  fuelMass: RIG_DEFAULTS.setup.fuelMass,
  mass: RIG_DEFAULTS.spec.dryMass + RIG_DEFAULTS.setup.fuelMass,
  inertiaScale: RIG_DEFAULTS.spec.inertiaScale,
  maxDriveTorque: RIG_DEFAULTS.spec.maxDriveTorque,
  maxBrakeTorque: RIG_DEFAULTS.spec.maxBrakeTorque,
  aeroRefClA: RIG_DEFAULTS.spec.aeroRefClA,
  aeroRefCdA: RIG_DEFAULTS.spec.aeroRefCdA,
  frontWeightPct: RIG_DEFAULTS.setup.frontWeightPct,
  cgHeight: RIG_DEFAULTS.setup.cgHeight,
  cgLateral: RIG_DEFAULTS.setup.cgLateral,
  wheelbase: RIG_DEFAULTS.spec.wheelbase,
  trackFront: RIG_DEFAULTS.spec.trackFront,
  trackRear: RIG_DEFAULTS.spec.trackRear,
  wheelRadius: RIG_DEFAULTS.spec.wheelRadius,
  tireWidthF: RIG_DEFAULTS.spec.tireWidthF,
  tireWidthR: RIG_DEFAULTS.spec.tireWidthR,
  wheelRateF: RIG_DEFAULTS.setup.wheelRateF,
  wheelRateR: RIG_DEFAULTS.setup.wheelRateR,
  dampingF: RIG_DEFAULTS.setup.dampingF,
  dampingR: RIG_DEFAULTS.setup.dampingR,
  arbFront: RIG_DEFAULTS.setup.arbFront,
  arbRear: RIG_DEFAULTS.setup.arbRear,
  rideHeightF: RIG_DEFAULTS.setup.rideHeightF,
  rideHeightR: RIG_DEFAULTS.setup.rideHeightR,
  bumpStopGapF: RIG_DEFAULTS.setup.bumpStopGapF,
  bumpStopGapR: RIG_DEFAULTS.setup.bumpStopGapR,
  tireCompound: RIG_DEFAULTS.setup.tireCompound,
  brakeBias: RIG_DEFAULTS.setup.brakeBias,
  aeroLevel: RIG_DEFAULTS.setup.aeroLevel,
  aeroBalance: RIG_DEFAULTS.setup.aeroBalance,
  venue: RIG_DEFAULTS.condition.venue,
  regime: RIG_DEFAULTS.condition.regime,
  slope: RIG_DEFAULTS.condition.slope,
  bank: RIG_DEFAULTS.condition.bank,
  speedKph: RIG_DEFAULTS.condition.speedKph,
  targetLatG: RIG_DEFAULTS.condition.targetLatG,
  turnRadiusM: RIG_DEFAULTS.condition.turnRadiusM,
  speedHold: RIG_DEFAULTS.condition.speedHold,
  steer: RIG_DEFAULTS.input.steerDeg,
  steerDeg: RIG_DEFAULTS.input.steerDeg,
  steerHold: RIG_DEFAULTS.input.steerHold,
  throttle: RIG_DEFAULTS.input.throttle,
  brake: RIG_DEFAULTS.input.brake,
  excitationLoop: RIG_DEFAULTS.input.excitationLoop,
  friction: RIG_DEFAULTS.condition.surfaceGrip,
  surfaceGrip: RIG_DEFAULTS.condition.surfaceGrip,
  showLoads: RIG_DEFAULTS.view.showLoads,
  showTireForces: RIG_DEFAULTS.view.showTireForces,
  showAeroCoP: RIG_DEFAULTS.view.showAeroCoP,
  showCG: RIG_DEFAULTS.view.showCG,
  showLabels: RIG_DEFAULTS.view.showLabels,
  showParts: RIG_DEFAULTS.view.showParts,
  showTires: RIG_DEFAULTS.view.showTires,
  xray: RIG_DEFAULTS.view.xray,
  units: RIG_DEFAULTS.view.units,
  cameraMode: RIG_DEFAULTS.view.cameraMode,
  playbackRate: RIG_DEFAULTS.view.playbackRate
});

const RIG_CONFIG = {
  spec: Object.assign({}, RIG_DEFAULTS.spec),
  setup: Object.assign({}, RIG_DEFAULTS.setup),
  condition: Object.assign({}, RIG_DEFAULTS.condition),
  input: Object.assign({}, RIG_DEFAULTS.input),
  view: Object.assign({}, RIG_DEFAULTS.view)
};

const state = Object.assign({}, DEFAULTS);
let autoRotate = false;

const PLAYBACK_RATES = [0.05, 0.1, 0.25, 0.5, 1, 2];

const SPEC_KEYS = new Set(['chassisPreset', 'wheelbase', 'trackFront', 'trackRear', 'wheelRadius', 'tireWidthF', 'tireWidthR', 'dryMass', 'inertiaScale', 'maxDriveTorque', 'maxBrakeTorque', 'aeroRefClA', 'aeroRefCdA']);
const SETUP_ONLY_KEYS = new Set(['fuelMass', 'frontWeightPct', 'cgHeight', 'cgLateral', 'wheelRateF', 'wheelRateR', 'dampingF', 'dampingR', 'arbFront', 'arbRear', 'rideHeightF', 'rideHeightR', 'bumpStopGapF', 'bumpStopGapR', 'tireCompound', 'brakeBias', 'aeroLevel', 'aeroBalance']);
const CONDITION_KEYS = new Set(['venue', 'regime', 'slope', 'bank', 'surfaceGrip', 'friction', 'speedKph', 'targetLatG', 'turnRadiusM', 'speedHold']);
const INPUT_KEYS = new Set(['steer', 'steerDeg', 'steerHold', 'throttle', 'brake', 'excitationLoop', 'excitation']);
const VIEW_KEYS = new Set(['units', 'xray', 'showLoads', 'showTireForces', 'showAeroCoP', 'showCG', 'showLabels', 'showParts', 'showTires', 'cameraMode', 'playbackRate']);

// B3-2: geometry generations. Six dimension keys define one immutable
// hard-point set; the revision is allocated monotonically and the active
// revision (the one the running sim owns) is never evicted.
const GEOMETRY_KEYS = ['wheelbase', 'trackFront', 'trackRear', 'wheelRadius', 'tireWidthF', 'tireWidthR'];
let GEOMETRY_SERIAL = 0;
let ACTIVE_GEOMETRY_KEY = '';
const GEOMETRY_REVISIONS = new Map();

function geometrySignature(source = state) {
  return GEOMETRY_KEYS.map((key) => Number(source[key]).toFixed(6)).join('|');
}

function setActiveGeometry(source = state) {
  ACTIVE_GEOMETRY_KEY = geometrySignature(source);
  return geometryRevisionFor(source);
}

function geometryRevisionFor(source = state) {
  const key = geometrySignature(source);
  let revision = GEOMETRY_REVISIONS.get(key);
  if (!revision) {
    GEOMETRY_SERIAL += 1;
    revision = GEOMETRY_SERIAL;
    GEOMETRY_REVISIONS.set(key, revision);
    while (GEOMETRY_REVISIONS.size > 64) {
      let evict = null;
      for (const candidate of GEOMETRY_REVISIONS.keys()) {
        if (candidate !== ACTIVE_GEOMETRY_KEY) {
          evict = candidate;
          break;
        }
      }
      if (!evict) break;
      GEOMETRY_REVISIONS.delete(evict);
    }
  }
  return revision;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const nearly = (a, b, eps = 1e-7) => Math.abs(a - b) <= eps;

function detectChassisPreset(spec) {
  for (const preset of Object.values(CHASSIS_PRESETS)) {
    const matches = nearly(spec.wheelbase, preset.wheelbase, 1e-4) &&
      nearly(spec.trackFront, preset.trackFront, 1e-4) &&
      nearly(spec.trackRear, preset.trackRear, 1e-4) &&
      nearly(spec.wheelRadius, preset.wheelRadius, 1e-4) &&
      nearly(spec.tireWidthF, preset.tireWidthF, 1e-4) &&
      nearly(spec.tireWidthR, preset.tireWidthR, 1e-4) &&
      nearly(spec.dryMass, preset.dryMass, 0.5) &&
      nearly(spec.inertiaScale, preset.inertiaScale, 1e-3) &&
      nearly(spec.maxDriveTorque, preset.maxDriveTorque, 1) &&
      nearly(spec.maxBrakeTorque, preset.maxBrakeTorque, 1) &&
      nearly(spec.aeroRefClA, preset.aeroRefClA, 1e-3) &&
      nearly(spec.aeroRefCdA, preset.aeroRefCdA, 1e-3);
    if (matches) return preset.id;
  }
  return 'custom';
}

function normalizePlaybackRate(rate) {
  const numeric = Number(rate);
  if (!Number.isFinite(numeric)) return 1;
  let best = 1;
  let bestDiff = Infinity;
  for (const candidate of PLAYBACK_RATES) {
    const diff = Math.abs(numeric - candidate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

function cloneState(source = state) {
  return Object.assign({}, source);
}

function cloneRigConfig(source = RIG_CONFIG) {
  return {
    spec: Object.assign({}, source.spec),
    setup: Object.assign({}, source.setup),
    condition: Object.assign({}, source.condition),
    input: Object.assign({}, source.input, {
      excitation: source.input.excitation ? Object.assign({}, source.input.excitation) : null
    }),
    view: Object.assign({}, source.view)
  };
}

function flatFromRig(rig = RIG_CONFIG) {
  const dryMass = Number.isFinite(rig.spec.dryMass) ? rig.spec.dryMass : RIG_DEFAULTS.spec.dryMass;
  const fuelMass = Number.isFinite(rig.setup.fuelMass) ? rig.setup.fuelMass : RIG_DEFAULTS.setup.fuelMass;
  return {
    chassisPreset: rig.spec.chassisPreset,
    wheelbase: rig.spec.wheelbase,
    trackFront: rig.spec.trackFront,
    trackRear: rig.spec.trackRear,
    wheelRadius: rig.spec.wheelRadius,
    tireWidthF: rig.spec.tireWidthF,
    tireWidthR: rig.spec.tireWidthR,
    dryMass,
    inertiaScale: rig.spec.inertiaScale,
    maxDriveTorque: rig.spec.maxDriveTorque,
    maxBrakeTorque: rig.spec.maxBrakeTorque,
    aeroRefClA: rig.spec.aeroRefClA,
    aeroRefCdA: rig.spec.aeroRefCdA,
    fuelMass,
    mass: dryMass + fuelMass,
    frontWeightPct: rig.setup.frontWeightPct,
    cgHeight: rig.setup.cgHeight,
    cgLateral: rig.setup.cgLateral,
    wheelRateF: rig.setup.wheelRateF,
    wheelRateR: rig.setup.wheelRateR,
    dampingF: rig.setup.dampingF,
    dampingR: rig.setup.dampingR,
    arbFront: rig.setup.arbFront,
    arbRear: rig.setup.arbRear,
    rideHeightF: rig.setup.rideHeightF,
    rideHeightR: rig.setup.rideHeightR,
    bumpStopGapF: rig.setup.bumpStopGapF,
    bumpStopGapR: rig.setup.bumpStopGapR,
    tireCompound: rig.setup.tireCompound,
    brakeBias: rig.setup.brakeBias,
    aeroLevel: rig.setup.aeroLevel,
    aeroBalance: rig.setup.aeroBalance,
    venue: rig.condition.venue,
    regime: rig.condition.regime,
    slope: rig.condition.slope,
    bank: rig.condition.bank,
    speedKph: rig.condition.speedKph,
    targetLatG: rig.condition.targetLatG,
    turnRadiusM: rig.condition.turnRadiusM,
    speedHold: rig.condition.speedHold,
    surfaceGrip: rig.condition.surfaceGrip,
    friction: rig.condition.surfaceGrip,
    steer: rig.input.steerDeg,
    steerDeg: rig.input.steerDeg,
    steerHold: rig.input.steerHold,
    throttle: rig.input.throttle,
    brake: rig.input.brake,
    excitationLoop: Boolean(rig.input.excitationLoop),
    units: rig.view.units,
    xray: rig.view.xray,
    showLoads: rig.view.showLoads,
    showTireForces: rig.view.showTireForces,
    showAeroCoP: rig.view.showAeroCoP,
    showCG: rig.view.showCG,
    showLabels: rig.view.showLabels,
    showParts: rig.view.showParts,
    showTires: rig.view.showTires,
    cameraMode: rig.view.cameraMode,
    playbackRate: rig.view.playbackRate
  };
}

function syncFlatFromRig(rig = RIG_CONFIG) {
  Object.assign(state, flatFromRig(rig));
  return state;
}

function syncRigFromFlat(flat = state) {
  const s = sanitizeState(flat);
  RIG_CONFIG.spec.wheelbase = s.wheelbase;
  RIG_CONFIG.spec.trackFront = s.trackFront;
  RIG_CONFIG.spec.trackRear = s.trackRear;
  RIG_CONFIG.spec.wheelRadius = s.wheelRadius;
  RIG_CONFIG.spec.tireWidthF = s.tireWidthF;
  RIG_CONFIG.spec.tireWidthR = s.tireWidthR;
  RIG_CONFIG.spec.dryMass = s.dryMass;
  RIG_CONFIG.spec.inertiaScale = s.inertiaScale;
  RIG_CONFIG.spec.maxDriveTorque = s.maxDriveTorque;
  RIG_CONFIG.spec.maxBrakeTorque = s.maxBrakeTorque;
  RIG_CONFIG.spec.aeroRefClA = s.aeroRefClA;
  RIG_CONFIG.spec.aeroRefCdA = s.aeroRefCdA;
  RIG_CONFIG.spec.chassisPreset = detectChassisPreset(RIG_CONFIG.spec);

  RIG_CONFIG.setup.fuelMass = s.fuelMass;
  RIG_CONFIG.setup.frontWeightPct = s.frontWeightPct;
  RIG_CONFIG.setup.cgHeight = s.cgHeight;
  RIG_CONFIG.setup.cgLateral = s.cgLateral;
  RIG_CONFIG.setup.wheelRateF = s.wheelRateF;
  RIG_CONFIG.setup.wheelRateR = s.wheelRateR;
  RIG_CONFIG.setup.dampingF = s.dampingF;
  RIG_CONFIG.setup.dampingR = s.dampingR;
  RIG_CONFIG.setup.arbFront = s.arbFront;
  RIG_CONFIG.setup.arbRear = s.arbRear;
  RIG_CONFIG.setup.rideHeightF = s.rideHeightF;
  RIG_CONFIG.setup.rideHeightR = s.rideHeightR;
  RIG_CONFIG.setup.bumpStopGapF = s.bumpStopGapF;
  RIG_CONFIG.setup.bumpStopGapR = s.bumpStopGapR;
  RIG_CONFIG.setup.tireCompound = s.tireCompound;
  RIG_CONFIG.setup.brakeBias = s.brakeBias;
  RIG_CONFIG.setup.aeroLevel = s.aeroLevel;
  RIG_CONFIG.setup.aeroBalance = s.aeroBalance;

  RIG_CONFIG.condition.venue = s.venue;
  RIG_CONFIG.condition.regime = s.regime;
  RIG_CONFIG.condition.slope = s.slope;
  RIG_CONFIG.condition.bank = s.bank;
  RIG_CONFIG.condition.surfaceGrip = s.surfaceGrip;
  RIG_CONFIG.condition.speedKph = s.speedKph;
  RIG_CONFIG.condition.targetLatG = s.targetLatG;
  RIG_CONFIG.condition.turnRadiusM = s.turnRadiusM;
  RIG_CONFIG.condition.speedHold = s.speedHold;

  RIG_CONFIG.input.steerDeg = s.steerDeg;
  RIG_CONFIG.input.steerHold = s.steerHold;
  RIG_CONFIG.input.throttle = s.throttle;
  RIG_CONFIG.input.brake = s.brake;
  RIG_CONFIG.input.excitationLoop = Boolean(s.excitationLoop);

  RIG_CONFIG.view.units = s.units;
  RIG_CONFIG.view.xray = s.xray;
  RIG_CONFIG.view.showLoads = s.showLoads;
  RIG_CONFIG.view.showTireForces = s.showTireForces;
  RIG_CONFIG.view.showAeroCoP = s.showAeroCoP;
  RIG_CONFIG.view.showCG = s.showCG;
  RIG_CONFIG.view.showLabels = s.showLabels;
  RIG_CONFIG.view.showParts = s.showParts;
  RIG_CONFIG.view.showTires = s.showTires;
  RIG_CONFIG.view.cameraMode = s.cameraMode;
  RIG_CONFIG.view.playbackRate = s.playbackRate;

  syncFlatFromRig(RIG_CONFIG);
  return RIG_CONFIG;
}

function copyDefaults() {
  Object.assign(RIG_CONFIG.spec, RIG_DEFAULTS.spec);
  Object.assign(RIG_CONFIG.setup, RIG_DEFAULTS.setup);
  Object.assign(RIG_CONFIG.condition, RIG_DEFAULTS.condition);
  Object.assign(RIG_CONFIG.input, RIG_DEFAULTS.input, { excitation: null });
  Object.assign(RIG_CONFIG.view, RIG_DEFAULTS.view);
  syncFlatFromRig(RIG_CONFIG);
}

function sanitizeState(input, base = DEFAULTS) {
  const out = Object.assign({}, DEFAULTS, base && typeof base === 'object' ? base : {});
  if (!input || typeof input !== 'object') return out;
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);

  if (has('chassisPreset') && CHASSIS_PRESETS[input.chassisPreset]) {
    const preset = CHASSIS_PRESETS[input.chassisPreset];
    out.chassisPreset = preset.id;
    out.wheelbase = preset.wheelbase;
    out.trackFront = preset.trackFront;
    out.trackRear = preset.trackRear;
    out.wheelRadius = preset.wheelRadius;
    out.tireWidthF = preset.tireWidthF;
    out.tireWidthR = preset.tireWidthR;
    out.dryMass = preset.dryMass;
    out.inertiaScale = preset.inertiaScale;
    out.maxDriveTorque = preset.maxDriveTorque;
    out.maxBrakeTorque = preset.maxBrakeTorque;
    out.aeroRefClA = preset.aeroRefClA;
    out.aeroRefCdA = preset.aeroRefCdA;
  }

  for (const [key, [lo, hi]] of Object.entries(NUM_LIMITS)) {
    if (!has(key)) continue;
    const value = Number(input[key]);
    if (Number.isFinite(value)) out[key] = clamp(value, lo, hi);
  }
  for (const key of ['tireWidthF', 'tireWidthR']) {
    if (!has(key)) continue;
    const value = Number(input[key]);
    if (Number.isFinite(value)) out[key] = clamp(value, 0.24, 0.5);
  }

  // Resolve mass <-> dryMass + fuelMass consistently.
  const explicitMass = has('mass') && Number.isFinite(Number(input.mass));
  const explicitDry = has('dryMass') && Number.isFinite(Number(input.dryMass));
  const explicitFuel = has('fuelMass') && Number.isFinite(Number(input.fuelMass));
  if (explicitMass && !explicitDry && !explicitFuel) {
    const targetMass = clamp(Number(input.mass), NUM_LIMITS.mass[0], NUM_LIMITS.mass[1]);
    let nextDry = targetMass - out.fuelMass;
    if (nextDry < NUM_LIMITS.dryMass[0]) {
      out.dryMass = NUM_LIMITS.dryMass[0];
      out.fuelMass = clamp(targetMass - out.dryMass, NUM_LIMITS.fuelMass[0], NUM_LIMITS.fuelMass[1]);
    } else if (nextDry > NUM_LIMITS.dryMass[1]) {
      out.dryMass = NUM_LIMITS.dryMass[1];
      out.fuelMass = clamp(targetMass - out.dryMass, NUM_LIMITS.fuelMass[0], NUM_LIMITS.fuelMass[1]);
    } else {
      out.dryMass = nextDry;
    }
    out.mass = out.dryMass + out.fuelMass;
  } else {
    out.dryMass = clamp(Number(out.dryMass), NUM_LIMITS.dryMass[0], NUM_LIMITS.dryMass[1]);
    out.fuelMass = clamp(Number(out.fuelMass), NUM_LIMITS.fuelMass[0], NUM_LIMITS.fuelMass[1]);
    out.mass = out.dryMass + out.fuelMass;
  }

  // Resolve aliases friction <-> surfaceGrip and steer <-> steerDeg.
  if (has('surfaceGrip') && !has('friction')) out.friction = out.surfaceGrip;
  else if (has('friction') && !has('surfaceGrip')) out.surfaceGrip = out.friction;
  else if (has('surfaceGrip') && has('friction')) out.friction = out.surfaceGrip;

  if (has('steerDeg') && !has('steer')) out.steer = out.steerDeg;
  else if (has('steer') && !has('steerDeg')) out.steerDeg = out.steer;
  else if (has('steerDeg') && has('steer')) out.steer = out.steerDeg;

  for (const key of ['showLoads', 'showTireForces', 'showAeroCoP', 'showCG', 'showLabels', 'showParts', 'showTires', 'xray', 'steerHold', 'speedHold', 'excitationLoop']) {
    if (has(key) && typeof input[key] === 'boolean') out[key] = input[key];
  }
  if (has('units') && (input.units === 'kg' || input.units === 'N')) out.units = input.units;
  if (has('playbackRate')) out.playbackRate = normalizePlaybackRate(input.playbackRate);
  if (has('tireCompound') && TIRE_COMPOUND_IDS.includes(input.tireCompound)) out.tireCompound = input.tireCompound;
  if (has('venue') && VENUE_IDS.includes(input.venue)) out.venue = input.venue;
  if (has('regime') && REGIME_IDS.includes(input.regime)) out.regime = input.regime;
  if (has('cameraMode') && CAMERA_MODE_IDS.includes(input.cameraMode)) out.cameraMode = input.cameraMode;
  out.chassisPreset = detectChassisPreset(out);
  return out;
}

function applyRigPatch(layer, patch) {
  if (!patch || typeof patch !== 'object') {
    return { dimensionsChanged: false, physicsChanged: false, conditionChanged: false, inputChanged: false, viewChanged: false };
  }
  const prevFlat = cloneState(state);
  const prevGeom = geometrySignature(prevFlat);
  const flatPatch = {};
  if (layer === 'spec') {
    if (patch.chassisPreset && CHASSIS_PRESETS[patch.chassisPreset]) {
      Object.assign(flatPatch, CHASSIS_PRESETS[patch.chassisPreset], { chassisPreset: patch.chassisPreset });
    }
    for (const key of Object.keys(patch)) {
      if (SPEC_KEYS.has(key)) flatPatch[key] = patch[key];
    }
  } else if (layer === 'setup') {
    for (const key of Object.keys(patch)) {
      if (SETUP_ONLY_KEYS.has(key) || key === 'mass') flatPatch[key] = patch[key];
    }
  } else if (layer === 'condition') {
    for (const key of Object.keys(patch)) {
      if (CONDITION_KEYS.has(key)) flatPatch[key] = patch[key];
    }
  } else if (layer === 'input') {
    for (const key of Object.keys(patch)) {
      if (INPUT_KEYS.has(key)) flatPatch[key] = patch[key];
    }
  } else if (layer === 'view') {
    for (const key of Object.keys(patch)) {
      if (VIEW_KEYS.has(key)) flatPatch[key] = patch[key];
    }
  } else {
    Object.assign(flatPatch, patch);
  }

  const merged = sanitizeState(flatPatch, prevFlat);
  syncRigFromFlat(merged);
  const patchKeys = Object.keys(flatPatch);
  const nextGeom = geometrySignature(state);
  return {
    dimensionsChanged: nextGeom !== prevGeom,
    physicsChanged: layer === 'spec' || layer === 'setup' || layer === 'condition' ||
      patchKeys.some((k) => SPEC_KEYS.has(k) || SETUP_ONLY_KEYS.has(k) || CONDITION_KEYS.has(k) || k === 'mass'),
    conditionChanged: layer === 'condition' || patchKeys.some((k) => CONDITION_KEYS.has(k)),
    inputChanged: layer === 'input' || patchKeys.some((k) => INPUT_KEYS.has(k)),
    viewChanged: layer === 'view' || patchKeys.some((k) => VIEW_KEYS.has(k))
  };
}

function isLegacyModernV07Spec(spec, requirePreset = true) {
  if (!spec || typeof spec !== 'object') return false;
  if (requirePreset) {
    if (spec.chassisPreset !== 'modern') return false;
  } else if (spec.chassisPreset != null && spec.chassisPreset !== 'modern') {
    return false;
  }
  const wb = Number(spec.wheelbase);
  const tf = Number(spec.trackFront);
  const tr = Number(spec.trackRear);
  const wr = Number(spec.wheelRadius);
  if (!Number.isFinite(wb) || !Number.isFinite(tf) || !Number.isFinite(tr) || !Number.isFinite(wr)) {
    return false;
  }
  if (!nearly(wb, LEGACY_MODERN_V07.wheelbase, 1e-4) ||
      !nearly(tf, LEGACY_MODERN_V07.trackFront, 1e-4) ||
      !nearly(tr, LEGACY_MODERN_V07.trackRear, 1e-4) ||
      !nearly(wr, LEGACY_MODERN_V07.wheelRadius, 1e-4)) {
    return false;
  }
  if (spec.tireWidthF != null && !nearly(Number(spec.tireWidthF), LEGACY_MODERN_V07.tireWidthF, 1e-4)) {
    return false;
  }
  if (spec.tireWidthR != null && !nearly(Number(spec.tireWidthR), LEGACY_MODERN_V07.tireWidthR, 1e-4)) {
    return false;
  }
  return true;
}

function migrateLegacyModernSpec(spec, schemaVersion = 0, requirePreset = true) {
  if (!spec || typeof spec !== 'object') return spec;
  if (Number(schemaVersion) >= STORAGE_SCHEMA_VERSION) return spec;
  if (!isLegacyModernV07Spec(spec, requirePreset)) return spec;
  return Object.assign({}, spec, {
    chassisPreset: 'modern',
    wheelbase: CHASSIS_PRESETS.modern.wheelbase,
    trackFront: CHASSIS_PRESETS.modern.trackFront,
    trackRear: CHASSIS_PRESETS.modern.trackRear,
    wheelRadius: CHASSIS_PRESETS.modern.wheelRadius,
    tireWidthF: CHASSIS_PRESETS.modern.tireWidthF,
    tireWidthR: CHASSIS_PRESETS.modern.tireWidthR
  });
}

function loadPersistedState() {
  try {
    const rawSetup = localStorage.getItem(STORAGE_KEY_SETUP);
    const rawCond = localStorage.getItem(STORAGE_KEY_CONDITION);
    const rawView = localStorage.getItem(STORAGE_KEY_VIEW);
    if (rawSetup || rawCond || rawView) {
      const merged = {};
      if (rawSetup) {
        const parsed = JSON.parse(rawSetup);
        const schemaVersion = parsed && Number.isFinite(Number(parsed.schemaVersion))
          ? Number(parsed.schemaVersion)
          : 0;
        if (parsed && parsed.spec) {
          Object.assign(merged, migrateLegacyModernSpec(parsed.spec, schemaVersion, true));
        }
        if (parsed && parsed.setup) Object.assign(merged, parsed.setup);
      }
      if (rawCond) {
        const parsed = JSON.parse(rawCond);
        if (parsed && typeof parsed === 'object') Object.assign(merged, parsed);
      }
      if (rawView) {
        const parsed = JSON.parse(rawView);
        if (parsed && typeof parsed === 'object') Object.assign(merged, parsed);
      }
      // Never restore runtime inputs from storage.
      delete merged.steer;
      delete merged.steerDeg;
      delete merged.throttle;
      delete merged.brake;
      delete merged.excitationLoop;
      delete merged.excitation;
      return sanitizeState(merged);
    }
    const rawLegacy = localStorage.getItem(STORAGE_KEY);
    if (!rawLegacy) return null;
    const legacy = JSON.parse(rawLegacy);
    if (legacy && typeof legacy === 'object') {
      const migratedLegacy = migrateLegacyModernSpec(legacy, Number(legacy.schemaVersion) || 0, false);
      // Runtime controls and experiments never survive a storage upgrade.
      delete migratedLegacy.steer;
      delete migratedLegacy.steerDeg;
      delete migratedLegacy.throttle;
      delete migratedLegacy.brake;
      delete migratedLegacy.excitationLoop;
      delete migratedLegacy.excitation;
      return sanitizeState(migratedLegacy);
    }
    return sanitizeState(legacy);
  } catch (_error) {
    return null;
  }
}

function persistRigLayers(layers = ['setup', 'condition', 'view']) {
  try {
    if (layers.includes('setup') || layers.includes('spec')) {
      localStorage.setItem(STORAGE_KEY_SETUP, JSON.stringify({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        appVersion: APP_VERSION,
        spec: RIG_CONFIG.spec,
        setup: RIG_CONFIG.setup
      }));
    }
    if (layers.includes('condition')) {
      localStorage.setItem(STORAGE_KEY_CONDITION, JSON.stringify(RIG_CONFIG.condition));
    }
    if (layers.includes('view')) {
      localStorage.setItem(STORAGE_KEY_VIEW, JSON.stringify(RIG_CONFIG.view));
    }
  } catch (_error) {
    /* file:// origins may deny storage; the tool remains fully usable */
  }
}

function persistState(layers = ['setup', 'condition', 'view']) {
  syncRigFromFlat(state);
  persistRigLayers(layers);
}

function computeDims(source = state) {
  const L = source.wheelbase;
  const tf = source.trackFront;
  const tr = source.trackRear;
  return {
    L,
    tf,
    tr,
    R: source.wheelRadius,
    wF: source.tireWidthF,
    wR: source.tireWidthR,
    xF: L / 2,
    xR: -L / 2,
    zF: tf / 2,
    zR: tr / 2,
    xCG: (source.frontWeightPct / 100 - 0.5) * L
  };
}

/**
 * Bodywork stations shared by the fallback loft renderer when the baked 2026
 * asset pack is unavailable. X stations are relative to the front axle so
 * dimension changes preserve the sleek 2026 Formula-car silhouette.
 * No suspension hardpoint is stored here.
 */
function buildBodyworkProfiles(dims) {
  const at = (section) => Object.assign({}, section, { x: dims.xF + section.x });
  return {
    monocoque: [
      { x: 0.96, w: 0.066, y0: 0.118, y1: 0.158, e: 0.86 },
      { x: 0.76, w: 0.094, y0: 0.140, y1: 0.220, e: 0.80 },
      { x: 0.48, w: 0.132, y0: 0.162, y1: 0.314, e: 0.74 },
      { x: 0.18, w: 0.180, y0: 0.180, y1: 0.430, e: 0.68 },
      { x: -0.06, w: 0.226, y0: 0.168, y1: 0.524, e: 0.64 },
      { x: -0.44, w: 0.264, y0: 0.102, y1: 0.580, e: 0.60 },
      { x: -0.88, w: 0.292, y0: 0.068, y1: 0.625, e: 0.58 },
      { x: -1.26, w: 0.306, y0: 0.054, y1: 0.640, e: 0.58 },
      { x: -1.68, w: 0.308, y0: 0.050, y1: 0.652, e: 0.60 },
      { x: -2.08, w: 0.286, y0: 0.052, y1: 0.705, e: 0.64 },
      { x: -2.50, w: 0.220, y0: 0.072, y1: 0.610, e: 0.68 },
      { x: -2.92, w: 0.148, y0: 0.120, y1: 0.465, e: 0.74 },
      { x: -3.32, w: 0.102, y0: 0.210, y1: 0.415, e: 0.82 }
    ].map(at),
    engineCover: [
      { x: -1.88, w: 0.180, y0: 0.66, y1: 0.945, e: 0.72 },
      { x: -2.06, w: 0.205, y0: 0.60, y1: 0.958, e: 0.68 },
      { x: -2.34, w: 0.212, y0: 0.50, y1: 0.900, e: 0.68 },
      { x: -2.68, w: 0.180, y0: 0.40, y1: 0.775, e: 0.70 },
      { x: -3.00, w: 0.135, y0: 0.31, y1: 0.625, e: 0.74 },
      { x: -3.28, w: 0.098, y0: 0.25, y1: 0.500, e: 0.82 },
      { x: -3.44, w: 0.076, y0: 0.24, y1: 0.435, e: 0.88 }
    ].map(at)
  };
}

/**
 * Equivalent body inertia about the centre of mass. The car is treated as a
 * filled box whose length, width and height follow the current dimensions,
 * scaled by spec.inertiaScale (default 1.00).
 */
function computeBodyInertia(source, dims) {
  const mass = Number.isFinite(source.mass) ? source.mass : ((source.dryMass || DEFAULTS.dryMass) + (source.fuelMass || 0));
  const scale = clamp(Number.isFinite(source.inertiaScale) ? source.inertiaScale : 1, 0.8, 1.2);
  const length = dims.L + 0.7;
  const width = Math.max(dims.tf, dims.tr) + 0.18;
  const height = 0.86;
  return {
    Ixx: (mass / 12) * (height * height + width * width) * scale,
    Iyy: (mass / 12) * (length * length + width * width) * scale,
    Izz: (mass / 12) * (length * length + height * height) * scale
  };
}

/**
 * Road-frame convention (identical to the Three.js scene):
 *   +X forward (uphill for positive slope)
 *   +Y normal to the road plane (up)
 *   +Z right (right side lower for positive bank)
 * The road group is rotated by slope about world Z, then bank about the
 * rotated forward axis. Gravity remains world-vertical.
 */
function roadQuaternion(slopeDeg, bankDeg) {
  const slope = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), slopeDeg * DEG);
  const bank = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), bankDeg * DEG);
  return slope.multiply(bank);
}

function computeRoadFrame(source = state) {
  const q = roadQuaternion(source.slope, source.bank);
  const forward = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  const normal = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  const right = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  const gravityWorld = new THREE.Vector3(0, -GRAVITY, 0);
  const gravityLocal = gravityWorld.clone().applyQuaternion(q.clone().invert());
  const beta = Math.acos(clamp(normal.y, -1, 1));
  return {
    q,
    forward,
    normal,
    right,
    gravityWorld,
    gravityLocal,
    beta,
    betaDeg: beta * RAD,
    cosBeta: Math.cos(beta),
    sinBeta: Math.sin(beta),
    frictionDemand: Math.tan(beta)
  };
}

/** Gaussian elimination with partial pivoting for a 3x3 system. */
function solve3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]]
  ];
  for (let col = 0; col < 3; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < 3; row += 1) {
      if (Math.abs(M[row][col]) > Math.abs(M[pivot][col])) pivot = row;
    }
    if (Math.abs(M[pivot][col]) < 1e-10) return null;
    if (pivot !== col) {
      const tmp = M[pivot];
      M[pivot] = M[col];
      M[col] = tmp;
    }
    const diag = M[col][col];
    for (let row = col + 1; row < 3; row += 1) {
      const factor = M[row][col] / diag;
      if (factor === 0) continue;
      for (let c = col; c < 4; c += 1) M[row][c] -= factor * M[col][c];
    }
  }
  const x = [0, 0, 0];
  for (let row = 2; row >= 0; row -= 1) {
    let sum = M[row][3];
    for (let c = row + 1; c < 3; c += 1) sum -= M[row][c] * x[c];
    x[row] = sum / M[row][row];
  }
  if (!x.every(Number.isFinite)) return null;
  return x;
}

/**
 * Static load and dynamic setup reference model.
 *
 * Calibrates corner coil rates, damper shaft coefficients, static ride-height
 * design pose (pushrod/perch preload refLength), bump-stop gaps and modal
 * properties from the shared suspension hardpoints.
 */
function computeStatic(source = state) {
  const dims = computeDims(source);
  const frame = computeRoadFrame(source);
  const mass = Number.isFinite(source.mass) ? source.mass : ((source.dryMass || DEFAULTS.dryMass) + (source.fuelMass || 0));
  const surfaceGrip = Number.isFinite(source.friction)
    ? source.friction
    : (Number.isFinite(source.surfaceGrip) ? source.surfaceGrip : DEFAULTS.friction);
  const totalWeight = mass * GRAVITY;
  const totalNormal = -mass * frame.gravityLocal.y; // mg cos(beta)
  const xCG = dims.xCG;
  const zCG = source.cgLateral;
  const hCG = source.cgHeight;

  // Static ride height targets relative to the neutral CAD datum (30 / 45 mm).
  const rideHeightF = Number.isFinite(source.rideHeightF)
    ? clamp(source.rideHeightF, NUM_LIMITS.rideHeightF[0], NUM_LIMITS.rideHeightF[1])
    : DESIGN_RIDE_HEIGHT_F;
  const rideHeightR = Number.isFinite(source.rideHeightR)
    ? clamp(source.rideHeightR, NUM_LIMITS.rideHeightR[0], NUM_LIMITS.rideHeightR[1])
    : DESIGN_RIDE_HEIGHT_R;
  const dhF = (rideHeightF - DESIGN_RIDE_HEIGHT_F) / 1000;
  const dhR = (rideHeightR - DESIGN_RIDE_HEIGHT_R) / 1000;
  const designHeave = 0.5 * (dhF + dhR);
  const designPitch = (dhF === 0 && dhR === 0) ? 0 : Math.atan2(dhF - dhR, dims.L);
  const designCornerY = [dhF, dhF, dhR, dhR];

  const bumpStopGapF = Number.isFinite(source.bumpStopGapF)
    ? clamp(source.bumpStopGapF, NUM_LIMITS.bumpStopGapF[0], NUM_LIMITS.bumpStopGapF[1])
    : DEFAULTS.bumpStopGapF;
  const bumpStopGapR = Number.isFinite(source.bumpStopGapR)
    ? clamp(source.bumpStopGapR, NUM_LIMITS.bumpStopGapR[0], NUM_LIMITS.bumpStopGapR[1])
    : DEFAULTS.bumpStopGapR;

  // Effective CG height above road at the static ride-height design pose.
  const cgDesignY = hCG + designHeave + xCG * Math.sin(designPitch);

  // Vertical gravity line through the CG intersected with the road plane.
  const t = -cgDesignY / frame.gravityLocal.y;
  const px = xCG + t * frame.gravityLocal.x;
  const pz = zCG + t * frame.gravityLocal.z;

  const wheels = [
    { key: 'FL', zh: '左前', x: dims.xF, z: -dims.zF, axle: 'front', side: 'left', zSign: -1 },
    { key: 'FR', zh: '右前', x: dims.xF, z: dims.zF, axle: 'front', side: 'right', zSign: 1 },
    { key: 'RL', zh: '左后', x: dims.xR, z: -dims.zR, axle: 'rear', side: 'left', zSign: -1 },
    { key: 'RR', zh: '右后', x: dims.xR, z: dims.zR, axle: 'rear', side: 'right', zSign: 1 }
  ];

  // Design corner loads at the level design attitude.
  const frontPct = source.frontWeightPct / 100;
  const frontAxle = totalWeight * frontPct;
  const rearAxle = totalWeight - frontAxle;
  const rightShareF = clamp(0.5 + zCG / dims.tf, 0.02, 0.98);
  const rightShareR = clamp(0.5 + zCG / dims.tr, 0.02, 0.98);
  const baseLoads = [
    frontAxle * (1 - rightShareF),
    frontAxle * rightShareF,
    rearAxle * (1 - rightShareR),
    rearAxle * rightShareR
  ];

  const k = wheels.map((wheel) => (wheel.axle === 'front' ? source.wheelRateF : source.wheelRateR) * 1000);
  const arbRate = {
    front: (source.arbFront / 100) * ARB_MAX_RATE.front,
    rear: (source.arbRear / 100) * ARB_MAX_RATE.rear
  };
  const arbRollStiffness = arbRate.front * dims.tf * dims.tf + arbRate.rear * dims.tr * dims.tr;

  let sumK = 0;
  let sumKX = 0;
  let sumKZ = 0;
  let sumKXX = 0;
  let sumKXZ = 0;
  let sumKZZ = 0;
  wheels.forEach((wheel, i) => {
    const ki = k[i];
    sumK += ki;
    sumKX += ki * wheel.x;
    sumKZ += ki * wheel.z;
    sumKXX += ki * wheel.x * wheel.x;
    sumKXZ += ki * wheel.x * wheel.z;
    sumKZZ += ki * wheel.z * wheel.z;
  });

  const b0 = baseLoads.reduce((a, v) => a + v, 0) - totalNormal;
  const b1 = baseLoads.reduce((a, v, i) => a + v * wheels[i].x, 0) - totalNormal * px;
  const b2 = baseLoads.reduce((a, v, i) => a + v * wheels[i].z, 0) - totalNormal * pz;

  const A = [
    [sumK, sumKX, -sumKZ],
    [sumKX, sumKXX, -sumKXZ],
    [sumKZ, sumKXZ, -sumKZZ - arbRollStiffness]
  ];
  const solved = solve3(A, [b0, b1, b2]) || [0, 0, 0];
  let heave = designHeave + solved[0];
  let pitch = designPitch + solved[1];
  let roll = solved[2];

  const dampingRatio = {
    front: clamp(Number.isFinite(source.dampingF) ? source.dampingF : DEFAULTS.dampingF, 0.02, 1.5),
    rear: clamp(Number.isFinite(source.dampingR) ? source.dampingR : DEFAULTS.dampingR, 0.02, 1.5)
  };
  const cornerMass = baseLoads.map((value) => value / GRAVITY);
  const criticalDamping = k.map((ki, i) => 2 * Math.sqrt(ki * Math.max(cornerMass[i], 1e-6)));
  const damperRateWheel = k.map((ki, i) => {
    const ratio = wheels[i].axle === 'front' ? dampingRatio.front : dampingRatio.rear;
    return ratio * criticalDamping[i];
  });

  const cornerGeometry = suspensionBuild({ dims, wheels });
  const designQuat = designPitch === 0
    ? new THREE.Quaternion()
    : new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), designPitch);
  const designBodyPos = { x: 0, y: designHeave, z: 0 };
  const designLevel = cornerGeometry.corners.map((corner) =>
    suspSolveCorner(corner, designBodyPos, designQuat, 0, null, true));
  const cornerRatio = designLevel.map((solution) => {
    if (solution.motionRatio != null && Number.isFinite(solution.motionRatio) && Math.abs(solution.motionRatio) > 1e-3) {
      return solution.motionRatio;
    }
    return 0.5;
  });
  const motionRatio = {
    front: (Math.abs(cornerRatio[0]) + Math.abs(cornerRatio[1])) / 2,
    rear: (Math.abs(cornerRatio[2]) + Math.abs(cornerRatio[3])) / 2
  };
  const cornerDThetaDy = designLevel.map((solution, i) => {
    if (solution.dThetaDy != null && Number.isFinite(solution.dThetaDy) && Math.abs(solution.dThetaDy) > 1e-3) {
      return solution.dThetaDy;
    }
    return wheels[i].axle === 'front' ? 9.7 : 9.8;
  });
  const torsionRatio = {
    front: (Math.abs(cornerDThetaDy[0]) + Math.abs(cornerDThetaDy[1])) / 2,
    rear: (Math.abs(cornerDThetaDy[2]) + Math.abs(cornerDThetaDy[3])) / 2
  };
  // P2-3: Central-difference linkage curvature d²θ/dy² at the design ride-height
  // pose. Because F_spring(y) = -K_tb·(θ(y) - θ_ref)·θ'(y), differentiating at y0
  // gives k_eff = K_tb·(θ')² - N_0·(θ''/θ'). Compensating the preload × curvature
  // term keeps the actual tangent wheel rate aligned with wheelRateF/R across
  // all legal ride heights, spring rates and fuel loads.
  const cornerD2ThetaDy2 = designLevel.map((solution, i) => {
    if (!solution || !solution.ok || !Number.isFinite(solution.dThetaDy)) return 0;
    const eps = 1e-4;
    const corner = cornerGeometry.corners[i];
    const hi = suspSolveCorner(corner, { x: 0, y: designHeave + eps, z: 0 }, designQuat, 0, solution.seed, true);
    const lo = suspSolveCorner(corner, { x: 0, y: designHeave - eps, z: 0 }, designQuat, 0, solution.seed, true);
    if (hi.ok && lo.ok && Number.isFinite(hi.dThetaDy) && Number.isFinite(lo.dThetaDy)) {
      return (hi.dThetaDy - lo.dThetaDy) / (2 * eps);
    }
    return 0;
  });
  const springRateCoil = k.map((ki, i) => ki / Math.pow(cornerRatio[i], 2));
  const torsionBarRate = k.map((ki, i) => {
    const dth = cornerDThetaDy[i];
    const curvTerm = baseLoads[i] * (cornerD2ThetaDy2[i] / dth);
    const effectiveWheelRate = Math.max(ki * 0.25, ki + curvTerm);
    return effectiveWheelRate / (dth * dth);
  });
  const torsionBarRateDeg = torsionBarRate.map((rate) => rate * DEG);
  const damperRateShaft = damperRateWheel.map((ci, i) => ci / Math.pow(cornerRatio[i], 2));
  const springDesign = designLevel.map((solution, i) => {
    const dLdDelta = -cornerRatio[i];
    const ratio = Math.abs(cornerRatio[i]) > 1e-3 ? cornerRatio[i] : 0.5;
    const length0 = solution.coilLength;
    const refLength = length0 + baseLoads[i] / (springRateCoil[i] * ratio);
    const dThetaDy = cornerDThetaDy[i];
    const d2ThetaDy2 = cornerD2ThetaDy2[i];
    const rockerAngle0 = solution.rockerAngle;
    const torsionRate = torsionBarRate[i];
    const refAngle = rockerAngle0 + baseLoads[i] / (torsionRate * dThetaDy);
    return {
      length0,
      refLength,
      motionRatio: cornerRatio[i],
      dLdDelta,
      rockerAngle0,
      dThetaDy,
      d2ThetaDy2,
      refAngle,
      torsionRate,
      torsionRateDeg: torsionBarRateDeg[i],
      coilRate: springRateCoil[i],
      coilDamping: damperRateShaft[i],
      designCornerY: designCornerY[i],
      bumpStopGap: (wheels[i].axle === 'front' ? bumpStopGapF : bumpStopGapR) / 1000
    };
  });

  // Geometric static equilibrium refined against the same torsion-bar mechanism forces.
  const staticSeeds = [null, null, null, null];
  const evaluateStatic = (h, p, r) => {
    const quat = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(0, 0, 1), p)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), r));
    const bodyPos = { x: 0, y: h, z: 0 };
    const cornerY = wheels.map((wheel) => h + wheel.x * p - wheel.z * r);
    const arb = [0, 0, 0, 0];
    for (const pair of [[0, 1], [2, 3]]) {
      const rate = arbRate[wheels[pair[0]].axle] || 0;
      const delta = cornerY[pair[0]] - cornerY[pair[1]];
      arb[pair[0]] = -rate * delta;
      arb[pair[1]] = rate * delta;
    }
    const rockerAngles = [0, 0, 0, 0];
    const raw = cornerGeometry.corners.map((corner, i) => {
      const solution = suspSolveCorner(corner, bodyPos, quat, 0, staticSeeds[i], true);
      staticSeeds[i] = solution.seed;
      rockerAngles[i] = solution.rockerAngle;
      const sTh = (solution.dThetaDy != null && Number.isFinite(solution.dThetaDy))
        ? solution.dThetaDy
        : springDesign[i].dThetaDy;
      const spring = -springDesign[i].torsionRate * (solution.rockerAngle - springDesign[i].refAngle) * sTh;
      return spring + arb[i];
    });
    const sum = raw.reduce((acc, value) => acc + value, 0);
    const mx = raw.reduce((acc, value, i) => acc + value * wheels[i].x, 0);
    const mz = raw.reduce((acc, value, i) => acc + value * wheels[i].z, 0);
    return { raw, arb, cornerY, rockerAngles, sum, mx, mz };
  };
  {
    const target = [totalNormal, totalNormal * px, totalNormal * pz];
    for (let iter = 0; iter < 6; iter += 1) {
      const evaluation = evaluateStatic(heave, pitch, roll);
      const residual = [evaluation.sum - target[0], evaluation.mx - target[1], evaluation.mz - target[2]];
      if (Math.max(Math.abs(residual[0]), Math.abs(residual[1]), Math.abs(residual[2])) < 1e-7) break;
      const hStep = 1e-4;
      const aStep = 1e-5;
      const eh = evaluateStatic(heave + hStep, pitch, roll);
      const ep = evaluateStatic(heave, pitch + aStep, roll);
      const er = evaluateStatic(heave, pitch, roll + aStep);
      const J = [
        [(eh.sum - evaluation.sum) / hStep, (ep.sum - evaluation.sum) / aStep, (er.sum - evaluation.sum) / aStep],
        [(eh.mx - evaluation.mx) / hStep, (ep.mx - evaluation.mx) / aStep, (er.mx - evaluation.mx) / aStep],
        [(eh.mz - evaluation.mz) / hStep, (ep.mz - evaluation.mz) / aStep, (er.mz - evaluation.mz) / aStep]
      ];
      const delta = solve3(J, [-residual[0], -residual[1], -residual[2]]);
      if (!delta) break;
      heave += clamp(delta[0], -0.01, 0.01);
      pitch += clamp(delta[1], -0.005, 0.005);
      roll += clamp(delta[2], -0.005, 0.005);
    }
  }
  const staticState = evaluateStatic(heave, pitch, roll);
  const cornerY = staticState.cornerY;
  const torsionTwistDeg = staticState.rockerAngles.map((angle, i) => (angle - springDesign[i].rockerAngle0) * RAD);
  const arbForce = staticState.arb;
  const arbMoment = arbForce.reduce((acc, value, i) => acc + value * wheels[i].z, 0);
  const rawLoads = staticState.raw;
  const loads = rawLoads.map((value) => Math.max(0, value));
  const minRawLoad = Math.min(...rawLoads);
  const liftedCount = rawLoads.filter((value) => value < -1e-6).length;

  const sumLoads = loads.reduce((a, v) => a + v, 0);
  const frontLoad = loads[0] + loads[1];
  const rearLoad = loads[2] + loads[3];
  const leftLoad = loads[0] + loads[2];
  const rightLoad = loads[1] + loads[3];
  const maxLoad = Math.max(...loads);
  const minLoad = Math.min(...loads);
  const normalMomentX = loads.reduce((a, v, i) => a + v * wheels[i].x, 0);
  const normalMomentZ = loads.reduce((a, v, i) => a + v * wheels[i].z, 0);
  const forceError = Math.abs(rawLoads.reduce((a, v) => a + v, 0) - totalNormal);
  const momentXError = Math.abs(rawLoads.reduce((a, v, i) => a + v * wheels[i].x, 0) - totalNormal * px);
  const momentZError = Math.abs(rawLoads.reduce((a, v, i) => a + v * wheels[i].z, 0) - totalNormal * pz);
  const frictionOk = frame.beta <= Math.atan(surfaceGrip) + 1e-9;

  const levelLoads = baseLoads.slice();
  const levelFront = levelLoads[0] + levelLoads[1];
  const levelRear = levelLoads[2] + levelLoads[3];
  const levelLeft = levelLoads[0] + levelLoads[2];
  const levelRight = levelLoads[1] + levelLoads[3];

  const inertia = computeBodyInertia(source, dims);
  const heaveStiffness = sumK;
  const rollStiffnessSpring = wheels.reduce((acc, wheel, i) => acc + k[i] * Math.pow(wheel.z - zCG, 2), 0);
  const rollStiffness = rollStiffnessSpring + arbRollStiffness;
  const pitchStiffness = wheels.reduce((acc, wheel, i) => acc + k[i] * Math.pow(wheel.x - xCG, 2), 0);
  const frontRollStiffness = 0.5 * k[0] * dims.tf * dims.tf + arbRate.front * dims.tf * dims.tf;
  const rearRollStiffness = 0.5 * k[2] * dims.tr * dims.tr + arbRate.rear * dims.tr * dims.tr;
  const frontRollStiffnessPct = (frontRollStiffness / Math.max(frontRollStiffness + rearRollStiffness, 1e-9)) * 100;
  const criticalHeave = 2 * Math.sqrt(Math.max(heaveStiffness * mass, 1e-9));
  const frequencies = {
    heave: Math.sqrt(Math.max(heaveStiffness / mass, 0)) / (2 * Math.PI),
    roll: Math.sqrt(Math.max(rollStiffness / inertia.Ixx, 0)) / (2 * Math.PI),
    pitch: Math.sqrt(Math.max(pitchStiffness / inertia.Izz, 0)) / (2 * Math.PI)
  };
  const heaveDampingRatio = damperRateWheel.reduce((acc, value) => acc + value, 0) / criticalHeave;

  const denom = sumLoads > 1e-9 ? sumLoads : 1;
  const frontShare = frontLoad / denom;
  const leftShare = leftLoad / denom;
  const aero = (typeof aeroConfigFromSource === 'function')
    ? aeroConfigFromSource(source, dims)
    : (() => {
      const refClA = clamp(Number.isFinite(source.aeroRefClA) ? source.aeroRefClA : DEFAULTS.aeroRefClA, NUM_LIMITS.aeroRefClA[0], NUM_LIMITS.aeroRefClA[1]);
      const refCdA = clamp(Number.isFinite(source.aeroRefCdA) ? source.aeroRefCdA : DEFAULTS.aeroRefCdA, NUM_LIMITS.aeroRefCdA[0], NUM_LIMITS.aeroRefCdA[1]);
      const aeroLevel = clamp(Number.isFinite(source.aeroLevel) ? source.aeroLevel : DEFAULTS.aeroLevel, NUM_LIMITS.aeroLevel[0], NUM_LIMITS.aeroLevel[1]);
      const aeroBalancePct = clamp(Number.isFinite(source.aeroBalance) ? source.aeroBalance : DEFAULTS.aeroBalance, NUM_LIMITS.aeroBalance[0], NUM_LIMITS.aeroBalance[1]);
      const w = aeroLevel / 100;
      const clA = refClA * w;
      const cdA = refCdA * (0.55 + 0.45 * w);
      const frontShareAero = aeroBalancePct / 100;
      const xCoP = (frontShareAero - 0.5) * dims.L;
      return {
        enabled: true,
        rho: 1.225,
        refClA,
        refCdA,
        clA,
        cdA,
        aeroLevel,
        aeroBalancePct,
        frontShare: frontShareAero,
        xCoP,
        yCoP: hCG,
        zCoP: 0,
        copBody: { x: xCoP, y: hCG, z: 0 }
      };
    })();
  const v300 = 300 / 3.6;
  const q300 = 0.5 * (Number.isFinite(aero.rho) ? aero.rho : 1.225) * v300 * v300;
  const staticFeatures = {
    frontWeightPct: source.frontWeightPct,
    frontRollStiffnessPct,
    aeroBalancePct: aero.aeroBalancePct,
    aeroLevel: aero.aeroLevel,
    aeroClA: aero.clA,
    aeroCdA: aero.cdA,
    downforceAt300N: q300 * aero.clA,
    dragAt300N: q300 * aero.cdA,
    frequencies: Object.assign({}, frequencies),
    heaveDampingRatio,
    dampingRatio: Object.assign({}, dampingRatio),
    rideHeightStaticMm: { front: rideHeightF, rear: rideHeightR },
    bumpStopGapMm: { front: bumpStopGapF, rear: bumpStopGapR }
  };

  return {
    source,
    geometryRevision: geometryRevisionFor(source),
    geometrySignature: geometrySignature(source),
    dims,
    frame,
    mass,
    totalWeight,
    totalNormal,
    xCG,
    zCG,
    hCG,
    px,
    pz,
    projection: { x: px, z: pz, dx: px - xCG, dz: pz - zCG },
    wheels,
    baseLoads,
    levelLoads,
    level: {
      loads: levelLoads,
      front: levelFront,
      rear: levelRear,
      left: levelLeft,
      right: levelRight
    },
    springType: 'torsion-bar',
    springRates: k,
    cornerMass,
    dampingRatio,
    criticalDamping,
    damperRateWheel,
    damperRateShaft,
    springRateCoil,
    motionRatio,
    torsionRatio,
    torsionBarRate,
    torsionBarRateDeg,
    torsionTwistDeg,
    suspension: {
      corners: cornerGeometry.corners,
      design: springDesign
    },
    inertia,
    stiffness: {
      heave: heaveStiffness,
      rollSpring: rollStiffnessSpring,
      roll: rollStiffness,
      pitch: pitchStiffness,
      rollFront: frontRollStiffness,
      rollRear: rearRollStiffness
    },
    frontRollStiffnessPct,
    rideHeightStaticMm: { front: rideHeightF, rear: rideHeightR },
    bumpStopGapMm: { front: bumpStopGapF, rear: bumpStopGapR },
    designPose: { heave: designHeave, pitch: designPitch, roll: 0 },
    designCornerY,
    frequencies,
    heaveDampingRatio,
    arbRate,
    arbMaxRate: ARB_MAX_RATE,
    arbRollStiffness,
    arbMoment,
    arbForce,
    arbBladeAngleDeg: {
      front: Math.acos(Math.sqrt(clamp(source.arbFront / 100, 0, 1))) * RAD,
      rear: Math.acos(Math.sqrt(clamp(source.arbRear / 100, 0, 1))) * RAD
    },
    heave,
    pitch,
    roll,
    referencePoint: { x: 0, y: heave, z: 0 },
    poseDeg: {
      pitch: pitch * RAD,
      roll: roll * RAD
    },
    cornerY,
    travelMm: cornerY.map((y) => -y * 1000),
    rawLoads,
    loads,
    liftedCount,
    minRawLoad,
    sumLoads,
    frontLoad,
    rearLoad,
    leftLoad,
    rightLoad,
    maxLoad,
    minLoad,
    frontShare,
    rearShare: 1 - frontShare,
    leftShare,
    rightShare: 1 - leftShare,
    normalMomentX,
    normalMomentZ,
    forceError,
    momentXError,
    momentZError,
    frictionOk,
    frictionDemand: frame.frictionDemand,
    frictionCapacity: surfaceGrip,
    equilibriumOk: forceError < 0.05 && momentXError < 0.05 && momentZError < 0.05,
    contactOk: liftedCount === 0 && minLoad > 0.01,
    cgBody: { x: xCG, y: hCG, z: zCG },
    aero,
    contactPoints: wheels.map((wheel) => ({ x: wheel.x, y: 0, z: wheel.z })),
    wheelCenters: wheels.map((wheel) => ({ x: wheel.x, y: dims.R, z: wheel.z })),
    staticFeatures
  };
}

/** Level-road reference with the current setup, independent of current tilt. */
function computeLevelReference(source = state) {
  return computeStatic(Object.assign({}, source, { slope: 0, bank: 0 }));
}

function formatInt(value) {
  if (!Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

function formatFixed(value, digits = 1) {
  if (!Number.isFinite(value)) return '—';
  return Number(value).toFixed(digits);
}

function formatSigned(value, digits = 1) {
  if (!Number.isFinite(value)) return '—';
  const eps = 0.5 * Math.pow(10, -digits);
  const clean = Math.abs(value) < eps ? 0 : value;
  const fixed = Number(clean).toFixed(digits);
  return (clean > 0 ? '+' : '') + fixed;
}

function formatLoadValue(newtons, units = state.units) {
  if (!Number.isFinite(newtons)) return '—';
  if (units === 'kg') return formatFixed(newtons / GRAVITY, 1);
  return formatInt(newtons);
}

function loadUnitLabel(units = state.units) {
  return units === 'kg' ? 'kg' : 'N';
}

function massEquivalentKg(newtons) {
  return newtons / GRAVITY;
}

function frictionUtilization(model) {
  const capacity = Math.max(1e-9, model.frictionCapacity);
  return model.frictionDemand / capacity;
}

function runSelfTests(source = state) {
  const tests = [];
  const record = (name, ok, detail) => tests.push({ name, ok, detail });
  const level = computeStatic(Object.assign({}, source, { slope: 0, bank: 0 }));
  const slope = computeStatic(Object.assign({}, source, { slope: 7, bank: 0 }));
  const bank = computeStatic(Object.assign({}, source, { slope: 0, bank: 7 }));

  const levelSum = level.loads.reduce((a, v) => a + v, 0);
  record('水平总法向力 = mg', Math.abs(levelSum - level.totalWeight) < 0.05, `${formatInt(levelSum)} N`);

  const frontRatio = level.frontLoad / level.totalWeight * 100;
  record('水平前轴荷比 = 质心设定', Math.abs(frontRatio - source.frontWeightPct) < 0.005, `${frontRatio.toFixed(2)} %`);

  const lateralSource = Object.assign({}, source, { slope: 0, bank: 0, cgLateral: 0.06 });
  const lateral = computeStatic(lateralSource);
  const lateralMoment = lateral.loads.reduce((acc, value, i) => acc + value * lateral.wheels[i].z, 0);
  const lateralExpected = lateral.totalWeight * 0.06;
  record(
    '水平横向载荷跟随质心',
    Math.abs(lateralMoment - lateralExpected) < 0.05 && lateral.rightLoad > lateral.leftLoad,
    `横向矩 ${lateralMoment.toFixed(2)} N·m`
  );

  record('倾斜总法向力 = mg cosβ', Math.abs(slope.sumLoads - slope.totalNormal) < 0.05, `${formatInt(slope.totalNormal)} N`);
  record('倾斜力矩平衡', slope.momentXError < 0.05 && slope.momentZError < 0.05, `${slope.momentXError.toExponential(1)} N·m`);

  const slopeRearGain = slope.rearLoad - level.rearLoad;
  record('上坡时载荷后移', slopeRearGain > 0.1, `后轴 +${formatInt(slopeRearGain)} N`);

  const bankRightGain = bank.rightLoad - level.rightLoad;
  record('右倾时载荷右移', bankRightGain > 0.1, `右轮 +${formatInt(bankRightGain)} N`);

  const doubled = computeStatic(Object.assign({}, source, { slope: 0, bank: 0, mass: source.mass * 2 }));
  const massDelta = Math.max(...doubled.loads.map((value, i) => Math.abs(value - level.loads[i] * 2)));
  record('质量缩放保持载荷比例', massDelta < 1e-6, `Δmax ${massDelta.toExponential(1)} N`);

  const levelFullArb = computeStatic(Object.assign({}, source, {
    slope: 0,
    bank: 0,
    arbFront: 100,
    arbRear: 100
  }));
  const arbLevelDelta = Math.max(...levelFullArb.loads.map((value, i) => Math.abs(value - level.loads[i])));
  record('水平路面防倾杆无预载', arbLevelDelta < 1e-6, `Δmax ${arbLevelDelta.toExponential(1)} N`);

  const bankNoArb = computeStatic(Object.assign({}, source, {
    slope: 0,
    bank: 7,
    arbFront: 0,
    arbRear: 0
  }));
  const bankFullArb = computeStatic(Object.assign({}, source, {
    slope: 0,
    bank: 7,
    arbFront: 100,
    arbRear: 100
  }));
  const rollDrop = Math.abs(bankNoArb.poseDeg.roll) - Math.abs(bankFullArb.poseDeg.roll);
  record(
    '防倾杆降低侧倾角',
    rollDrop > 1e-4 && bankFullArb.momentZError < 0.05,
    `${formatSigned(bankNoArb.poseDeg.roll, 3)}° → ${formatSigned(bankFullArb.poseDeg.roll, 3)}°`
  );

  const frontOnly = computeStatic(Object.assign({}, source, { slope: 0, bank: 7, arbFront: 100, arbRear: 0 }));
  const rearOnly = computeStatic(Object.assign({}, source, { slope: 0, bank: 7, arbFront: 0, arbRear: 100 }));
  const frontOnlyFront = frontOnly.loads[1] - frontOnly.loads[0];
  const frontOnlyRear = frontOnly.loads[3] - frontOnly.loads[2];
  const rearOnlyFront = rearOnly.loads[1] - rearOnly.loads[0];
  const rearOnlyRear = rearOnly.loads[3] - rearOnly.loads[2];
  const arbMomentOk = Math.abs(frontOnly.normalMomentZ - frontOnly.totalNormal * frontOnly.pz) < 0.05 &&
    Math.abs(rearOnly.normalMomentZ - rearOnly.totalNormal * rearOnly.pz) < 0.05;
  record(
    '防倾杆前后分配侧倾载荷转移',
    frontOnlyFront > rearOnlyFront + 5 && frontOnlyRear < rearOnlyRear - 5 && arbMomentOk,
    `前 ${formatFixed(frontOnlyFront, 0)} → ${formatFixed(rearOnlyFront, 0)} N`
  );

  const lowMu = computeStatic(Object.assign({}, source, { slope: 10, bank: 10, friction: 0.2 }));
  record(
    '低附着工况触发附着警告',
    lowMu.frictionOk === false && lowMu.frictionDemand > 0.2,
    `μreq ${lowMu.frictionDemand.toFixed(3)} / 0.20`
  );

  const lift = computeStatic(Object.assign({}, source, {
    slope: 35,
    bank: 35,
    cgHeight: 0.9,
    cgLateral: 0.3,
    trackFront: 1.2,
    trackRear: 1.2
  }));
  record(
    '超包线输入触发负载荷保护',
    lift.liftedCount > 0 && lift.rawLoads.some((value) => value < 0) && lift.loads.every((value) => value >= 0) && lift.contactOk === false,
    `${lift.liftedCount} 轮卸载 · raw min ${formatFixed(lift.minRawLoad, 0)} N`
  );

  const contact = level.contactOk && slope.contactOk && bank.contactOk;
  record('常规工况四轮保持接地', contact, contact ? '4 / 4' : '出现离地');

  return tests;
}

Object.assign(FS.core, {
  APP_VERSION,
  STORAGE_SCHEMA_VERSION,
  GRAVITY,
  DEG,
  RAD,
  CORNERS,
  CHASSIS_PRESETS,
  RIG_DEFAULTS,
  RIG_CONFIG,
  DEFAULTS,
  PLAYBACK_RATES,
  normalizePlaybackRate,
  NUM_LIMITS,
  state,
  cloneState,
  cloneRigConfig,
  flatFromRig,
  syncFlatFromRig,
  syncRigFromFlat,
  applyRigPatch,
  sanitizeState,
  loadPersistedState,
  persistState,
  persistRigLayers,
  computeDims,
  computeBodyInertia,
  computeRoadFrame,
  computeStatic,
  computeLevelReference,
  runSelfTests
});

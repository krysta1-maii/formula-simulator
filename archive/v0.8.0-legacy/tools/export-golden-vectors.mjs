#!/usr/bin/env node
/*
 * FS-01 v0.8.0 deterministic golden-vector exporter.
 *
 * The output directory is a content-addressed, language-neutral snapshot.  No
 * wall-clock, host, output-path or timing information is written.  The Rust
 * parity reader is intentionally implemented separately.
 */
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  statSync, writeFileSync
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_VERSION, ROOT, loadPhysics, makeSetup, mulberry32 } from './audit/_harness.mjs';

const BASELINE_COMMIT = '3ef35ad';
const BASE_SEED = 20261031;
const FORMAT_VERSION = 1;
const SIM_STEPS = 3000;
const DEFAULT_OUT = 'crates/fs01-parity-cli/golden/v0.8.0';
const PHYSICS_FILES = [
  'src/js/00-core.js',
  'src/js/02-excitation.js',
  'src/js/03-suspension.js',
  'src/js/04-tire.js',
  'src/js/05-body-dynamics.js',
  'src/js/06-driveline.js',
  'src/js/07-aero.js',
  'src/js/08-trim.js'
];
const CORNERS = ['FL', 'FR', 'RL', 'RR'];
const COMPOUNDS = ['C1', 'C3', 'C5', 'Inter'];
const MANEUVERS = [
  'launch', 'heavyBrake', 'trailBrake', 'stepSteer', 'chicaneFlick',
  'exitPower', 'aeroHeavyBrake', 'aeroHighSpeedKerb', 'aeroSlowSteer', 'aeroFastSteer'
];
const ROADS = ['kerbStrike', 'kerbSawtooth', 'heaveSweep', 'rollWarp'];
const IMPULSES = ['impulseHeave', 'impulseRoll', 'impulsePitch'];
const RANDOM_STATIC_EXCITATIONS = [
  'kerbStrike', 'kerbSawtooth', 'heaveSweep', 'rollWarp',
  'impulseHeave', 'impulseRoll', 'impulsePitch'
];
const RANDOM_CRUISE_EXCITATIONS = MANEUVERS.filter((kind) => kind !== 'launch');
const MAGIC = Buffer.from('FS01GV01', 'ascii');
const CANONICAL_NAN_BITS = 0x7ff8000000000000n;

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalNumber(value) {
  if (Number.isNaN(value)) return { $f64: 'NaN' };
  if (value === Infinity) return { $f64: '+Infinity' };
  if (value === -Infinity) return { $f64: '-Infinity' };
  if (value === 0 && Object.is(value, -0)) return { $f64: '-0' };
  return value;
}

function canonicalize(value) {
  if (typeof value === 'number') return canonicalNumber(value);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value)) return Array.from(value, canonicalize);
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) throw new Error('undefined is not canonical JSON: ' + key);
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  throw new Error('unsupported canonical JSON value: ' + String(value));
}

function canonicalStringify(value) {
  return JSON.stringify(canonicalize(value));
}

function clonePlain(value) {
  if (typeof value === 'number' || value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value)) return Array.from(value, clonePlain);
  if (Array.isArray(value)) return value.map(clonePlain);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = clonePlain(value[key]);
    return out;
  }
  throw new Error('cannot clone value: ' + String(value));
}

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function isRootOrInside(root, candidate) {
  return relative(root, candidate) === '' || isInside(root, candidate);
}

function nearestExistingAncestor(candidate) {
  let current = candidate;
  for (;;) {
    try {
      lstatSync(current);
      return current;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    const parent = dirname(current);
    if (parent === current) throw new Error('no existing ancestor for --out: ' + candidate);
    current = parent;
  }
}

function parseOut(argv) {
  let out = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      if (!argv[i + 1]) throw new Error('--out requires a directory');
      out = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node tools/export-golden-vectors.mjs [--out DIRECTORY]\n');
      process.exit(0);
    } else {
      throw new Error('unknown argument: ' + arg);
    }
  }
  return prepareOutputDirectory(ROOT, out);
}

export function prepareOutputDirectory(root, out) {
  const rootLexical = resolve(root);
  const rootReal = realpathSync(root);
  const resolved = resolve(rootLexical, out);
  if (!isInside(rootLexical, resolved)) throw new Error('--out must name a non-root directory inside the workspace');

  // Check the nearest existing ancestor before creating any directory.  An
  // intermediate symlink may point outside the workspace even when the lexical
  // output path itself appears contained.
  const ancestor = nearestExistingAncestor(resolved);
  if (!statSync(ancestor).isDirectory()) throw new Error('--out ancestor must be a directory: ' + ancestor);
  const ancestorReal = realpathSync(ancestor);
  if (!isRootOrInside(rootReal, ancestorReal)) {
    throw new Error('--out existing ancestor resolves outside the workspace: ' + ancestor);
  }

  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('--out must be a real directory, not a file/symlink');
    if (readdirSync(resolved).length !== 0) throw new Error('--out directory must be empty: ' + resolved);
  } else {
    mkdirSync(resolved, { recursive: true });
  }
  const actual = realpathSync(resolved);
  if (!isInside(rootReal, actual)) throw new Error('--out resolves outside the workspace');
  return actual;
}

function enumForPath(path) {
  if (path.endsWith('/contact/mode') || path.endsWith('/contactNext/mode')) return ['HOLD', 'SLIP'];
  if (path.endsWith('/contact/branch') || path.endsWith('/contactNext/branch')) return ['parking', 'tire'];
  if (path.endsWith('/contact/reason') || path.endsWith('/contactNext/reason')) {
    return ['speed', 'yaw', 'slip', 'drive', 'wheel', 'lift', 'demand', 'static', 'cruise', 'corner'];
  }
  if (path.endsWith('/tire/status') || path.endsWith('/result/status')) return ['GRIP', 'LIFT', 'LOCK', 'SPIN', 'SLIDE'];
  if (path.endsWith('/coilSource')) return ['none', 'mechanism', 'fallback'];
  if (path.endsWith('/fallbackReason')) return ['frame', 'rocker', 'ratio'];
  if (path.endsWith('/motionRatioState')) return ['ok', 'unavailable'];
  if (path.endsWith('/corner') || path.endsWith('/key')) return CORNERS;
  if (path.endsWith('/compound')) return COMPOUNDS;
  if (path.endsWith('/seedMode')) return ['cold', 'warm'];
  if (path.endsWith('/regime')) return ['static', 'cruise', 'corner'];
  if (path.endsWith('/limitAxle')) return ['front', 'rear'];
  if (path.endsWith('/reason')) {
    return ['power', 'traction', 'residual', 'lift', 'unsupported', 'grip', 'steer'];
  }
  if (path.endsWith('/springType')) return ['torsion-bar'];
  return null;
}

function unitForPath(path) {
  const has = (regex) => regex.test(path);
  if (has(/\/(classIndex|caseIndex|roadIndex|cornerIndex|family|relaxationStep|step|sampleStep|rowIndex|liftedCount|changes|dwell|lastChangeStep|iterations|branch|value)$/)) return '1';
  if (has(/\/(qw|qx|qy|qz)$/) || has(/\/wheelQuat\/[xyzw]$/)) return '1';
  if (has(/\/(wx|wy|wz)$/)) return 'rad/s';
  if (has(/\/(active|done|hasRoad|enabled|converged|feasible|ok|finite|holding|sliding|boundary|recovered|solverDegraded|solverFailed|equilibriumOk|contactOk|frictionOk|bottomed|braking|driving|speedHold)$/)) return '1';
  if (has(/\/frequencies\/(heave|roll|pitch)$/)) return 'Hz';
  if (has(/\/suspension\/design\/\d+\/(length0|refLength|designCornerY|bumpStopGap)$/)) return 'm';
  if (has(/\/suspension\/design\/\d+\/(motionRatio|dLdDelta)$/)) return '1';
  if (has(/\/suspension\/design\/\d+\/(rockerAngle0|refAngle)$/)) return 'rad';
  if (has(/\/suspension\/design\/\d+\/dThetaDy$/) || has(/\/dThetaDy$/)) return 'rad/m';
  if (has(/\/d2ThetaDy2$/)) return 'rad/m^2';
  if (has(/\/suspension\/design\/\d+\/d2ThetaDy2$/)) return 'rad/m^2';
  if (has(/\/suspension\/design\/\d+\/torsionRateDeg$/)) return 'N*m/deg';
  if (has(/\/suspension\/design\/\d+\/torsionRate$/)) return 'N*m/rad';
  if (has(/\/suspension\/design\/\d+\/coilRate$/)) return 'N/m';
  if (has(/\/suspension\/design\/\d+\/coilDamping$/)) return 'N*s/m';
  if (has(/\/(torsionRatio)(\/front|\/rear)$/)) return 'rad/m';
  if (has(/\/torsionBarRateDeg\/\d+$/)) return 'N*m/deg';
  if (has(/\/torsionBarRate\/\d+$/)) return 'N*m/rad';
  if (has(/\/torsionTwistDeg\/\d+$/) || has(/\/arbBladeAngleDeg\/(front|rear)$/) || has(/\/poseDeg\/(pitch|roll)$/)) return 'deg';
  if (has(/\/(springRates|springRateCoil)\/\d+$/) || has(/\/(arbRate|arbMaxRate)\/(front|rear)$/)) return 'N/m';
  if (has(/\/arbRollStiffness$/)) return 'N*m/rad';
  if (has(/\/inertia\/(Ixx|Iyy|Izz)$/) || has(/\/wheelInertia$/)) return 'kg*m^2';
  if (has(/\/stiffness\/heave$/)) return 'N/m';
  if (has(/\/stiffness\/(rollSpring|roll|pitch|rollFront|rollRear)$/)) return 'N*m/rad';
  if (has(/\/(mass|dryMass|fuelMass)$/)) return 'kg';
  if (has(/\/cornerMass\/\d+$/)) return 'kg';
  if (has(/\/(totalWeight|totalNormal)$/)) return 'N';
  if (has(/\/(downforceFrontEqN|downforceRearEqN)$/)) return 'N';
  if (has(/\/(rawLoads|loads|levelLoads|baseLoads|arbForce|springF|damperF|arbF|bumpF)\/\d+$/)) return 'N';
  if (has(/\/(criticalDamping|damperRateWheel|damperRateShaft)\/\d+$/)) return 'N*s/m';
  if (has(/\/(frontLoad|rearLoad|leftLoad|rightLoad|maxLoad|minLoad|minRawLoad|sumLoads|sumNormal|normalN|downforceN|dragN|downforceAt300N|dragAt300N|fMax|fx|fy|forceRoadX|forceRoadZ|springForce|dampingForce|bumpStopForce|arbForce|rawForce|fPlus|fMinus|force)$/)) return 'N';
  if (has(/\/level\/(front|rear|left|right)$/)) return 'N';
  if (has(/\/(force|downforceRoad|dragRoad|drive|brakeCap|moment|normal|friction|impulse|aero)\/\d+$/)) {
    if (has(/\/(drive|brakeCap|moment|normal|friction|impulse|aero)\/\d+$/) && !has(/\/(force|downforceRoad|dragRoad)\/\d+$/)) return 'N*m';
    return 'N';
  }
  if (has(/\/(normalMomentX|normalMomentZ|momentXError|momentZError|arbMoment|maxDriveTorque|maxBrakeTorque|driveTorque|brakeTorqueCap|appliedBrake|tireFx)$/)) {
    if (has(/\/tireFx$/)) return 'N';
    return 'N*m';
  }
  if (has(/\/forceError$/)) return 'N';
  if (has(/\/ev\/(demand|capacity)$/)) return 'N';
  if (has(/\/(frictionDemand|frictionCapacity|friction|surfaceGrip|frontShare|rearShare|leftShare|rightShare|heaveDampingRatio|dampingRatio|inertiaScale|motionRatio|dLdDelta|usage|muEff|gripScale|kappaSS|sigmaYSS|nextKappa|nextSigmaY|prevKappa|prevSigmaY|kappa|sigmaY|kappaTarget|sigmaYTarget|progress|cosBeta|sinBeta|throttle|brake|throttleEff|brakeEff|trimThrottle|rearLateralSlip|cornerGuard|spinGuard|powerFactor|residual|dFxDomega)?$/)) {
    if (has(/\/dFxDomega$/)) return 'N*s';
    if (has(/\/residual$/) && has(/\/rocker\//)) return 'm';
    return '1';
  }
  if (has(/\/(frontWeightPct|frontRollStiffnessPct|aeroBalancePct|aeroBalance|aeroLevel|brakeBias|brakeBiasPct|arbFront|arbRear|errorPct)$/)) return '%';
  if (has(/\/(refClA|refCdA|clA|cdA|aeroClA|aeroCdA)$/)) return 'm^2';
  if (has(/\/(motionRatio|dampingRatio)\/(front|rear)$/)) return '1';
  if (has(/\/(kappa|sigmaY)\/\d+$/)) return '1';
  if (has(/\/rho$/)) return 'kg/m^3';
  if (has(/\/qBar$/)) return 'N/m^2';
  if (has(/\/(speedKph|defaultSpeedKph)$/)) return 'km/h';
  if (has(/\/(targetLatG|achievedLatG|maxLatG|accelLongG|accelLatG)$/)) return 'g';
  if (has(/\/(gravityWorld|gravityLocal)\/[xyz]$/)) return 'm/s^2';
  if (has(/\/(forward|normal|right)\/[xyz]$/)) return '1';
  if (has(/\/q\/([xyzw]|\d+)$/) || has(/\/(fwdX|fwdZ|rightX|rightZ)$/)) return '1';
  if (has(/\/(betaDeg|alphaDeg|steerDeg|yawDeg|slope|bank|slopeDeg|bankDeg)$/)) return 'deg';
  if (has(/\/(beta|betaRad|alphaRad|pitch|roll|yaw|angle|rockerAngle|rockerAngle0|refAngle|thL|thU|spin|wheelAngle)$/)) return 'rad';
  if (has(/\/wheelAngle\/\d+$/)) return 'rad';
  if (has(/\/(wheelOmega|omega|yawRate|omegaRoad)$/)) return 'rad/s';
  if (has(/\/(wheelOmega|omegaRoad)\/\d+$/)) return 'rad/s';
  if (has(/\/(travelMm|remainingGapMm|rideHeightMm|rideHeightStaticMm|bumpStopGapMm)/)) return 'mm';
  if (has(/\/(rideHeightF|rideHeightR|bumpStopGapF|bumpStopGapR)$/)) return 'mm';
  if (has(/\/(time|dt|duration|since)$/)) return 's';
  if (has(/\/(vLong|vLat|vWheel|vPatchX|vPatchZ|vDenX|roadVelY|cornerRelVelY|lengthDot|speed|planarSpeed|bodyForwardSpeed|targetSpeedMs|velocity)$/)) return 'm/s';
  if (has(/\/(roadVelY|slipVelocity|velocity)\/\d+$/)) return 'm/s';
  if (has(/\/(vx|vy|vz)$/)) return 'm/s';
  if (has(/\/(wheelRateF|wheelRateR|kF|kR)$/)) return 'N/mm';
  if (has(/\/(kEff|designWheelRate|effectiveWheelRate|curvatureLowerBound|coilRate)$/)) return 'N/m';
  if (has(/\/epsilon$/)) return 'm';
  if (has(/\/(coilDamping)$/)) return 'N*s/m';
  if (has(/\/(xCG|zCG|hCG|px|pz|heave|turnRadiusM|rackShift|coilLength|roadY|cornerRelY|wheelbase|wheelRadius|tireWidthF|tireWidthR|tireWidth|trackFront|trackRear|designCornerY|bumpStopGap|length0|refLength|xCoP|yCoP|zCoP|error)$/)) return 'm';
  if (has(/\/projection\/(x|z|dx|dz)$/)) return 'm';
  if (has(/\/referencePoint\/[xyz]$/)) return 'm';
  if (has(/\/finalState\/[xyz]$/)) return 'm';
  if (has(/\/(L|tf|tr|R|wF|wR|xF|xR|zF|zR)$/)) return 'm';
  if (has(/\/(cornerY|travelMm|roadY|cornerRelY|contact|wheelPos|wheelPosRoad|contactRoad|contactBody|wheelPosBody|pushPoint|refPos|copRoad|copBody|cgBody)\//)) {
    if (has(/\/travelMm\//)) return 'mm';
    if (has(/\/(refPos|copRoad|copBody|cgBody)\/[xyz]$/)) return 'm';
    return 'm';
  }
  if (has(/\/(refPos|copBody)\/[xyz]$/) || has(/\/cgBody\/[xyz]$/)) return 'm';
  if (has(/\/(x|y|z)$/) && has(/\/(dims|state|refPos|copBody|cgBody|pushPoint|contact|wheelPos)/)) return 'm';
  if (has(/\/atol$/) || has(/\/rtol$/)) return '1';
  return '';
}

function defaultInteger(path) {
  return /\/(step|stepCount|sampleStep|caseIndex|rowIndex|liftedCount|changes|dwell|lastChangeStep|iterations|branch)$/.test(path);
}

function flattenSchema(value, path, keys, columns, options) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) flattenSchema(value[i], path + '/' + i, keys.concat(String(i)), columns, options);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) flattenSchema(value[key], path + '/' + key, keys.concat(key), columns, options);
    return;
  }
  const enums = enumForPath(path);
  let kind = 'f64';
  if (enums) kind = 'enum';
  else if (typeof value === 'boolean') kind = 'bool';
  else if (defaultInteger(path)) kind = 'i32';
  const allowNull = value === null || Boolean(options.allowNull && options.allowNull(path));
  const allowNonFinite = Boolean(options.allowNonFinite && options.allowNonFinite(path));
  const tolerance = kind === 'f64' ? { atol: options.atol, rtol: options.rtol } : { atol: 0, rtol: 0 };
  columns.push({
    path, unit: kind === 'enum' || kind === 'bool' ? '1' : unitForPath(path), kind,
    ...(enums ? { values: enums } : {}),
    ...(allowNull ? { allowNull: true } : {}),
    ...(allowNonFinite ? { allowNonFinite: true } : {}),
    ...tolerance,
    _keys: keys
  });
}

function getKeys(object, keys) {
  let value = object;
  for (const key of keys) {
    if (value === null || value === undefined) return null;
    value = value[key];
  }
  return value === undefined ? null : value;
}

class GoldenTable {
  constructor(id, sample, options = {}) {
    this.id = id;
    this.options = { atol: 1e-12, rtol: 1e-12, ...options };
    this.columns = [];
    flattenSchema(sample, '', [], this.columns, this.options);
    if (this.columns.length === 0) throw new Error('empty table schema: ' + id);
    for (const column of this.columns) column.path = '/' + id + column.path;
    this.rows = [];
    this.tags = [];
    this.tagCounts = { null: 0, nan: 0, positiveInfinity: 0, negativeInfinity: 0 };
  }

  add(object) {
    const values = new Array(this.columns.length);
    const tags = new Uint8Array(this.columns.length);
    for (let i = 0; i < this.columns.length; i += 1) {
      const column = this.columns[i];
      const raw = getKeys(object, column._keys);
      if (raw === null || raw === undefined) {
        if (!column.allowNull) throw new Error(this.id + ' unexpected null at ' + column.path);
        values[i] = NaN;
        tags[i] = 1;
        this.tagCounts.null += 1;
      } else if (column.kind === 'enum') {
        const index = column.values.indexOf(raw);
        if (index < 0) throw new Error(this.id + ' unknown enum at ' + column.path + ': ' + String(raw));
        values[i] = index;
      } else if (column.kind === 'bool') {
        if (typeof raw !== 'boolean') throw new Error(this.id + ' non-boolean at ' + column.path);
        values[i] = raw ? 1 : 0;
      } else {
        if (typeof raw !== 'number') throw new Error(this.id + ' non-number at ' + column.path + ': ' + String(raw));
        if (column.kind === 'i32' && (!Number.isInteger(raw) || raw < -2147483648 || raw > 2147483647)) {
          throw new Error(this.id + ' non-i32 at ' + column.path + ': ' + String(raw));
        }
        values[i] = raw;
        if (!Number.isFinite(raw)) {
          if (!column.allowNonFinite) throw new Error(this.id + ' non-finite at ' + column.path);
          if (Number.isNaN(raw)) { tags[i] = 2; this.tagCounts.nan += 1; }
          else if (raw === Infinity) { tags[i] = 3; this.tagCounts.positiveInfinity += 1; }
          else { tags[i] = 4; this.tagCounts.negativeInfinity += 1; }
        }
      }
    }
    this.rows.push(values);
    this.tags.push(tags);
    return this.rows.length - 1;
  }

  header() {
    return {
      format: 'FS01GV01',
      table: this.id,
      rowOrder: 'row-major',
      endianness: 'little',
      columns: this.columns.map((column) => {
        const out = {};
        for (const key of Object.keys(column)) if (!key.startsWith('_')) out[key] = column[key];
        return out;
      })
    };
  }

  encode() {
    const headerBuffer = Buffer.from(canonicalStringify(this.header()), 'utf8');
    const dataOffset = Math.ceil((32 + headerBuffer.length) / 8) * 8;
    const valueBytes = this.rows.length * this.columns.length * 8;
    const hasTags = Object.values(this.tagCounts).some((count) => count > 0);
    const tagBytes = hasTags ? this.rows.length * this.columns.length : 0;
    const output = Buffer.allocUnsafe(dataOffset + valueBytes + tagBytes);
    output.fill(0, 0, dataOffset);
    MAGIC.copy(output, 0);
    output.writeUInt16LE(FORMAT_VERSION, 8);
    output.writeUInt16LE(hasTags ? 1 : 0, 10);
    output.writeUInt32LE(headerBuffer.length, 12);
    output.writeBigUInt64LE(BigInt(this.rows.length), 16);
    output.writeUInt32LE(this.columns.length, 24);
    output.writeUInt32LE(tagBytes, 28);
    headerBuffer.copy(output, 32);
    let offset = dataOffset;
    for (let r = 0; r < this.rows.length; r += 1) {
      for (let c = 0; c < this.columns.length; c += 1) {
        if (this.tags[r][c] === 1 || this.tags[r][c] === 2) output.writeBigUInt64LE(CANONICAL_NAN_BITS, offset);
        else output.writeDoubleLE(this.rows[r][c], offset);
        offset += 8;
      }
    }
    if (hasTags) {
      for (const row of this.tags) {
        for (const tag of row) output.writeUInt8(tag, offset++);
      }
    }
    return output;
  }
}

function verifyTableUnits(table) {
  const missing = table.columns.filter((column) => !column.unit || !column.unit.trim()).map((column) => column.path);
  if (missing.length) throw new Error(table.id + ' missing units: ' + missing.join(', '));
  const critical = [
    [/\/loads\/\d+$/, 'N'],
    [/\/rawLoads\/\d+$/, 'N'],
    [/\/cornerY\/\d+$/, 'm'],
    [/\/travelMm\/\d+$/, 'mm'],
    [/\/frequencies\/(heave|roll|pitch)$/, 'Hz'],
    [/\/torsionBarRate\/\d+$/, 'N*m/rad'],
    [/\/torsionBarRateDeg\/\d+$/, 'N*m/deg'],
    [/\/torsionRatio\/(front|rear)$/, 'rad/m'],
    [/\/suspension\/design\/\d+\/torsionRate$/, 'N*m/rad'],
    [/\/suspension\/design\/\d+\/torsionRateDeg$/, 'N*m/deg'],
    [/\/suspension\/design\/\d+\/dThetaDy$/, 'rad/m'],
    [/\/suspension\/design\/\d+\/d2ThetaDy2$/, 'rad/m^2'],
    [/\/suspension\/design\/\d+\/coilRate$/, 'N/m'],
    [/\/suspension\/design\/\d+\/coilDamping$/, 'N*s/m'],
    [/\/inertia\/(Ixx|Iyy|Izz)$/, 'kg*m^2'],
    [/\/aeroClA$/, 'm^2'],
    [/\/frame\/gravityLocal\/[xyz]$/, 'm/s^2'],
    [/\/frame\/(forward|normal|right)\/[xyz]$/, '1'],
    [/\/state\/wheelOmega\/\d+$/, 'rad/s'],
    [/\/ev\/accelLongG$/, 'g'],
    [/\/tire\/fx$/, 'N']
  ];
  let assertions = 0;
  for (const column of table.columns) {
    for (const [pattern, expected] of critical) {
      if (pattern.test(column.path)) {
        if (column.unit !== expected) {
          throw new Error(table.id + ' wrong unit at ' + column.path + ': ' + column.unit + ' != ' + expected);
        }
        assertions += 1;
      }
    }
  }
  return assertions;
}

function verifyNonFinitePolicyDeclaration(out, entries, declared) {
  const schemaTables = [];
  for (const path of entries.keys()) {
    if (!path.endsWith('.fsgv')) continue;
    const data = readFileSync(join(out, path));
    if (data.length < 32 || !data.subarray(0, 8).equals(MAGIC)) throw new Error('bad table during policy check: ' + path);
    const headerBytes = data.readUInt32LE(12);
    const header = JSON.parse(data.subarray(32, 32 + headerBytes).toString('utf8'));
    if (header.columns.some((column) => column.allowNonFinite === true)) schemaTables.push(path);
  }
  schemaTables.sort();
  if (!Array.isArray(declared) || canonicalStringify(declared) !== canonicalStringify(schemaTables)) {
    throw new Error('nonFinitePolicy.allowedTables drift: declared=' + canonicalStringify(declared) +
      ' schema=' + canonicalStringify(schemaTables));
  }
}

class PackageWriter {
  constructor(out) {
    this.out = out;
    this.entries = new Map();
    this.tables = [];
    this.unitColumnsChecked = 0;
    this.criticalUnitAssertions = 0;
  }

  writeBuffer(path, data, metadata = {}) {
    if (!path || path.includes('\\') || path.startsWith('/') || path.split('/').includes('..')) {
      throw new Error('unsafe package path: ' + path);
    }
    if (this.entries.has(path) || path === 'SHA256SUMS') throw new Error('duplicate package path: ' + path);
    const absolute = join(this.out, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, data);
    this.entries.set(path, { path, bytes: data.length, sha256: sha256(data), ...metadata });
  }

  json(path, value) {
    const text = canonicalStringify(value) + '\n';
    this.writeBuffer(path, Buffer.from(text, 'utf8'));
  }

  table(path, table) {
    this.unitColumnsChecked += table.columns.length;
    this.criticalUnitAssertions += verifyTableUnits(table);
    const data = table.encode();
    this.writeBuffer(path, data, { rows: table.rows.length, columns: table.columns.length });
    this.tables.push({
      path, table: table.id, rows: table.rows.length, columns: table.columns.length,
      tagCounts: clonePlain(table.tagCounts)
    });
    verifyTableFile(join(this.out, path), table.rows.length, table.columns.length);
  }

  finish(manifest) {
    verifyNonFinitePolicyDeclaration(this.out, this.entries, manifest.nonFinitePolicy.allowedTables);
    this.json('manifest.json', manifest);
    const paths = Array.from(this.entries.keys()).sort();
    const sums = paths.map((path) => this.entries.get(path).sha256 + '  ' + path).join('\n') + '\n';
    writeFileSync(join(this.out, 'SHA256SUMS'), sums, 'utf8');
    verifyPackage(this.out, this.entries, sums);
    return { packageSha256: sha256(Buffer.from(sums, 'utf8')), files: paths.length + 1,
      bytes: paths.reduce((sum, path) => sum + this.entries.get(path).bytes, 0) + Buffer.byteLength(sums) };
  }
}

function verifyTableFile(path, expectedRows, expectedColumns) {
  const data = readFileSync(path);
  if (data.length < 32 || !data.subarray(0, 8).equals(MAGIC)) throw new Error('bad FS01GV01 magic: ' + path);
  if (data.readUInt16LE(8) !== FORMAT_VERSION) throw new Error('bad FS01GV01 version: ' + path);
  const flags = data.readUInt16LE(10);
  const headerBytes = data.readUInt32LE(12);
  const rows = Number(data.readBigUInt64LE(16));
  const columns = data.readUInt32LE(24);
  const tagBytes = data.readUInt32LE(28);
  if (rows !== expectedRows || columns !== expectedColumns) throw new Error('table row/column mismatch: ' + path);
  const dataOffset = Math.ceil((32 + headerBytes) / 8) * 8;
  const expectedTagBytes = rows * columns;
  if ((flags & 1) !== 0 && tagBytes !== expectedTagBytes) throw new Error('bad tag byte count: ' + path);
  if ((flags & 1) === 0 && tagBytes !== 0) throw new Error('unexpected tags: ' + path);
  if (data.length !== dataOffset + expectedTagBytes * 8 + tagBytes) throw new Error('bad table length: ' + path);
  const headerText = data.subarray(32, 32 + headerBytes).toString('utf8');
  const header = JSON.parse(headerText);
  if (canonicalStringify(header) !== headerText) throw new Error('non-canonical table header: ' + path);
}

function walkFiles(directory, prefix = '') {
  const out = [];
  for (const name of readdirSync(directory).sort()) {
    const absolute = join(directory, name);
    const rel = prefix ? prefix + '/' + name : name;
    const st = lstatSync(absolute);
    if (st.isSymbolicLink()) throw new Error('symlink in golden package: ' + rel);
    if (st.isDirectory()) out.push(...walkFiles(absolute, rel));
    else if (st.isFile()) out.push(rel);
    else throw new Error('non-regular package entry: ' + rel);
  }
  return out;
}

function verifyPackage(out, entries, sumsText) {
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  verifyNonFinitePolicyDeclaration(out, entries, manifest.nonFinitePolicy.allowedTables);
  const actualFiles = walkFiles(out);
  const expectedFiles = Array.from(entries.keys()).concat('SHA256SUMS').sort();
  if (canonicalStringify(actualFiles) !== canonicalStringify(expectedFiles)) throw new Error('golden file-set mismatch');
  const lines = sumsText.trimEnd().split('\n');
  if (lines.length !== entries.size) throw new Error('SHA256SUMS line-count mismatch');
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match || !entries.has(match[2])) throw new Error('bad SHA256SUMS line: ' + line);
    const data = readFileSync(join(out, match[2]));
    if (sha256(data) !== match[1]) throw new Error('SHA mismatch: ' + match[2]);
    if (match[2].endsWith('.json')) {
      const text = data.toString('utf8');
      if (canonicalStringify(JSON.parse(text)) + '\n' !== text) throw new Error('non-canonical JSON: ' + match[2]);
    }
  }
}

function copyArray(value, length) {
  const out = [];
  for (let i = 0; i < length; i += 1) out.push(value && value[i] !== undefined ? value[i] : null);
  return out;
}

function copyState(state) {
  return {
    x: state.x, y: state.y, z: state.z,
    vx: state.vx, vy: state.vy, vz: state.vz,
    qw: state.qw, qx: state.qx, qy: state.qy, qz: state.qz,
    wx: state.wx, wy: state.wy, wz: state.wz,
    wheelOmega: copyArray(state.wheelOmega, 4),
    wheelAngle: copyArray(state.wheelAngle, 4)
  };
}

function copyContact(contact) {
  return {
    mode: contact.mode, branch: contact.branch, dwell: contact.dwell,
    since: contact.since, changes: contact.changes, lastChangeStep: contact.lastChangeStep,
    reason: contact.reason, slipSpeed: contact.slipSpeed, usage: contact.usage
  };
}

function copyFlags(sim) {
  return {
    finite: sim.flags.finite, holding: sim.flags.holding, sliding: sim.flags.sliding,
    boundary: sim.flags.boundary, recovered: sim.flags.recovered,
    solverDegraded: sim.solverDegraded, solverFailed: sim.solverFailed
  };
}

function copyTire(tire) {
  const t = tire || {};
  return {
    vLong: t.vLong ?? null, vLat: t.vLat ?? null, vWheel: t.vWheel ?? null,
    kappaSS: t.kappaSS ?? null, sigmaYSS: t.sigmaYSS ?? null,
    nextKappa: t.nextKappa ?? null, nextSigmaY: t.nextSigmaY ?? null,
    alphaDeg: t.alphaDeg ?? null, muEff: t.muEff ?? null, fMax: t.fMax ?? null,
    fx: t.fx ?? null, fy: t.fy ?? null,
    forceRoadX: t.forceRoadX ?? null, forceRoadZ: t.forceRoadZ ?? null,
    usage: t.usage ?? null, dFxDomega: t.dFxDomega ?? null, status: t.status ?? null
  };
}

function copyEvaluation(ev) {
  return {
    force: copyArray(ev.force, 3), moment: copyArray(ev.moment, 3),
    momentParts: {
      normal: copyArray(ev.momentParts.normal, 3), friction: copyArray(ev.momentParts.friction, 3),
      impulse: copyArray(ev.momentParts.impulse, 3), aero: copyArray(ev.momentParts.aero, 3)
    },
    aero: ev.aero ? {
      speed: ev.aero.speed, qBar: ev.aero.qBar, clA: ev.aero.clA, cdA: ev.aero.cdA,
      xCoP: ev.aero.xCoP, downforceN: ev.aero.downforceN, dragN: ev.aero.dragN,
      downforceRoad: copyArray(ev.aero.downforceRoad, 3), dragRoad: copyArray(ev.aero.dragRoad, 3),
      copRoad: copyArray(ev.aero.copRoad, 3)
    } : {
      speed: null, qBar: null, clA: null, cdA: null, xCoP: null,
      downforceN: null, dragN: null,
      downforceRoad: [null, null, null], dragRoad: [null, null, null], copRoad: [null, null, null]
    },
    corners: ev.corners.map((corner) => ({
      key: corner.key, roadY: corner.roadY, roadVelY: corner.roadVelY,
      cornerRelY: corner.cornerRelY, cornerRelVelY: corner.cornerRelVelY,
      springForce: corner.springForce, dampingForce: corner.dampingForce,
      bumpStopForce: corner.bumpStopForce, remainingGapMm: corner.remainingGapMm,
      arbForce: corner.arbForce, rawForce: corner.rawForce, force: corner.force,
      contact: copyArray(corner.contact, 3), slipVelocity: copyArray(corner.slipVelocity, 2),
      coilLength: corner.coilLength, lengthDot: corner.lengthDot, motionRatio: corner.motionRatio,
      coilSource: corner.coilSource, fallbackReason: corner.fallbackReason,
      tire: copyTire(corner.tire)
    })),
    refPos: { x: ev.refPos.x, y: ev.refPos.y, z: ev.refPos.z },
    euler: { yaw: ev.euler.yaw, pitch: ev.euler.pitch, roll: ev.euler.roll },
    omegaRoad: copyArray(ev.omegaRoad, 3), sumNormal: ev.sumNormal,
    demand: ev.demand, capacity: ev.capacity,
    accelLongG: ev.accelLongG, accelLatG: ev.accelLatG,
    throttleEff: ev.throttleEff, brakeEff: ev.brakeEff,
    torques: ev.torques ? {
      throttleEff: ev.torques.throttleEff, brakeEff: ev.torques.brakeEff,
      drive: copyArray(ev.torques.drive, 4), brakeCap: copyArray(ev.torques.brakeCap, 4)
    } : {
      throttleEff: null, brakeEff: null,
      drive: [null, null, null, null], brakeCap: [null, null, null, null]
    }
  };
}

function captureCommitted(api, sim) {
  const seeds = sim.cornerSeed.slice();
  const ratios = sim.cornerRatio.slice();
  try {
    const ev = api.simEvaluate(sim, api.SIM_DT);
    return {
      step: sim.stepCount, time: sim.time, state: copyState(sim.state),
      tireState: { kappa: copyArray(sim.tireState.kappa, 4), sigmaY: copyArray(sim.tireState.sigmaY, 4) },
      contact: copyContact(sim.contact), flags: copyFlags(sim), ev: copyEvaluation(ev)
    };
  } finally {
    for (let i = 0; i < 4; i += 1) {
      sim.cornerSeed[i] = seeds[i];
      sim.cornerRatio[i] = ratios[i];
    }
  }
}

function minimalSample(sample) {
  return {
    step: sample.step, time: sample.time,
    state: {
      x: sample.state.x, y: sample.state.y, z: sample.state.z,
      vx: sample.state.vx, vy: sample.state.vy, vz: sample.state.vz,
      qw: sample.state.qw, qx: sample.state.qx, qy: sample.state.qy, qz: sample.state.qz,
      wx: sample.state.wx, wy: sample.state.wy, wz: sample.state.wz,
      wheelOmega: sample.state.wheelOmega
    },
    contact: { mode: sample.contact.mode, branch: sample.contact.branch },
    ev: { demand: sample.ev.demand, capacity: sample.ev.capacity, sumNormal: sample.ev.sumNormal },
    flags: { finite: sample.flags.finite, solverDegraded: sample.flags.solverDegraded }
  };
}

function detailEvaluation(ev) {
  return {
    force: ev.force, moment: ev.moment, momentParts: ev.momentParts,
    aero: { downforceN: ev.aero.downforceN, dragN: ev.aero.dragN },
    corners: ev.corners.map((corner) => ({
      roadY: corner.roadY, roadVelY: corner.roadVelY,
      cornerRelY: corner.cornerRelY, cornerRelVelY: corner.cornerRelVelY,
      springForce: corner.springForce, dampingForce: corner.dampingForce,
      bumpStopForce: corner.bumpStopForce, remainingGapMm: corner.remainingGapMm,
      arbForce: corner.arbForce, force: corner.force,
      coilLength: corner.coilLength, motionRatio: corner.motionRatio,
      coilSource: corner.coilSource, fallbackReason: corner.fallbackReason,
      tire: {
        nextKappa: corner.tire.nextKappa, nextSigmaY: corner.tire.nextSigmaY,
        fMax: corner.tire.fMax, fx: corner.tire.fx, fy: corner.tire.fy,
        usage: corner.tire.usage, status: corner.tire.status
      }
    })),
    refPos: ev.refPos, euler: ev.euler, sumNormal: ev.sumNormal,
    demand: ev.demand, capacity: ev.capacity,
    accelLongG: ev.accelLongG, accelLatG: ev.accelLatG,
    throttleEff: ev.throttleEff, brakeEff: ev.brakeEff
  };
}

function detailSample(sample) {
  return {
    step: sample.step, time: sample.time,
    state: { wheelAngle: sample.state.wheelAngle },
    ev: detailEvaluation(sample.ev)
  };
}

export function normalizeStatic(ref) {
  return {
    mass: ref.mass, totalWeight: ref.totalWeight, totalNormal: ref.totalNormal,
    xCG: ref.xCG, zCG: ref.zCG, hCG: ref.hCG, px: ref.px, pz: ref.pz,
    projection: ref.projection, referencePoint: ref.referencePoint, cgBody: ref.cgBody,
    dims: ref.dims, frame: copyRoadFrame(ref.frame), heave: ref.heave, pitch: ref.pitch, roll: ref.roll,
    designPose: ref.designPose, poseDeg: ref.poseDeg,
    cornerY: ref.cornerY, travelMm: ref.travelMm,
    baseLoads: ref.baseLoads, levelLoads: ref.levelLoads, level: ref.level,
    rawLoads: ref.rawLoads, loads: ref.loads,
    liftedCount: ref.liftedCount, minRawLoad: ref.minRawLoad, sumLoads: ref.sumLoads,
    frontLoad: ref.frontLoad, rearLoad: ref.rearLoad, leftLoad: ref.leftLoad, rightLoad: ref.rightLoad,
    maxLoad: ref.maxLoad, minLoad: ref.minLoad, frontShare: ref.frontShare, rearShare: ref.rearShare,
    leftShare: ref.leftShare, rightShare: ref.rightShare,
    normalMomentX: ref.normalMomentX, normalMomentZ: ref.normalMomentZ,
    forceError: ref.forceError, momentXError: ref.momentXError, momentZError: ref.momentZError,
    frictionOk: ref.frictionOk, frictionDemand: ref.frictionDemand, frictionCapacity: ref.frictionCapacity,
    equilibriumOk: ref.equilibriumOk, contactOk: ref.contactOk,
    springType: ref.springType, springRates: ref.springRates, springRateCoil: ref.springRateCoil,
    cornerMass: ref.cornerMass, dampingRatio: ref.dampingRatio,
    criticalDamping: ref.criticalDamping, damperRateWheel: ref.damperRateWheel, damperRateShaft: ref.damperRateShaft,
    torsionBarRate: ref.torsionBarRate, torsionBarRateDeg: ref.torsionBarRateDeg,
    torsionTwistDeg: ref.torsionTwistDeg, motionRatio: ref.motionRatio, torsionRatio: ref.torsionRatio,
    suspension: { design: ref.suspension.design },
    inertia: ref.inertia, stiffness: ref.stiffness, frequencies: ref.frequencies,
    heaveDampingRatio: ref.heaveDampingRatio,
    frontRollStiffnessPct: ref.frontRollStiffnessPct,
    rideHeightStaticMm: ref.rideHeightStaticMm, bumpStopGapMm: ref.bumpStopGapMm,
    arbRate: ref.arbRate, arbMaxRate: ref.arbMaxRate, arbRollStiffness: ref.arbRollStiffness,
    arbForce: ref.arbForce, arbMoment: ref.arbMoment,
    arbBladeAngleDeg: ref.arbBladeAngleDeg, aero: ref.aero,
    staticFeatures: ref.staticFeatures
  };
}

const tableOptions = {
  static: { atol: 1e-12, rtol: 1e-12 },
  precise: { atol: 1e-12, rtol: 1e-12, allowNull: (path) => /motionRatio|dThetaDy|inputSeed/.test(path) },
  dynamic: {
    atol: 1e-9, rtol: 1e-9,
    allowNull: (path) => /\/tire\/|\/torques\/|\/aero\/|fallbackReason|\/reason$/.test(path)
  }
};

function addRow(tableRef, object) {
  if (!tableRef.table) tableRef.table = new GoldenTable(tableRef.id, object, tableRef.options);
  return tableRef.table.add(object);
}

function tableRef(id, options) {
  return { id, options, table: null };
}

function sourceForPreset(api, kind, overrides = {}) {
  const preset = api.EXCITATION_PRESETS[kind];
  if (!preset) throw new Error('unknown excitation preset: ' + kind);
  return api.sanitizeState({
    venue: preset.defaultVenue || 'rig',
    regime: preset.defaultRegime || 'static',
    speedKph: preset.defaultSpeedKph || 0,
    speedHold: Boolean(preset.defaultSpeedHold),
    steerDeg: 0, throttle: 0, brake: 0,
    ...overrides
  }, api.DEFAULTS);
}

function finiteState(sim) {
  const s = sim.state;
  return [s.x, s.y, s.z, s.vx, s.vy, s.vz, s.qw, s.qx, s.qy, s.qz, s.wx, s.wy, s.wz]
    .every(Number.isFinite) && s.wheelOmega.every(Number.isFinite) && s.wheelAngle.every(Number.isFinite);
}


function exportStatic(api, writer) {
  const definitions = [
    ['level-default', {}],
    ['level-lateral-cg', { cgLateral: 0.06 }],
    ['slope-p8', { slope: 8 }],
    ['bank-p7', { bank: 7 }],
    ['mixed-p6-p5', { slope: 6, bank: 5 }],
    ['mixed-n10-n10', { slope: -10, bank: -10 }],
    ['mass-2x', { mass: 2 * api.DEFAULTS.mass }],
    ['bank-arb0', { bank: 7, arbFront: 0, arbRear: 0 }],
    ['bank-arb100', { bank: 7, arbFront: 100, arbRear: 100 }],
    ['bank-arb-front', { bank: 7, arbFront: 100, arbRear: 0 }],
    ['bank-arb-rear', { bank: 7, arbFront: 0, arbRear: 100 }],
    ['high-rake', { rideHeightF: 20, rideHeightR: 65 }],
    ['low-grip', { slope: 10, bank: 10, friction: 0.2, surfaceGrip: 0.2 }],
    ['lifted', { slope: 35, bank: 35, cgHeight: 0.9, cgLateral: 0.3, trackFront: 1.2, trackRear: 1.2 }]
  ];
  const cases = [];
  const ref = tableRef('static', tableOptions.static);
  for (let i = 0; i < definitions.length; i += 1) {
    const [id, patch] = definitions[i];
    const source = makeSetup(api, patch);
    const result = api.computeStatic(source);
    cases.push({ caseIndex: i, id, source: clonePlain(source), staticRow: i });
    addRow(ref, normalizeStatic(result));
  }
  writer.json('static/cases.json', { count: cases.length, cases });
  writer.table('static/values.fsgv', ref.table);
  return cases.length;
}

function copyVector3(vector) {
  return { x: vector.x, y: vector.y, z: vector.z };
}

function copyRoadFrame(frame) {
  return {
    q: { w: frame.q.w, x: frame.q.x, y: frame.q.y, z: frame.q.z },
    forward: copyVector3(frame.forward), normal: copyVector3(frame.normal), right: copyVector3(frame.right),
    gravityWorld: copyVector3(frame.gravityWorld), gravityLocal: copyVector3(frame.gravityLocal),
    beta: frame.beta, betaDeg: frame.betaDeg,
    cosBeta: frame.cosBeta, sinBeta: frame.sinBeta, frictionDemand: frame.frictionDemand
  };
}

function exportRoadFrames(api, writer) {
  const directions = [
    [0, 0], [8, 0], [0, 7], [6, 5], [-10, -10],
    [10, 0], [0, -10], [-8, 7], [35, 35]
  ];
  const table = tableRef('roadFrame', tableOptions.precise);
  const cases = [];
  for (let i = 0; i < directions.length; i += 1) {
    const [slope, bank] = directions[i];
    const source = makeSetup(api, { slope, bank });
    const frame = api.computeRoadFrame(source);
    cases.push({ caseIndex: i, slopeDeg: slope, bankDeg: bank, source: clonePlain(source), row: i });
    addRow(table, { caseIndex: i, slopeDeg: slope, bankDeg: bank, frame: copyRoadFrame(frame) });
  }
  writer.json('static/road-frame-cases.json', { count: cases.length, cases });
  writer.table('static/road-frame.fsgv', table.table);
  return cases.length;
}

function loadPersistedFromWire(api, storage) {
  const source = readFileSync(join(ROOT, 'src/js/00-core.js'), 'utf8');
  const factory = new Function('THREE', 'localStorage',
    source + '\nreturn { loadPersistedState };');
  return factory(api.THREE, {
    getItem: (key) => Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null,
    setItem: () => {}
  }).loadPersistedState();
}

function exportLegacyCompatibility(api, writer) {
  const keys = {
    flat: api.STORAGE_KEY, setup: api.STORAGE_KEY_SETUP,
    condition: api.STORAGE_KEY_CONDITION, view: api.STORAGE_KEY_VIEW
  };
  const oldSpec = { chassisPreset: 'modern', ...clonePlain(api.LEGACY_MODERN_V07), dryMass: 798 };
  const definitions = [
    {
      id: 'layered-v0-legacy-modern-mass-alias-inputs',
      storage: {
        [keys.setup]: JSON.stringify({ schemaVersion: 0, appVersion: '0.7.0', spec: oldSpec,
          setup: { fuelMass: 20, frontWeightPct: 46, throttle: 0.8, steerDeg: 12 } }),
        [keys.condition]: JSON.stringify({ venue: 'rig', regime: 'static', slope: 3,
          surfaceGrip: 0.9, friction: 1.7, brake: 0.5 }),
        [keys.view]: JSON.stringify({ units: 'kg', cameraMode: 'chase', showLoads: true })
      }
    },
    {
      id: 'layered-v1-legacy-modern',
      storage: {
        [keys.setup]: JSON.stringify({ schemaVersion: 1, spec: oldSpec, setup: { fuelMass: 10 } }),
        [keys.condition]: JSON.stringify({ surfaceGrip: 1.2 }),
        [keys.view]: JSON.stringify({ units: 'N' })
      }
    },
    {
      id: 'layered-v2-current-wire',
      storage: {
        [keys.setup]: JSON.stringify({ schemaVersion: 2, appVersion: '0.8.0', spec: oldSpec, setup: { fuelMass: 0 } }),
        [keys.condition]: JSON.stringify({ venue: 'rig', regime: 'static' }),
        [keys.view]: JSON.stringify({ units: 'N' })
      }
    },
    {
      id: 'flat-v1-legacy-modern',
      storage: {
        [keys.flat]: JSON.stringify({ schemaVersion: 1, ...oldSpec,
          dryMass: 700, fuelMass: 50, friction: 0.8, throttle: 1, brake: 1, steer: -8 })
      }
    },
    {
      id: 'flat-v0-no-preset-mass-alias-cleanup',
      storage: {
        [keys.flat]: JSON.stringify({ schemaVersion: 0, ...clonePlain(api.LEGACY_MODERN_V07),
          dryMass: 600, fuelMass: 100, surfaceGrip: 0.7, friction: 1.6,
          steerDeg: 17, throttle: 0.6, brake: 0.4, excitationLoop: true, excitation: 'heaveSweep' })
      }
    },
    {
      id: 'layered-v2-clamps-and-invalid-view',
      storage: {
        [keys.setup]: JSON.stringify({ schemaVersion: 2, spec: oldSpec,
          setup: { dryMass: 100, fuelMass: 500, wheelRateF: 9999 } }),
        [keys.condition]: JSON.stringify({ speedKph: 9999, targetLatG: -99 }),
        [keys.view]: JSON.stringify({ units: 'invalid', cameraMode: 'invalid', playbackRate: 99 })
      }
    },
    { id: 'invalid-json-returns-null', storage: { [keys.setup]: '{' } }
  ];
  const cases = definitions.map((definition) => ({
    id: definition.id, storage: clonePlain(definition.storage),
    output: clonePlain(loadPersistedFromWire(api, definition.storage))
  }));
  if (cases.length !== 7 || cases[6].output !== null) throw new Error('legacy migration case/output count');
  const first = cases[0].output;
  if (first.wheelbase !== 3.40 || first.trackFront !== 1.60 || first.mass !== 818 ||
      first.friction !== 0.9 || first.surfaceGrip !== 0.9 || first.throttle !== 0 ||
      first.brake !== 0 || first.steerDeg !== 0 || first.steer !== 0) {
    throw new Error('legacy layered migration assertion');
  }
  if (cases[4].output.mass !== 700 || cases[4].output.friction !== 0.7 ||
      Object.prototype.hasOwnProperty.call(cases[4].output, 'excitation') || cases[4].output.excitationLoop !== false) {
    throw new Error('legacy flat mass/alias/input assertion');
  }
  if (cases[5].output.dryMass !== 580 || cases[5].output.fuelMass !== 110 ||
      cases[5].output.mass !== 690 || cases[5].output.wheelRateF !== 320) {
    throw new Error('legacy clamp assertion');
  }
  writer.json('legacy/v0.8-compat.json', {
    schema: 'fs01-legacy-v0.8-compat',
    sourceStorageSchemaVersion: api.STORAGE_SCHEMA_VERSION,
    target: 'v0.8.0-sanitized-flat',
    targetSchemaVersion: 2,
    note: 'Real v0/v1/v2 wire compatibility only; no v3 migration algorithm is inferred.',
    keys, cases
  });
  return { cases: cases.length, sourceStorageSchemaVersion: api.STORAGE_SCHEMA_VERSION, targetSchemaVersion: 2 };
}

const CURVATURE_FALLBACK_PATCH = {
  wheelbase: 3.182197739277035, trackFront: 3.2093253392260523, trackRear: 3.9864679257618265,
  wheelRadius: 0.20201110051712023, tireWidthF: 0.2481433799024671, tireWidthR: 0.2711952428333461,
  frontWeightPct: 45.002698292955756, mass: 1827.9194778995588,
  cgHeight: 0.6336860921722837, cgLateral: 0.31318007688969374,
  wheelRateF: 310.0795975693036, wheelRateR: 182.44981536921114,
  rideHeightF: -15.894782776013017, rideHeightR: 226.2896653963253,
  arbFront: 80.67837490234524, arbRear: 96.16447878070176
};
const CURVATURE_CLAMP_PATCH = {
  wheelbase: 4.67699333219789, trackFront: 0.21745307822711768, trackRear: 3.5749844333855436,
  wheelRadius: 0.19741319777676836, tireWidthF: 0.38578935490222643, tireWidthR: 0.7386987235862762,
  frontWeightPct: 14.734380785375834, mass: 2504.545885710977,
  cgHeight: 1.7654473922098988, cgLateral: 0.8244664226658642,
  wheelRateF: 262.37566737201996, wheelRateR: 610.3448375153821,
  rideHeightF: -157.2870562551543, rideHeightR: -156.89568761736155,
  arbFront: 53.87015475425869, arbRear: 7.109851390123367
};

function exportCurvatureAndFallbacks(api, writer) {
  const curvature = tableRef('curvature', tableOptions.precise);
  const cases = [];
  let caseIndex = 0;
  let maxErrorPct = 0;
  for (const [rideHeightF, rideHeightR] of [[15, 20], [30, 45], [60, 80]]) {
    for (const [wheelRateF, wheelRateR] of [[50, 50], [140, 160], [220, 220]]) {
      for (const fuelMass of [0, 110]) {
        const patch = { rideHeightF, rideHeightR, wheelRateF, wheelRateR, fuelMass };
        const source = makeSetup(api, patch);
        const ref = api.computeStatic(source);
        const qDesign = new api.THREE.Quaternion().setFromAxisAngle(new api.THREE.Vector3(0, 0, 1), ref.designPose.pitch);
        const tangent = [];
        const eps = 1e-4;
        for (const cornerIndex of [0, 2]) {
          const corner = ref.suspension.corners[cornerIndex];
          const row = ref.suspension.design[cornerIndex];
          const plus = api.suspSolveCorner(corner, { x: 0, y: ref.designPose.heave + eps, z: 0 }, qDesign, 0, null, true);
          const minus = api.suspSolveCorner(corner, { x: 0, y: ref.designPose.heave - eps, z: 0 }, qDesign, 0, null, true);
          const fPlus = -row.torsionRate * (plus.rockerAngle - row.refAngle) * plus.dThetaDy;
          const fMinus = -row.torsionRate * (minus.rockerAngle - row.refAngle) * minus.dThetaDy;
          const kEff = -(fPlus - fMinus) / (2 * eps);
          const errorPct = Math.abs(kEff - ref.springRates[cornerIndex]) / ref.springRates[cornerIndex] * 100;
          maxErrorPct = Math.max(maxErrorPct, errorPct);
          tangent.push({ cornerIndex, epsilon: eps, designWheelRate: ref.springRates[cornerIndex], kEff, errorPct, fPlus, fMinus });
        }
        addRow(curvature, { caseIndex, rideHeightF, rideHeightR, wheelRateF, wheelRateR, fuelMass,
          static: normalizeStatic(ref), tangent });
        cases.push({ caseIndex, kind: 'curvature', patch, curvatureRow: caseIndex });
        caseIndex += 1;
      }
    }
  }
  if (caseIndex !== 18 || maxErrorPct >= 0.5) throw new Error('curvature matrix/error assertion');
  writer.table('static/curvature.fsgv', curvature.table);

  const fallback = tableRef('staticFallback', {
    ...tableOptions.precise, allowNull: () => true, allowNonFinite: () => true
  });
  const definitions = [
    ['ratio-dtheta-d2-fallback', CURVATURE_FALLBACK_PATCH],
    ['curvature-quarter-rate-clamp', CURVATURE_CLAMP_PATCH]
  ];
  const observed = { motionRatio: false, dTheta: false, d2: false, curvatureClamp: false };
  for (let i = 0; i < definitions.length; i += 1) {
    const [id, patch] = definitions[i];
    const source = makeSetup(api, patch);
    const ref = api.computeStatic(source);
    const design = ref.suspension.design;
    const motionRatio = design.map((row) => row.motionRatio === 0.5);
    const dTheta = design.map((row, cornerIndex) => row.dThetaDy === (cornerIndex < 2 ? 9.7 : 9.8));
    const d2 = design.map((row) => row.d2ThetaDy2 === 0);
    const curvatureClamp = design.map((row, cornerIndex) => {
      const lower = ref.springRates[cornerIndex] * 0.25;
      const effective = row.torsionRate * row.dThetaDy * row.dThetaDy;
      return Math.abs(effective - lower) <= 1e-9 * Math.max(1, Math.abs(lower));
    });
    observed.motionRatio ||= motionRatio.some(Boolean);
    observed.dTheta ||= dTheta.some(Boolean);
    observed.d2 ||= d2.some(Boolean);
    observed.curvatureClamp ||= curvatureClamp.some(Boolean);
    addRow(fallback, { caseIndex: i, result: normalizeStatic(ref), fallbackFlags: { motionRatio, dTheta, d2, curvatureClamp } });
    cases.push({ caseIndex: i, id, kind: 'fallback', patch: clonePlain(patch), fallbackRow: i,
      fallbackFlags: { motionRatio, dTheta, d2, curvatureClamp } });
  }
  if (!Object.values(observed).every(Boolean)) throw new Error('not all static fallback branches were reached');
  writer.table('static/fallbacks.fsgv', fallback.table);
  writer.json('static/directed-cases.json', {
    curvatureCases: 18, fallbackCases: 2, maxTangentRateErrorPct: maxErrorPct,
    massConvention: 'Curvature rows intentionally reproduce the existing raw makeSetup/fuelMass test matrix.', cases
  });
  return { curvatureCases: 18, fallbackCases: 2, maxTangentRateErrorPct: maxErrorPct, ...observed };
}

function emptySeed() {
  return { thL: null, thU: null, spin: null, rockerAngle: null };
}

function copySeed(seed) {
  return seed ? {
    thL: seed.thL, thU: seed.thU, spin: seed.spin, rockerAngle: seed.rockerAngle
  } : emptySeed();
}

function exportSuspension(api, writer) {
  const wheelbases = [3.20, 3.40, 3.55, 3.70, 3.90];
  const steerValues = [-18, -12, 0, 12, 18];
  const travels = [-35, -25, -15, -5, 0, 5, 15, 25, 35, 40, 45];
  const groups = [];
  const grid = tableRef('suspension', {
    ...tableOptions.precise,
    allowNull: (path) => /motionRatio|dThetaDy|inputSeed/.test(path)
  });
  let coldRows = 0;
  let warmRows = 0;
  for (const wheelbase of wheelbases) {
    const source = makeSetup(api, { wheelbase });
    const reference = api.computeStatic(source);
    const corners = reference.suspension.corners;
    const origin = { x: 0, y: 0, z: 0 };
    const quat = new api.THREE.Quaternion();
    for (const steerDeg of steerValues) {
      const steerRad = steerDeg * Math.PI / 180;
      const rackShift = api.suspRackForSteer(corners, origin, quat, steerRad);
      const front = corners.filter((corner) => corner.front).map((corner) =>
        api.suspSolveCorner(corner, origin, quat, rackShift, null, false));
      const meanFrontSteerDeg = front.reduce((sum, row) =>
        sum + api.suspWheelSteer(row.wheelQuat), 0) / front.length * 180 / Math.PI;
      groups.push({ wheelbase, steerDeg, rackShift, meanFrontSteerDeg });
      for (let cornerIndex = 0; cornerIndex < 4; cornerIndex += 1) {
        const corner = corners[cornerIndex];
        for (const travelMm of travels) {
          const bodyPos = { x: 0, y: -travelMm / 1000, z: 0 };
          const solved = api.suspSolveCorner(corner, bodyPos, quat, rackShift, null, true);
          addRow(grid, {
            wheelbase, steerDeg, travelMm, rackShift, corner: corner.key,
            seedMode: 'cold', inputSeed: emptySeed(), result: clonePlain(solved)
          });
          coldRows += 1;
        }
      }
      for (let cornerIndex = 0; cornerIndex < 4; cornerIndex += 1) {
        const corner = corners[cornerIndex];
        let warmSeed = null;
        for (const travelMm of travels) {
          const bodyPos = { x: 0, y: -travelMm / 1000, z: 0 };
          const inputSeed = copySeed(warmSeed);
          const solved = api.suspSolveCorner(corner, bodyPos, quat, rackShift, warmSeed, true);
          addRow(grid, {
            wheelbase, steerDeg, travelMm, rackShift, corner: corner.key,
            seedMode: 'warm', inputSeed, result: clonePlain(solved)
          });
          warmSeed = solved.ok ? clonePlain(solved.seed) : null;
          warmRows += 1;
        }
      }
    }
  }
  writer.json('suspension/groups.json', {
    wheelbases, steerValuesDeg: steerValues, travelMm: travels,
    cornerOrder: CORNERS, coldRows, warmRows, groups
  });
  writer.table('suspension/grid.fsgv', grid.table);

  const degradedSource = makeSetup(api, {});
  const sim = api.simCreate(degradedSource, { settle: 0 });
  const degradedInput = {
    id: 'pitch-20-degraded',
    source: clonePlain(degradedSource),
    reference: clonePlain(sim.reference),
    initialState: copyState(sim.state),
    initialBodyQuatWxyz: [sim.state.qw, sim.state.qx, sim.state.qy, sim.state.qz],
    cornerSeed: clonePlain(sim.cornerSeed),
    cornerRatio: clonePlain(sim.cornerRatio),
    rackShift: sim.rackShift,
    roadY: [0, 0, 0, 0],
    roadVelY: [0, 0, 0, 0],
    tireState: { kappa: copyArray(sim.tireState.kappa, 4), sigmaY: copyArray(sim.tireState.sigmaY, 4) },
    driverInput: clonePlain(sim.driverInput),
    contact: copyContact(sim.contact),
    trim: clonePlain(sim.trim),
    time: sim.time,
    maneuverAlteredSpeed: sim.maneuverAlteredSpeed,
    impulse: null,
    excitation: null,
    dt: api.SIM_DT
  };
  const q = api.simQuatFromEuler(0, 20 * Math.PI / 180, 0);
  sim.state.qw = q[0]; sim.state.qx = q[1]; sim.state.qy = q[2]; sim.state.qz = q[3];
  degradedInput.evaluationState = copyState(sim.state);
  degradedInput.evaluationBodyQuatWxyz = q.slice();
  const seeds = sim.cornerSeed.slice();
  const ratios = sim.cornerRatio.slice();
  let ev;
  try { ev = api.simEvaluate(sim, api.SIM_DT); }
  finally {
    for (let i = 0; i < 4; i += 1) { sim.cornerSeed[i] = seeds[i]; sim.cornerRatio[i] = ratios[i]; }
  }
  const degraded = tableRef('degraded', {
    atol: 1e-12, rtol: 1e-12, allowNull: () => true, allowNonFinite: () => true
  });
  let degradedRows = 0;
  let fallbackRows = 0;
  for (const corner of ev.corners) {
    if (corner.coilSource === 'fallback') fallbackRows += 1;
    addRow(degraded, {
      corner: corner.key, coilSource: corner.coilSource, fallbackReason: corner.fallbackReason,
      springForce: corner.springForce, dampingForce: corner.dampingForce,
      force: corner.force, contact: copyArray(corner.contact, 3), solved: clonePlain(corner.solved)
    });
    degradedRows += 1;
  }
  if (fallbackRows === 0) throw new Error('suspension degraded fixture did not enter fallback');
  writer.json('suspension/degraded-cases.json', {
    schema: 'fs01-suspension-degraded-input',
    quaternionOrder: ['w', 'x', 'y', 'z'],
    note: 'Complete post-simCreate inputs; no reader-side simCreate or static initialization is required.',
    cases: [degradedInput]
  });
  writer.table('suspension/degraded.fsgv', degraded.table);
  return { coldRows, warmRows, degradedRows, fallbackRows };
}

function tireParamsForSlip(compound, normalN, kappa, sigmaY, overrides = {}) {
  const vLong = kappa < 0 ? 20 : 20 * (1 - kappa);
  const vWheel = kappa < 0 ? 20 * (1 + kappa) : 20;
  const vLat = -sigmaY * Math.max(Math.abs(vLong), 0.8);
  return {
    normalN, surfaceGrip: 1.4, compound, tireWidth: 0.305,
    vPatchX: vLong, vPatchZ: vLat,
    fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: vWheel / 0.36, wheelRadius: 0.36,
    prevKappa: 0, prevSigmaY: 0, dt: 0,
    braking: kappa < 0, driving: kappa > 0,
    ...overrides
  };
}

function exportTires(api, writer) {
  const slips = [-0.4, -0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2, 0.4];
  const loads = [0, 1e-6, 1, 500, 2000, 6000];
  const ellipse = tableRef('tire', tableOptions.precise);
  let ellipseRows = 0;
  const out = api.tireCreateResult();
  for (const compound of COMPOUNDS) {
    for (const normalN of loads) {
      for (const kappa of slips) {
        for (const sigmaY of slips) {
          const params = tireParamsForSlip(compound, normalN, kappa, sigmaY);
          api.tireEvaluateCorner(params, out);
          const result = copyTire(out);
          addRow(ellipse, { compound, kappaTarget: kappa, sigmaYTarget: sigmaY, params, result });
          ellipseRows += 1;
        }
      }
    }
  }
  writer.table('tire/ellipse.fsgv', ellipse.table);

  const focused = tableRef('tireFocused', tableOptions.precise);
  let focusedRows = 0;
  const speeds = [0, 0.4, 0.79, 0.8, 0.81, 1.2, -0.8];
  for (const compound of COMPOUNDS) {
    for (const vLong of speeds) {
      for (const vWheel of speeds) {
        const params = {
          normalN: 2000, surfaceGrip: 1.4, compound, tireWidth: 0.305,
          vPatchX: vLong, vPatchZ: 0.3, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
          wheelOmega: vWheel / 0.36, wheelRadius: 0.36,
          prevKappa: 0.1, prevSigmaY: -0.1, dt: 0.002,
          braking: vWheel < vLong, driving: vWheel > vLong
        };
        api.tireEvaluateCorner(params, out);
        addRow(focused, { family: 0, params, result: copyTire(out) });
        focusedRows += 1;
      }
    }
    for (const surfaceGrip of [0.2, 1.8]) {
      for (const tireWidth of [0.24, 0.5]) {
        const params = tireParamsForSlip(compound, 3000, 0.1, 0.1, { surfaceGrip, tireWidth, dt: 0.002 });
        api.tireEvaluateCorner(params, out);
        addRow(focused, { family: 1, params, result: copyTire(out) });
        focusedRows += 1;
      }
    }
    let kappa = 0;
    let sigmaY = 0;
    for (let step = 0; step < 80; step += 1) {
      const params = {
        normalN: 2000, surfaceGrip: 1.4, compound, tireWidth: 0.305,
        vPatchX: 25, vPatchZ: 2, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
        wheelOmega: 27 / 0.36, wheelRadius: 0.36,
        prevKappa: kappa, prevSigmaY: sigmaY, dt: 0.002, braking: false, driving: true
      };
      api.tireEvaluateCorner(params, out);
      const result = copyTire(out);
      addRow(focused, { family: 2, relaxationStep: step, params, result });
      focusedRows += 1;
      kappa = result.nextKappa;
      sigmaY = result.nextSigmaY;
    }
  }
  writer.table('tire/focused.fsgv', focused.table);
  return { ellipseRows, focusedRows };
}

function exportDriveline(api, writer) {
  const torques = tableRef('drivelineTorques', tableOptions.precise);
  let torqueRows = 0;
  const out = api.drivelineCreateTorques();
  for (const throttle of [0, 0.5, 1]) {
    for (const brake of [0, 0.5, 1]) {
      for (const brakeBias of [48, 56, 68]) {
        for (const speedHold of [false, true]) {
          for (const wheelOmega of [[20, 20, 20, 20], [20, 20, 170, 190]]) {
            const params = {
              maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias,
              throttle, brake, speedHold, targetSpeedMs: 60, planarSpeed: 30,
              bodyForwardSpeed: 30, trimThrottle: 0.08, rearLateralSlip: 0.02,
              wheelRadius: 0.36, wheelOmega
            };
            api.drivelineComputeTorques(params, out);
            addRow(torques, { params, result: clonePlain(out) });
            torqueRows += 1;
          }
        }
      }
    }
  }
  writer.table('unit/driveline-torques.fsgv', torques.table);

  const steps = tableRef('drivelineStep', tableOptions.precise);
  let stepRows = 0;
  for (const omega of [-2, -0.01, 0, 0.01, 2, 100]) {
    for (const brakeTorqueCap of [0, 1000, 22000]) {
      for (const driveTorque of [0, 4200]) {
        const result = api.drivelineStepWheel(
          omega, driveTorque, brakeTorqueCap, -1000, 2500, 0.36, 1.25, 100, 0, 0.002
        );
        addRow(steps, {
          omega, driveTorque, brakeTorqueCap, tireFx: -1000, normalN: 2500,
          wheelRadius: 0.36, wheelInertia: 1.25, dFxDomega: 100, vLong: 0, dt: 0.002,
          result: clonePlain(result)
        });
        stepRows += 1;
      }
    }
  }
  writer.table('unit/driveline-step.fsgv', steps.table);
  return { torqueRows, stepRows };
}

function exportAero(api, writer) {
  const table = tableRef('aero', tableOptions.precise);
  const reference = api.computeStatic(makeSetup(api, {}));
  const out = api.aeroCreateResult();
  let rows = 0;
  for (const aeroLevel of [0, 65, 100]) {
    for (const aeroBalance of [38, 44, 52]) {
      const source = makeSetup(api, { aeroLevel, aeroBalance });
      const cfg = api.aeroConfigFromSource(source, reference.dims);
      for (const speed of [0, 30, 60, 90]) {
        for (const yawDeg of [0, 15]) {
          const half = yawDeg * Math.PI / 360;
          const q = [Math.cos(half), 0, Math.sin(half), 0];
          const velocity = [speed, 0, 0];
          api.aeroEvaluate(cfg, [0, 0, 0], q, [reference.cgBody.x, reference.cgBody.y, reference.cgBody.z], velocity, out);
          addRow(table, { aeroLevel, aeroBalance, yawDeg, config: clonePlain(cfg), q, velocity, result: clonePlain(out) });
          rows += 1;
        }
      }
    }
  }
  writer.table('unit/aero.fsgv', table.table);
  return rows;
}

function exportRoads(api, writer) {
  const table = tableRef('road', tableOptions.precise);
  const cases = [];
  let rows = 0;
  for (let roadIndex = 0; roadIndex < ROADS.length; roadIndex += 1) {
    const kind = ROADS[roadIndex];
    const excitation = api.excitationCreate(kind, 0, {});
    const firstRow = rows;
    for (let step = 0; step <= SIM_STEPS; step += 1) {
      const time = step * api.SIM_DT;
      const result = api.excitationEvaluate(excitation, time, { wheelbase: api.DEFAULTS.wheelbase });
      addRow(table, {
        roadIndex, step, time, active: result.active, done: result.done,
        progress: result.progress, hasRoad: result.hasRoad,
        roadY: copyArray(result.roadY, 4), roadVelY: copyArray(result.roadVelY, 4)
      });
      rows += 1;
    }
    cases.push({ roadIndex, kind, excitation: clonePlain(excitation), firstRow, rowCount: SIM_STEPS + 1 });
  }
  writer.json('excitation/cases.json', { count: cases.length, rowCountPerCase: SIM_STEPS + 1, cases });
  writer.table('excitation/road.fsgv', table.table);
  return { kinds: cases.length, rows };
}

const TRIM_DEFINITIONS = [
  ['static-default', {}],
  ['cruise-150', { venue: 'provingGround', regime: 'cruise', speedKph: 150 }],
  ['cruise-300', { venue: 'provingGround', regime: 'cruise', speedKph: 300, aeroLevel: 65, aeroBalance: 44 }],
  ['cruise-power-limit', { venue: 'provingGround', regime: 'cruise', speedKph: 330, maxDriveTorque: 2000, aeroLevel: 100, aeroRefCdA: 1.8 }],
  ['corner-220-p2', { venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: 2.0, aeroLevel: 65, aeroBalance: 44 }],
  ['corner-220-n2', { venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: -2.0, aeroLevel: 65, aeroBalance: 44 }],
  ['corner-radius', { venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 0, turnRadiusM: 160 }],
  ['corner-front-limit', { venue: 'provingGround', regime: 'corner', speedKph: 140, targetLatG: 4.2, arbFront: 100, arbRear: 0, aeroBalance: 38, frontWeightPct: 48, tireCompound: 'C1' }],
  ['corner-rear-limit', { venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 4.5, arbFront: 0, arbRear: 100, aeroBalance: 52, frontWeightPct: 42, tireCompound: 'C1' }],
  ['corner-unsupported-slope', { venue: 'provingGround', regime: 'corner', speedKph: 160, targetLatG: 1.5, slope: 5 }],
  ['corner-unsupported-bank', { venue: 'provingGround', regime: 'corner', speedKph: 160, targetLatG: 1.5, bank: 5 }],
  ['corner-lateral-cg', { venue: 'provingGround', regime: 'corner', speedKph: 160, targetLatG: 1.5, cgLateral: 0.08 }],
  ['corner-icy', { venue: 'provingGround', regime: 'corner', speedKph: 300, targetLatG: 1.0, friction: 0.2, surfaceGrip: 0.2, aeroLevel: 0 }],
  ['cruise-degraded', { venue: 'provingGround', regime: 'cruise', speedKph: 330, wheelRateF: 50, wheelRateR: 50, aeroRefClA: 6, aeroLevel: 100, rideHeightF: 15, rideHeightR: 20 }]
];

function copyTrimResult(result) {
  const copy = clonePlain(result);
  delete copy.limitLabel;
  return copy;
}

function exportTrim(api, writer) {
  const table = tableRef('trim', tableOptions.precise);
  const cases = [];
  for (let i = 0; i < TRIM_DEFINITIONS.length; i += 1) {
    const [id, patch] = TRIM_DEFINITIONS[i];
    const source = makeSetup(api, patch);
    const result = api.computeTrim(source);
    cases.push({ caseIndex: i, id, source: clonePlain(source), trimRow: i, limitLabel: result.limitLabel });
    addRow(table, copyTrimResult(result));
  }
  writer.json('trim/cases.json', { count: cases.length, cases });
  writer.table('trim/values.fsgv', table.table);

  const freeRun = tableRef('trimFreeRun', tableOptions.dynamic);
  const freeCases = [];
  const selected = [
    ['cruise-300'], ['corner-220-p2'], ['corner-220-n2']
  ];
  for (let caseIndex = 0; caseIndex < selected.length; caseIndex += 1) {
    const id = selected[caseIndex][0];
    const index = TRIM_DEFINITIONS.findIndex((entry) => entry[0] === id);
    const source = makeSetup(api, TRIM_DEFINITIONS[index][1]);
    const sim = api.simCreate(source, { settle: 0 });
    let firstRow = null;
    for (let step = 0; step <= 500; step += 1) {
      if (step % 5 === 0) {
        const sample = captureCommitted(api, sim);
        const row = addRow(freeRun, { caseIndex, sample: detailSample(sample) });
        if (firstRow === null) firstRow = row;
      }
      if (step < 500) api.simStep(sim, api.SIM_DT);
    }
    const finalSample = captureCommitted(api, sim);
    freeCases.push({ caseIndex, id, firstRow, rowCount: 101, finalState: finalSample.state });
  }
  writer.json('trim/free-run-cases.json', { count: freeCases.length, cases: freeCases });
  writer.table('trim/free-run.fsgv', freeRun.table);
  return { cases: cases.length, freeRunCases: freeCases.length, freeRunRows: freeRun.table.rows.length };
}


function updateDynamicSummary(summary, sample) {
  summary.minNormalN = Math.min(summary.minNormalN, ...sample.ev.corners.map((corner) => corner.force));
  summary.minRemainingGapMm = Math.min(summary.minRemainingGapMm, ...sample.ev.corners.map((corner) => corner.remainingGapMm));
  for (const corner of sample.ev.corners) {
    if (corner.tire.usage !== null) summary.maxTireUsage = Math.max(summary.maxTireUsage, corner.tire.usage);
  }
  if (sample.flags.solverDegraded) summary.solverDegradedSteps += 1;
  if (!sample.flags.finite || !finiteState({ state: { ...sample.state, wheelAngle: sample.state.wheelAngle } })) {
    summary.finite = false;
  }
}

function newDynamicSummary() {
  return {
    finite: true, minNormalN: Infinity, minRemainingGapMm: Infinity,
    maxTireUsage: 0, solverDegradedSteps: 0, contactTransitions: 0,
    tireStatusTransitions: 0, anomalies: []
  };
}

function exportOneDynamic(api, writer, definition) {
  const sim = api.simCreate(definition.source, { settle: 0 });
  if (definition.kind) api.simStartExcitation(sim, definition.kind, definition.params || {});
  const initial = captureCommitted(api, sim);
  const stateTable = new GoldenTable('dynamicState', minimalSample(initial), tableOptions.dynamic);
  const detailTable = definition.detail === false ? null :
    new GoldenTable('dynamicDetail', detailSample(initial), tableOptions.dynamic);
  stateTable.add(minimalSample(initial));
  if (detailTable) detailTable.add(detailSample(initial));
  const events = [];
  const summary = newDynamicSummary();
  updateDynamicSummary(summary, initial);
  let previousTireStatus = initial.ev.corners.map((corner) => corner.tire.status);
  let previousFinite = initial.flags.finite;
  let previousSolver = initial.flags.solverDegraded;
  let lastSample = initial;

  for (let index = 0; index < SIM_STEPS; index += 1) {
    const beforeContact = copyContact(sim.contact);
    api.simStep(sim, api.SIM_DT);
    const sample = captureCommitted(api, sim);
    lastSample = sample;
    stateTable.add(minimalSample(sample));
    if (detailTable && sample.step % 5 === 0) detailTable.add(detailSample(sample));
    updateDynamicSummary(summary, sample);

    if (beforeContact.mode !== sample.contact.mode || beforeContact.branch !== sample.contact.branch) {
      summary.contactTransitions += 1;
      events.push({
        type: 'contact', step: sample.step, time: sample.time,
        from: { mode: beforeContact.mode, branch: beforeContact.branch },
        to: { mode: sample.contact.mode, branch: sample.contact.branch },
        reason: sample.contact.reason, dwell: sample.contact.dwell,
        demand: sample.ev.demand, capacity: sample.ev.capacity,
        slipSpeed: sample.contact.slipSpeed
      });
    }
    for (let cornerIndex = 0; cornerIndex < 4; cornerIndex += 1) {
      const status = sample.ev.corners[cornerIndex].tire.status;
      if (status !== previousTireStatus[cornerIndex]) {
        summary.tireStatusTransitions += 1;
        events.push({
          type: 'tireStatus', step: sample.step, time: sample.time,
          cornerIndex, from: previousTireStatus[cornerIndex], to: status
        });
      }
    }
    previousTireStatus = sample.ev.corners.map((corner) => corner.tire.status);
    if (previousFinite !== sample.flags.finite) {
      const anomaly = { type: 'finiteFlag', step: sample.step, from: previousFinite, to: sample.flags.finite };
      summary.anomalies.push(anomaly);
      events.push({ ...anomaly, time: sample.time });
      previousFinite = sample.flags.finite;
    }
    if (previousSolver !== sample.flags.solverDegraded) {
      events.push({
        type: 'solverDegraded', step: sample.step, time: sample.time,
        from: previousSolver, to: sample.flags.solverDegraded
      });
      previousSolver = sample.flags.solverDegraded;
    }
  }
  if (stateTable.rows.length !== SIM_STEPS + 1) throw new Error(definition.id + ' state row count');
  if (detailTable && detailTable.rows.length !== 601) throw new Error(definition.id + ' detail row count');
  writer.table('dynamics/' + definition.id + '.state.fsgv', stateTable);
  if (detailTable) writer.table('dynamics/' + definition.id + '.detail.fsgv', detailTable);
  writer.json('dynamics/' + definition.id + '.events.json', { count: events.length, events });
  return {
    id: definition.id, kind: definition.kind, source: clonePlain(definition.source),
    excitationParams: clonePlain(definition.params || {}),
    stateFile: 'dynamics/' + definition.id + '.state.fsgv',
    detailFile: detailTable ? 'dynamics/' + definition.id + '.detail.fsgv' : null,
    eventsFile: 'dynamics/' + definition.id + '.events.json',
    stateRows: stateTable.rows.length, detailRows: detailTable ? detailTable.rows.length : 0,
    eventCount: events.length, summary: clonePlain(summary), final: clonePlain(lastSample)
  };
}

function exportDynamics(api, writer) {
  const cases = [];
  for (const kind of MANEUVERS) {
    process.stderr.write('[golden] dynamic ' + kind + '\n');
    cases.push(exportOneDynamic(api, writer, {
      id: kind, kind, source: sourceForPreset(api, kind), params: {}, detail: true
    }));
  }
  for (const kind of IMPULSES) {
    process.stderr.write('[golden] dynamic ' + kind + '\n');
    cases.push(exportOneDynamic(api, writer, {
      id: kind, kind, source: sourceForPreset(api, kind), params: {}, detail: true
    }));
  }
  for (const ratio of [0.99, 1.01]) {
    const id = 'contact-capacity-' + String(Math.round(ratio * 100));
    const mu = 0.3;
    const slope = Math.atan(ratio * mu) * 180 / Math.PI;
    const source = makeSetup(api, { slope, friction: mu, surfaceGrip: mu });
    cases.push(exportOneDynamic(api, writer, { id, kind: null, source, params: {}, detail: false }));
  }
  writer.json('dynamics/cases.json', {
    maneuverCount: MANEUVERS.length, impulseCount: IMPULSES.length,
    contactBoundaryCount: 2, stepsPerCase: SIM_STEPS, cases
  });
  const allEvents = [];
  for (const testCase of cases) {
    const data = JSON.parse(readFileSync(join(writer.out, testCase.eventsFile), 'utf8'));
    allEvents.push(...data.events);
  }
  const holdToTire = allEvents.some((event) => event.type === 'contact' &&
    event.from.mode === 'HOLD' && event.from.branch === 'parking' &&
    event.to.mode === 'SLIP' && event.to.branch === 'tire');
  const tireToHold = allEvents.some((event) => event.type === 'contact' &&
    event.from.mode === 'SLIP' && event.from.branch === 'tire' &&
    event.to.mode === 'HOLD' && event.to.branch === 'parking');
  if (!holdToTire || !tireToHold) {
    throw new Error('missing HOLD/parking <-> SLIP/tire coverage: ' + holdToTire + '/' + tireToHold);
  }
  return {
    maneuverCases: MANEUVERS.length, impulseCases: IMPULSES.length,
    contactBoundaryCases: 2, stateRows: cases.reduce((sum, testCase) => sum + testCase.stateRows, 0),
    detailRows: cases.reduce((sum, testCase) => sum + testCase.detailRows, 0),
    contactTransitions: cases.reduce((sum, testCase) => sum + testCase.summary.contactTransitions, 0),
    tireStatusTransitions: cases.reduce((sum, testCase) => sum + testCase.summary.tireStatusTransitions, 0),
    holdToTire, tireToHold,
    anomalies: cases.flatMap((testCase) => testCase.summary.anomalies.map((anomaly) => ({ caseId: testCase.id, ...anomaly })))
  };
}

function randomBetween(random, limits) {
  return limits[0] + random() * (limits[1] - limits[0]);
}

function randomSource(api, index) {
  const caseSeed = (BASE_SEED + Math.imul(index, 0x9e3779b1)) >>> 0;
  const random = mulberry32(caseSeed);
  const raw = {};
  const first = ['dryMass', 'fuelMass', 'inertiaScale', 'maxDriveTorque', 'maxBrakeTorque', 'aeroRefClA', 'aeroRefCdA'];
  const second = ['frontWeightPct', 'cgHeight', 'cgLateral'];
  const third = ['wheelbase', 'trackFront', 'trackRear', 'wheelRadius'];
  const fourth = ['wheelRateF', 'wheelRateR', 'dampingF', 'dampingR', 'arbFront', 'arbRear'];
  const fifth = ['rideHeightF', 'rideHeightR', 'bumpStopGapF', 'bumpStopGapR'];
  const sixth = ['brakeBias', 'aeroLevel', 'aeroBalance', 'friction', 'slope', 'bank'];
  for (const key of first) raw[key] = randomBetween(random, api.NUM_LIMITS[key]);
  for (const key of second) raw[key] = randomBetween(random, api.NUM_LIMITS[key]);
  for (const key of third) raw[key] = randomBetween(random, api.NUM_LIMITS[key]);
  raw.tireWidthF = 0.24 + random() * (0.5 - 0.24);
  raw.tireWidthR = 0.24 + random() * (0.5 - 0.24);
  for (const key of fourth) raw[key] = randomBetween(random, api.NUM_LIMITS[key]);
  for (const key of fifth) raw[key] = randomBetween(random, api.NUM_LIMITS[key]);
  for (const key of sixth) raw[key] = randomBetween(random, api.NUM_LIMITS[key]);
  raw.surfaceGrip = raw.friction;
  raw.tireCompound = COMPOUNDS[Math.floor(random() * COMPOUNDS.length)];

  const regime = ['static', 'cruise', 'corner'][index % 3];
  const block = Math.floor(index / 3);
  let kind = null;
  let params = {};
  let scenario;
  raw.regime = regime;
  raw.steerDeg = 0;
  raw.throttle = 0;
  raw.brake = 0;
  if (regime === 'static') {
    scenario = 'static-' + (block % 2 === 0 ? 'rig' : 'proving-ground-controls');
    raw.venue = block % 2 === 0 ? 'rig' : 'provingGround';
    raw.speedKph = 0;
    raw.speedHold = false;
    kind = RANDOM_STATIC_EXCITATIONS[block % RANDOM_STATIC_EXCITATIONS.length];
    if (block % 2 === 1) {
      raw.steerDeg = randomBetween(random, api.NUM_LIMITS.steerDeg);
      raw.throttle = randomBetween(random, api.NUM_LIMITS.throttle);
      raw.brake = randomBetween(random, api.NUM_LIMITS.brake);
    }
  } else if (regime === 'cruise') {
    kind = RANDOM_CRUISE_EXCITATIONS[block % RANDOM_CRUISE_EXCITATIONS.length];
    const preset = api.EXCITATION_PRESETS[kind];
    scenario = 'cruise-' + kind + (block % 4 === 0 ? '-unsupported' : '-supported');
    raw.venue = 'provingGround';
    raw.speedKph = 40 + random() * 290;
    raw.speedHold = Boolean(preset.defaultSpeedHold);
    params = { speedKph: raw.speedKph };
    if (block % 4 !== 0) {
      raw.slope = 0; raw.bank = 0; raw.cgLateral = 0;
    }
  } else {
    scenario = 'corner-free' + (block % 4 === 0 ? '-unsupported' : '-supported');
    raw.venue = 'provingGround';
    raw.speedKph = 40 + random() * 290;
    raw.speedHold = false;
    raw.targetLatG = (random() * 2 - 1) * 4.5;
    raw.turnRadiusM = 0;
    if (block % 10 === 0) {
      raw.targetLatG = 0;
      raw.turnRadiusM = 20 + random() * 1980;
    }
    if (block % 4 !== 0) { raw.slope = 0; raw.bank = 0; }
  }
  const source = api.sanitizeState(raw, api.DEFAULTS);
  return { caseSeed, source, regime, scenario, kind, params };
}

function exportRandom(api, writer) {
  const staticTable = tableRef('randomStatic', tableOptions.static);
  const trimTable = tableRef('randomTrim', tableOptions.precise);
  const checkpoints = tableRef('randomCheckpoint', tableOptions.dynamic);
  const finals = tableRef('randomFinal', tableOptions.dynamic);
  const cases = [];
  const events = [];
  const anomalies = [];
  let feasibleTrim = 0;
  let infeasibleTrim = 0;
  let contactTransitions = 0;
  let checkpointRows = 0;

  for (let index = 0; index < 1000; index += 1) {
    if (index % 25 === 0) process.stderr.write('[golden] random ' + index + '/1000\n');
    const generated = randomSource(api, index);
    const caseId = 'random:' + String(index).padStart(4, '0');
    // simInitializeReference refines sim.reference for dynamic/trim.  The
    // standalone static golden must instead capture pure computeStatic first.
    const staticResult = normalizeStatic(api.computeStatic(generated.source));
    const sim = api.simCreate(generated.source, { settle: 0 });
    const trim = generated.regime === 'static' ?
      api.computeTrim(generated.source, sim.reference) : clonePlain(sim.trim);
    if (!trim) throw new Error(caseId + ' missing trim');
    const trimLimitLabel = trim.limitLabel;
    if (trim.feasible) feasibleTrim += 1; else infeasibleTrim += 1;
    addRow(staticTable, { caseIndex: index, result: staticResult });
    addRow(trimTable, { caseIndex: index, result: copyTrimResult(trim) });

    if (generated.kind) api.simStartExcitation(sim, generated.kind, generated.params);
    let sample = captureCommitted(api, sim);
    addRow(checkpoints, { caseIndex: index, sample: minimalSample(sample) });
    checkpointRows += 1;
    let previousFinite = sample.flags.finite;
    let previousSolver = sample.flags.solverDegraded;
    const caseAnomalies = [];
    let minNormalN = sample.ev.sumNormal;
    let minRemainingGapMm = Math.min(...sample.ev.corners.map((corner) => corner.remainingGapMm));
    let maxTireUsage = 0;
    let solverDegradedSteps = 0;
    let caseContactTransitions = 0;

    for (let step = 0; step < SIM_STEPS; step += 1) {
      const beforeContact = copyContact(sim.contact);
      const stepEv = api.simStep(sim, api.SIM_DT);
      for (const corner of stepEv.corners) {
        minNormalN = Math.min(minNormalN, corner.force);
        minRemainingGapMm = Math.min(minRemainingGapMm, corner.remainingGapMm);
        if (corner.tire && Number.isFinite(corner.tire.usage)) maxTireUsage = Math.max(maxTireUsage, corner.tire.usage);
      }
      if (sim.solverDegraded) solverDegradedSteps += 1;
      const contactChanged = beforeContact.mode !== sim.contact.mode || beforeContact.branch !== sim.contact.branch;
      const checkpoint = sim.stepCount % 500 === 0;
      if (contactChanged || checkpoint) sample = captureCommitted(api, sim);
      if (checkpoint) {
        addRow(checkpoints, { caseIndex: index, sample: minimalSample(sample) });
        checkpointRows += 1;
      }
      if (contactChanged) {
        caseContactTransitions += 1;
        contactTransitions += 1;
        events.push({
          caseIndex: index, caseId, type: 'contact', step: sim.stepCount, time: sim.time,
          from: { mode: beforeContact.mode, branch: beforeContact.branch },
          to: { mode: sim.contact.mode, branch: sim.contact.branch },
          reason: sim.contact.reason, dwell: sim.contact.dwell,
          demand: sample.ev.demand, capacity: sample.ev.capacity
        });
      }
      const stateFinite = finiteState(sim);
      if (previousFinite !== sim.flags.finite || !stateFinite) {
        const anomaly = {
          caseIndex: index, caseId, type: 'finite', step: sim.stepCount,
          flagBefore: previousFinite, flagAfter: sim.flags.finite, stateFinite
        };
        if (caseAnomalies.length === 0 || caseAnomalies[caseAnomalies.length - 1].step !== sim.stepCount) {
          caseAnomalies.push(anomaly);
          events.push({ ...anomaly, time: sim.time });
        }
        previousFinite = sim.flags.finite;
      }
      if (previousSolver !== sim.solverDegraded) {
        events.push({
          caseIndex: index, caseId, type: 'solverDegraded', step: sim.stepCount, time: sim.time,
          from: previousSolver, to: sim.solverDegraded
        });
        previousSolver = sim.solverDegraded;
      }
    }
    sample = captureCommitted(api, sim);
    addRow(finals, {
      caseIndex: index, sample: detailSample(sample),
      finalState: sample.state, finalTireState: sample.tireState
    });
    if (!sample.flags.finite) {
      const anomaly = { caseIndex: index, caseId, type: 'finalFiniteFlag', step: sample.step };
      caseAnomalies.push(anomaly);
    }
    anomalies.push(...caseAnomalies);
    cases.push({
      caseIndex: index, caseId, caseSeed: generated.caseSeed,
      regime: generated.regime, scenario: generated.scenario,
      source: clonePlain(generated.source),
      excitation: generated.kind ? { kind: generated.kind, params: clonePlain(generated.params) } : null,
      staticRow: index, trimRow: index, checkpointFirstRow: index * 7,
      checkpointRowCount: 7, finalRow: index,
      trimFeasible: trim.feasible, trimReason: trim.reason, trimLimitLabel,
      summary: {
        finite: caseAnomalies.length === 0 && sample.flags.finite,
        minNormalN, minRemainingGapMm, maxTireUsage, solverDegradedSteps,
        contactTransitions: caseContactTransitions
      },
      anomalies: caseAnomalies
    });
  }
  if (checkpointRows !== 7000) throw new Error('random checkpoint row count: ' + checkpointRows);
  writer.table('random/static.fsgv', staticTable.table);
  writer.table('random/trim.fsgv', trimTable.table);
  writer.table('random/checkpoints.fsgv', checkpoints.table);
  writer.table('random/final.fsgv', finals.table);
  writer.json('random/events.json', { count: events.length, events });
  writer.json('random/cases.json', {
    count: cases.length, baseSeed: BASE_SEED,
    seedRule: '(baseSeed + Math.imul(caseIndex, 0x9e3779b1)) >>> 0',
    dynamicStepsPerCase: SIM_STEPS, checkpointSteps: [0, 500, 1000, 1500, 2000, 2500, 3000],
    cases
  });
  return {
    cases: cases.length, staticRows: staticTable.table.rows.length,
    trimRows: trimTable.table.rows.length, checkpointRows, finalRows: finals.table.rows.length,
    dynamicSteps: cases.length * SIM_STEPS, feasibleTrim, infeasibleTrim,
    contactTransitions, eventCount: events.length, anomalies
  };
}

function exportEncodingVector(writer) {
  const table = new GoldenTable('encoding', { classIndex: 0, value: 0 }, {
    atol: 0, rtol: 0, allowNull: () => true, allowNonFinite: () => true
  });
  for (const [classIndex, value] of [[0, 0], [1, -0], [2, NaN], [3, Infinity], [4, -Infinity], [5, null]]) {
    table.add({ classIndex, value });
  }
  writer.table('unit/encoding.fsgv', table);
  const data = readFileSync(join(writer.out, 'unit/encoding.fsgv'));
  const headerBytes = data.readUInt32LE(12);
  const dataOffset = Math.ceil((32 + headerBytes) / 8) * 8;
  if (data.readBigUInt64LE(dataOffset + (2 + 1) * 8) !== 0x8000000000000000n) {
    throw new Error('negative zero bit pattern was not preserved');
  }
  if (data.readBigUInt64LE(dataOffset + (2 * 2 + 1) * 8) !== CANONICAL_NAN_BITS) {
    throw new Error('canonical NaN bit pattern mismatch');
  }
  const tagOffset = dataOffset + 6 * 2 * 8;
  if (data.readUInt8(tagOffset + 2 * 2 + 1) !== 2 || data.readUInt8(tagOffset + 5 * 2 + 1) !== 1) {
    throw new Error('special-value tag mismatch');
  }
  if (canonicalStringify({ value: -0 }) !== '{"value":{"$f64":"-0"}}') throw new Error('JSON -0 encoding');
  if (canonicalStringify({ value: NaN }) !== '{"value":{"$f64":"NaN"}}') throw new Error('JSON NaN encoding');
}

function assertCoverage(coverage) {
  const checks = [
    [coverage.staticCases === 14, '14 static cases'],
    [coverage.roadFrameCases === 9, 'directed road frames'],
    [coverage.legacyCompatibility.cases === 7 && coverage.legacyCompatibility.targetSchemaVersion === 2, 'legacy v0.8 compatibility'],
    [coverage.curvature.curvatureCases === 18 && coverage.curvature.fallbackCases === 2, 'curvature/fallback cases'],
    [coverage.curvature.motionRatio && coverage.curvature.dTheta && coverage.curvature.d2 && coverage.curvature.curvatureClamp, 'all static fallback branches'],
    [coverage.suspension.coldRows === 1100 && coverage.suspension.warmRows === 1100, 'suspension cold/warm rows'],
    [coverage.suspension.fallbackRows > 0, 'suspension fallback'],
    [coverage.tire.ellipseRows === 1944 && coverage.tire.focusedRows > 0, 'tire grids'],
    [coverage.driveline.torqueRows > 0 && coverage.driveline.stepRows > 0, 'driveline'],
    [coverage.aeroRows === 72, 'aero grid'],
    [coverage.road.kinds === 4 && coverage.road.rows === 4 * 3001, 'four road waveforms'],
    [coverage.dynamics.maneuverCases === 10 && coverage.dynamics.impulseCases === 3, '10 maneuvers + 3 impulses'],
    [coverage.dynamics.contactBoundaryCases === 2, 'contact boundary cases'],
    [coverage.dynamics.holdToTire && coverage.dynamics.tireToHold, 'bidirectional contact transitions'],
    [coverage.trim.cases === 14 && coverage.trim.freeRunCases === 3, 'trim and free-run'],
    [coverage.random.cases === 1000 && coverage.random.dynamicSteps === 3000000, '1000 random dynamic cases'],
    [coverage.random.staticRows === 1000 && coverage.random.trimRows === 1000, 'random static/trim'],
    [coverage.random.checkpointRows === 7000 && coverage.random.finalRows === 1000, 'random checkpoint/final rows']
  ];
  for (const [ok, message] of checks) if (!ok) throw new Error('coverage self-check failed: ' + message);
}

function main() {
  const out = parseOut(process.argv.slice(2));
  const api = loadPhysics([
    'sanitizeState', 'computeRoadFrame', 'simReferencePoint', 'simSetDriverInput', 'TRIM_MAX_RACK_M',
    'TIRE_N_REF', 'TIRE_WIDTH_REF', 'TIRE_V_EPS', 'TIRE_ROLL_MIN',
    'STORAGE_KEY', 'STORAGE_KEY_SETUP', 'STORAGE_KEY_CONDITION', 'STORAGE_KEY_VIEW',
    'STORAGE_SCHEMA_VERSION', 'LEGACY_MODERN_V07', 'migrateLegacyModernSpec'
  ]);
  const actualManeuvers = Object.values(api.EXCITATION_PRESETS).filter((preset) => preset.category === 'maneuver').map((preset) => preset.kind);
  if (canonicalStringify(actualManeuvers) !== canonicalStringify(MANEUVERS)) throw new Error('maneuver preset contract changed');
  const writer = new PackageWriter(out);
  exportEncodingVector(writer);
  process.stderr.write('[golden] static\n');
  const coverage = { staticCases: exportStatic(api, writer) };
  process.stderr.write('[golden] suspension\n');
  coverage.roadFrameCases = exportRoadFrames(api, writer);
  coverage.legacyCompatibility = exportLegacyCompatibility(api, writer);
  coverage.curvature = exportCurvatureAndFallbacks(api, writer);
  coverage.suspension = exportSuspension(api, writer);
  process.stderr.write('[golden] tire/driveline/aero\n');
  coverage.tire = exportTires(api, writer);
  coverage.driveline = exportDriveline(api, writer);
  coverage.aeroRows = exportAero(api, writer);
  process.stderr.write('[golden] road waveforms\n');
  coverage.road = exportRoads(api, writer);
  process.stderr.write('[golden] trim\n');
  coverage.trim = exportTrim(api, writer);
  coverage.dynamics = exportDynamics(api, writer);
  process.stderr.write('[golden] random suite\n');
  coverage.random = exportRandom(api, writer);
  assertCoverage(coverage);

  const sourceFiles = PHYSICS_FILES.concat('tools/export-golden-vectors.mjs').sort().map((path) => ({
    path, sha256: sha256(readFileSync(join(ROOT, path)))
  }));
  const baselineAnomalies = coverage.dynamics.anomalies.concat(coverage.random.anomalies);
  const manifest = {
    format: 'fs01-golden', formatVersion: FORMAT_VERSION,
    appVersion: APP_VERSION, baselineCommit: BASELINE_COMMIT,
    baseSeed: BASE_SEED, physicsStepHz: 500, dynamicDurationSeconds: 6,
    cornerOrder: CORNERS, quaternionOrder: ['w', 'x', 'y', 'z'],
    sourceFiles,
    comparisonPolicy: {
      staticSingleStep: 'atol=1e-12 is the absolute JS/Rust field difference gate, not a physical equilibrium residual.',
      relativeError: 'diagnostic-only for static/single-step tables; it never replaces the absolute field gate.',
      physicalResiduals: 'forceError/momentError and existing physical self-tests retain their own independent thresholds.',
      dynamicTrajectories: 'use the R1 dynamic contract and per-column atol/rtol; static policy is not a relaxation.'
    },
    canonicalJson: {
      keyOrder: 'lexicographic', numberEncoding: 'ECMAScript-finite-plus-$f64-tags',
      specialValues: ['-0', 'NaN', '+Infinity', '-Infinity'], newline: 'LF'
    },
    validation: {
      unitColumnsChecked: writer.unitColumnsChecked,
      criticalUnitAssertions: writer.criticalUnitAssertions,
      allUnitsNonEmpty: true
    },
    binary: {
      magic: 'FS01GV01', endianness: 'little', valueType: 'IEEE-754-binary64',
      rowOrder: 'row-major', tags: ['finite', 'null-or-N/A', 'NaN', '+Infinity', '-Infinity'],
      canonicalNaNBits: '0x7ff8000000000000'
    },
    nonFinitePolicy: {
      default: 'reject',
      allowedTables: ['static/fallbacks.fsgv', 'suspension/degraded.fsgv', 'unit/encoding.fsgv']
    },
    coverage,
    baselineAnomalyCount: baselineAnomalies.length,
    tables: writer.tables
  };
  const result = writer.finish(manifest);
  process.stdout.write(canonicalStringify({
    format: manifest.format, baselineCommit: BASELINE_COMMIT,
    packageSha256: result.packageSha256, files: result.files, bytes: result.bytes,
    coverage, baselineAnomalyCount: baselineAnomalies.length
  }) + '\n');
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    process.stderr.write('[golden] FAIL ' + (error && error.stack ? error.stack : String(error)) + '\n');
    process.exitCode = 1;
  }
}

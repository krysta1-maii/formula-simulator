#!/usr/bin/env node
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync,
  writeFileSync, lstatSync, realpathSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { normalizeStatic, prepareOutputDirectory } from './export-golden-vectors.mjs';
import { loadPhysics } from './audit/_harness.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const GOLDEN = process.env.GOLDEN_DIR ?
  resolve(ROOT, process.env.GOLDEN_DIR) : join(ROOT, 'crates/fs01-parity-cli/golden/v0.8.0');
const TEST_ROOT = join(ROOT, '.tmp-review', 'test-golden-vectors-' + process.pid);
let checks = 0;
let failures = 0;

function check(name, condition) {
  checks += 1;
  if (condition) console.log('  ok   ' + name);
  else { failures += 1; console.error('  FAIL ' + name); }
}

function expectReject(name, fn, messagePart) {
  let message = '';
  try { fn(); } catch (error) { message = error && error.message ? error.message : String(error); }
  check(name + ' rejects', message !== '');
  if (messagePart) check(name + ' reason', message.includes(messagePart));
}

function walk(directory, prefix = '') {
  const rows = [];
  for (const name of readdirSync(directory).sort()) {
    const absolute = join(directory, name);
    const rel = prefix ? prefix + '/' + name : name;
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) rows.push(...walk(absolute, rel));
    else if (stat.isFile()) rows.push(rel);
  }
  return rows;
}

function verifyNonFinitePolicy() {
  const manifest = JSON.parse(readFileSync(join(GOLDEN, 'manifest.json'), 'utf8'));
  const schemaTables = [];
  for (const path of walk(GOLDEN)) {
    if (!path.endsWith('.fsgv')) continue;
    const data = readFileSync(join(GOLDEN, path));
    check(path + ' magic', data.subarray(0, 8).toString('ascii') === 'FS01GV01');
    const headerBytes = data.readUInt32LE(12);
    const header = JSON.parse(data.subarray(32, 32 + headerBytes).toString('utf8'));
    if (header.columns.some((column) => column.allowNonFinite === true)) schemaTables.push(path);
  }
  schemaTables.sort();
  const declared = manifest.nonFinitePolicy.allowedTables;
  check('nonFinitePolicy matches binary schemas',
    JSON.stringify(declared) === JSON.stringify(schemaTables));
  check('nonFinitePolicy contains exactly the three reviewed tables',
    JSON.stringify(schemaTables) === JSON.stringify([
      'static/fallbacks.fsgv', 'suspension/degraded.fsgv', 'unit/encoding.fsgv'
    ]));
}

function openNumericTable(path) {
  const data = readFileSync(path);
  const headerBytes = data.readUInt32LE(12);
  const header = JSON.parse(data.subarray(32, 32 + headerBytes).toString('utf8'));
  const rows = Number(data.readBigUInt64LE(16));
  const columns = data.readUInt32LE(24);
  const tagBytes = data.readUInt32LE(28);
  const dataOffset = Math.ceil((32 + headerBytes) / 8) * 8;
  const tagOffset = dataOffset + rows * columns * 8;
  return {
    header, rows,
    cell(row, column) {
      return {
        tag: tagBytes ? data.readUInt8(tagOffset + row * columns + column) : 0,
        value: data.readDoubleLE(dataOffset + (row * columns + column) * 8)
      };
    },
    value(row, column) {
      const cell = this.cell(row, column);
      if (cell.tag !== 0) throw new Error('unexpected non-finite static cell at row ' + row + ', column ' + column);
      return cell.value;
    }
  };
}

function staticCell(raw, column) {
  if (column.kind === 'enum') return column.values.indexOf(raw);
  if (column.kind === 'bool') return raw ? 1 : 0;
  return raw;
}

function verifyRandomStaticTruth() {
  const randomCases = JSON.parse(readFileSync(join(GOLDEN, 'random/cases.json'), 'utf8')).cases;
  const table = openNumericTable(join(GOLDEN, 'random/static.fsgv'));
  const prefix = '/randomStatic/result';
  const representatives = [0, 1, 2, 17, 333, 667, 999];
  const expectedSeeds = [20261031, 2674696792, 1034165257, 2195996008, 3479073764, 1002387666, 1806764638];
  check('random representative case seeds remain unchanged',
    JSON.stringify(representatives.map((index) => randomCases[index].caseSeed)) === JSON.stringify(expectedSeeds));
  const api = loadPhysics([]);
  let firstHeave = null;

  for (const index of representatives) {
    const source = randomCases[index].source;
    const pure = normalizeStatic(api.computeStatic(source));
    const dynamic = normalizeStatic(api.simCreate(source, { settle: 0 }).reference);
    const mismatches = [];
    let dynamicDifferences = 0;
    for (let columnIndex = 0; columnIndex < table.header.columns.length; columnIndex += 1) {
      const column = table.header.columns[columnIndex];
      if (column.path === '/randomStatic/caseIndex') {
        if (table.value(index, columnIndex) !== index) mismatches.push(column.path);
        continue;
      }
      if (!column.path.startsWith(prefix + '/')) continue;
      const keys = column.path.slice(prefix.length).split('/').filter(Boolean);
      let pureRaw = pure;
      let dynamicRaw = dynamic;
      for (const key of keys) { pureRaw = pureRaw[key]; dynamicRaw = dynamicRaw[key]; }
      const expected = staticCell(pureRaw, column);
      const dynamicValue = staticCell(dynamicRaw, column);
      const actual = table.value(index, columnIndex);
      if (!Object.is(actual, expected)) mismatches.push(column.path);
      if (!Object.is(expected, dynamicValue)) dynamicDifferences += 1;
      if (index === 0 && column.path === prefix + '/heave') {
        firstHeave = { actual, expected, dynamicValue };
      }
    }
    check('random:' + String(index).padStart(4, '0') +
      ' every static column equals pure computeStatic(source)', mismatches.length === 0);
    if (mismatches.length) console.error('    first mismatches: ' + mismatches.slice(0, 5).join(', '));
    check('random:' + String(index).padStart(4, '0') +
      ' pure static differs from initialized dynamic reference', dynamicDifferences > 0);
  }
  check('first random heave is pure static, not sim.reference',
    firstHeave && Object.is(firstHeave.actual, firstHeave.expected) &&
    !Object.is(firstHeave.actual, firstHeave.dynamicValue));
  if (firstHeave) {
    console.log('  info first random heave: golden=' + firstHeave.actual +
      ' computeStatic=' + firstHeave.expected + ' sim.reference=' + firstHeave.dynamicValue);
  }
}

const CORNERS_FOR_TEST = ['FL', 'FR', 'RL', 'RR'];

function decodeCanonicalNumbers(value) {
  if (Array.isArray(value)) return value.map(decodeCanonicalNumbers);
  if (value && typeof value === 'object') {
    if (Object.keys(value).length === 1 && typeof value.$f64 === 'string') {
      if (value.$f64 === '-0') return -0;
      if (value.$f64 === 'NaN') return NaN;
      if (value.$f64 === '+Infinity') return Infinity;
      if (value.$f64 === '-Infinity') return -Infinity;
    }
    const out = {};
    for (const key of Object.keys(value)) out[key] = decodeCanonicalNumbers(value[key]);
    return out;
  }
  return value;
}

function verifyDegradedInputs() {
  const document = decodeCanonicalNumbers(JSON.parse(readFileSync(join(GOLDEN, 'suspension/degraded-cases.json'), 'utf8')));
  check('degraded input schema and single case', document.schema === 'fs01-suspension-degraded-input' &&
    document.cases.length === 1 && document.quaternionOrder.join(',') === 'w,x,y,z');
  const fixture = document.cases[0];
  check('degraded input carries full reference mechanism and design',
    fixture.reference.suspension.corners.length === 4 && fixture.reference.suspension.design.length === 4 &&
    fixture.reference.suspension.corners.every((corner) => corner.designData));
  check('degraded input carries seeds, ratios, rack and road',
    fixture.cornerSeed.length === 4 && fixture.cornerRatio.length === 4 &&
    Number.isFinite(fixture.rackShift) && fixture.roadY.length === 4 && fixture.roadVelY.length === 4);

  const api = loadPhysics([]);
  // Independent replay: deliberately do not call simCreate here.
  const replay = {
    reference: structuredClone(fixture.reference),
    state: structuredClone(fixture.evaluationState),
    tireState: structuredClone(fixture.tireState),
    driverInput: structuredClone(fixture.driverInput),
    time: fixture.time,
    impulse: null,
    excitation: null,
    maneuverAlteredSpeed: fixture.maneuverAlteredSpeed,
    trim: structuredClone(fixture.trim),
    contact: structuredClone(fixture.contact),
    cornerSeed: structuredClone(fixture.cornerSeed),
    cornerRatio: structuredClone(fixture.cornerRatio),
    rackShift: fixture.rackShift
  };
  const ev = api.simEvaluate(replay, fixture.dt);
  const expectedRows = ev.corners.map((corner) => ({
    corner: corner.key, coilSource: corner.coilSource, fallbackReason: corner.fallbackReason,
    springForce: corner.springForce, dampingForce: corner.dampingForce,
    force: corner.force, contact: corner.contact, solved: corner.solved
  }));
  check('degraded independent replay preserves fallback coverage',
    expectedRows.length === 4 && expectedRows.some((row) => row.coilSource === 'fallback'));

  const table = openNumericTable(join(GOLDEN, 'suspension/degraded.fsgv'));
  for (let rowIndex = 0; rowIndex < expectedRows.length; rowIndex += 1) {
    const mismatches = [];
    for (let columnIndex = 0; columnIndex < table.header.columns.length; columnIndex += 1) {
      const column = table.header.columns[columnIndex];
      const keys = column.path.slice('/degraded'.length).split('/').filter(Boolean);
      let raw = expectedRows[rowIndex];
      for (const key of keys) raw = raw[key];
      const actual = table.cell(rowIndex, columnIndex);
      if (raw === null || raw === undefined) {
        if (actual.tag !== 1) mismatches.push(column.path + ' null-tag');
        continue;
      }
      const expected = staticCell(raw, column);
      const expectedTag = Number.isNaN(expected) ? 2 : expected === Infinity ? 3 : expected === -Infinity ? 4 : 0;
      if (actual.tag !== expectedTag || (expectedTag === 0 && !Object.is(actual.value, expected))) {
        mismatches.push(column.path);
      }
    }
    check('degraded ' + CORNERS_FOR_TEST[rowIndex] + ' independent replay matches every golden column',
      mismatches.length === 0);
    if (mismatches.length) console.error('    first mismatches: ' + mismatches.slice(0, 5).join(', '));
  }

  const q20 = api.simQuatFromEuler(0, 20 * Math.PI / 180, 0);
  check('degraded original and evaluation quaternions are explicit and exact',
    fixture.initialBodyQuatWxyz.every((value, index) =>
      Object.is(value, fixture.initialState[['qw', 'qx', 'qy', 'qz'][index]])) &&
    fixture.evaluationBodyQuatWxyz.every((value, index) => Object.is(value, q20[index])));
  check('degraded quaternion change preserves CG and wheel state',
    ['x', 'y', 'z', 'vx', 'vy', 'vz'].every((key) =>
      Object.is(fixture.initialState[key], fixture.evaluationState[key])) &&
    isDeepStrictEqual(fixture.initialState.wheelOmega, fixture.evaluationState.wheelOmega) &&
    isDeepStrictEqual(fixture.initialState.wheelAngle, fixture.evaluationState.wheelAngle));

  // Validate the recorded inputs against the real generation path separately.
  const fresh = api.simCreate(fixture.source, { settle: 0 });
  const freshState = {
    x: fresh.state.x, y: fresh.state.y, z: fresh.state.z,
    vx: fresh.state.vx, vy: fresh.state.vy, vz: fresh.state.vz,
    qw: fresh.state.qw, qx: fresh.state.qx, qy: fresh.state.qy, qz: fresh.state.qz,
    wx: fresh.state.wx, wy: fresh.state.wy, wz: fresh.state.wz,
    wheelOmega: Array.from(fresh.state.wheelOmega), wheelAngle: Array.from(fresh.state.wheelAngle)
  };
  check('degraded recorded initial CG/quat/wheels match simCreate', isDeepStrictEqual(fixture.initialState, freshState));
  check('degraded recorded seed/ratio match simCreate',
    isDeepStrictEqual(fixture.cornerSeed, fresh.cornerSeed) &&
    isDeepStrictEqual(fixture.cornerRatio, fresh.cornerRatio));
  check('degraded recorded rack and CG body match simCreate',
    Object.is(fixture.rackShift, fresh.rackShift) &&
    isDeepStrictEqual(fixture.reference.cgBody, fresh.reference.cgBody));
  const freshCorners = decodeCanonicalNumbers(fresh.reference.suspension.corners);
  check('degraded recorded corners/designData match simCreate',
    isDeepStrictEqual(fixture.reference.suspension.corners, freshCorners));
}

function run() {
  mkdirSync(dirname(TEST_ROOT), { recursive: true });
  if (existsSync(TEST_ROOT)) throw new Error('test directory already exists: ' + TEST_ROOT);
  mkdirSync(TEST_ROOT);
  try {
    const workspace = join(TEST_ROOT, 'workspace');
    const outside = join(TEST_ROOT, 'outside');
    mkdirSync(workspace);
    mkdirSync(outside);

    const nested = join(workspace, 'a/b/golden');
    const created = prepareOutputDirectory(workspace, nested);
    check('nearest workspace-root ancestor allows nested creation', created === realpathSync(nested));

    const existing = join(workspace, 'existing-empty');
    mkdirSync(existing);
    check('existing empty directory accepted', prepareOutputDirectory(workspace, existing) === realpathSync(existing));

    const nonempty = join(workspace, 'nonempty');
    mkdirSync(nonempty);
    writeFileSync(join(nonempty, 'keep'), 'x');
    expectReject('nonempty output', () => prepareOutputDirectory(workspace, nonempty), 'must be empty');
    check('nonempty output content preserved', readFileSync(join(nonempty, 'keep'), 'utf8') === 'x');

    const lexicalEscape = join(workspace, '..', 'lexical-escape');
    expectReject('lexical escape', () => prepareOutputDirectory(workspace, lexicalEscape), 'non-root directory');
    check('lexical escape creates nothing', !existsSync(lexicalEscape));

    const emptyTarget = join(workspace, 'empty-target');
    mkdirSync(emptyTarget);
    const outputLink = join(workspace, 'output-link');
    symlinkSync(emptyTarget, outputLink, 'dir');
    expectReject('output directory symlink', () => prepareOutputDirectory(workspace, outputLink), 'real directory');

    const parentLink = join(workspace, 'parent-outside');
    symlinkSync(outside, parentLink, 'dir');
    const escapedChild = join(parentLink, 'nested/golden');
    expectReject('parent symlink outside workspace',
      () => prepareOutputDirectory(workspace, escapedChild), 'outside the workspace');
    check('parent symlink rejection happens before any write', readdirSync(outside).length === 0);

    const internalParent = join(workspace, 'internal-parent');
    mkdirSync(internalParent);
    const internalLink = join(workspace, 'parent-inside');
    symlinkSync(internalParent, internalLink, 'dir');
    const internalOutput = prepareOutputDirectory(workspace, join(internalLink, 'nested/golden'));
    check('contained parent symlink remains supported', internalOutput.startsWith(realpathSync(workspace)));

    const fileAncestor = join(workspace, 'plain-file');
    writeFileSync(fileAncestor, 'x');
    expectReject('file ancestor', () => prepareOutputDirectory(workspace, join(fileAncestor, 'child')));

    if (!process.argv.includes('--skip-package')) {
      verifyNonFinitePolicy();
      verifyRandomStaticTruth();
      verifyDegradedInputs();
    }
  } finally {
    const resolved = resolve(TEST_ROOT);
    if (dirname(resolved) !== resolve(ROOT, '.tmp-review') ||
        !basename(resolved).startsWith('test-golden-vectors-')) {
      throw new Error('refusing unsafe test cleanup: ' + resolved);
    }
    rmSync(resolved, { recursive: true, force: false });
  }
}

try {
  run();
} catch (error) {
  failures += 1;
  console.error(error && error.stack ? error.stack : String(error));
}
console.log((failures ? 'FAIL  ' : 'PASS  ') + (checks - failures) + '/' + checks + ' golden-vector checks');
if (failures) process.exitCode = 1;

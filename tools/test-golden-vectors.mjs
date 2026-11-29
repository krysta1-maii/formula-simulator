#!/usr/bin/env node
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync,
  writeFileSync, lstatSync, realpathSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareOutputDirectory } from './export-golden-vectors.mjs';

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

    if (!process.argv.includes('--skip-package')) verifyNonFinitePolicy();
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

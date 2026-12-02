#!/usr/bin/env node
import { readFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { renderIndexHtml, build } from './build.mjs';
import { renderCarAssetModule } from './build-car-asset.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const MAX_INDEX_HTML_BYTES = Math.round(2.4 * 1024 * 1024); // 2.4 MiB ceiling
export const MAX_CAR_ASSET_BYTES = 350 * 1024; // 350 KiB ceiling

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function verifyIndexHtml({ root = ROOT, target = 'index.html', maxBytes = MAX_INDEX_HTML_BYTES } = {}) {
  const { html } = await renderIndexHtml({ root });
  const expectedHash = sha256(html);
  const expectedBytes = Buffer.byteLength(html, 'utf8');
  const absolute = isAbsolute(target) ? resolve(target) : resolve(root, target);
  let actual = null;
  try {
    actual = await readFile(absolute, 'utf8');
  } catch (_) {
    return { ok: false, reason: 'missing', target: absolute, expectedHash, expectedBytes, maxBytes, withinBudget: expectedBytes <= maxBytes };
  }
  const actualBytes = Buffer.byteLength(actual, 'utf8');
  const withinBudget = expectedBytes <= maxBytes && actualBytes <= maxBytes;
  return {
    ok: actual === html && withinBudget,
    reason: actual !== html ? 'content differs' : (withinBudget ? null : 'exceeds byte budget (' + actualBytes + ' B > ' + maxBytes + ' B)'),
    target: absolute,
    actualHash: sha256(actual),
    expectedHash,
    actualBytes,
    expectedBytes,
    maxBytes,
    withinBudget
  };
}

export async function assertBuildCurrent({ root = ROOT, target = 'index.html', maxBytes = MAX_INDEX_HTML_BYTES } = {}) {
  const result = await verifyIndexHtml({ root, target, maxBytes });
  if (result.ok) return result;
  if (result.actualHash && result.actualHash === result.expectedHash && result.withinBudget === false) {
    throw new Error(
      'built artifact exceeds size ceiling: ' + result.target +
      '\n  actual ' + result.actualBytes + ' B > ceiling ' + result.maxBytes + ' B'
    );
  }
  const actual = result.actualHash ? result.actualHash + ' / ' + result.actualBytes + ' B' : result.reason;
  throw new Error(
    'built artifact does not match current sources: ' + result.target +
    '\n  expected ' + result.expectedHash + ' / ' + result.expectedBytes + ' B' +
    '\n  actual   ' + actual +
    '\n  run npm run build before launching browser tests'
  );
}

export async function verifyCarAsset({ root = ROOT, target = 'src/js/18-car-asset.js', maxBytes = MAX_CAR_ASSET_BYTES } = {}) {
  const expected = renderCarAssetModule();
  const expectedHash = sha256(expected);
  const expectedBytes = Buffer.byteLength(expected, 'utf8');
  const absolute = isAbsolute(target) ? resolve(target) : resolve(root, target);
  let actual = null;
  try {
    actual = await readFile(absolute, 'utf8');
  } catch (_) {
    return { ok: false, reason: 'missing', target: absolute, expectedHash, expectedBytes, maxBytes, withinBudget: expectedBytes <= maxBytes };
  }
  const actualBytes = Buffer.byteLength(actual, 'utf8');
  const withinBudget = expectedBytes <= maxBytes && actualBytes <= maxBytes;
  return {
    ok: actual === expected && withinBudget,
    reason: actual !== expected ? 'content differs from tools/build-car-asset.mjs' : (withinBudget ? null : 'exceeds byte budget (' + actualBytes + ' B > ' + maxBytes + ' B)'),
    target: absolute,
    actualHash: sha256(actual),
    expectedHash,
    actualBytes,
    expectedBytes,
    maxBytes,
    withinBudget
  };
}

export async function assertCarAssetCurrent({ root = ROOT, target = 'src/js/18-car-asset.js', maxBytes = MAX_CAR_ASSET_BYTES } = {}) {
  const result = await verifyCarAsset({ root, target, maxBytes });
  if (result.ok) return result;
  if (result.actualHash && result.actualHash === result.expectedHash && result.withinBudget === false) {
    throw new Error(
      'generated car asset exceeds size ceiling: ' + result.target +
      '\n  actual ' + result.actualBytes + ' B > ceiling ' + result.maxBytes + ' B'
    );
  }
  const actual = result.actualHash ? result.actualHash + ' / ' + result.actualBytes + ' B' : result.reason;
  throw new Error(
    'generated car asset does not match tools/build-car-asset.mjs: ' + result.target +
    '\n  expected ' + result.expectedHash + ' / ' + result.expectedBytes + ' B' +
    '\n  actual   ' + actual +
    '\n  run npm run build:assets to regenerate src/js/18-car-asset.js'
  );
}

function readOptionValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(flag + ' requires a value');
  }
  return value;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const target = readOptionValue(argv, '--target') || 'index.html';
  const allowStale = argv.includes('--allow-stale');
  const strict = !allowStale;
  if (strict) {
    const assetResult = await verifyCarAsset();
    if (!assetResult.ok) {
      console.error('FAIL build:check  src/js/18-car-asset.js ' + (assetResult.reason || 'content differs from tools/build-car-asset.mjs'));
      console.error('  expected ' + assetResult.expectedHash + '  ' + assetResult.expectedBytes + ' B  (budget <= ' + assetResult.maxBytes + ' B)');
      if (assetResult.actualHash) console.error('  actual   ' + assetResult.actualHash + '  ' + assetResult.actualBytes + ' B');
      if (assetResult.withinBudget !== false) console.error('  运行 npm run build:assets 重建 src/js/18-car-asset.js');
      process.exit(1);
    }
    console.log('18-car-asset.js 与生成器一致  ' + assetResult.expectedBytes + ' B / ' + assetResult.maxBytes + ' B  sha256 ' + assetResult.expectedHash + '  (' + assetResult.target + ')');
  }
  const result = await verifyIndexHtml({ target });
  if (result.ok) {
    console.log('index.html 与源码一致  ' + result.expectedBytes + ' B / ' + result.maxBytes + ' B  sha256 ' + result.expectedHash + '  (' + result.target + ')');
    process.exit(0);
  }
  if (allowStale && result.withinBudget !== false) {
    const temp = join(tmpdir(), 'fs-check-build-' + process.pid + '.html');
    const built = await build({ out: temp, write: true });
    const tempText = await readFile(temp, 'utf8');
    try { await unlink(temp); } catch (_) { /* noop */ }
    if (tempText === built.html) {
      console.log('STALE index.html  ' + (result.reason || 'content differs') + '  (--allow-stale)');
      console.log('临时重建与源码一致  ' + built.bytes + ' B  sha256 ' + built.sha256 + '  (' + temp + ')');
      console.log('严格产物门禁请运行 npm run build:check');
      process.exit(0);
    }
    console.error('FAIL build:check  临时重建与源码不一致');
    process.exit(1);
  }
  console.error('FAIL build:check  ' + (result.reason || 'content differs'));
  console.error('  expected ' + result.expectedHash + '  ' + result.expectedBytes + ' B  (budget <= ' + result.maxBytes + ' B)');
  if (result.actualHash) console.error('  actual   ' + result.actualHash + '  ' + result.actualBytes + ' B');
  if (result.withinBudget !== false) console.error('  运行 node tools/build.mjs 重建 index.html');
  process.exit(1);
}

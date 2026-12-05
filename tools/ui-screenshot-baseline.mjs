#!/usr/bin/env node
/**
 * P0-4 · 截图基线流程（零依赖，无新增 devDependency）。
 *
 * 用法：
 *   node tools/ui-screenshot-baseline.mjs save             # docs/assets/*.png → .tmp-review/ui-baseline/ + manifest.json
 *   node tools/ui-screenshot-baseline.mjs compare          # docs/assets 与基线清单比对（sha256 / 字节 / 尺寸）
 *   node tools/ui-screenshot-baseline.mjs compare --allow-diff   # 同上但有差异时仍返回 0
 *   node tools/ui-screenshot-baseline.mjs restore <ref>    # 从 git ref 重建基线（例如 4d43613）
 *   node tools/ui-screenshot-baseline.mjs list             # 打印基线清单
 *
 * 基线目录 `.tmp-review/` 已被 .gitignore 忽略，不污染 Git 历史；随时可用
 * `git show <ref>:docs/assets/<name>` 重建。
 *
 * 仓内**没有像素 diff 工具**（无 pixelmatch / pngjs / sharp）：`compare` 只做 sha256 + 字节 + 尺寸比对，
 * 视觉差异必须人工审阅，清单见 `docs/design/ui-screenshot-baseline.md`。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = join(REPO_ROOT, 'docs/assets');
const BASELINE_DIR = join(REPO_ROOT, '.tmp-review/ui-baseline');
const MANIFEST_PATH = join(BASELINE_DIR, 'manifest.json');
const EXPECTED_COUNT = 17;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function listAssetNames() {
  if (!existsSync(ASSETS_DIR)) return [];
  return readdirSync(ASSETS_DIR)
    .filter((name) => name.toLowerCase().endsWith('.png'))
    .sort();
}

function readPngSize(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function describeBuffer(name, buffer) {
  const size = readPngSize(buffer);
  return {
    name,
    bytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    width: size ? size.width : null,
    height: size ? size.height : null,
  };
}

function readManifest() {
  if (!existsSync(MANIFEST_PATH)) return null;
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
}

function writeManifest(source, entries) {
  mkdirSync(BASELINE_DIR, { recursive: true });
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    source,
    expectedCount: EXPECTED_COUNT,
    files: entries,
  };
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

function commandSave() {
  const names = listAssetNames();
  if (names.length === 0) {
    console.error(`[ui-screenshot-baseline] docs/assets 下没有 PNG：${ASSETS_DIR}`);
    process.exitCode = 1;
    return;
  }
  mkdirSync(BASELINE_DIR, { recursive: true });
  const entries = [];
  for (const name of names) {
    const source = join(ASSETS_DIR, name);
    copyFileSync(source, join(BASELINE_DIR, name));
    entries.push(describeBuffer(name, readFileSync(source)));
  }
  writeManifest('docs/assets', entries);
  console.log(`[ui-screenshot-baseline] saved ${entries.length} 张 → ${BASELINE_DIR}`);
  if (entries.length !== EXPECTED_COUNT) {
    console.warn(`[ui-screenshot-baseline] 警告：期望 ${EXPECTED_COUNT} 张，实际 ${entries.length} 张`);
  }
  for (const entry of entries) {
    console.log(`  ${entry.name.padEnd(34)} ${String(entry.width)}x${String(entry.height)} ${entry.bytes} B ${entry.sha256.slice(0, 12)}`);
  }
}

function commandRestore(ref) {
  if (!ref) {
    console.error('[ui-screenshot-baseline] restore 需要 git ref，例如：restore 4d43613');
    process.exitCode = 1;
    return;
  }
  const listing = execFileSync('git', ['ls-tree', '--name-only', ref, '--', 'docs/assets/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const names = listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.toLowerCase().endsWith('.png'))
    .map((line) => line.slice('docs/assets/'.length))
    .sort();
  if (names.length === 0) {
    console.error(`[ui-screenshot-baseline] ${ref} 中没有 docs/assets/*.png`);
    process.exitCode = 1;
    return;
  }
  mkdirSync(BASELINE_DIR, { recursive: true });
  const entries = [];
  for (const name of names) {
    const buffer = execFileSync('git', ['show', `${ref}:docs/assets/${name}`], {
      cwd: REPO_ROOT,
      maxBuffer: 256 * 1024 * 1024,
    });
    writeFileSync(join(BASELINE_DIR, name), buffer);
    entries.push(describeBuffer(name, buffer));
  }
  writeManifest(`git:${ref}`, entries);
  console.log(`[ui-screenshot-baseline] restored ${entries.length} 张 from ${ref} → ${BASELINE_DIR}`);
}

function commandCompare(allowDiff) {
  const manifest = readManifest();
  if (manifest === null) {
    console.error('[ui-screenshot-baseline] 尚无基线清单，请先运行：node tools/ui-screenshot-baseline.mjs save');
    process.exitCode = 1;
    return;
  }
  const baseline = new Map(manifest.files.map((entry) => [entry.name, entry]));
  const assetNames = listAssetNames();
  const rows = [];
  let diffCount = 0;

  for (const name of assetNames) {
    const current = describeBuffer(name, readFileSync(join(ASSETS_DIR, name)));
    const before = baseline.get(name);
    if (before === undefined) {
      rows.push({ name, status: '新增', detail: `${current.width}x${current.height} ${current.bytes} B`, current, before: null });
      diffCount += 1;
      continue;
    }
    if (before.sha256 === current.sha256) {
      rows.push({ name, status: '一致', detail: `${current.width}x${current.height} ${current.bytes} B`, current, before });
      continue;
    }
    const sizeChanged = before.width !== current.width || before.height !== current.height;
    rows.push({
      name,
      status: '已变更',
      detail: `${before.width}x${before.height} ${before.bytes} B → ${current.width}x${current.height} ${current.bytes} B${sizeChanged ? '（尺寸变化）' : ''}`,
      current,
      before,
    });
    diffCount += 1;
  }

  for (const entry of manifest.files) {
    if (assetNames.includes(entry.name)) continue;
    rows.push({ name: entry.name, status: '基线多余', detail: `docs/assets 中已不存在`, current: null, before: entry });
    diffCount += 1;
  }

  rows.sort((a, b) => a.name.localeCompare(b.name));
  console.log(`[ui-screenshot-baseline] compare 基线来源=${manifest.source} 创建于=${manifest.createdAt}`);
  for (const row of rows) {
    console.log(`  ${row.status.padEnd(6)} ${row.name.padEnd(34)} ${row.detail}`);
  }
  console.log(`[ui-screenshot-baseline] 共 ${rows.length} 张，差异 ${diffCount} 张（无像素 diff 工具，视觉差异须人工审阅）`);
  if (diffCount > 0 && !allowDiff) process.exitCode = 1;
}

function commandList() {
  const manifest = readManifest();
  if (manifest === null) {
    console.error('[ui-screenshot-baseline] 尚无基线清单');
    process.exitCode = 1;
    return;
  }
  console.log(`基线来源=${manifest.source} 创建于=${manifest.createdAt} 共 ${manifest.files.length} 张`);
  for (const entry of manifest.files) {
    console.log(`  ${entry.name.padEnd(34)} ${String(entry.width)}x${String(entry.height)} ${entry.bytes} B ${entry.sha256}`);
  }
}

const [command = 'save', ...rest] = process.argv.slice(2);
switch (command) {
  case 'save':
    commandSave();
    break;
  case 'restore':
    commandRestore(rest[0]);
    break;
  case 'compare':
    commandCompare(rest.includes('--allow-diff'));
    break;
  case 'list':
    commandList();
    break;
  default:
    console.error(`[ui-screenshot-baseline] 未知命令：${command}`);
    process.exitCode = 1;
}

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAPTURE_TARGETS } from './capture-docs-nextgen.mjs';
import { CI_BROWSER_SCRIPTS } from './browser-runner.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readText(relPath) {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function walkMarkdown(relDir, out = []) {
  const absDir = join(REPO_ROOT, relDir);
  if (!existsSync(absDir)) return out;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const childRel = join(relDir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(childRel, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(childRel);
    }
  }
  return out;
}

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split('\n');
  let fence = null;
  const out = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fence === null) {
      const open = trimmed.match(/^(`{3,}|~{3,})/);
      if (open) {
        fence = open[1][0].repeat(open[1].length);
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^${fence[0]}{${fence.length},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fence = null;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function parseSemver(raw) {
  const m = raw.trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function satisfiesEngineRange(versionText, rangeText) {
  const ver = parseSemver(versionText);
  if (!ver) return false;
  const tokens = rangeText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    const m = token.match(/^(>=|<=|>|<|=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
    if (!m) return false;
    const op = m[1] ?? '=';
    const target = [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)];
    const cmp = compareSemver(ver, target);
    if (op === '>=' && cmp < 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
  }
  return true;
}

function extractCargoSectionVersion(tomlText, sectionHeader) {
  const lines = tomlText.split('\n');
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inSection = line === sectionHeader;
      continue;
    }
    if (!inSection) continue;
    const match = line.match(/^version\s*=\s*"([^"]+)"/);
    if (match) return match[1];
  }
  return null;
}

function extractCargoLockVersions(lockText) {
  const versions = new Map();
  let currentName = null;
  for (const rawLine of lockText.split('\n')) {
    const line = rawLine.trim();
    if (line === '[[package]]') {
      currentName = null;
      continue;
    }
    const nameMatch = line.match(/^name\s*=\s*"([^"]+)"/);
    if (nameMatch) {
      currentName = nameMatch[1];
      continue;
    }
    const verMatch = line.match(/^version\s*=\s*"([^"]+)"/);
    if (verMatch && currentName) {
      const list = versions.get(currentName) ?? [];
      list.push(verMatch[1]);
      versions.set(currentName, list);
      currentName = null;
    }
  }
  return versions;
}

function expandScriptLeaves(scripts, name, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const body = scripts[name];
  if (!body) return [name];
  const refs = [...body.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)].map((m) => m[1]);
  if (refs.length === 0) return [name];
  const out = [];
  for (const ref of refs) {
    out.push(...expandScriptLeaves(scripts, ref, new Set(seen)));
  }
  return out;
}

export function runDocsAndVersionVerification() {
  const failures = [];
  const check = (name, ok, detail = '') => {
    if (!ok) failures.push({ name, detail });
    const mark = ok ? 'PASS' : 'FAIL';
    console.log(`[ci:docs] ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  const rootPkg = readJson('package.json');
  const version = rootPkg.version;
  check('root-version-semver', Boolean(parseSemver(version)), `v${version}`);

  const jsonManifests = [
    'apps/web/package.json',
    'packages/asset-pipeline/package.json',
    'packages/oscilloscope/package.json',
    'packages/protocol/package.json',
    'packages/renderer/package.json',
    'apps/desktop/src-tauri/tauri.conf.json',
  ];
  const jsonMismatches = [];
  for (const rel of jsonManifests) {
    const actual = readJson(rel).version;
    if (actual !== version) jsonMismatches.push(`${rel}=${actual}`);
  }
  check('workspace-json-versions', jsonMismatches.length === 0, jsonMismatches.length ? jsonMismatches.join(', ') : `${jsonManifests.length} files match ${version}`);

  const cargoRootVersion = extractCargoSectionVersion(readText('Cargo.toml'), '[workspace.package]');
  const cargoDesktopVersion = extractCargoSectionVersion(readText('apps/desktop/src-tauri/Cargo.toml'), '[package]');
  const cargoMismatches = [];
  if (cargoRootVersion !== version) cargoMismatches.push(`Cargo.toml=${cargoRootVersion}`);
  if (cargoDesktopVersion !== version) cargoMismatches.push(`apps/desktop/src-tauri/Cargo.toml=${cargoDesktopVersion}`);
  const rootLock = extractCargoLockVersions(readText('Cargo.lock'));
  for (const crate of ['fs01-math', 'fs01-physics', 'fs01-wasm', 'fs01-parity-cli']) {
    const vers = rootLock.get(crate) ?? [];
    if (!vers.includes(version)) cargoMismatches.push(`Cargo.lock:${crate}=${vers.join('|') || 'missing'}`);
  }
  const desktopLock = extractCargoLockVersions(readText('apps/desktop/src-tauri/Cargo.lock'));
  for (const crate of ['fs01-desktop', 'fs01-math', 'fs01-physics']) {
    const vers = desktopLock.get(crate) ?? [];
    if (!vers.includes(version)) cargoMismatches.push(`desktop/Cargo.lock:${crate}=${vers.join('|') || 'missing'}`);
  }
  check('cargo-manifest-and-lock-versions', cargoMismatches.length === 0, cargoMismatches.length ? cargoMismatches.join(', ') : `all workspace & desktop crates match ${version}`);

  const codeVersionChecks = [
    ['apps/web/index.html', `FS-01 v${version}`],
    ['apps/web/src/domain/persistence/defaults.ts', `APP_VERSION = '${version}'`],
    ['apps/web/src/platform/pwa/precache.ts', `'v${version}'`],
    ['apps/web/vite.config.ts', `versionPrefix: 'v${version}'`],
    ['apps/web/src/ui/components/TopInstrumentBar.tsx', `v${version}`],
    ['apps/web/src/ui/components/SelfTestModal.tsx', 'FS-01 v{APP_VERSION}'],
    ['apps/web/src/domain/replay/controller.ts', 'appVersion: APP_VERSION'],
    ['apps/web/src/platform/desktop/episode-host.ts', `?? '${version}'`],
    ['apps/web/src/runtime/episode-client.ts', `?? '${version}'`],
    ['apps/web/src/runtime/wasm/adapter.ts', `?? '${version}'`],
    ['packages/oscilloscope/src/index.ts', `OSCILLOSCOPE_PACKAGE_VERSION = '${version}'`],
    ['crates/fs01-wasm/src/episode.rs', 'None | Some(JVal::Null) => env!("CARGO_PKG_VERSION"),'],
    ['apps/desktop/src-tauri/src/episode_host.rs', 'None | Some(JVal::Null) => env!("CARGO_PKG_VERSION"),'],
    ['apps/web/test/dom-contract.test.ts', `'v${version}'`],
    ['apps/web/test/persistence-storage.test.ts', `expect(APP_VERSION).toBe('${version}')`],
    ['apps/web/test/persistence-storage.test.ts', `expect(parsed.appVersion).toBe('${version}')`],
    ['apps/web/test/poster.test.ts', `'v${version}'`],
  ];
  const codeMismatches = [];
  for (const [rel, needle] of codeVersionChecks) {
    if (!readText(rel).includes(needle)) codeMismatches.push(`${rel} missing "${needle}"`);
  }
  check('app-source-versions', codeMismatches.length === 0, codeMismatches.length ? codeMismatches.join('; ') : `${codeVersionChecks.length} source anchors match ${version}`);

  const docVersionChecks = [
    ['README.md', `\`v${version}\``, 20],
    ['DESIGN.md', `文档版本：v${version}`, 10],
    ['docs/README.md', `\`v${version}\``, 25],
  ];
  const docVersionMismatches = [];
  for (const [rel, needle, headLines] of docVersionChecks) {
    const head = readText(rel).split('\n').slice(0, headLines).join('\n');
    if (!head.includes(needle)) docVersionMismatches.push(`${rel} missing "${needle}" in first ${headLines} lines`);
  }
  check('core-doc-versions', docVersionMismatches.length === 0, docVersionMismatches.length ? docVersionMismatches.join('; ') : `README.md / DESIGN.md / docs/README.md match v${version}`);

  const activeDocs = [
    'README.md',
    'DESIGN.md',
    'docs/README.md',
    'docs/TODO.md',
    'docs/ci.md',
    'crates/fs01-wasm/README.md',
    'packages/asset-pipeline/README.md',
    ...walkMarkdown('docs/design'),
    ...walkMarkdown('docs/plan'),
    ...walkMarkdown('docs/review'),
  ].sort();

  const brokenLinks = [];
  const legacyScriptRefs = [];
  for (const relDoc of activeDocs) {
    const absDoc = join(REPO_ROOT, relDoc);
    const body = stripFencedCodeBlocks(readText(relDoc));
    if (/\b(?:npm|pnpm)\s+run\s+build:assets:r2\b/.test(body)) {
      legacyScriptRefs.push(relDoc);
    }
    const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
    for (const m of body.matchAll(linkRe)) {
      const rawTarget = m[1].trim();
      if (/^(https?:|mailto:|#)/.test(rawTarget)) continue;
      if (rawTarget.includes(' ') && !rawTarget.includes('/') && !rawTarget.includes('.')) continue;
      const cleanTarget = rawTarget.split('#')[0].split('?')[0];
      if (!cleanTarget) continue;
      const targetAbs = resolve(dirname(absDoc), decodeURIComponent(cleanTarget));
      if (!existsSync(targetAbs)) {
        brokenLinks.push(`${relDoc} -> ${rawTarget}`);
      }
    }
  }
  check('active-docs-zero-broken-links', brokenLinks.length === 0, brokenLinks.length ? brokenLinks.slice(0, 12).join('; ') : `${activeDocs.length} active markdown files verified`);
  check('active-docs-no-legacy-build-assets-r2', legacyScriptRefs.length === 0, legacyScriptRefs.length ? legacyScriptRefs.join(', ') : '0 legacy script references');

  const allDocs = [...activeDocs, ...walkMarkdown('docs/archive')].sort();
  const fileUriLeaks = [];
  for (const relDoc of allDocs) {
    if (/file:\/\/\/[A-Za-z0-9._~/-]/.test(readText(relDoc))) {
      fileUriLeaks.push(relDoc);
    }
  }
  check('all-docs-zero-local-file-uris', fileUriLeaks.length === 0, fileUriLeaks.length ? fileUriLeaks.join(', ') : `${allDocs.length} markdown files clean`);

  const actualAssets = readdirSync(join(REPO_ROOT, 'docs/assets'))
    .filter((f) => f.toLowerCase().endsWith('.png'))
    .sort();
  const expectedAssets = [...CAPTURE_TARGETS].sort();
  const assetsAligned = actualAssets.length === expectedAssets.length
    && actualAssets.every((name, idx) => name === expectedAssets[idx]);
  check('docs-assets-match-capture-targets', assetsAligned, assetsAligned ? `${actualAssets.length}/${expectedAssets.length} PNGs aligned` : `actual=${actualAssets.length}, expected=${expectedAssets.length}`);

  const nvmrc = readText('.nvmrc').trim();
  const engineNode = rootPkg.engines?.node ?? '';
  check('nvmrc-satisfies-engines-node', satisfiesEngineRange(nvmrc, engineNode), `.nvmrc=${nvmrc}, engines.node="${engineNode}"`);

  const browserLeaves = expandScriptLeaves(rootPkg.scripts ?? {}, 'ci:browser');
  const runnerAligned = browserLeaves.length === CI_BROWSER_SCRIPTS.length
    && browserLeaves.every((name, idx) => name === CI_BROWSER_SCRIPTS[idx]);
  check('browser-runner-aligned-with-ci-browser', runnerAligned, runnerAligned ? `${browserLeaves.length} browser gates aligned` : `package.json=[${browserLeaves.join(',')}] vs browser-runner=[${CI_BROWSER_SCRIPTS.join(',')}]`);

  const ciYml = readText('.github/workflows/ci.yml');
  const missingCiRefs = [];
  for (const m of ciYml.matchAll(/uses:\s*(\.\/\.github\/actions\/[A-Za-z0-9_-]+)/g)) {
    const actionDir = join(REPO_ROOT, m[1].slice(2));
    if (!existsSync(join(actionDir, 'action.yml')) && !existsSync(join(actionDir, 'action.yaml'))) {
      missingCiRefs.push(m[1]);
    }
  }
  for (const m of ciYml.matchAll(/\bnode\s+(tools\/[A-Za-z0-9._/-]+\.mjs)/g)) {
    if (!existsSync(join(REPO_ROOT, m[1]))) {
      missingCiRefs.push(m[1]);
    }
  }
  for (const m of ciYml.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)) {
    if (!Object.hasOwn(rootPkg.scripts ?? {}, m[1])) {
      missingCiRefs.push(`npm run ${m[1]}`);
    }
  }
  const workflowFiles = ['.github/workflows/ci.yml'];
  const actionsRoot = join(REPO_ROOT, '.github/actions');
  if (existsSync(actionsRoot)) {
    for (const entry of readdirSync(actionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const name of ['action.yml', 'action.yaml']) {
        const rel = join('.github/actions', entry.name, name);
        if (existsSync(join(REPO_ROOT, rel))) workflowFiles.push(rel);
      }
    }
  }
  const commentedWorkflows = workflowFiles.filter((rel) =>
    readText(rel).split('\n').some((line) => /^\s*#/.test(line)),
  );
  check('ci-workflow-references-valid', missingCiRefs.length === 0, missingCiRefs.length ? missingCiRefs.join(', ') : 'all local actions, scripts, and npm targets exist');
  check('ci-workflow-zero-comments', commentedWorkflows.length === 0, commentedWorkflows.length ? `${commentedWorkflows.join(', ')} contains comment lines` : `${workflowFiles.length} workflow/action YAML files clean`);

  if (failures.length > 0) {
    console.error(`[ci:docs] FAILED (${failures.length} checks failed)`);
    return 1;
  }
  console.log('[ci:docs] ALL CHECKS PASSED');
  return 0;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  process.exitCode = runDocsAndVersionVerification();
}

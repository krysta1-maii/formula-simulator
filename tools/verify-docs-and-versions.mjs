import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAPTURE_TARGETS } from './capture-docs-nextgen.mjs';
import { CI_BROWSER_SCRIPTS } from './browser-runner.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ZERO_COMMENT_BASELINE_COMMIT = 'fc15f72';
export const ZERO_COMMENT_CODE_EXTS = new Set([
  '.rs',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.js',
  '.jsx',
  '.css',
  '.html',
  '.wl',
  '.wls',
  '.sh',
  '.yml',
  '.yaml',
]);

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

function createLexState() {
  return {
    inBlockComment: false,
    inHtmlComment: false,
    wlCommentDepth: 0,
    inTemplate: false,
    rustRawHashes: null,
  };
}

function canStartRegexLiteral(prefixText) {
  const trimmed = prefixText.trimEnd();
  if (trimmed.length === 0) return true;
  const lastChar = trimmed[trimmed.length - 1];
  if ('(,=:[!&|?{};~^+-*%<>'.includes(lastChar)) return true;
  const kwMatch = trimmed.match(/(?:^|[^A-Za-z0-9_$])(return|throw|case|typeof|void|delete|in|instanceof|yield|await|of)$/);
  return Boolean(kwMatch);
}

function matchRustRawStringOpen(line, idx) {
  let pos = idx;
  if (line[pos] === 'b') {
    if (line[pos + 1] !== 'r') return null;
    pos += 1;
  }
  if (line[pos] !== 'r') return null;
  if (pos > 0 && /[A-Za-z0-9_]/.test(line[pos - 1])) return null;
  pos += 1;
  let hashes = 0;
  while (line[pos] === '#') {
    hashes += 1;
    pos += 1;
  }
  if (line[pos] !== '"') return null;
  return { hashes, nextIndex: pos + 1 };
}

function detectCommentInCodeLine(ext, rawLine, lineNum, state) {
  const trimmed = rawLine.trim();
  if (lineNum === 1 && rawLine.startsWith('#!')) {
    return null;
  }

  if (ext === '.sh' || ext === '.yml' || ext === '.yaml') {
    if (!trimmed) return null;
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      if (ch === '\\' && inDouble) {
        i += 1;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (ch === '#' && !inSingle && !inDouble) {
        if (i === 0 || /\s/.test(rawLine[i - 1])) {
          return rawLine.slice(i).trim();
        }
      }
    }
    return null;
  }

  if (ext === '.html') {
    if (state.inHtmlComment) {
      const closeIdx = rawLine.indexOf('-->');
      if (closeIdx !== -1) {
        state.inHtmlComment = false;
      }
      return trimmed || '<!-- ... -->';
    }
    const openIdx = rawLine.indexOf('<!--');
    if (openIdx !== -1) {
      const closeIdx = rawLine.indexOf('-->', openIdx + 4);
      if (closeIdx === -1) {
        state.inHtmlComment = true;
      }
      return rawLine.slice(openIdx).trim();
    }
    return null;
  }

  if (ext === '.wl' || ext === '.wls') {
    let inDouble = false;
    const startedInComment = state.wlCommentDepth > 0;
    let firstCommentIdx = startedInComment ? 0 : -1;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];
      if (inDouble) {
        if (ch === '\\') {
          i += 1;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (state.wlCommentDepth === 0 && ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === '(' && next === '*') {
        if (firstCommentIdx === -1) firstCommentIdx = i;
        state.wlCommentDepth += 1;
        i += 1;
        continue;
      }
      if (state.wlCommentDepth > 0 && ch === '*' && next === ')') {
        state.wlCommentDepth -= 1;
        i += 1;
      }
    }
    if (firstCommentIdx !== -1) {
      return rawLine.slice(firstCommentIdx).trim() || '(* ... *)';
    }
    return null;
  }

  if (ext === '.css') {
    if (state.inBlockComment) {
      const closeIdx = rawLine.indexOf('*/');
      if (closeIdx !== -1) {
        state.inBlockComment = false;
      }
      return trimmed || '/* ... */';
    }
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];
      if ((inSingle || inDouble) && ch === '\\') {
        i += 1;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble && ch === '/' && next === '*') {
        const closeIdx = rawLine.indexOf('*/', i + 2);
        if (closeIdx === -1) {
          state.inBlockComment = true;
        }
        return rawLine.slice(i).trim();
      }
    }
    return null;
  }

  let i = 0;
  if (state.inBlockComment) {
    const closeIdx = rawLine.indexOf('*/');
    if (closeIdx === -1) {
      return trimmed || '/* ... */';
    }
    state.inBlockComment = false;
    return trimmed || '*/';
  }

  if (ext === '.rs' && state.rustRawHashes !== null) {
    const closingToken = `"${'#'.repeat(state.rustRawHashes)}`;
    const closeIdx = rawLine.indexOf(closingToken);
    if (closeIdx === -1) {
      return null;
    }
    state.rustRawHashes = null;
    i = closeIdx + closingToken.length;
  }

  let inSingle = false;
  let inDouble = false;
  let inTemplate = ext !== '.rs' && state.inTemplate;
  let inRegex = false;
  let inRegexCharClass = false;

  for (; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    const next = rawLine[i + 1];

    if (inRegex) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '[') {
        inRegexCharClass = true;
        continue;
      }
      if (ch === ']' && inRegexCharClass) {
        inRegexCharClass = false;
        continue;
      }
      if (ch === '/' && !inRegexCharClass) {
        inRegex = false;
      }
      continue;
    }

    if (inSingle) {
      if (ch === '\\') i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (inTemplate) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '`') {
        inTemplate = false;
        state.inTemplate = false;
      }
      continue;
    }

    if (ext === '.rs') {
      const rawOpen = matchRustRawStringOpen(rawLine, i);
      if (rawOpen) {
        const closingToken = `"${'#'.repeat(rawOpen.hashes)}`;
        const closeIdx = rawLine.indexOf(closingToken, rawOpen.nextIndex);
        if (closeIdx === -1) {
          state.rustRawHashes = rawOpen.hashes;
          return null;
        }
        i = closeIdx + closingToken.length - 1;
        continue;
      }
      if (ch === "'") {
        if (rawLine[i + 1] === '\\' && i + 3 < rawLine.length && rawLine[i + 3] === "'") {
          i += 3;
          continue;
        }
        if (i + 2 < rawLine.length && rawLine[i + 2] === "'") {
          i += 2;
          continue;
        }
        continue;
      }
    } else if (ch === "'") {
      inSingle = true;
      continue;
    } else if (ch === '`') {
      inTemplate = true;
      state.inTemplate = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      continue;
    }

    if (ch === '/' && next === '/') {
      return rawLine.slice(i).trim();
    }

    if (ch === '/' && next === '*') {
      const closeIdx = rawLine.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        state.inBlockComment = true;
      }
      return rawLine.slice(i).trim();
    }

    if (ext !== '.rs' && ch === '/') {
      if (canStartRegexLiteral(rawLine.slice(0, i))) {
        inRegex = true;
        inRegexCharClass = false;
      }
    }
  }

  return null;
}

export function scanAddedCommentsInDiff(diffText) {
  const violations = [];
  let currentFile = null;
  let currentExt = null;
  let newLineNum = 0;
  let lexState = createLexState();

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      currentExt = extname(currentFile).toLowerCase();
      lexState = createLexState();
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      currentFile = null;
      currentExt = null;
      lexState = createLexState();
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = /\+(\d+)/.exec(line);
      newLineNum = match ? Number(match[1]) : 0;
      lexState = createLexState();
      continue;
    }
    if (!currentFile || !ZERO_COMMENT_CODE_EXTS.has(currentExt)) {
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const content = line.slice(1).replace(/\r$/, '');
      const hit = detectCommentInCodeLine(currentExt, content, newLineNum, lexState);
      if (hit) {
        violations.push({
          file: currentFile,
          line: newLineNum,
          comment: hit.slice(0, 120),
        });
      }
      newLineNum += 1;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) {
      lexState = createLexState();
      newLineNum += 1;
    }
  }
  return violations;
}

function resolveZeroCommentBaseCommit(repoRoot, preferredCommit = ZERO_COMMENT_BASELINE_COMMIT) {
  const candidates = [
    preferredCommit,
    process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null,
    'HEAD~1',
    'HEAD',
  ].filter(Boolean);

  for (const ref of candidates) {
    try {
      execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], {
        cwd: repoRoot,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      return ref;
    } catch {
    }
  }
  return null;
}

export function collectIncrementalCommentViolations(repoRoot = REPO_ROOT, preferredBase = ZERO_COMMENT_BASELINE_COMMIT) {
  const baseRef = resolveZeroCommentBaseCommit(repoRoot, preferredBase);
  if (!baseRef) {
    return { baseRef: null, violations: [] };
  }
  const diffText = execFileSync('git', ['diff', '-U0', baseRef], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  const violations = [...scanAddedCommentsInDiff(diffText)];

  const untrackedOut = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  for (const rel of untrackedOut.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const ext = extname(rel).toLowerCase();
    if (!ZERO_COMMENT_CODE_EXTS.has(ext)) continue;
    const abs = join(repoRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const rawLines = readFileSync(abs, 'utf8').split('\n');
    const state = createLexState();
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const hit = detectCommentInCodeLine(ext, rawLines[idx].replace(/\r$/, ''), idx + 1, state);
      if (hit) {
        violations.push({
          file: rel,
          line: idx + 1,
          comment: hit.slice(0, 120),
        });
      }
    }
  }
  return { baseRef, violations };
}

function normalizeCiSuiteCommands(cmdLine) {
  const trimmed = cmdLine.trim();
  if (!trimmed) return [];
  const suites = [];
  const npmMatch = trimmed.match(/^npm\s+run\s+(ci:[A-Za-z0-9:_-]+)\b/);
  if (npmMatch) {
    const target = npmMatch[1];
    suites.push(`npm run ${target}`);
    if (target === 'ci:r2') {
      suites.push('pnpm --dir packages/asset-pipeline test');
    }
    return suites;
  }
  if (/^pnpm\s+--dir\s+packages\/asset-pipeline\s+test\b/.test(trimmed)) {
    suites.push('pnpm --dir packages/asset-pipeline test');
  } else if (/^pnpm\s+(?:-r|--filter\s+\S+)\s+test\b/.test(trimmed)) {
    suites.push(trimmed);
  } else if (/^cargo\s+(?:test|clippy)\b/.test(trimmed)) {
    suites.push(trimmed);
  }
  return suites;
}

export function findDuplicateCiWorkflowSuites(ciYmlText) {
  const lines = ciYmlText.split('\n');
  const jobs = [];
  let inJobs = false;
  let currentJob = null;
  let inSteps = false;
  let currentStep = null;
  let inRunBlock = false;
  let runBlockIndent = 0;

  const flushStep = () => {
    if (currentJob && currentStep) {
      currentJob.steps.push(currentStep);
    }
    currentStep = null;
    inRunBlock = false;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!inJobs) {
      if (/^jobs:\s*$/.test(line)) {
        inJobs = true;
      }
      continue;
    }
    if (/^\S/.test(line)) {
      flushStep();
      inJobs = false;
      currentJob = null;
      continue;
    }

    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      flushStep();
      currentJob = {
        id: jobMatch[1],
        runsOn: 'unknown',
        steps: [],
      };
      jobs.push(currentJob);
      inSteps = false;
      continue;
    }
    if (!currentJob) continue;

    if (inRunBlock) {
      if (line.trim() === '') {
        continue;
      }
      const indent = line.match(/^ */)[0].length;
      if (indent >= runBlockIndent) {
        currentStep.runLines.push(line.trim());
        continue;
      }
      inRunBlock = false;
    }

    const runsOnMatch = line.match(/^ {4}runs-on:\s*(.+)$/);
    if (runsOnMatch) {
      currentJob.runsOn = runsOnMatch[1].trim();
      continue;
    }

    if (/^ {4}steps:\s*$/.test(line)) {
      flushStep();
      inSteps = true;
      continue;
    }
    if (!inSteps) continue;

    const stepStart = line.match(/^ {6}-\s+(.*)$/);
    if (stepStart) {
      flushStep();
      currentStep = {
        name: '',
        uses: '',
        nodeVersion: null,
        runLines: [],
      };
      const rest = stepStart[1].trim();
      const inlineName = rest.match(/^name:\s*(.+)$/);
      const inlineUses = rest.match(/^uses:\s*(.+)$/);
      if (inlineName) currentStep.name = inlineName[1].trim();
      if (inlineUses) currentStep.uses = inlineUses[1].trim();
      continue;
    }
    if (!currentStep) continue;

    const usesMatch = line.match(/^ {8}uses:\s*(.+)$/);
    if (usesMatch) {
      currentStep.uses = usesMatch[1].trim();
      continue;
    }
    const nameMatch = line.match(/^ {8}name:\s*(.+)$/);
    if (nameMatch) {
      currentStep.name = nameMatch[1].trim();
      continue;
    }
    const nodeVerMatch = line.match(/^ {10}node-version:\s*['"]?([^'"]+)['"]?$/);
    if (nodeVerMatch) {
      currentStep.nodeVersion = nodeVerMatch[1].trim();
      continue;
    }
    const nodeFileMatch = line.match(/^ {10}node-version-file:\s*['"]?([^'"]+)['"]?$/);
    if (nodeFileMatch) {
      currentStep.nodeVersion = nodeFileMatch[1].trim();
      continue;
    }
    const runMatch = line.match(/^ {8}run:\s*(.*)$/);
    if (runMatch) {
      const rhs = runMatch[1].trim();
      if (rhs === '|' || rhs === '>') {
        inRunBlock = true;
        runBlockIndent = 10;
      } else if (rhs.length > 0) {
        currentStep.runLines.push(rhs);
      }
    }
  }
  flushStep();

  const seenByScopeAndSuite = new Map();
  const duplicates = [];

  for (const job of jobs) {
    let effectiveNode = '.nvmrc';
    for (const step of job.steps) {
      if (step.uses.includes('setup-node')) {
        effectiveNode = step.nodeVersion ?? '.nvmrc';
      }
      for (const cmdLine of step.runLines) {
        for (const suite of normalizeCiSuiteCommands(cmdLine)) {
          const key = `${job.runsOn}|node=${effectiveNode}::${suite}`;
          const loc = `${job.id}${step.name ? ` (${step.name})` : ''}`;
          const prev = seenByScopeAndSuite.get(key);
          if (prev) {
            duplicates.push(
              `Duplicate CI suite "${suite}" on (${job.runsOn}, node=${effectiveNode}) in [${prev}] and [${loc}]; run each suite once per OS/Node target in .github/workflows/ci.yml`,
            );
          } else {
            seenByScopeAndSuite.set(key, loc);
          }
        }
      }
    }
  }

  return duplicates;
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

  const duplicateCiSuites = findDuplicateCiWorkflowSuites(ciYml);
  check(
    'ci-workflow-zero-duplicate-suites',
    duplicateCiSuites.length === 0,
    duplicateCiSuites.length
      ? duplicateCiSuites.join('; ')
      : '0 duplicate test/gate suites across same OS/Node workflow jobs',
  );

  const commentAudit = collectIncrementalCommentViolations(REPO_ROOT, ZERO_COMMENT_BASELINE_COMMIT);
  check(
    'code-diff-zero-new-comments',
    commentAudit.violations.length === 0,
    commentAudit.violations.length
      ? `remove added code comments (${commentAudit.violations.length} found vs ${commentAudit.baseRef}): ${commentAudit.violations.slice(0, 8).map((v) => `${v.file}:${v.line} "${v.comment}"`).join('; ')}`
      : `0 added comments since ${commentAudit.baseRef ?? 'HEAD'} across code, style, HTML, Wolfram, shell, and YAML`,
  );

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

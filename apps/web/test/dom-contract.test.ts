import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OSCILLOSCOPE_CHANNEL_GROUP_IDS } from '@fs01/oscilloscope';
import { PLAYBACK_RATES } from '../src/domain/persistence/defaults';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, '..');
const WEB_SRC_DIR = resolve(WEB_ROOT, 'src');
const WEB_INDEX_HTML = resolve(WEB_ROOT, 'index.html');
const REPO_ROOT = resolve(WEB_ROOT, '../..');
const TOOLS_DIR = resolve(REPO_ROOT, 'tools');

const EXPECTED_TOOL_SCRIPTS = [
  'tools/capture-docs-nextgen.mjs',
  'tools/verify-r4-oscilloscope.mjs',
  'tools/verify-r4-sweep.mjs',
  'tools/verify-r4-workbench.mjs',
  'tools/verify-r5-desktop.mjs',
  'tools/verify-r5-pwa.mjs',
] as const;

/**
 * Right-panel telemetry ground-truth parity 13 IDs
 * (`tools/verify-r4-workbench.mjs` `parseNum()` -> `document.getElementById(id)`).
 */
const RIGHT_PANEL_TELEMETRY_PARITY_IDS = [
  'dynAeroDown',
  'dynAeroDrag',
  'dynHeave',
  'dynPitch',
  'dynRhF',
  'dynRhR',
  'dynRoll',
  'dynSpeedKph',
  'dynYawRate',
  'loadFL',
  'loadFR',
  'loadRL',
  'loadRR',
] as const;

/**
 * All 35 `ParamSlider` IDs rendered by `LeftPanel` (`${id}` range input + `${id}Out` output element).
 * `tools/verify-r4-workbench.mjs` directly probes `wheelRateF` and `wheelRateFOut`.
 */
const PARAM_SLIDER_IDS = [
  'aeroBalance',
  'aeroLevel',
  'aeroRefCdA',
  'aeroRefClA',
  'arbFront',
  'arbRear',
  'bank',
  'brake',
  'brakeBias',
  'bumpStopGapF',
  'bumpStopGapR',
  'cgHeight',
  'cgLateral',
  'dampingF',
  'dampingR',
  'dryMass',
  'frontWeightPct',
  'fuelMass',
  'inertiaScale',
  'maxBrakeTorque',
  'maxDriveTorque',
  'rideHeightF',
  'rideHeightR',
  'slope',
  'speedKph',
  'steerDeg',
  'surfaceGrip',
  'targetLatG',
  'throttle',
  'trackFront',
  'trackRear',
  'wheelRadius',
  'wheelRateF',
  'wheelRateR',
  'wheelbase',
] as const;

/**
 * Detached secondary oscilloscope window 5 IDs (Tauri `?window=oscilloscope` surface).
 */
const DETACHED_OSC_DOM_IDS = [
  'btnDetachedRedock',
  'detachedOscFriction',
  'detachedOscRoot',
  'detachedOscStats',
  'detachedOscWaveform',
] as const;

/**
 * Other DOM IDs directly probed by `tools/verify-r4-*.mjs`, `tools/verify-r5-*.mjs`,
 * and `tools/capture-docs-nextgen.mjs` across workbench, oscilloscope dock, and sweep modal.
 */
const WORKBENCH_AND_MODAL_PROBED_IDS = [
  // TopBar / workbench controls & modals (`verify-r4-workbench.mjs`, `capture-docs-nextgen.mjs`)
  'btnRestoreUserSetup',
  'btnSelfTest',
  'btnToggleControls',
  'btnToggleTelemetry',
  'btnTopReplayLive',
  'btnTopSimToggle',
  'btnTopStepBack',
  'btnTopStepForward',
  'kinematicsCanvas',
  'panelControls',
  'panelTelemetry',
  'presetOverrideBanner',
  'selfTestModal',
  'topReplayBadge',
  'viewport',
  // Oscilloscope dock (`verify-r4-oscilloscope.mjs`)
  'btnOscClearA',
  'btnOscCompareToggle',
  'btnOscPinA',
  'btnOscReturnLive',
  'btnOscToggle',
  'oscDock',
  'oscFrictionCanvas',
  'oscWaveformCanvas',
  // Sweep modal / carpet plot (`verify-r4-sweep.mjs`, `capture-docs-nextgen.mjs`)
  'btnCarpetToggle',
  'btnSweepCancel',
  'btnSweepRun',
  'carpetPlotCanvas',
  'sweepApplyStatus',
  'sweepAxisX',
  'sweepAxisY',
  'sweepGridSize',
  'sweepHoverReadout',
  'sweepManeuver',
  'sweepMetric',
  'sweepModal',
  'sweepStaleBanner',
] as const;

/**
 * Complete sorted set of all 51 DOM IDs probed by the 6 verification / capture tool scripts.
 */
const TOOL_PROBED_DOM_IDS = [
  ...RIGHT_PANEL_TELEMETRY_PARITY_IDS,
  'wheelRateF',
  'wheelRateFOut',
  ...WORKBENCH_AND_MODAL_PROBED_IDS,
].sort();

const CONTRACTED_DATA_ATTRIBUTES = [
  'data-osc-channel',
  'data-panel-tab',
  'data-playback-rate',
] as const;

const CONTRACTED_POSITIVE_CLASS_SELECTORS = [
  'carpet-colorbar-gradient',
  'inline-num-edit',
  'osc-x-tick',
  'osc-y-tick',
  'panel-scroll',
] as const;

const CONTRACTED_BANNED_SELECTORS = [
  '.grain',
  '.scene-wash',
  'feTurbulence',
] as const;

/**
 * Exact normalized `querySelector` / `querySelectorAll` argument manifest across
 * `tools/verify-r4-*.mjs`, `tools/verify-r5-*.mjs`, and `tools/capture-docs-nextgen.mjs`.
 */
const CONTRACTED_QUERY_SELECTORS = [
  `'#panelControls .panel-scroll'`,
  `'#panelTelemetry .panel-scroll'`,
  `'#viewport canvas'`,
  `'*'`,
  `'.carpet-colorbar-gradient'`,
  `'.inline-num-edit'`,
  `'.osc-x-tick'`,
  `'.osc-y-tick'`,
  `'.scene-wash, .grain, feTurbulence'`,
  `'[data-osc-channel="' + g + '"]'`,
  `'[data-osc-channel="loads"]'`,
  `'[data-panel-tab="condition"]'`,
  `'[data-panel-tab="setup"]'`,
  `'[data-playback-rate="' + rate + '"]'`,
  `'[data-playback-rate="1"]'`,
  `'link[rel="manifest"]'`,
] as const;

interface SourceFileEntry {
  readonly path: string;
  readonly rel: string;
  readonly raw: string;
  readonly stripped: string;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function walkFiles(dir: string, predicate: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (predicate(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function toPosixRepoPath(absPath: string): string {
  return relative(REPO_ROOT, absPath).split(sep).join('/');
}

function loadWebSources(): SourceFileEntry[] {
  const files = [
    WEB_INDEX_HTML,
    ...walkFiles(WEB_SRC_DIR, (name) => /\.(?:ts|tsx|css|html)$/.test(name)),
  ];
  return files.map((path) => {
    const raw = readFileSync(path, 'utf8');
    return {
      path,
      rel: toPosixRepoPath(path),
      raw,
      stripped: stripComments(raw),
    };
  });
}

function listAuditedToolScripts(): SourceFileEntry[] {
  const names = readdirSync(TOOLS_DIR)
    .filter((name) =>
      /^verify-r4-.*\.mjs$/.test(name)
      || /^verify-r5-.*\.mjs$/.test(name)
      || name === 'capture-docs-nextgen.mjs',
    )
    .sort();
  return names.map((name) => {
    const path = join(TOOLS_DIR, name);
    const raw = readFileSync(path, 'utf8');
    return {
      path,
      rel: toPosixRepoPath(path),
      raw,
      stripped: stripComments(raw),
    };
  });
}

function normalizeSelectorExpr(expr: string): string {
  return expr.trim().replace(/\s+/g, ' ');
}

function extractRenderedIdsFromWebSources(entries: readonly SourceFileEntry[]): {
  readonly directIds: Set<string>;
  readonly cornerExpandedIds: Set<string>;
  readonly paramSliderOutConvention: boolean;
  readonly sliderIdDefs: Set<string>;
  readonly detachedIdDefs: Set<string>;
  readonly dockOscIdDefs: Set<string>;
} {
  const directIds = new Set<string>();
  const cornerExpandedIds = new Set<string>();
  const sliderIdDefs = new Set<string>();
  const detachedIdDefs = new Set<string>();
  const dockOscIdDefs = new Set<string>();
  let paramSliderOutConvention = false;

  const corners = ['FL', 'FR', 'RL', 'RR'] as const;

  for (const entry of entries) {
    if (!/\.(?:tsx|ts|html)$/.test(entry.rel)) continue;
    const text = entry.stripped;

    // 1. Static HTML / JSX id="..." or id='...' or id={"..."} / id={'...'}
    for (const match of text.matchAll(/\bid\s*=\s*(?:"([A-Za-z][A-Za-z0-9_-]*)"|'([A-Za-z][A-Za-z0-9_-]*)'|\{\s*["']([A-Za-z][A-Za-z0-9_-]*)["']\s*\})/g)) {
      const id = match[1] ?? match[2] ?? match[3];
      if (id) directIds.add(id);
    }

    // 2. Corner template literals like id={`load${code}`} where FL/FR/RL/RR corner codes exist in the file
    const hasAllCorners = corners.every((code) => new RegExp(`["']${code}["']`).test(text));
    if (hasAllCorners) {
      for (const match of text.matchAll(/\bid\s*=\s*\{\s*`([A-Za-z][A-Za-z0-9_-]*)\$\{[^}]+\}`\s*\}/g)) {
        const prefix = match[1]!;
        for (const code of corners) {
          cornerExpandedIds.add(`${prefix}${code}`);
        }
      }
    }

    // 3. ParamSlider `${props.id}Out` / `${id}Out` convention
    if (
      /id\s*=\s*\{\s*`\$\{(?:props\.)?id\}Out`\s*\}/.test(text)
      && /id\s*=\s*\{\s*(?:props\.)?id\s*\}/.test(text)
    ) {
      paramSliderOutConvention = true;
    }

    // 4. Slider IDs from `<ParamSlider ... id="..." />` / `<BoundParamSlider ... id="..." />`
    //    (stopping strictly before `/>`) or declarative slider metadata objects that include
    //    slider-specific fields (`layer` / `min` / `step` / `defaultValue` / `format`).
    for (const match of text.matchAll(/<(?:Bound)?ParamSlider\b(?:(?!\/>)[\s\S])*?\bid\s*=\s*["']([A-Za-z][A-Za-z0-9_-]*)["']/g)) {
      sliderIdDefs.add(match[1]!);
    }
    for (const match of text.matchAll(/\{[^{}]*\bid\s*:\s*["']([A-Za-z][A-Za-z0-9_-]*)["'][^{}]*\b(?:min|max|step|defaultValue|layer|format)\s*:/g)) {
      sliderIdDefs.add(match[1]!);
    }
    for (const match of text.matchAll(/\{[^{}]*\b(?:min|max|step|defaultValue|layer|format)\s*:[^{}]*\bid\s*:\s*["']([A-Za-z][A-Za-z0-9_-]*)["']/g)) {
      sliderIdDefs.add(match[1]!);
    }

    // 5. Detached & main dock oscilloscope IDs from JSX `id="..."` (covered by directIds) or
    //    explicit parameterized ID-map object properties (Wave 1 W1-3 shared OscilloscopeView).
    for (const match of text.matchAll(
      /\b(?:id|root|rootId|waveform|waveformId|waveformCanvas|friction|frictionId|frictionCanvas|stats|statsId|redock|redockId|redockBtn)\s*:\s*["'](detachedOsc[A-Za-z0-9_-]*|btnDetachedRedock)["']/g,
    )) {
      detachedIdDefs.add(match[1]!);
    }
    for (const match of text.matchAll(
      /\b(?:id|root|rootId|waveform|waveformId|waveformCanvas|friction|frictionId|frictionCanvas|returnLiveBtn|pinABtn|clearABtn|compareToggleBtn)\s*:\s*["'](oscDock|oscWaveformCanvas|oscFrictionCanvas|btnOscReturnLive|btnOscPinA|btnOscClearA|btnOscCompareToggle)["']/g,
    )) {
      dockOscIdDefs.add(match[1]!);
    }
  }

  return {
    directIds,
    cornerExpandedIds,
    paramSliderOutConvention,
    sliderIdDefs,
    detachedIdDefs,
    dockOscIdDefs,
  };
}

interface ToolDomAudit {
  readonly probedIds: Set<string>;
  readonly probedDataAttrs: Set<string>;
  readonly probedQuerySelectors: Set<string>;
  readonly probedPositiveClasses: Set<string>;
  readonly probedBannedSelectors: Set<string>;
  readonly unguardedDynamicGetById: string[];
}

/**
 * Extract balanced argument text from `callee(...)` calls, correctly respecting nested
 * parentheses and quoted string literals (so selectors like `:not(.foo)` never truncate).
 */
function extractCallArguments(source: string, calleePattern: RegExp): string[] {
  const results: string[] = [];
  const re = new RegExp(calleePattern.source, calleePattern.flags.includes('g') ? calleePattern.flags : `${calleePattern.flags}g`);
  for (const match of source.matchAll(re)) {
    const startIdx = (match.index ?? 0) + match[0].length;
    let depth = 1;
    let quote: '"' | "'" | '`' | null = null;
    let escaped = false;
    let i = startIdx;
    for (; i < source.length && depth > 0; i += 1) {
      const ch = source[i]!;
      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
    }
    if (depth === 0) {
      results.push(source.slice(startIdx, i - 1));
    }
  }
  return results;
}

function scanToolScriptsForDomProbes(scripts: readonly SourceFileEntry[]): ToolDomAudit {
  const probedIds = new Set<string>();
  const probedDataAttrs = new Set<string>();
  const probedQuerySelectors = new Set<string>();
  const probedPositiveClasses = new Set<string>();
  const probedBannedSelectors = new Set<string>();
  const unguardedDynamicGetById: string[] = [];

  for (const script of scripts) {
    const text = script.stripped;

    // 1. `document.getElementById(...)`
    for (const rawArg of extractCallArguments(text, /\bgetElementById\s*\(/g)) {
      const arg = rawArg.trim();
      const lit = /^["'`]([A-Za-z][A-Za-z0-9_-]*)["'`]$/.exec(arg);
      if (lit) {
        probedIds.add(lit[1]!);
      } else if (
        arg === 'id'
        && script.rel === 'tools/verify-r4-workbench.mjs'
        && /const\s+parseNum\s*=\s*\(\s*id\s*\)\s*=>/.test(text)
      ) {
        // Explicitly audit every literal argument passed to `parseNum('...')`.
        for (const callArg of extractCallArguments(text, /\bparseNum\s*\(/g)) {
          const callLit = /^["'`]([A-Za-z][A-Za-z0-9_-]*)["'`]$/.exec(callArg.trim());
          if (callLit) {
            probedIds.add(callLit[1]!);
          } else {
            unguardedDynamicGetById.push(`${script.rel}: parseNum(${callArg.trim()})`);
          }
        }
      } else {
        unguardedDynamicGetById.push(`${script.rel}: getElementById(${arg})`);
      }
    }

    // 2. Explicit element `.id === '...'` / `.id !== '...'` contracts (e.g. `kinematicsCanvas` 2D exemption)
    for (const match of text.matchAll(/\.id\s*[!=]==?\s*["'`]([A-Za-z][A-Za-z0-9_-]*)["'`]/g)) {
      probedIds.add(match[1]!);
    }

    // 3. `querySelector(...)` & `querySelectorAll(...)`
    for (const rawArg of extractCallArguments(text, /\bquerySelector(?:All)?\s*\(/g)) {
      const expr = normalizeSelectorExpr(rawArg);
      probedQuerySelectors.add(expr);

      // Extract `#id` hooks inside selector expressions
      for (const idMatch of expr.matchAll(/#([A-Za-z][A-Za-z0-9_-]*)/g)) {
        probedIds.add(idMatch[1]!);
      }

      // Extract `[data-*]` attribute names inside selector expressions
      for (const dataMatch of expr.matchAll(/\[(data-[a-z0-9-]+)/g)) {
        probedDataAttrs.add(dataMatch[1]!);
      }

      // Classify banned vs positive CSS class / tag selectors
      if (expr.includes('.scene-wash') || expr.includes('.grain') || expr.includes('feTurbulence')) {
        for (const token of expr.replace(/^['"`]|['"`]$/g, '').split(',').map((s) => s.trim()).filter(Boolean)) {
          probedBannedSelectors.add(token);
        }
      } else {
        for (const clsMatch of expr.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)/g)) {
          probedPositiveClasses.add(clsMatch[1]!);
        }
      }
    }

    // 4. Catch any non-querySelector `data-*` attribute probe (`getAttribute('data-...')`, `hasAttribute('data-...')`, `dataset.foo`)
    for (const match of text.matchAll(/(?:getAttribute|hasAttribute)\(\s*["'`](data-[a-z0-9-]+)["'`]\s*\)/g)) {
      probedDataAttrs.add(match[1]!);
    }
    for (const match of text.matchAll(/\.dataset\.([a-zA-Z0-9_]+)/g)) {
      const kebab = match[1]!.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      probedDataAttrs.add(`data-${kebab}`);
    }
  }

  return {
    probedIds,
    probedDataAttrs,
    probedQuerySelectors,
    probedPositiveClasses,
    probedBannedSelectors,
    unguardedDynamicGetById,
  };
}

// TODO(v0.9.0 M6): rebuild for new workstation UI (suspended under §1.3 / M0.1 transitional exemption).
describe.skip('W0-3 Automated Bi-Directional DOM Contract Guard', () => {
  const webSources = loadWebSources();
  const toolScripts = listAuditedToolScripts();
  const webInventory = extractRenderedIdsFromWebSources(webSources);
  const toolAudit = scanToolScriptsForDomProbes(toolScripts);

  it('discovers all 6 contracted verification & capture scripts under tools/', () => {
    expect(toolScripts.map((s) => s.rel)).toEqual([...EXPECTED_TOOL_SCRIPTS]);
    expect(toolAudit.unguardedDynamicGetById).toEqual([]);
  });

  it('bi-directionally matches every DOM ID, data-* attribute, class, and querySelector probed in tools/', () => {
    expect([...toolAudit.probedIds].sort()).toEqual(TOOL_PROBED_DOM_IDS);
    expect([...toolAudit.probedDataAttrs].sort()).toEqual([...CONTRACTED_DATA_ATTRIBUTES]);
    expect([...toolAudit.probedQuerySelectors].sort()).toEqual([...CONTRACTED_QUERY_SELECTORS]);
    expect([...toolAudit.probedPositiveClasses].sort()).toEqual([...CONTRACTED_POSITIVE_CLASS_SELECTORS]);
    expect([...toolAudit.probedBannedSelectors].sort()).toEqual([...CONTRACTED_BANNED_SELECTORS]);
  });

  it('verifies all 13 right-panel telemetry ground-truth parity IDs exist in apps/web/src', () => {
    const availableIds = new Set<string>([
      ...webInventory.directIds,
      ...webInventory.cornerExpandedIds,
    ]);
    const missing = RIGHT_PANEL_TELEMETRY_PARITY_IDS.filter((id) => !availableIds.has(id));
    expect(missing).toEqual([]);
  });

  it('verifies the ParamSlider `${id}Out` convention and all 35 slider IDs exist in apps/web/src', () => {
    expect(webInventory.paramSliderOutConvention).toBe(true);

    const sliderSrcFiles = webSources.filter((f) => /\.(?:tsx|ts)$/.test(f.rel));
    const hasInlineEditClass = sliderSrcFiles.some((f) => /class\s*=\s*["'][^"']*\binline-num-edit\b/.test(f.stripped));
    const hasDataParam = sliderSrcFiles.some((f) => /\bdata-param\s*=/.test(f.stripped));
    expect(hasInlineEditClass).toBe(true);
    expect(hasDataParam).toBe(true);

    const missingSliders = PARAM_SLIDER_IDS.filter((id) => !webInventory.sliderIdDefs.has(id));
    expect(missingSliders).toEqual([]);
    expect([...webInventory.sliderIdDefs].sort()).toEqual([...PARAM_SLIDER_IDS]);
    expect(PARAM_SLIDER_IDS).toContain('wheelRateF');
  });

  it('verifies all 5 detached oscilloscope window IDs and the `?window=oscilloscope` query contract exist in apps/web/src', () => {
    const missingDetachedIds = DETACHED_OSC_DOM_IDS.filter(
      (id) => !webInventory.directIds.has(id) && !webInventory.detachedIdDefs.has(id),
    );
    expect(missingDetachedIds).toEqual([]);

    const hasDetachedQueryCheck = webSources.some(
      (f) => /\.get\(\s*['"]window['"]\s*\)\s*===\s*['"]oscilloscope['"]/.test(f.stripped),
    );
    expect(hasDetachedQueryCheck).toBe(true);
  });

  it('verifies every tool-probed DOM ID (51 total) and app shell mount ID resolves in apps/web', () => {
    const sliderIdSet = new Set<string>(PARAM_SLIDER_IDS);
    const resolvedIds = new Set<string>([
      ...webInventory.directIds,
      ...webInventory.cornerExpandedIds,
      ...webInventory.dockOscIdDefs,
    ]);

    const missing: string[] = [];
    for (const id of TOOL_PROBED_DOM_IDS) {
      if (resolvedIds.has(id)) continue;
      if (webInventory.paramSliderOutConvention && id.endsWith('Out')) {
        const baseId = id.slice(0, -3);
        if (sliderIdSet.has(baseId) && (webInventory.sliderIdDefs.has(baseId) || resolvedIds.has(baseId))) {
          continue;
        }
      }
      missing.push(id);
    }
    expect(missing).toEqual([]);

    // Verify root `#app` mount point in index.html & main.tsx
    expect(webInventory.directIds.has('app')).toBe(true);
    const mainTsx = webSources.find((f) => f.rel === 'apps/web/src/main.tsx');
    expect(mainTsx?.stripped).toMatch(/getElementById\(\s*['"]app['"]\s*\)/);
  });

  it('verifies every contracted data-* attribute, value catalog, class hook, and compound selector in apps/web', () => {
    const tsxFiles = webSources.filter((f) => f.rel.endsWith('.tsx'));

    // 1. `[data-playback-rate]` + `aria-pressed` + 6 exact rates `[0.05, 0.1, 0.25, 0.5, 1, 2]`
    expect(PLAYBACK_RATES).toEqual([0.05, 0.1, 0.25, 0.5, 1, 2]);
    const hasPlaybackRateAttr = tsxFiles.some(
      (f) => /\bdata-playback-rate\s*=/.test(f.stripped) && /\baria-pressed\s*=/.test(f.stripped),
    );
    expect(hasPlaybackRateAttr).toBe(true);

    // 2. `[data-panel-tab]` with `'setup'`, `'condition'`, `'view'`
    const panelTabFile = tsxFiles.find((f) => /\bdata-panel-tab\s*=/.test(f.stripped));
    expect(panelTabFile).toBeDefined();
    expect(panelTabFile!.stripped).toMatch(/['"]setup['"]/);
    expect(panelTabFile!.stripped).toMatch(/['"]condition['"]/);
    expect(panelTabFile!.stripped).toMatch(/['"]view['"]/);

    // 3. `[data-osc-channel]` covering all 6 channel groups
    expect(OSCILLOSCOPE_CHANNEL_GROUP_IDS).toEqual(['loads', 'ride', 'forces', 'speed', 'aero', 'tires']);
    const hasOscChannelAttr = tsxFiles.some((f) => /\bdata-osc-channel\s*=/.test(f.stripped));
    expect(hasOscChannelAttr).toBe(true);

    // 4. Positive class selectors in TSX components
    for (const cls of CONTRACTED_POSITIVE_CLASS_SELECTORS) {
      const classRe = new RegExp(`class\\s*=\\s*["'][^"']*\\b${cls}\\b`);
      const found = tsxFiles.some((f) => classRe.test(f.stripped));
      expect(found, `Missing contracted class ".${cls}" in apps/web/src/**/*.tsx`).toBe(true);
    }

    // 5. Compound selectors: `#panelControls .panel-scroll`, `#panelTelemetry .panel-scroll`, `#viewport canvas`
    const hasControlsScroll = tsxFiles.some(
      (f) => /\bid\s*=\s*["']panelControls["']/.test(f.stripped) && /\bpanel-scroll\b/.test(f.stripped),
    );
    expect(hasControlsScroll).toBe(true);

    const hasTelemetryScroll = tsxFiles.some(
      (f) => /\bid\s*=\s*["']panelTelemetry["']/.test(f.stripped) && /\bpanel-scroll\b/.test(f.stripped),
    );
    expect(hasTelemetryScroll).toBe(true);

    const hasViewportMount = tsxFiles.some(
      (f) => /\bid\s*=\s*["']viewport["']/.test(f.stripped) && /\bmountViewport\s*\(/.test(f.stripped),
    );
    expect(hasViewportMount).toBe(true);

    // 6. Vertical colorbar gradient guard (R4-F19: never horizontal `to right` in TSX or CSS)
    const colorbarFiles = webSources.filter((f) => /\bcarpet-colorbar-gradient\b/.test(f.stripped));
    expect(colorbarFiles.some((f) => f.rel.endsWith('.tsx'))).toBe(true);
    for (const file of colorbarFiles) {
      expect(file.stripped).not.toMatch(/carpet-colorbar-gradient[\s\S]{0,300}to\s+right/i);
    }

    // 7. PWA manifest link in `apps/web/index.html` (`verify-r5-pwa.mjs`)
    const indexHtml = webSources.find((f) => f.rel === 'apps/web/index.html');
    expect(indexHtml).toBeDefined();
    expect(indexHtml!.stripped).toMatch(
      /<link\b[^>]*rel=["']manifest["'][^>]*href=["']\/manifest\.webmanifest["'][^>]*>/i,
    );
  });

  it('enforces zero backdrop-filter and zero banned overlay tokens (.scene-wash, .grain, feTurbulence) across apps/web', () => {
    const violations: string[] = [];
    for (const file of webSources) {
      if (/backdrop-filter/i.test(file.stripped)) {
        violations.push(`${file.rel}: forbidden backdrop-filter`);
      }
      if (/\.scene-wash\b|\bscene-wash\b/.test(file.stripped)) {
        violations.push(`${file.rel}: forbidden .scene-wash`);
      }
      if (/\.grain\b|class\s*=\s*["'][^"']*\bgrain\b/.test(file.stripped)) {
        violations.push(`${file.rel}: forbidden .grain`);
      }
      if (/feTurbulence/i.test(file.stripped)) {
        violations.push(`${file.rel}: forbidden feTurbulence`);
      }
    }
    expect(violations).toEqual([]);
  });
});

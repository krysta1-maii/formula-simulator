import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  SWEEP_CELL_OUTCOMES,
  SWEEP_METRIC_CATALOG as PROTOCOL_SWEEP_METRIC_CATALOG,
  SWEEP_METRIC_IDS,
  asAlignedViewTimeSec,
  asSimTimeSec,
  computeFpsCapIntervalMs,
  sweepCellOutcomeToCode,
  toAlignedViewTimeSec,
  toSimTimeSec,
  type AlignedViewTimeSec,
  type SimTimeSec,
} from '@fs01/protocol';
import { CARPET_METRIC_CATALOG } from '../../../packages/oscilloscope/src/carpetPlot';
import { STATIC_SPEED_KPH_EPS, STRAIGHT_LINE_LAT_G_EPS } from '../../../packages/protocol/src/schema';
import { fpsCapToIntervalMs } from '../../../packages/renderer/src/engine';
import {
  BOUNDARY_NUMERIC_RANGES,
  EXCITATION_ENVELOPE_LIMITS,
  SETUP_NUMERIC_RANGES,
} from '../src/domain/machines/envelope';
import {
  SWEEP_FINAL_FRAME_VERSION,
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
} from '../src/platform/desktop/native-sweep';
import { EFFECTIVE_ZERO_SPEED_KPH } from '../src/domain/rules';
import { SWEEP_METRIC_CATALOG } from '../src/domain/sweep/catalog';
import {
  deriveWorkstationPermissions,
  deriveWorkstationSourceMode,
  type WorkspaceSurface,
  type WorkstationSourceMode,
} from '../src/domain/workstation/source-mode';
import { WEB_HEAVY_TEST_FILES } from '../vitest.config';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;

const BRAND_MUTUAL_EXCLUSION_PROOF: [
  AssertFalse<IsAssignable<SimTimeSec, AlignedViewTimeSec>>,
  AssertFalse<IsAssignable<AlignedViewTimeSec, SimTimeSec>>,
  AssertFalse<IsAssignable<number, SimTimeSec>>,
  AssertFalse<IsAssignable<number, AlignedViewTimeSec>>,
  AssertTrue<IsAssignable<SimTimeSec, number>>,
  AssertTrue<IsAssignable<AlignedViewTimeSec, number>>,
] = [false, false, false, false, true, true];

function readRepoText(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

function readCompositionSources(): string {
  return walkTsFiles(join(REPO_ROOT, 'apps/web/src/app/composition'))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

const LOCK1_WORKSPACE_SOURCE_ROOTS = [
  'packages/protocol/src',
  'packages/oscilloscope/src',
  'packages/renderer/src',
  'packages/asset-pipeline/src',
  'apps/web/src',
] as const;

const WORKSPACE_PACKAGE_ENTRIES: Readonly<Record<string, string>> = {
  '@fs01/protocol': 'packages/protocol/src/index.ts',
  '@fs01/oscilloscope': 'packages/oscilloscope/src/index.ts',
  '@fs01/renderer': 'packages/renderer/src/index.ts',
  '@fs01/web': 'apps/web/src/index.ts',
};

const WORKSPACE_PACKAGE_SRC_ROOTS: Readonly<Record<string, string>> = {
  '@fs01/protocol': 'packages/protocol/src',
  '@fs01/oscilloscope': 'packages/oscilloscope/src',
  '@fs01/renderer': 'packages/renderer/src',
  '@fs01/asset-pipeline': 'packages/asset-pipeline/src',
  '@fs01/web': 'apps/web/src',
};

const LOCK6_TAURI_PRODUCTION_COMMAND_ALLOWLIST = {
  hostLifecycle: [
    'fs01_host_info',
    'fs01_report_milestone',
  ],
  episode: [
    'fs01_solve_episode_bundle',
    'fs01_cancel_episode_bundle',
    'fs01_run_self_tests',
  ],
  replay: [
    'fs01_decode_episode_replay',
  ],
  plantFeasibility: [
    'fs01_evaluate_plant_feasibility',
    'fs01_cancel_plant_feasibility',
  ],
  sweep: [
    'fs01_sweep_start',
    'fs01_sweep_cancel',
    'fs01_sweep_release',
    'fs01_sweep_export_parquet',
  ],
  fileIo: [
    'fs01_open_replay_file',
    'fs01_open_setup_json',
    'fs01_save_binary_file',
  ],
} as const;

const LOCK6_TAURI_SMOKE_ONLY_COMMANDS = [
  'fs01_finish_smoke',
] as const;

const LOCK9_SLIM_WASM_PRODUCTION_EXPORT_ALLOWLIST = {
  runtimeLifecycle: [
    'init',
    'compute_input_hash',
    'run_self_tests',
  ],
  plantFeasibility: [
    'evaluate_plant_feasibility',
    'evaluate_feasibility_and_slices',
  ],
  excitationPreview: [
    'evaluate_excitation_preview',
  ],
  episode: [
    'create_episode_job',
    'step_episode_job',
    'finish_episode_job',
    'cancel_episode_job',
  ],
  replay: [
    'export_episode_replay',
    'decode_replay_to_episode_bundle',
  ],
} as const;

const LOCK10_PUBLIC_PACKAGES = [
  {
    name: '@fs01/protocol',
    srcRoot: 'packages/protocol/src',
    entryRelPath: 'packages/protocol/src/index.ts',
  },
  {
    name: '@fs01/oscilloscope',
    srcRoot: 'packages/oscilloscope/src',
    entryRelPath: 'packages/oscilloscope/src/index.ts',
  },
  {
    name: '@fs01/renderer',
    srcRoot: 'packages/renderer/src',
    entryRelPath: 'packages/renderer/src/index.ts',
  },
] as const;

const LOCK10_ACTIVE_CONSUMER_ROOTS = [
  'apps/web/src',
  'packages/protocol/src',
  'packages/oscilloscope/src',
  'packages/renderer/src',
  'packages/asset-pipeline/src',
  'tools',
] as const;

const LOCK11_TS_SOURCE_ROOTS = [
  'apps/web/src',
  'packages/protocol/src',
  'packages/oscilloscope/src',
  'packages/renderer/src',
] as const;

const LOCK11_FORBIDDEN_RUST_SLEEP_PREFIXES = [
  'apps/desktop/src-tauri/src/lib.rs',
  'apps/desktop/src-tauri/src/episode_host.rs',
  'apps/desktop/src-tauri/src/feasibility_host.rs',
  'apps/desktop/src-tauri/src/sweep_host.rs',
  'crates/fs01-math/src/',
  'crates/fs01-physics/src/',
  'crates/fs01-wasm/src/',
] as const;

const LOCK11_ALLOWED_RUST_SLEEP_COUNTS: Readonly<Record<string, number>> = {
  'apps/desktop/src-tauri/src/webview_recovery.rs': 2,
  'crates/fs01-parity-cli/src/sweep_frames.rs': 1,
};

const LOCK11_FORBIDDEN_TS_TIMER_PREFIXES = [
  'apps/web/src/domain/machines/',
  'apps/web/src/domain/persistence/',
  'apps/web/src/domain/ports/',
  'apps/web/src/domain/rules/',
  'apps/web/src/domain/sweep/',
  'apps/web/src/domain/workstation/',
  'packages/oscilloscope/src/',
  'packages/protocol/src/',
] as const;

interface Lock11TsTimerDutyBudget {
  readonly reverseDeadmanWatchdog?: number;
  readonly boundedDisposalDrain?: number;
  readonly uiCosmeticAndResourceCleanup?: number;
  readonly legacyLifecycleDebt?: number;
}

const LOCK11_QUARANTINED_LEGACY_DEBT_CEILINGS: Readonly<Record<string, number>> = {
  'apps/web/src/app/composition/viewport-lifecycle.ts': 3,
  'apps/web/src/app/composition/workstation-debug-bridges.ts': 2,
  'apps/web/src/app/composition/workstation.ts': 1,
  'apps/web/src/platform/desktop/smoke-driver.ts': 1,
  'apps/web/src/runtime/episode-client.ts': 1,
  'apps/web/src/ui/hooks/delayed-busy.ts': 1,
  'apps/web/src/ui/hooks/pane-split.ts': 1,
  'apps/web/src/ui/hooks/pointer-capture.ts': 1,
  'packages/renderer/src/engine.ts': 1,
};

const LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET = 12;

const LOCK11_TS_SETTIMEOUT_POLICY: Readonly<Record<string, Lock11TsTimerDutyBudget>> = {
  'apps/web/src/app/composition/viewport-lifecycle.ts': {
    legacyLifecycleDebt: 3,
  },
  'apps/web/src/app/composition/workstation-debug-bridges.ts': {
    uiCosmeticAndResourceCleanup: 1,
    legacyLifecycleDebt: 2,
  },
  'apps/web/src/app/composition/workstation.ts': {
    legacyLifecycleDebt: 1,
  },
  'apps/web/src/domain/export/poster.ts': {
    uiCosmeticAndResourceCleanup: 1,
  },
  'apps/web/src/domain/replay/controller.ts': {
    uiCosmeticAndResourceCleanup: 1,
  },
  'apps/web/src/platform/desktop/native-sweep.ts': {
    reverseDeadmanWatchdog: 2,
  },
  'apps/web/src/platform/desktop/smoke-driver.ts': {
    legacyLifecycleDebt: 1,
  },
  'apps/web/src/platform/desktop/tauri-ipc.ts': {
    reverseDeadmanWatchdog: 1,
  },
  'apps/web/src/runtime/episode-client.ts': {
    legacyLifecycleDebt: 1,
  },
  'apps/web/src/ui/components/param-metadata.ts': {
    uiCosmeticAndResourceCleanup: 1,
  },
  'apps/web/src/ui/hooks/delayed-busy.ts': {
    uiCosmeticAndResourceCleanup: 2,
    legacyLifecycleDebt: 1,
  },
  'apps/web/src/ui/hooks/pane-split.ts': {
    legacyLifecycleDebt: 1,
  },
  'apps/web/src/ui/hooks/pointer-capture.ts': {
    legacyLifecycleDebt: 1,
  },
  'packages/renderer/src/assets.ts': {
    reverseDeadmanWatchdog: 1,
  },
  'packages/renderer/src/engine.ts': {
    boundedDisposalDrain: 2,
    legacyLifecycleDebt: 1,
  },
};

function deriveLock11AllowedTsCounts(
  policy: Readonly<Record<string, Lock11TsTimerDutyBudget>>,
): Readonly<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [relPath, budget] of Object.entries(policy)) {
    out[relPath] =
      (budget.reverseDeadmanWatchdog ?? 0)
      + (budget.boundedDisposalDrain ?? 0)
      + (budget.uiCosmeticAndResourceCleanup ?? 0)
      + (budget.legacyLifecycleDebt ?? 0);
  }
  return out;
}

const LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS: Readonly<Record<string, number>> =
  deriveLock11AllowedTsCounts(LOCK11_TS_SETTIMEOUT_POLICY);

const LOCK11_FORBIDDEN_FORWARD_STATE_TIMER_SYMBOLS: ReadonlySet<string> = new Set([
  'activateTarget',
  'beginUnveil',
  'commitPresentationReceipt',
  'commitReceipt',
  'emitBootMilestone',
  'framePresented',
  'markFirstEpisodeReady',
  'markFramePresented',
  'markShellMounted',
  'maybeFireAppReady',
  'onFirstFrameFenceReady',
  'onFramePresented',
  'onViewportMounted',
  'reportDesktopMilestone',
  'setAppReady',
  'setShellReady',
  'setViewportMounted',
  'transitionToPresenting',
]);

const LOCK11_LEGACY_PAINT_DEFERRAL_HELPERS: ReadonlySet<string> = new Set([
  'deferAfterSpinnerPaintOrHidden',
  'scheduleAfterNextPaint',
  'scheduleAfterPaintCommit',
]);

const LOCK11_VISIBLE_PAINT_COMMIT_HELPERS: ReadonlySet<string> = new Set([
  'waitForVisiblePaintCommit',
]);

const LOCK11_VISIBLE_PAINT_COMMIT_ALLOWED_HOOK_SYMBOLS: Readonly<Record<string, ReadonlySet<string>>> = {
  onBeforePaintInRaf: new Set(['beginUnveil']),
  onPaintCommitted: new Set(['commitReceipt']),
};

const LOCK11_DISPOSAL_FUNCTION_NAME_RE =
  /^(?:dispose|teardown|destroy|cleanup|finalize)(?:[A-Z_]|$)/i;

const PARSED_SOURCE_CACHE = new Map<string, { readonly text: string; readonly sf: ts.SourceFile }>();
const FILE_PKG_REFS_CACHE = new Map<
  string,
  { readonly text: string; readonly refs: Map<string, Set<string>> }
>();

function scriptKindForRelPath(relPath: string): ts.ScriptKind {
  if (relPath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (relPath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?ts$/.test(relPath)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function getParsedSourceFile(relPath: string, text: string): ts.SourceFile {
  const cached = PARSED_SOURCE_CACHE.get(relPath);
  if (cached && cached.text === text) {
    return cached.sf;
  }
  const sf = ts.createSourceFile(
    relPath,
    text,
    ts.ScriptTarget.ESNext,
    false,
    scriptKindForRelPath(relPath),
  );
  PARSED_SOURCE_CACHE.set(relPath, { text, sf });
  return sf;
}

function walkModuleSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      walkModuleSourceFiles(full, out);
    } else if (
      /\.(?:[cm]?tsx?|[cm]?jsx?)$/.test(entry.name)
      && !/\.d\.[cm]?ts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function readWorkspaceSourceMap(rootRelDirs: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rootRel of rootRelDirs) {
    for (const absPath of walkModuleSourceFiles(join(REPO_ROOT, rootRel))) {
      const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
      out.set(rel, readFileSync(absPath, 'utf8'));
    }
  }
  return out;
}

function resolveCandidateInFileSet(
  baseRelPosix: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const noJsExt = baseRelPosix.replace(/\.(?:[cm]?jsx?)$/, '');
  const candidates = [
    baseRelPosix,
    `${baseRelPosix}.ts`,
    `${baseRelPosix}.tsx`,
    `${baseRelPosix}.mts`,
    `${baseRelPosix}.cts`,
    `${baseRelPosix}.mjs`,
    `${baseRelPosix}.cjs`,
    `${baseRelPosix}.js`,
    `${baseRelPosix}.jsx`,
    `${baseRelPosix}/index.ts`,
    `${baseRelPosix}/index.tsx`,
    `${baseRelPosix}/index.mts`,
    `${baseRelPosix}/index.mjs`,
    `${baseRelPosix}/index.js`,
  ];
  if (noJsExt !== baseRelPosix) {
    candidates.push(
      `${noJsExt}.ts`,
      `${noJsExt}.tsx`,
      `${noJsExt}.mts`,
      `${noJsExt}.cts`,
    );
  }
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function resolveWorkspaceModuleTarget(
  fromRelPath: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const clean = specifier.split(/[?#]/)[0]!;
  const directEntry = WORKSPACE_PACKAGE_ENTRIES[clean];
  if (directEntry) {
    return fileSet.has(directEntry) ? directEntry : null;
  }
  for (const [pkgName, srcRoot] of Object.entries(WORKSPACE_PACKAGE_SRC_ROOTS)) {
    const prefix = `${pkgName}/`;
    if (clean.startsWith(prefix)) {
      const subPath = posix.normalize(posix.join(srcRoot, clean.slice(prefix.length)));
      return resolveCandidateInFileSet(subPath, fileSet);
    }
  }
  if (!clean.startsWith('.')) return null;
  const joined = posix.normalize(posix.join(posix.dirname(fromRelPath), clean));
  return resolveCandidateInFileSet(joined, fileSet);
}

function findWorkspaceImportCycles(
  filesByRelPath: ReadonlyMap<string, string>,
  options: { readonly includeTypeOnly?: boolean; readonly includeDynamicImports?: boolean } = {},
): string[] {
  const includeTypeOnly = options.includeTypeOnly ?? true;
  const includeDynamicImports = options.includeDynamicImports ?? true;
  const files = [...filesByRelPath.keys()].sort();
  const fileSet = new Set(files);
  const adjacency = new Map<string, string[]>();

  for (const relFile of files) {
    const raw = filesByRelPath.get(relFile)!;
    const source = getParsedSourceFile(relFile, raw);
    const deps = new Set<string>();

    const recordSpecifier = (spec: string): void => {
      const target = resolveWorkspaceModuleTarget(relFile, spec, fileSet);
      if (target) deps.add(target);
    };

    const inspectTopLevelImportOrExport = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const clause = node.importClause;
        if (!includeTypeOnly) {
          if (clause?.isTypeOnly) return;
          if (clause) {
            let hasValueBinding = Boolean(clause.name);
            if (clause.namedBindings) {
              if (ts.isNamespaceImport(clause.namedBindings)) {
                hasValueBinding = true;
              } else if (ts.isNamedImports(clause.namedBindings)) {
                hasValueBinding = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
              }
            }
            if (!hasValueBinding) return;
          }
        }
        recordSpecifier(node.moduleSpecifier.text);
      } else if (
        ts.isExportDeclaration(node)
        && node.moduleSpecifier
        && ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        if (!includeTypeOnly && node.isTypeOnly) return;
        recordSpecifier(node.moduleSpecifier.text);
      } else if (
        ts.isImportEqualsDeclaration(node)
        && ts.isExternalModuleReference(node.moduleReference)
        && ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        if (!includeTypeOnly && node.isTypeOnly) return;
        recordSpecifier(node.moduleReference.expression.text);
      }
    };

    const needsDeepScan =
      (includeDynamicImports || includeTypeOnly) && /\b(?:import|require)\s*\(/.test(raw);

    if (needsDeepScan) {
      const visit = (node: ts.Node): void => {
        inspectTopLevelImportOrExport(node);
        if (
          includeDynamicImports
          && ts.isCallExpression(node)
          && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteralLike(arg)) {
            recordSpecifier(arg.text);
          }
        } else if (
          includeTypeOnly
          && ts.isImportTypeNode(node)
          && ts.isLiteralTypeNode(node.argument)
          && ts.isStringLiteralLike(node.argument.literal)
        ) {
          recordSpecifier(node.argument.literal.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    } else {
      for (const stmt of source.statements) {
        inspectTopLevelImportOrExport(stmt);
      }
    }

    adjacency.set(relFile, [...deps].sort());
  }

  const cycles: string[] = [];
  const visitState = new Map<string, number>();
  const pathStack: string[] = [];

  const dfs = (node: string): void => {
    visitState.set(node, 1);
    pathStack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const state = visitState.get(next) ?? 0;
      if (state === 1) {
        const cycleStart = pathStack.indexOf(next);
        const chain = [...pathStack.slice(cycleStart), next];
        cycles.push(chain.join(' -> '));
      } else if (state === 0) {
        dfs(next);
      }
    }
    pathStack.pop();
    visitState.set(node, 2);
  };

  for (const file of files) {
    if ((visitState.get(file) ?? 0) === 0) {
      dfs(file);
    }
  }
  return cycles;
}

function collectBindingIdentifiers(nameNode: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingIdentifiers(el.name, out);
      }
    }
  }
}

function collectModulePublicExports(
  entryRelPath: string,
  filesByRelPath: ReadonlyMap<string, string>,
  fileSet: ReadonlySet<string>,
  visited: Set<string> = new Set(),
): Set<string> {
  if (visited.has(entryRelPath)) return new Set();
  visited.add(entryRelPath);
  const raw = filesByRelPath.get(entryRelPath);
  if (raw === undefined) return new Set();

  const source = getParsedSourceFile(entryRelPath, raw);
  const exported = new Set<string>();

  for (const stmt of source.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const hasExport = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    const hasDefault = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause) {
        if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            exported.add(el.name.text);
          }
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          exported.add(stmt.exportClause.name.text);
        }
      } else if (stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const target = resolveWorkspaceModuleTarget(entryRelPath, stmt.moduleSpecifier.text, fileSet);
        if (target) {
          for (const sym of collectModulePublicExports(target, filesByRelPath, fileSet, visited)) {
            if (sym !== 'default') {
              exported.add(sym);
            }
          }
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      exported.add('default');
    } else if (hasExport) {
      if (hasDefault) {
        exported.add('default');
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          collectBindingIdentifiers(decl.name, exported);
        }
      } else if (
        ts.isFunctionDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isEnumDeclaration(stmt)
        || ts.isModuleDeclaration(stmt)
      ) {
        if (stmt.name && ts.isIdentifier(stmt.name)) {
          exported.add(stmt.name.text);
        }
      }
    }
  }
  return exported;
}

function resolveReferencedPublicPackage(fromRelPath: string, specifier: string): string | null {
  const clean = specifier.split(/[?#]/)[0]!;
  for (const pkg of LOCK10_PUBLIC_PACKAGES) {
    if (clean === pkg.name) return pkg.name;
  }
  if (!clean.startsWith('.')) return null;
  const joined = posix.normalize(posix.join(posix.dirname(fromRelPath), clean));
  const noJsExt = joined.replace(/\.(?:[cm]?jsx?)$/, '');
  for (const pkg of LOCK10_PUBLIC_PACKAGES) {
    const entryNoExt = pkg.entryRelPath.replace(/\.ts$/, '');
    if (
      joined === pkg.entryRelPath
      || joined === entryNoExt
      || joined === pkg.srcRoot
      || noJsExt === entryNoExt
    ) {
      return pkg.name;
    }
  }
  return null;
}

function unwrapModuleExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
    || ts.isAwaitExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function extractObjectBindingPropertyNames(
  pattern: ts.ObjectBindingPattern,
  record: (symbolName: string) => void,
): void {
  for (const el of pattern.elements) {
    if (el.dotDotDotToken) continue;
    const prop = el.propertyName ?? el.name;
    if (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) {
      record(prop.text);
    }
  }
}

function getDynamicImportTargetPackage(
  relPath: string,
  expr: ts.Expression,
): string | null {
  const inner = unwrapModuleExpression(expr);
  if (!ts.isCallExpression(inner)) return null;
  const isDynamicImport = inner.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequireCall = ts.isIdentifier(inner.expression) && inner.expression.text === 'require';
  if (!isDynamicImport && !isRequireCall) return null;
  const firstArg = inner.arguments[0];
  if (!firstArg || !ts.isStringLiteralLike(firstArg)) return null;
  return resolveReferencedPublicPackage(relPath, firstArg.text);
}

function collectPackageReferencesInFile(
  relPath: string,
  sourceText: string,
): Map<string, Set<string>> {
  const cached = FILE_PKG_REFS_CACHE.get(relPath);
  if (cached && cached.text === sourceText) {
    return cached.refs;
  }
  const refsByPkg = new Map<string, Set<string>>();
  const mayRefPublicPkg =
    sourceText.includes('@fs01/')
    || sourceText.includes('protocol/src')
    || sourceText.includes('oscilloscope/src')
    || sourceText.includes('renderer/src');
  if (!mayRefPublicPkg) {
    FILE_PKG_REFS_CACHE.set(relPath, { text: sourceText, refs: refsByPkg });
    return refsByPkg;
  }

  const sf = getParsedSourceFile(relPath, sourceText);
  const nsBindings = new Map<string, Set<string>>();

  const recordRef = (pkgName: string, symbolName: string): void => {
    let set = refsByPkg.get(pkgName);
    if (!set) {
      set = new Set<string>();
      refsByPkg.set(pkgName, set);
    }
    set.add(symbolName);
  };

  const recordNsBinding = (localName: string, pkgName: string): void => {
    let set = nsBindings.get(localName);
    if (!set) {
      set = new Set<string>();
      nsBindings.set(localName, set);
    }
    set.add(pkgName);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const pkg = resolveReferencedPublicPackage(relPath, node.moduleSpecifier.text);
      if (pkg && node.importClause) {
        if (node.importClause.name) {
          recordRef(pkg, 'default');
        }
        const bindings = node.importClause.namedBindings;
        if (bindings) {
          if (ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              recordRef(pkg, (el.propertyName ?? el.name).text);
            }
          } else if (ts.isNamespaceImport(bindings)) {
            recordNsBinding(bindings.name.text, pkg);
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node)
      && node.moduleSpecifier
      && ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      const pkg = resolveReferencedPublicPackage(relPath, node.moduleSpecifier.text);
      if (pkg && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          recordRef(pkg, (el.propertyName ?? el.name).text);
        }
      }
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteralLike(node.argument.literal)
    ) {
      const pkg = resolveReferencedPublicPackage(relPath, node.argument.literal.text);
      if (pkg && node.qualifier) {
        let q: ts.EntityName = node.qualifier;
        while (ts.isQualifiedName(q)) {
          q = q.left;
        }
        recordRef(pkg, q.text);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const pkg = getDynamicImportTargetPackage(relPath, node.initializer);
      if (pkg) {
        if (ts.isIdentifier(node.name)) {
          recordNsBinding(node.name.text, pkg);
        } else if (ts.isObjectBindingPattern(node.name)) {
          extractObjectBindingPropertyNames(node.name, (sym) => recordRef(pkg, sym));
        }
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      const pkg = getDynamicImportTargetPackage(relPath, node.expression);
      if (pkg) {
        recordRef(pkg, node.name.text);
      }
    } else if (
      ts.isElementAccessExpression(node)
      && node.argumentExpression
      && ts.isStringLiteralLike(node.argumentExpression)
    ) {
      const pkg = getDynamicImportTargetPackage(relPath, node.expression);
      if (pkg) {
        recordRef(pkg, node.argumentExpression.text);
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'then'
      && node.arguments.length >= 1
    ) {
      const pkg = getDynamicImportTargetPackage(relPath, node.expression.expression);
      const cb = node.arguments[0];
      if (pkg && cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
        const param0 = cb.parameters[0];
        if (param0) {
          if (ts.isIdentifier(param0.name)) {
            recordNsBinding(param0.name.text, pkg);
          } else if (ts.isObjectBindingPattern(param0.name)) {
            extractObjectBindingPropertyNames(param0.name, (sym) => recordRef(pkg, sym));
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  if (nsBindings.size > 0) {
    const visitNs = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node)) {
        const base = unwrapModuleExpression(node.expression);
        if (ts.isIdentifier(base)) {
          const pkgs = nsBindings.get(base.text);
          if (pkgs) {
            for (const pkg of pkgs) recordRef(pkg, node.name.text);
          }
        }
      } else if (
        ts.isElementAccessExpression(node)
        && node.argumentExpression
        && ts.isStringLiteralLike(node.argumentExpression)
      ) {
        const base = unwrapModuleExpression(node.expression);
        if (ts.isIdentifier(base)) {
          const pkgs = nsBindings.get(base.text);
          if (pkgs) {
            for (const pkg of pkgs) recordRef(pkg, node.argumentExpression.text);
          }
        }
      } else if (ts.isQualifiedName(node) && ts.isIdentifier(node.left)) {
        const pkgs = nsBindings.get(node.left.text);
        if (pkgs) {
          for (const pkg of pkgs) recordRef(pkg, node.right.text);
        }
      } else if (
        ts.isVariableDeclaration(node)
        && ts.isObjectBindingPattern(node.name)
        && node.initializer
      ) {
        const base = unwrapModuleExpression(node.initializer);
        if (ts.isIdentifier(base)) {
          const pkgs = nsBindings.get(base.text);
          if (pkgs) {
            extractObjectBindingPropertyNames(node.name, (sym) => {
              for (const pkg of pkgs) recordRef(pkg, sym);
            });
          }
        }
      }
      ts.forEachChild(node, visitNs);
    };
    visitNs(sf);
  }

  FILE_PKG_REFS_CACHE.set(relPath, { text: sourceText, refs: refsByPkg });
  return refsByPkg;
}

function isActiveConsumerForPackage(relPath: string, pkgSrcRoot: string): boolean {
  if (relPath.startsWith('apps/web/src/')) return true;
  if (relPath.startsWith('tools/')) return true;
  if (/^packages\/[^/]+\/src\//.test(relPath) && !relPath.startsWith(`${pkgSrcRoot}/`)) {
    return true;
  }
  return false;
}

function auditCrossPackagePublicExportReachability(
  filesByRelPath: ReadonlyMap<string, string>,
): string[] {
  const fileSet = new Set(filesByRelPath.keys());
  const activeRefsByPkg = new Map<string, Set<string>>();
  for (const pkg of LOCK10_PUBLIC_PACKAGES) {
    activeRefsByPkg.set(pkg.name, new Set<string>());
  }

  for (const [relPath, sourceText] of filesByRelPath.entries()) {
    const isCandidateConsumer =
      relPath.startsWith('apps/web/src/')
      || relPath.startsWith('tools/')
      || /^packages\/[^/]+\/src\//.test(relPath);
    if (!isCandidateConsumer) continue;

    const fileRefs = collectPackageReferencesInFile(relPath, sourceText);
    for (const pkg of LOCK10_PUBLIC_PACKAGES) {
      if (!isActiveConsumerForPackage(relPath, pkg.srcRoot)) continue;
      const refs = fileRefs.get(pkg.name);
      if (!refs) continue;
      const target = activeRefsByPkg.get(pkg.name)!;
      for (const sym of refs) target.add(sym);
    }
  }

  const orphans: string[] = [];
  for (const pkg of LOCK10_PUBLIC_PACKAGES) {
    const publicExports = collectModulePublicExports(pkg.entryRelPath, filesByRelPath, fileSet);
    if (publicExports.size === 0) {
      orphans.push(`${pkg.name}: <no public exports found in ${pkg.entryRelPath}>`);
      continue;
    }
    const activeRefs = activeRefsByPkg.get(pkg.name)!;
    for (const sym of [...publicExports].sort()) {
      if (!activeRefs.has(sym)) {
        orphans.push(`${pkg.name}: ${sym}`);
      }
    }
  }
  return orphans;
}

function collectLock11RustSourceRoots(): string[] {
  const roots = ['apps/desktop/src-tauri/src'];
  const cratesDir = join(REPO_ROOT, 'crates');
  if (existsSync(cratesDir)) {
    for (const entry of readdirSync(cratesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRel = `crates/${entry.name}/src`;
      if (existsSync(join(REPO_ROOT, srcRel))) {
        roots.push(srcRel);
      }
    }
  }
  return roots.sort();
}

function walkRustSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'target' || entry.name === '.cargo-home') {
        continue;
      }
      walkRustSourceFiles(full, out);
    } else if (entry.name.endsWith('.rs')) {
      out.push(full);
    }
  }
  return out.sort();
}

function readWorkspaceRustSourceMap(rootRelDirs: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rootRel of rootRelDirs) {
    for (const absPath of walkRustSourceFiles(join(REPO_ROOT, rootRel))) {
      const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
      out.set(rel, readFileSync(absPath, 'utf8'));
    }
  }
  return out;
}

function isRustIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function matchRustRawStringStart(
  source: string,
  index: number,
): { readonly hashes: number; readonly contentStart: number } | null {
  if (index > 0 && isRustIdentChar(source[index - 1])) return null;
  let cursor = index;
  const ch = source[cursor];
  if (ch === 'r') {
    cursor += 1;
  } else if ((ch === 'b' || ch === 'c') && source[cursor + 1] === 'r') {
    cursor += 2;
  } else {
    return null;
  }
  let hashes = 0;
  while (source[cursor] === '#') {
    hashes += 1;
    cursor += 1;
  }
  if (source[cursor] !== '"') return null;
  return { hashes, contentStart: cursor + 1 };
}

function matchRustCharLiteralEnd(source: string, quoteIndex: number): number {
  const n = source.length;
  if (quoteIndex + 2 >= n) return -1;
  const first = source[quoteIndex + 1];
  if (first === '\n' || first === '\r' || first === "'") return -1;
  if (first === '\\') {
    let cursor = quoteIndex + 2;
    const limit = Math.min(n, quoteIndex + 16);
    while (cursor < limit) {
      const c = source[cursor];
      if (c === '\n' || c === '\r') return -1;
      if (c === "'") return cursor + 1;
      cursor += 1;
    }
    return -1;
  }
  if (source[quoteIndex + 2] === "'") {
    return quoteIndex + 3;
  }
  return -1;
}

function stripRustCommentsAndLiterals(source: string): string {
  const n = source.length;
  const out: string[] = [];
  let i = 0;

  const pushBlank = (start: number, end: number): void => {
    for (let k = start; k < end; k += 1) {
      out.push(source[k] === '\n' ? '\n' : ' ');
    }
  };

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < n && source[i] !== '\n') {
        i += 1;
      }
      pushBlank(start, i);
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      pushBlank(start, i);
      continue;
    }

    const rawMatch = matchRustRawStringStart(source, i);
    if (rawMatch) {
      const start = i;
      const closeToken = `"${'#'.repeat(rawMatch.hashes)}`;
      const closeIdx = source.indexOf(closeToken, rawMatch.contentStart);
      i = closeIdx === -1 ? n : closeIdx + closeToken.length;
      pushBlank(start, i);
      continue;
    }

    if (
      (ch === 'b' || ch === 'c')
      && next === '"'
      && (i === 0 || !isRustIdentChar(source[i - 1]))
    ) {
      const start = i;
      i += 2;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      pushBlank(start, i);
      continue;
    }

    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      pushBlank(start, i);
      continue;
    }

    if (
      ch === 'b'
      && next === "'"
      && (i === 0 || !isRustIdentChar(source[i - 1]))
    ) {
      const charEnd = matchRustCharLiteralEnd(source, i + 1);
      if (charEnd !== -1) {
        pushBlank(i, charEnd);
        i = charEnd;
        continue;
      }
    }

    if (ch === "'") {
      const charEnd = matchRustCharLiteralEnd(source, i);
      if (charEnd !== -1) {
        pushBlank(i, charEnd);
        i = charEnd;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function isRustCfgTestAttrBody(attrBody: string): boolean {
  return /^\s*cfg\s*\(\s*(?:test|all\s*\([^)]*\btest\b[^)]*\))\s*\)\s*$/.test(attrBody);
}

function readRustWordAt(chars: readonly string[], start: number): { readonly word: string; readonly end: number } {
  let cursor = start;
  while (cursor < chars.length && /\s/.test(chars[cursor]!)) cursor += 1;
  const wordStart = cursor;
  while (cursor < chars.length && /[A-Za-z0-9_]/.test(chars[cursor]!)) cursor += 1;
  return { word: chars.slice(wordStart, cursor).join(''), end: cursor };
}

function isRustSemicolonTerminatedItem(chars: readonly string[], start: number): boolean {
  let cursor = start;
  const n = chars.length;

  while (cursor < n) {
    const token = readRustWordAt(chars, cursor);
    if (!token.word) return false;
    cursor = token.end;

    if (token.word === 'pub') {
      let peek = cursor;
      while (peek < n && /\s/.test(chars[peek]!)) peek += 1;
      if (chars[peek] === '(') {
        let depth = 1;
        peek += 1;
        while (peek < n && depth > 0) {
          if (chars[peek] === '(') depth += 1;
          else if (chars[peek] === ')') depth -= 1;
          peek += 1;
        }
        cursor = peek;
      }
      continue;
    }

    if (
      token.word === 'unsafe'
      || token.word === 'async'
      || token.word === 'default'
      || token.word === 'extern'
    ) {
      continue;
    }

    if (token.word === 'const') {
      const nextToken = readRustWordAt(chars, cursor);
      if (nextToken.word === 'fn' || nextToken.word === 'unsafe' || nextToken.word === 'extern') {
        return false;
      }
      return true;
    }

    return token.word === 'use' || token.word === 'static' || token.word === 'type';
  }

  return false;
}

function stripRustCfgTestItems(sanitized: string): string {
  const chars = sanitized.split('');
  const n = chars.length;

  const blankRange = (start: number, end: number): void => {
    for (let k = start; k < end; k += 1) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  };

  let i = 0;
  while (i < n) {
    if (chars[i] !== '#') {
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < n && /\s/.test(chars[j]!)) j += 1;
    const isInnerAttr = chars[j] === '!';
    if (isInnerAttr) {
      j += 1;
      while (j < n && /\s/.test(chars[j]!)) j += 1;
    }
    if (chars[j] !== '[') {
      i += 1;
      continue;
    }

    let bracketDepth = 1;
    let attrEnd = j + 1;
    while (attrEnd < n && bracketDepth > 0) {
      if (chars[attrEnd] === '[') bracketDepth += 1;
      else if (chars[attrEnd] === ']') bracketDepth -= 1;
      attrEnd += 1;
    }
    const attrBody = chars.slice(j + 1, attrEnd - 1).join('');
    if (!isRustCfgTestAttrBody(attrBody)) {
      i = attrEnd;
      continue;
    }

    if (isInnerAttr) {
      let braceDepth = 0;
      let pos = attrEnd;
      while (pos < n) {
        if (chars[pos] === '{') {
          braceDepth += 1;
        } else if (chars[pos] === '}') {
          if (braceDepth === 0) break;
          braceDepth -= 1;
        }
        pos += 1;
      }
      blankRange(i, pos);
      i = pos;
      continue;
    }

    let pos = attrEnd;
    while (pos < n) {
      while (pos < n && /\s/.test(chars[pos]!)) pos += 1;
      if (chars[pos] === '#') {
        let k = pos + 1;
        while (k < n && /\s/.test(chars[k]!)) k += 1;
        if (chars[k] === '[') {
          let depth = 1;
          k += 1;
          while (k < n && depth > 0) {
            if (chars[k] === '[') depth += 1;
            else if (chars[k] === ']') depth -= 1;
            k += 1;
          }
          pos = k;
          continue;
        }
      }
      break;
    }

    const semicolonOnly = isRustSemicolonTerminatedItem(chars, pos);
    let parenDepth = 0;
    let sqDepth = 0;
    let braceDepth = 0;

    if (semicolonOnly) {
      while (pos < n) {
        const c = chars[pos];
        if (c === '(') parenDepth += 1;
        else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (c === '[') sqDepth += 1;
        else if (c === ']') sqDepth = Math.max(0, sqDepth - 1);
        else if (c === '{') braceDepth += 1;
        else if (c === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (c === ';' && parenDepth === 0 && sqDepth === 0 && braceDepth === 0) {
          pos += 1;
          break;
        }
        pos += 1;
      }
    } else {
      while (pos < n) {
        const c = chars[pos];
        if (c === '(') parenDepth += 1;
        else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (c === '[') sqDepth += 1;
        else if (c === ']') sqDepth = Math.max(0, sqDepth - 1);
        else if (parenDepth === 0 && sqDepth === 0) {
          if (c === ';') {
            pos += 1;
            break;
          }
          if (c === '{') {
            braceDepth = 1;
            pos += 1;
            while (pos < n && braceDepth > 0) {
              if (chars[pos] === '{') braceDepth += 1;
              else if (chars[pos] === '}') braceDepth -= 1;
              pos += 1;
            }
            break;
          }
        }
        pos += 1;
      }
    }

    blankRange(i, pos);
    i = pos;
  }

  return chars.join('');
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function isForbiddenLock11RustSleepZone(relPath: string): boolean {
  return LOCK11_FORBIDDEN_RUST_SLEEP_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? relPath.startsWith(prefix) : relPath === prefix,
  );
}

function auditLock11RustPolicyInvariants(
  allowedCounts: Readonly<Record<string, number>> = LOCK11_ALLOWED_RUST_SLEEP_COUNTS,
): string[] {
  const errors: string[] = [];
  for (const [relPath, budget] of Object.entries(allowedCounts).sort(([a], [b]) => a.localeCompare(b))) {
    if (!Number.isInteger(budget) || budget <= 0) {
      errors.push(
        `${relPath}: LOCK11_ALLOWED_RUST_SLEEP_COUNTS budget must be a positive integer (got ${budget})`,
      );
    }
    if (isForbiddenLock11RustSleepZone(relPath)) {
      errors.push(
        `${relPath}: sacred zero-sleep Rust zone forbids LOCK11_ALLOWED_RUST_SLEEP_COUNTS allowlisting`,
      );
    }
  }
  return errors;
}

function auditRustProductionSleepCalls(
  filesByRelPath: ReadonlyMap<string, string>,
  allowedCounts: Readonly<Record<string, number>> = LOCK11_ALLOWED_RUST_SLEEP_COUNTS,
): string[] {
  const errors = auditLock11RustPolicyInvariants(allowedCounts);
  const qualifiedSleepRe =
    /(?:\b(?:(?:std\s*::\s*)?thread|tokio\s*::\s*time|async_std\s*::\s*task)\s*::\s*(?:sleep(?:_ms|_until)?|park_timeout)|\bsleep_ms)\s*\(/g;
  const importedSleepUseRe =
    /\buse\s+(?:std|core|tokio|async_std)\s*::[^;]*\b(?:sleep(?:_ms|_until)?|park_timeout)\b/;
  const bareSleepRe = /(?<![:.\w])(?:sleep(?:_ms|_until)?|park_timeout)\s*\(/g;

  for (const relPath of [...filesByRelPath.keys()].sort()) {
    const raw = filesByRelPath.get(relPath)!;
    const prodCode = stripRustCfgTestItems(stripRustCommentsAndLiterals(raw));
    const hitLines: number[] = [];
    const seenOffsets = new Set<number>();

    for (const m of prodCode.matchAll(qualifiedSleepRe)) {
      const idx = m.index ?? 0;
      seenOffsets.add(idx);
      hitLines.push(lineNumberAtOffset(prodCode, idx));
    }

    if (importedSleepUseRe.test(prodCode)) {
      for (const m of prodCode.matchAll(bareSleepRe)) {
        const idx = m.index ?? 0;
        if (!seenOffsets.has(idx)) {
          hitLines.push(lineNumberAtOffset(prodCode, idx));
        }
      }
    }

    hitLines.sort((a, b) => a - b);
    const allowed = allowedCounts[relPath] ?? 0;
    if (hitLines.length > allowed) {
      const lineSummary = hitLines.join(',');
      errors.push(
        `${relPath}:${lineSummary}: found ${hitLines.length} production Rust sleep/park_timeout call(s) (budget ${allowed}); forbid speculative sleep/timer workarounds — use event-driven synchronization (fs01_report_milestone causal milestones such as fs01-first-frame-fence/fs01-app-ready/fs01-boot-failed, Condvar, or webview_recovery) instead`,
      );
    } else if (hitLines.length < allowed) {
      errors.push(
        `${relPath}: found ${hitLines.length} production Rust sleep/park_timeout call(s) below allowlist budget ${allowed}; tighten LOCK11_ALLOWED_RUST_SLEEP_COUNTS to ${hitLines.length} to lock in the reduction`,
      );
    }
  }

  for (const allowPath of Object.keys(allowedCounts).sort()) {
    if (!filesByRelPath.has(allowPath)) {
      errors.push(
        `${allowPath}: stale LOCK11_ALLOWED_RUST_SLEEP_COUNTS entry (budget ${allowedCounts[allowPath]}) references a file not present in scanned Rust sources; remove it to tighten the ratchet`,
      );
    }
  }

  return errors;
}

function isForbiddenLock11TsTimerZone(relPath: string): boolean {
  if (relPath.endsWith('.tsx')) return true;
  return LOCK11_FORBIDDEN_TS_TIMER_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function auditLock11TsPolicyInvariants(
  policy: Readonly<Record<string, Lock11TsTimerDutyBudget>> = LOCK11_TS_SETTIMEOUT_POLICY,
  legacyCeilings: Readonly<Record<string, number>> = LOCK11_QUARANTINED_LEGACY_DEBT_CEILINGS,
  expectedLegacyTotal: number = LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET,
): string[] {
  const errors: string[] = [];
  let legacyTotal = 0;

  for (const [relPath, budget] of Object.entries(policy).sort(([a], [b]) => a.localeCompare(b))) {
    if (isForbiddenLock11TsTimerZone(relPath)) {
      errors.push(
        `${relPath}: sacred zero-timer zone (state machines, domain contracts, protocol/oscilloscope, and .tsx components) forbids LOCK11_TS_SETTIMEOUT_POLICY allowlisting`,
      );
    }
    const fields: Array<readonly [keyof Lock11TsTimerDutyBudget, number | undefined]> = [
      ['reverseDeadmanWatchdog', budget.reverseDeadmanWatchdog],
      ['boundedDisposalDrain', budget.boundedDisposalDrain],
      ['uiCosmeticAndResourceCleanup', budget.uiCosmeticAndResourceCleanup],
      ['legacyLifecycleDebt', budget.legacyLifecycleDebt],
    ];
    let fileSum = 0;
    for (const [duty, count] of fields) {
      if (count !== undefined) {
        if (!Number.isInteger(count) || count <= 0) {
          errors.push(
            `${relPath}: ${duty} budget in LOCK11_TS_SETTIMEOUT_POLICY must be a positive integer (got ${count})`,
          );
        } else {
          fileSum += count;
        }
      }
    }
    if (fileSum <= 0) {
      errors.push(`${relPath}: empty duty budget in LOCK11_TS_SETTIMEOUT_POLICY; remove dead entry`);
    }
    if (budget.legacyLifecycleDebt !== undefined) {
      const ceiling = legacyCeilings[relPath];
      if (ceiling === undefined) {
        errors.push(
          `${relPath}: new legacyLifecycleDebt entry is forbidden; wire causal lifecycle receipts/subscriptions instead of adding timer debt`,
        );
      } else if (budget.legacyLifecycleDebt > ceiling) {
        errors.push(
          `${relPath}: legacyLifecycleDebt (${budget.legacyLifecycleDebt}) exceeds quarantined ceiling (${ceiling})`,
        );
      }
      if (Number.isInteger(budget.legacyLifecycleDebt) && budget.legacyLifecycleDebt > 0) {
        legacyTotal += budget.legacyLifecycleDebt;
      }
    }
  }

  for (const [legacyPath, ceiling] of Object.entries(legacyCeilings).sort(([a], [b]) => a.localeCompare(b))) {
    const activeDebt = policy[legacyPath]?.legacyLifecycleDebt;
    if (activeDebt === undefined) {
      errors.push(
        `${legacyPath}: stale LOCK11_QUARANTINED_LEGACY_DEBT_CEILINGS entry (ceiling ${ceiling}) after debt retirement; remove it to lock in zero debt`,
      );
    } else if (activeDebt < ceiling) {
      errors.push(
        `${legacyPath}: LOCK11_QUARANTINED_LEGACY_DEBT_CEILINGS (${ceiling}) exceeds active legacyLifecycleDebt (${activeDebt}); tighten ceiling to ${activeDebt}`,
      );
    }
  }

  if (legacyTotal > expectedLegacyTotal) {
    errors.push(
      `LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET exceeded: found ${legacyTotal} legacy timer(s) > ratchet ${expectedLegacyTotal}`,
    );
  } else if (legacyTotal < expectedLegacyTotal) {
    errors.push(
      `LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET (${expectedLegacyTotal}) exceeds active legacyLifecycleDebt sum (${legacyTotal}); tighten ratchet to ${legacyTotal}`,
    );
  }

  return errors;
}

function isLock11TypeOnlyNode(node: ts.Node): boolean {
  if (
    ts.isTypeNode(node)
    || ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node)
    || ts.isTypeParameterDeclaration(node)
  ) {
    return true;
  }
  if (ts.isImportDeclaration(node) && Boolean(node.importClause?.isTypeOnly)) {
    return true;
  }
  if (ts.isImportSpecifier(node) && node.isTypeOnly) {
    return true;
  }
  if (ts.isExportDeclaration(node) && node.isTypeOnly) {
    return true;
  }
  if (ts.isExportSpecifier(node) && node.isTypeOnly) {
    return true;
  }
  return false;
}

function unwrapTimerCallee(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
    || ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function collectDirectTimerCallChain(
  expr: ts.Expression,
  consumedOut: Set<ts.Node>,
): { readonly kind: 'setTimeout' | 'setInterval'; readonly invokeMode: 'direct' | 'call' | 'apply' } | null {
  let cur: ts.Expression = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
    || ts.isSatisfiesExpression(cur)
  ) {
    consumedOut.add(cur);
    cur = cur.expression;
  }
  if (ts.isIdentifier(cur)) {
    if (cur.text === 'setTimeout' || cur.text === 'setInterval') {
      consumedOut.add(cur);
      return { kind: cur.text, invokeMode: 'direct' };
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const name = cur.name.text;
    if (name === 'setTimeout' || name === 'setInterval') {
      consumedOut.add(cur);
      consumedOut.add(cur.name);
      return { kind: name, invokeMode: 'direct' };
    }
    if (name === 'call' || name === 'apply') {
      const inner = collectDirectTimerCallChain(cur.expression, consumedOut);
      if (inner && inner.invokeMode === 'direct') {
        consumedOut.add(cur);
        consumedOut.add(cur.name);
        return { kind: inner.kind, invokeMode: name };
      }
    }
    return null;
  }
  if (
    ts.isElementAccessExpression(cur)
    && cur.argumentExpression
    && ts.isStringLiteralLike(cur.argumentExpression)
  ) {
    const name = cur.argumentExpression.text;
    if (name === 'setTimeout' || name === 'setInterval') {
      consumedOut.add(cur);
      consumedOut.add(cur.argumentExpression);
      return { kind: name, invokeMode: 'direct' };
    }
    if (name === 'call' || name === 'apply') {
      const inner = collectDirectTimerCallChain(cur.expression, consumedOut);
      if (inner && inner.invokeMode === 'direct') {
        consumedOut.add(cur);
        consumedOut.add(cur.argumentExpression);
        return { kind: inner.kind, invokeMode: name };
      }
    }
  }
  return null;
}

function extractTimerCallbackNode(
  call: ts.CallExpression,
  invokeMode: 'direct' | 'call' | 'apply',
): ts.Expression | undefined {
  if (invokeMode === 'direct') {
    return call.arguments[0];
  }
  if (invokeMode === 'call') {
    return call.arguments[1];
  }
  const argsArray = call.arguments[1];
  if (argsArray && ts.isArrayLiteralExpression(argsArray)) {
    const first = argsArray.elements[0];
    return first && ts.isExpression(first) ? first : undefined;
  }
  return argsArray;
}

function extractLock11PropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return null;
}

function collectLocalRuntimeFunctionBodies(sf: ts.SourceFile): ReadonlyMap<string, readonly ts.Node[]> {
  const map = new Map<string, ts.Node[]>();
  const pushBody = (name: string, body: ts.Node): void => {
    const list = map.get(name);
    if (list) {
      list.push(body);
    } else {
      map.set(name, [body]);
    }
  };
  const walk = (node: ts.Node): void => {
    if (isLock11TypeOnlyNode(node)) return;
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      pushBody(node.name.text, node.body);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapTimerCallee(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        pushBody(node.name.text, init.body);
      }
    } else if (ts.isMethodDeclaration(node) && node.body) {
      const propName = extractLock11PropertyName(node.name);
      if (propName) {
        pushBody(propName, node.body);
      }
    } else if (ts.isPropertyDeclaration(node) && node.initializer) {
      const init = unwrapTimerCallee(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const propName = extractLock11PropertyName(node.name);
        if (propName) {
          pushBody(propName, init.body);
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      const init = unwrapTimerCallee(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const propName = extractLock11PropertyName(node.name);
        if (propName) {
          pushBody(propName, init.body);
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return map;
}

function collectLocalObjectLiterals(
  sf: ts.SourceFile,
): ReadonlyMap<string, readonly ts.ObjectLiteralExpression[]> {
  const map = new Map<string, ts.ObjectLiteralExpression[]>();
  const walk = (node: ts.Node): void => {
    if (isLock11TypeOnlyNode(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapTimerCallee(node.initializer);
      if (ts.isObjectLiteralExpression(init)) {
        const list = map.get(node.name.text);
        if (list) {
          list.push(init);
        } else {
          map.set(node.name.text, [init]);
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return map;
}

function findForbiddenForwardStateTimerHits(
  callbackNode: ts.Node | undefined,
  localFns: ReadonlyMap<string, readonly ts.Node[]>,
  allowedSymbols?: ReadonlySet<string>,
): string[] {
  if (!callbackNode) return [];
  const visited = new Set<ts.Node>();
  const hits = new Set<string>();

  const checkSymbolName = (name: string): void => {
    if (
      LOCK11_FORBIDDEN_FORWARD_STATE_TIMER_SYMBOLS.has(name)
      && !allowedSymbols?.has(name)
    ) {
      hits.add(name);
    }
    const localBodies = localFns.get(name);
    if (localBodies) {
      for (const body of localBodies) {
        walk(body);
      }
    }
  };

  const walk = (node: ts.Node): void => {
    if (visited.has(node) || isLock11TypeOnlyNode(node)) return;
    visited.add(node);
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      checkSymbolName(node.text);
    } else if (
      ts.isElementAccessExpression(node)
      && node.argumentExpression
      && ts.isStringLiteralLike(node.argumentExpression)
    ) {
      checkSymbolName(node.argumentExpression.text);
    }
    ts.forEachChild(node, walk);
  };

  walk(callbackNode);
  return [...hits].sort();
}

function findForbiddenVisiblePaintCommitHits(
  args: ts.NodeArray<ts.Expression>,
  localFns: ReadonlyMap<string, readonly ts.Node[]>,
  localObjects: ReadonlyMap<string, readonly ts.ObjectLiteralExpression[]>,
): string[] {
  const argNode = args[0];
  if (!argNode) return [];
  const hits = new Set<string>();
  for (let i = 1; i < args.length; i += 1) {
    for (const sym of findForbiddenForwardStateTimerHits(args[i], localFns)) {
      hits.add(sym);
    }
  }
  const unwrapped = unwrapTimerCallee(argNode);
  let targetObjects: readonly ts.ObjectLiteralExpression[] | null = null;
  if (ts.isObjectLiteralExpression(unwrapped)) {
    targetObjects = [unwrapped];
  } else if (ts.isIdentifier(unwrapped) && !localFns.has(unwrapped.text)) {
    const bound = localObjects.get(unwrapped.text);
    if (bound && bound.length > 0) {
      targetObjects = bound;
    }
  }
  if (!targetObjects) {
    for (const sym of findForbiddenForwardStateTimerHits(argNode, localFns)) {
      hits.add(sym);
    }
    return [...hits].sort();
  }
  for (const objLit of targetObjects) {
    let hasBeforePaint = false;
    let hasPaintCommitted = false;
    let hasSpread = false;
    const propEntries: Array<{ readonly key: string | null; readonly valueNode: ts.Node | undefined }> = [];
    for (const prop of objLit.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = extractLock11PropertyName(prop.name);
        if (key === 'onBeforePaintInRaf') hasBeforePaint = true;
        if (key === 'onPaintCommitted') hasPaintCommitted = true;
        propEntries.push({ key, valueNode: prop.initializer });
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const key = prop.name.text;
        if (key === 'onBeforePaintInRaf') hasBeforePaint = true;
        if (key === 'onPaintCommitted') hasPaintCommitted = true;
        propEntries.push({ key, valueNode: prop.name });
      } else if (ts.isMethodDeclaration(prop)) {
        const key = extractLock11PropertyName(prop.name);
        if (key === 'onBeforePaintInRaf') hasBeforePaint = true;
        if (key === 'onPaintCommitted') hasPaintCommitted = true;
        propEntries.push({ key, valueNode: prop.body });
      } else if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        const key = extractLock11PropertyName(prop.name);
        propEntries.push({ key, valueNode: prop.body });
      } else if (ts.isSpreadAssignment(prop)) {
        hasSpread = true;
        propEntries.push({ key: null, valueNode: prop.expression });
      }
    }
    const isTwoStageHooksObject = hasBeforePaint && hasPaintCommitted && !hasSpread;
    if (!isTwoStageHooksObject) {
      for (const sym of findForbiddenForwardStateTimerHits(objLit, localFns)) {
        hits.add(sym);
      }
      continue;
    }
    for (const entry of propEntries) {
      const allowed = entry.key ? LOCK11_VISIBLE_PAINT_COMMIT_ALLOWED_HOOK_SYMBOLS[entry.key] : undefined;
      for (const sym of findForbiddenForwardStateTimerHits(entry.valueNode, localFns, allowed)) {
        hits.add(sym);
      }
    }
  }
  return [...hits].sort();
}

function isPureVoidResolveCallback(
  callbackNode: ts.Expression | undefined,
  resolveParamName: string,
): boolean {
  if (!callbackNode) return false;
  const unwrapped = unwrapTimerCallee(callbackNode);
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text === resolveParamName;
  }
  if (!ts.isArrowFunction(unwrapped) && !ts.isFunctionExpression(unwrapped)) {
    return false;
  }
  let callsResolve = false;
  let hasInvalidCall = false;
  const walk = (node: ts.Node): void => {
    if (hasInvalidCall || isLock11TypeOnlyNode(node)) return;
    if (ts.isCallExpression(node)) {
      const callee = unwrapTimerCallee(node.expression);
      if (ts.isIdentifier(callee) && callee.text === resolveParamName) {
        if (node.arguments.length === 0) {
          callsResolve = true;
        } else if (
          node.arguments.length === 1
          && ts.isIdentifier(node.arguments[0]!)
          && node.arguments[0]!.text === 'undefined'
        ) {
          callsResolve = true;
        } else {
          hasInvalidCall = true;
        }
      } else {
        hasInvalidCall = true;
      }
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(unwrapped.body);
  return callsResolve && !hasInvalidCall;
}

function findEnclosingNamedFunction(
  ancestors: readonly ts.Node[],
  beforeIndex: number,
): { readonly name: string; readonly body: ts.Node } | null {
  for (let i = beforeIndex - 1; i >= 0; i -= 1) {
    const node = ancestors[i]!;
    if (ts.isMethodDeclaration(node) && node.body) {
      const name = extractLock11PropertyName(node.name);
      if (name) return { name, body: node.body };
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      return { name: node.name.text, body: node.body };
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const parent = i > 0 ? ancestors[i - 1] : undefined;
      if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        return { name: parent.name.text, body: node.body };
      }
      if (parent && (ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent))) {
        const name = extractLock11PropertyName(parent.name);
        if (name) return { name, body: node.body };
      }
    }
  }
  return null;
}

function bodyHasPromiseRaceAndClearTimeout(body: ts.Node): boolean {
  let hasPromiseRace = false;
  let hasClearTimeout = false;
  const walk = (node: ts.Node): void => {
    if ((hasPromiseRace && hasClearTimeout) || isLock11TypeOnlyNode(node)) return;
    if (ts.isCallExpression(node)) {
      const callee = unwrapTimerCallee(node.expression);
      if (
        ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'Promise'
        && callee.name.text === 'race'
      ) {
        hasPromiseRace = true;
      } else if (extractCalleeTailName(callee) === 'clearTimeout') {
        hasClearTimeout = true;
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(body);
  return hasPromiseRace && hasClearTimeout;
}

function isBoundedDisposalDrainSite(
  callbackNode: ts.Expression | undefined,
  ancestors: readonly ts.Node[],
): boolean {
  let promiseNewIndex = -1;
  let resolveParamName: string | null = null;
  for (let i = ancestors.length - 1; i >= 1; i -= 1) {
    const node = ancestors[i]!;
    const parent = ancestors[i - 1]!;
    if (
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
      && ts.isNewExpression(parent)
      && extractCalleeTailName(parent.expression) === 'Promise'
    ) {
      const firstParam = node.parameters[0];
      if (firstParam && ts.isIdentifier(firstParam.name)) {
        promiseNewIndex = i - 1;
        resolveParamName = firstParam.name.text;
      }
      break;
    }
  }
  if (promiseNewIndex < 0 || !resolveParamName) {
    return false;
  }
  if (!isPureVoidResolveCallback(callbackNode, resolveParamName)) {
    return false;
  }
  const enclosing = findEnclosingNamedFunction(ancestors, promiseNewIndex);
  if (!enclosing || !LOCK11_DISPOSAL_FUNCTION_NAME_RE.test(enclosing.name)) {
    return false;
  }
  return bodyHasPromiseRaceAndClearTimeout(enclosing.body);
}

function extractCalleeTailName(expr: ts.Expression): string | null {
  const target = unwrapTimerCallee(expr);
  if (ts.isIdentifier(target)) return target.text;
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  if (
    ts.isElementAccessExpression(target)
    && target.argumentExpression
    && ts.isStringLiteralLike(target.argumentExpression)
  ) {
    return target.argumentExpression.text;
  }
  return null;
}

function hasReverseWatchdogFailClosedSink(
  callbackNode: ts.Node | undefined,
  localFns: ReadonlyMap<string, readonly ts.Node[]>,
): boolean {
  if (!callbackNode) return false;
  const visited = new Set<ts.Node>();
  let matched = false;

  const walk = (node: ts.Node): void => {
    if (matched || visited.has(node) || isLock11TypeOnlyNode(node)) return;
    visited.add(node);

    if (ts.isThrowStatement(node)) {
      matched = true;
      return;
    }
    if (ts.isNewExpression(node)) {
      const ctorName = extractCalleeTailName(node.expression);
      if (ctorName && (ctorName.endsWith('Error') || ctorName.endsWith('Exception'))) {
        matched = true;
        return;
      }
    }
    if (ts.isCallExpression(node)) {
      const calleeName = extractCalleeTailName(node.expression);
      if (
        calleeName === 'reject'
        || calleeName === 'abort'
        || (calleeName !== null && /^fail(?:[A-Z_]|$)/.test(calleeName))
      ) {
        matched = true;
        return;
      }
      const firstArg = node.arguments[0];
      if (
        firstArg
        && ts.isStringLiteralLike(firstArg)
        && (firstArg.text === 'timeout' || firstArg.text === 'timed_out')
      ) {
        matched = true;
        return;
      }
    }
    if (ts.isIdentifier(node)) {
      const localBodies = localFns.get(node.text);
      if (localBodies) {
        for (const body of localBodies) {
          walk(body);
        }
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(callbackNode);
  return matched;
}

function resolveBoundTimerPropertyName(node: ts.BindingElement): 'setTimeout' | 'setInterval' | null {
  let name: string | null = null;
  if (node.propertyName) {
    if (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) {
      name = node.propertyName.text;
    } else if (
      ts.isComputedPropertyName(node.propertyName)
      && ts.isStringLiteralLike(node.propertyName.expression)
    ) {
      name = node.propertyName.expression.text;
    }
  } else if (ts.isIdentifier(node.name)) {
    name = node.name.text;
  }
  return name === 'setTimeout' || name === 'setInterval' ? name : null;
}

function auditTsProductionTimerCalls(
  filesByRelPath: ReadonlyMap<string, string>,
  allowedSetTimeoutCounts: Readonly<Record<string, number>> = LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS,
  dutyPolicy: Readonly<Record<string, Lock11TsTimerDutyBudget>> | null =
    allowedSetTimeoutCounts === LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS ? LOCK11_TS_SETTIMEOUT_POLICY : null,
  legacyCeilings: Readonly<Record<string, number>> = LOCK11_QUARANTINED_LEGACY_DEBT_CEILINGS,
  expectedLegacyTotal: number = LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET,
): string[] {
  const errors: string[] = dutyPolicy
    ? auditLock11TsPolicyInvariants(dutyPolicy, legacyCeilings, expectedLegacyTotal)
    : [];

  for (const relPath of [...filesByRelPath.keys()].sort()) {
    const raw = filesByRelPath.get(relPath)!;
    const sf = getParsedSourceFile(relPath, raw);
    const localFns = collectLocalRuntimeFunctionBodies(sf);
    const localObjects = collectLocalObjectLiterals(sf);
    const consumedTimerNodes = new Set<ts.Node>();
    const setIntervalLines: number[] = [];
    const setTimeoutCalls: Array<{
      readonly line: number;
      readonly callback: ts.Expression | undefined;
      readonly ancestors: readonly ts.Node[];
    }> = [];
    const aliasedTimerHits: Array<{ readonly line: number; readonly name: string }> = [];
    const forwardStateHits: Array<{ readonly line: number; readonly symbols: readonly string[] }> = [];
    const ancestors: ts.Node[] = [];

    const lineOf = (node: ts.Node): number =>
      sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

    const visit = (node: ts.Node, parent?: ts.Node): void => {
      if (isLock11TypeOnlyNode(node)) return;

      if (ts.isCallExpression(node)) {
        const chain = new Set<ts.Node>();
        const directTimer = collectDirectTimerCallChain(node.expression, chain);
        if (directTimer) {
          for (const c of chain) consumedTimerNodes.add(c);
          const line = lineOf(node);
          if (directTimer.kind === 'setInterval') {
            setIntervalLines.push(line);
          } else {
            const cb = extractTimerCallbackNode(node, directTimer.invokeMode);
            setTimeoutCalls.push({ line, callback: cb, ancestors: [...ancestors] });
            const forbiddenForward = findForbiddenForwardStateTimerHits(cb, localFns);
            if (forbiddenForward.length > 0) {
              forwardStateHits.push({ line, symbols: forbiddenForward });
            }
          }
        } else {
          const calleeName = extractCalleeTailName(node.expression);
          if (calleeName && LOCK11_LEGACY_PAINT_DEFERRAL_HELPERS.has(calleeName)) {
            const forbiddenForward = findForbiddenForwardStateTimerHits(node.arguments[0], localFns);
            if (forbiddenForward.length > 0) {
              forwardStateHits.push({ line: lineOf(node), symbols: forbiddenForward });
            }
          } else if (calleeName && LOCK11_VISIBLE_PAINT_COMMIT_HELPERS.has(calleeName)) {
            const forbiddenForward = findForbiddenVisiblePaintCommitHits(
              node.arguments,
              localFns,
              localObjects,
            );
            if (forbiddenForward.length > 0) {
              forwardStateHits.push({ line: lineOf(node), symbols: forbiddenForward });
            }
          }
        }
      } else if (ts.isImportSpecifier(node)) {
        const imported = (node.propertyName ?? node.name).text;
        if (imported === 'setTimeout' || imported === 'setInterval') {
          consumedTimerNodes.add(node.name);
          if (node.propertyName) consumedTimerNodes.add(node.propertyName);
          aliasedTimerHits.push({ line: lineOf(node), name: imported });
        }
      } else if (ts.isBindingElement(node)) {
        const boundTimer = resolveBoundTimerPropertyName(node);
        if (boundTimer) {
          if (ts.isIdentifier(node.name)) consumedTimerNodes.add(node.name);
          if (node.propertyName) {
            consumedTimerNodes.add(node.propertyName);
            if (ts.isComputedPropertyName(node.propertyName)) {
              consumedTimerNodes.add(node.propertyName.expression);
            }
          }
          aliasedTimerHits.push({ line: lineOf(node), name: boundTimer });
        }
      } else if (
        ts.isPropertyAccessExpression(node)
        && !consumedTimerNodes.has(node)
        && (node.name.text === 'setTimeout' || node.name.text === 'setInterval')
      ) {
        consumedTimerNodes.add(node);
        consumedTimerNodes.add(node.name);
        aliasedTimerHits.push({ line: lineOf(node), name: node.name.text });
      } else if (
        ts.isElementAccessExpression(node)
        && !consumedTimerNodes.has(node)
        && node.argumentExpression
        && ts.isStringLiteralLike(node.argumentExpression)
        && (node.argumentExpression.text === 'setTimeout' || node.argumentExpression.text === 'setInterval')
      ) {
        consumedTimerNodes.add(node);
        consumedTimerNodes.add(node.argumentExpression);
        aliasedTimerHits.push({ line: lineOf(node), name: node.argumentExpression.text });
      } else if (
        ts.isIdentifier(node)
        && !consumedTimerNodes.has(node)
        && (node.text === 'setTimeout' || node.text === 'setInterval')
      ) {
        const isNonRefName =
          parent !== undefined
          && (
            (ts.isPropertyAccessExpression(parent) && parent.name === node)
            || (ts.isPropertyAssignment(parent) && parent.name === node)
            || (ts.isMethodDeclaration(parent) && parent.name === node)
            || (ts.isPropertyDeclaration(parent) && parent.name === node)
            || (ts.isGetAccessorDeclaration(parent) && parent.name === node)
            || (ts.isSetAccessorDeclaration(parent) && parent.name === node)
            || (ts.isEnumMember(parent) && parent.name === node)
            || (ts.isExportSpecifier(parent) && parent.name === node)
          );
        if (!isNonRefName) {
          consumedTimerNodes.add(node);
          aliasedTimerHits.push({ line: lineOf(node), name: node.text });
        }
      }

      ancestors.push(node);
      ts.forEachChild(node, (child) => visit(child, node));
      ancestors.pop();
    };
    visit(sf);

    for (const line of setIntervalLines) {
      errors.push(
        `${relPath}:${line}: forbids setInterval(...) polling in production TS/TSX; use event-driven alternatives (causal lifecycle receipts, waitForVisiblePaintCommit, createDelayedBusy, Solid reactive signals, onMount, ResizeObserver, or IPC callbacks) instead`,
      );
    }

    for (const hit of aliasedTimerHits) {
      errors.push(
        `${relPath}:${hit.line}: forbids aliasing, destructuring, importing, or binding uncalled ${hit.name} references in production TS/TSX`,
      );
    }

    for (const hit of forwardStateHits) {
      errors.push(
        `${relPath}:${hit.line}: forbids driving forward readiness/presentation/milestone transitions (${hit.symbols.join(', ')}) from a timer callback; earn causal lifecycle receipts instead`,
      );
    }

    const fileDuty = dutyPolicy?.[relPath];
    const reverseWatchdogBudget = fileDuty?.reverseDeadmanWatchdog ?? 0;
    const boundedDrainBudget = fileDuty?.boundedDisposalDrain ?? 0;
    const uiCleanupBudget = fileDuty?.uiCosmeticAndResourceCleanup ?? 0;
    const legacyDebtBudget = fileDuty?.legacyLifecycleDebt ?? 0;

    if (boundedDrainBudget > 0) {
      const drainCount = setTimeoutCalls.filter((call) =>
        isBoundedDisposalDrainSite(call.callback, call.ancestors),
      ).length;
      if (drainCount < boundedDrainBudget) {
        errors.push(
          `${relPath}: boundedDisposalDrain budget (${boundedDrainBudget}) requires at least ${boundedDrainBudget} raced void disposal-drain setTimeout site(s) with clearTimeout inside disposal/teardown functions (found ${drainCount})`,
        );
      }
    }

    const isPureReverseWatchdog =
      fileDuty !== undefined
      && reverseWatchdogBudget > 0
      && boundedDrainBudget === 0
      && uiCleanupBudget === 0
      && legacyDebtBudget === 0;
    if (isPureReverseWatchdog) {
      for (const call of setTimeoutCalls) {
        if (!hasReverseWatchdogFailClosedSink(call.callback, localFns)) {
          errors.push(
            `${relPath}:${call.line}: reverseDeadmanWatchdog setTimeout callback must fail-closed (reject/abort/throw/'timeout' sentinel) and never drive forward state`,
          );
        }
      }
    }

    const isPureBoundedDisposalDrain =
      fileDuty !== undefined
      && boundedDrainBudget > 0
      && reverseWatchdogBudget === 0
      && uiCleanupBudget === 0
      && legacyDebtBudget === 0;
    if (isPureBoundedDisposalDrain) {
      for (const call of setTimeoutCalls) {
        if (!isBoundedDisposalDrainSite(call.callback, call.ancestors)) {
          errors.push(
            `${relPath}:${call.line}: boundedDisposalDrain setTimeout callback must be a raced void drain resolve with clearTimeout inside a disposal/teardown function and never drive forward state`,
          );
        }
      }
    }

    const isPureWatchdogOrDisposalDrain =
      fileDuty !== undefined
      && reverseWatchdogBudget > 0
      && boundedDrainBudget > 0
      && uiCleanupBudget === 0
      && legacyDebtBudget === 0;
    if (isPureWatchdogOrDisposalDrain) {
      let failClosedCount = 0;
      for (const call of setTimeoutCalls) {
        const isFailClosed = hasReverseWatchdogFailClosedSink(call.callback, localFns);
        const isDrain = isBoundedDisposalDrainSite(call.callback, call.ancestors);
        if (isFailClosed) failClosedCount += 1;
        if (!isFailClosed && !isDrain) {
          errors.push(
            `${relPath}:${call.line}: watchdog/disposal-drain setTimeout callback must either fail-closed (reject/abort/throw/'timeout' sentinel) or be a bounded disposal drain resolve`,
          );
        }
      }
      if (failClosedCount < reverseWatchdogBudget) {
        errors.push(
          `${relPath}: reverseDeadmanWatchdog budget (${reverseWatchdogBudget}) requires at least ${reverseWatchdogBudget} fail-closed watchdog setTimeout site(s) (found ${failClosedCount})`,
        );
      }
    }

    const allowed = allowedSetTimeoutCounts[relPath] ?? 0;
    if (allowed > 0 && isForbiddenLock11TsTimerZone(relPath)) {
      errors.push(
        `${relPath}: sacred zero-timer zone forbids non-zero setTimeout allowlist budget (${allowed})`,
      );
    }
    if (setTimeoutCalls.length > allowed) {
      const lineSummary = setTimeoutCalls.map((c) => c.line).join(',');
      errors.push(
        `${relPath}:${lineSummary}: found ${setTimeoutCalls.length} setTimeout(...) call(s) (budget ${allowed}); forbid un-allowlisted setTimeout workarounds — forward state/readiness/presentation transitions must never derive from wall-clock timers; use causal lifecycle receipts, waitForVisiblePaintCommit, createDelayedBusy, Solid reactive signals, onMount, ResizeObserver, or IPC callbacks instead`,
      );
    } else if (setTimeoutCalls.length < allowed) {
      errors.push(
        `${relPath}: found ${setTimeoutCalls.length} setTimeout(...) call(s) below allowlist budget ${allowed}; tighten LOCK11_TS_SETTIMEOUT_POLICY / LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS to ${setTimeoutCalls.length} to lock in the reduction`,
      );
    }
  }

  for (const allowPath of Object.keys(allowedSetTimeoutCounts).sort()) {
    if (!filesByRelPath.has(allowPath)) {
      errors.push(
        `${allowPath}: stale LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS entry (budget ${allowedSetTimeoutCounts[allowPath]}) references a file not present in scanned TS/TSX sources; remove it to tighten the ratchet`,
      );
    }
  }

  return errors;
}

function compileVirtualSnippet(snippet: string): readonly ts.Diagnostic[] {
  const virtualFile = join(REPO_ROOT, 'packages/protocol/src/__stage3_brand_lock_probe__.ts');
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const baseHost = ts.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName) {
      if (resolve(fileName) === virtualFile) return true;
      return baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      if (resolve(fileName) === virtualFile) return snippet;
      return baseHost.readFile(fileName);
    },
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      if (resolve(fileName) === virtualFile) {
        return ts.createSourceFile(fileName, snippet, languageVersion, true, ts.ScriptKind.TS);
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
  };
  const program = ts.createProgram([virtualFile], options, host);
  const sf = program.getSourceFile(virtualFile);
  return sf ? program.getSemanticDiagnostics(sf) : [];
}

describe('Stage 3 permanent architecture regression locks', () => {
  it('Lock 1: proves ZERO circular imports (incl. type-only & dynamic import()) across all 5 workspace packages', () => {
    const workspaceSources = readWorkspaceSourceMap(LOCK1_WORKSPACE_SOURCE_ROOTS);
    for (const rootRel of LOCK1_WORKSPACE_SOURCE_ROOTS) {
      const count = [...workspaceSources.keys()].filter((rel) => rel.startsWith(`${rootRel}/`)).length;
      expect(count, `expected source files under ${rootRel}`).toBeGreaterThan(0);
    }

    expect(
      findWorkspaceImportCycles(workspaceSources, {
        includeTypeOnly: true,
        includeDynamicImports: true,
      }),
    ).toEqual([]);

    const typeOnlyCycleMap = new Map<string, string>([
      ['packages/protocol/src/a.ts', "import { b } from './b';\nexport const a = b;"],
      ['packages/protocol/src/b.ts', "import type { a } from './a';\nexport const b = 1; export type B = typeof a;"],
    ]);
    expect(
      findWorkspaceImportCycles(typeOnlyCycleMap, {
        includeTypeOnly: true,
        includeDynamicImports: true,
      }).some((c) => c.includes('packages/protocol/src/a.ts') && c.includes('packages/protocol/src/b.ts')),
    ).toBe(true);

    const dynamicCycleMap = new Map<string, string>([
      ['packages/asset-pipeline/src/x.mjs', "export async function loadY() { return import('./y.mjs'); }"],
      ['packages/asset-pipeline/src/y.mjs', "import { loadY } from './x.mjs';\nexport const y = loadY;"],
    ]);
    expect(
      findWorkspaceImportCycles(dynamicCycleMap, {
        includeTypeOnly: true,
        includeDynamicImports: true,
      }).some((c) => c.includes('packages/asset-pipeline/src/x.mjs') && c.includes('packages/asset-pipeline/src/y.mjs')),
    ).toBe(true);

    const crossPkgCycleMap = new Map<string, string>([
      ['packages/protocol/src/index.ts', "export const p = 1;\nexport async function bad() { return import('@fs01/renderer'); }"],
      ['packages/renderer/src/index.ts', "import { p } from '@fs01/protocol';\nexport const r = p;"],
    ]);
    expect(
      findWorkspaceImportCycles(crossPkgCycleMap, {
        includeTypeOnly: true,
        includeDynamicImports: true,
      }).some((c) => c.includes('packages/protocol/src/index.ts') && c.includes('packages/renderer/src/index.ts')),
    ).toBe(true);
  });

  it('Lock 2: proves desktop smoke backdoor (fs01_finish_smoke / smoke-driver) is gated behind desktop-smoke and VITE_FS01_DESKTOP_SMOKE', () => {
    const desktopCargo = readRepoText('apps/desktop/src-tauri/Cargo.toml');
    expect(desktopCargo).toMatch(/^\s*desktop-smoke\s*=\s*\[\s*\]/m);
    const defaultFeatureLine = desktopCargo.match(/^\s*default\s*=\s*\[[^\]]*\]/m)?.[0] ?? '';
    expect(defaultFeatureLine).not.toContain('desktop-smoke');

    const desktopBuildRs = readRepoText('apps/desktop/src-tauri/build.rs');
    expect(desktopBuildRs).toContain('AppManifest');
    expect(desktopBuildRs).toContain('.commands(');
    expect(desktopBuildRs).toMatch(/cfg!\s*\(\s*feature\s*=\s*"desktop-smoke"\s*\)|#\[cfg\(feature\s*=\s*"desktop-smoke"\)\]/);
    expect(desktopBuildRs).toContain('fs01_finish_smoke');

    const desktopLibRs = readRepoText('apps/desktop/src-tauri/src/lib.rs');
    expect(desktopLibRs).toMatch(/#\[cfg\(feature\s*=\s*"desktop-smoke"\)\]\s*(?:#\[[^\]]+\]\s*)*fn\s+fs01_finish_smoke/);
    const nonSmokeHandlerMatch = desktopLibRs.match(
      /#\[cfg\(not\(feature\s*=\s*"desktop-smoke"\)\)\]\s*(?:[^#\n]*\n?){0,3}?[^\n]*tauri::generate_handler!\[([\s\S]*?)\]/,
    );
    expect(nonSmokeHandlerMatch).not.toBeNull();
    expect(nonSmokeHandlerMatch?.[1] ?? '').not.toContain('fs01_finish_smoke');

    const smokeDriverTs = readRepoText('apps/web/src/platform/desktop/smoke-driver.ts');
    expect(smokeDriverTs).toMatch(/import\.meta\.env\.VITE_FS01_DESKTOP_SMOKE\s*(?:===|!==)\s*'1'/);

    const workstationTs = readRepoText('apps/web/src/app/composition/workstation.ts');
    expect(workstationTs).toMatch(/import\.meta\.env\.VITE_FS01_DESKTOP_SMOKE\s*===\s*'1'/);

    const debugBridgesTs = readRepoText('apps/web/src/app/composition/workstation-debug-bridges.ts');
    expect(debugBridgesTs).toMatch(/import\.meta\.env\.VITE_FS01_DESKTOP_SMOKE\s*===\s*'1'/);
  });

  it('Lock 3: proves workstation exports and rig shortcuts strictly enforce WorkstationSourceMode permissions', () => {
    const cases: ReadonlyArray<{
      readonly mode: WorkstationSourceMode;
      readonly surface: WorkspaceSurface;
      readonly expected: {
        readonly canEditSetup: boolean;
        readonly canManageCompare: boolean;
        readonly canExportTrajectory: boolean;
        readonly canExportPoster: boolean;
        readonly canUseRigShortcuts: boolean;
      };
    }> = [
      {
        mode: 'live-single',
        surface: 'rig',
        expected: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        },
      },
      {
        mode: 'live-compare',
        surface: 'rig',
        expected: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        },
      },
      {
        mode: 'live-suspended',
        surface: 'rig',
        expected: {
          canEditSetup: true,
          canManageCompare: false,
          canExportTrajectory: false,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
      {
        mode: 'live-suspended',
        surface: 'sweep',
        expected: {
          canEditSetup: true,
          canManageCompare: false,
          canExportTrajectory: false,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
      {
        mode: 'imported-readonly',
        surface: 'rig',
        expected: {
          canEditSetup: false,
          canManageCompare: false,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        },
      },
      {
        mode: 'imported-readonly',
        surface: 'sweep',
        expected: {
          canEditSetup: false,
          canManageCompare: false,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
      {
        mode: 'live-single',
        surface: 'sweep',
        expected: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
    ];

    for (const c of cases) {
      expect(deriveWorkstationPermissions(c.mode, c.surface)).toEqual(c.expected);
    }
    expect(
      deriveWorkstationSourceMode({ sourceKind: 'imported-file', suspended: true, compareTrackCount: 3 }),
    ).toBe('imported-readonly');
    expect(
      deriveWorkstationSourceMode({ sourceKind: 'live-experiment', suspended: true, compareTrackCount: 3 }),
    ).toBe('live-suspended');

    const compositionSrc = readCompositionSources();
    expect(compositionSrc).toMatch(/exportReplayFile[\s\S]{0,200}canExportTrajectory/);
    expect(compositionSrc).toMatch(/exportPoster[\s\S]{0,200}canExportPoster/);
    expect(compositionSrc).toMatch(/setFocusTrack[\s\S]{0,160}live-suspended/);

    const appTsx = readRepoText('apps/web/src/App.tsx');
    expect(appTsx).toContain('resolveStorePermissions');
    expect(appTsx).toContain('if (!permissions.canUseRigShortcuts) return;');

    const topBarTsx = readRepoText('apps/web/src/ui/components/TopInstrumentBar.tsx');
    expect(topBarTsx).toContain('canExportTrajectory');
    expect(topBarTsx).toContain('canExportPoster');

    const auditUiSuspendedSourceModeConvergence = (uiFiles: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      for (const [relPath, src] of [...uiFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const sf = getParsedSourceFile(relPath, src);
        const visit = (node: ts.Node): void => {
          if (
            ts.isCallExpression(node)
            && ts.isPropertyAccessExpression(node.expression)
            && node.expression.name.text === 'suspended'
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            errors.push(
              `${relPath}:${line + 1}: forbids direct *.suspended() call in UI; derive suspended state strictly from resolveStoreSourceMode(store) === 'live-suspended' or resolveStorePermissions(store)`,
            );
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
      for (const requiredFile of [
        'apps/web/src/ui/components/BottomLeftBench.tsx',
        'apps/web/src/ui/components/RightOscilloscopeColumn.tsx',
        'apps/web/src/ui/components/TimelineTransportBar.tsx',
        'apps/web/src/ui/components/RigStagePane.tsx',
      ]) {
        const src = uiFiles.get(requiredFile);
        if (src !== undefined && !src.includes('resolveStoreSourceMode')) {
          errors.push(`${requiredFile}: must derive suspended state via resolveStoreSourceMode(store)`);
        }
      }
      return errors;
    };

    const uiFiles = readWorkspaceSourceMap(['apps/web/src/ui']);
    expect(uiFiles.size).toBeGreaterThan(5);
    expect(auditUiSuspendedSourceModeConvergence(uiFiles)).toEqual([]);

    const badUiSnippets = [
      "const isSuspended = () => sourceMode() === 'live-suspended' || physics.suspended();",
      'const isSuspended = () => physics.suspended() || osc.suspended() || !permissions().canExportTrajectory;',
      "const isSuspended = () => sourceMode() === 'live-suspended' || physics.suspended() || playback.suspended();",
      'const canManageCompare = () => permissions().canManageCompare && !osc.suspended();',
      'if (physics.suspended()) return;',
    ];
    for (const snippet of badUiSnippets) {
      const sampleMap = new Map<string, string>([['apps/web/src/ui/components/Probe.tsx', snippet]]);
      expect(
        auditUiSuspendedSourceModeConvergence(sampleMap).length,
        `expected Lock 3 AST rule to reject: ${snippet}`,
      ).toBeGreaterThan(0);
    }
    const cleanSnippetMap = new Map<string, string>([
      [
        'apps/web/src/ui/components/Probe.tsx',
        "const isSuspended = () => resolveStoreSourceMode(store) === 'live-suspended';",
      ],
    ]);
    expect(auditUiSuspendedSourceModeConvergence(cleanSnippetMap)).toEqual([]);
  });

  it('Lock 4a: proves SimTimeSec and AlignedViewTimeSec are mutually unassignable at compile time', () => {
    expect(BRAND_MUTUAL_EXCLUSION_PROOF).toEqual([false, false, false, false, true, true]);
    const sim = asSimTimeSec(2.5);
    const aligned = toAlignedViewTimeSec(sim, 0.5, true);
    expect(aligned).toBeCloseTo(2.0, 12);
    expect(toSimTimeSec(aligned, 0.5, true)).toBeCloseTo(2.5, 12);
    expect(toSimTimeSec(asAlignedViewTimeSec(1.25), 0.5, true)).toBeCloseTo(1.75, 12);

    const validDiagnostics = compileVirtualSnippet(`
      import { asSimTimeSec, asAlignedViewTimeSec, toAlignedViewTimeSec, toSimTimeSec } from './playback';
      const s = asSimTimeSec(1.5);
      const a = asAlignedViewTimeSec(0.5);
      export const x = toAlignedViewTimeSec(s, 0.25);
      export const y = toSimTimeSec(a, 0.25);
    `);
    expect(validDiagnostics).toEqual([]);

    const wrongAlignedIntoSimDiagnostics = compileVirtualSnippet(`
      import { asAlignedViewTimeSec, toAlignedViewTimeSec } from './playback';
      const a = asAlignedViewTimeSec(0.5);
      export const bad = toAlignedViewTimeSec(a, 0.25);
    `);
    expect(wrongAlignedIntoSimDiagnostics.some((d) => d.code === 2345)).toBe(true);

    const wrongSimIntoAlignedDiagnostics = compileVirtualSnippet(`
      import { asSimTimeSec, toSimTimeSec } from './playback';
      const s = asSimTimeSec(1.5);
      export const bad = toSimTimeSec(s, 0.25);
    `);
    expect(wrongSimIntoAlignedDiagnostics.some((d) => d.code === 2345)).toBe(true);

    const rawNumberIntoBrandedDiagnostics = compileVirtualSnippet(`
      import { toAlignedViewTimeSec, toSimTimeSec } from './playback';
      export const bad1 = toAlignedViewTimeSec(1.5, 0.25);
      export const bad2 = toSimTimeSec(0.5, 0.25);
    `);
    expect(rawNumberIntoBrandedDiagnostics.filter((d) => d.code === 2345).length).toBe(2);
  });

  it('Lock 4b: enforces cross-end TS <-> Rust hard-boundary constant alignment', () => {
    const parseRustConst = (src: string, name: string): number => {
      const match = src.match(new RegExp(`pub const ${name}:\\s*Scalar\\s*=\\s*([0-9._eE+-]+)\\s*;`));
      expect(match, `missing Rust const ${name}`).not.toBeNull();
      return Number(match![1]!.replace(/_/g, ''));
    };

    const parseTsConst = (src: string, name: string): number => {
      const match = src.match(new RegExp(`export const ${name}\\s*=\\s*([0-9._eE+-]+)\\s*;`));
      expect(match, `missing TS const ${name}`).not.toBeNull();
      return Number(match![1]!.replace(/_/g, ''));
    };

    const rustConfig = readRepoText('crates/fs01-physics/src/config.rs');
    const tsSchema = readRepoText('packages/protocol/src/schema.ts');
    const aeroClampMatch = rustConfig.match(
      /pub const AERO_BALANCE_PCT_CLAMP:\s*\(Scalar,\s*Scalar\)\s*=\s*\(([0-9.]+),\s*([0-9.]+)\)\s*;/,
    );
    expect(aeroClampMatch).not.toBeNull();

    const rustMinGrip = parseRustConst(rustConfig, 'MIN_SURFACE_GRIP');
    const rustDefaultSurfaceGrip = parseRustConst(rustConfig, 'DEFAULT_SURFACE_GRIP');
    const rustAeroMin = Number(aeroClampMatch![1]);
    const rustAeroMax = Number(aeroClampMatch![2]);
    const rustZeroSpeed = parseRustConst(rustConfig, 'EFFECTIVE_ZERO_SPEED_KPH');
    const rustStaticSpeedEps = parseRustConst(rustConfig, 'STATIC_SPEED_KPH_EPS');
    const rustStraightLatGEps = parseRustConst(rustConfig, 'STRAIGHT_LINE_LAT_G_EPS');

    expect(parseTsConst(tsSchema, 'STATIC_SPEED_KPH_EPS')).toBe(rustStaticSpeedEps);
    expect(parseTsConst(tsSchema, 'STRAIGHT_LINE_LAT_G_EPS')).toBe(rustStraightLatGEps);
    expect(STATIC_SPEED_KPH_EPS).toBe(rustStaticSpeedEps);
    expect(STRAIGHT_LINE_LAT_G_EPS).toBe(rustStraightLatGEps);

    expect(DEFAULT_BOUNDARY_CONDITION_V1.surfaceGrip).toBe(rustDefaultSurfaceGrip);
    expect(EXCITATION_ENVELOPE_LIMITS.gripScale[0]).toBe(rustMinGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[0]).toBeGreaterThanOrEqual(rustMinGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[0]).toBeLessThanOrEqual(rustDefaultSurfaceGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[1]).toBeGreaterThanOrEqual(rustDefaultSurfaceGrip);

    expect(SETUP_NUMERIC_RANGES.aeroBalance[0]).toBeGreaterThanOrEqual(rustAeroMin);
    expect(SETUP_NUMERIC_RANGES.aeroBalance[1]).toBeLessThanOrEqual(rustAeroMax);
    expect(SETUP_NUMERIC_RANGES.aeroBalance[0] + EXCITATION_ENVELOPE_LIMITS.copDeltaPct[0]).toBeGreaterThanOrEqual(
      rustAeroMin,
    );
    expect(SETUP_NUMERIC_RANGES.aeroBalance[1] + EXCITATION_ENVELOPE_LIMITS.copDeltaPct[1]).toBeLessThanOrEqual(
      rustAeroMax,
    );

    expect(EFFECTIVE_ZERO_SPEED_KPH).toBe(rustZeroSpeed);

    const parseIntLiteral = (raw: string): number =>
      raw.startsWith('0x') || raw.startsWith('0X')
        ? Number.parseInt(raw.slice(2).replace(/_/g, ''), 16)
        : Number.parseInt(raw.replace(/_/g, ''), 10);

    const auditSweepFrameConstParity = (rustSweepSrc: string, tsNativeSweepSrc: string): string[] => {
      const errors: string[] = [];
      const specs = [
        { name: 'SWEEP_FRAME_CELL_BATCH', rustType: 'u8', runtimeVal: SWEEP_FRAME_CELL_BATCH },
        { name: 'SWEEP_FRAME_FINAL_RESULT', rustType: 'u8', runtimeVal: SWEEP_FRAME_FINAL_RESULT },
        { name: 'SWEEP_FINAL_FRAME_VERSION', rustType: 'u16', runtimeVal: SWEEP_FINAL_FRAME_VERSION },
      ] as const;

      for (const spec of specs) {
        const rustMatch = rustSweepSrc.match(
          new RegExp(`\\bpub\\s+const\\s+${spec.name}\\s*:\\s*${spec.rustType}\\s*=\\s*(0x[0-9a-fA-F_]+|[0-9_]+)\\s*;`),
        );
        if (!rustMatch) {
          errors.push(`crates/fs01-physics/src/sweep.rs: missing pub const ${spec.name}: ${spec.rustType}`);
          continue;
        }
        const tsMatch = tsNativeSweepSrc.match(
          new RegExp(`\\bexport\\s+const\\s+${spec.name}\\s*=\\s*(0x[0-9a-fA-F_]+|[0-9_]+)\\s*;`),
        );
        if (!tsMatch) {
          errors.push(`apps/web/src/platform/desktop/native-sweep.ts: missing export const ${spec.name}`);
          continue;
        }
        const rustVal = parseIntLiteral(rustMatch[1]!);
        const tsVal = parseIntLiteral(tsMatch[1]!);
        if (rustVal !== tsVal || tsVal !== spec.runtimeVal) {
          errors.push(
            `Sweep frame constant ${spec.name} drifted: Rust=${rustVal}, TS=${tsVal}, runtime=${spec.runtimeVal}`,
          );
        }
      }
      return errors;
    };

    const walkRustFiles = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'target') continue;
          walkRustFiles(full, out);
        } else if (entry.name.endsWith('.rs')) {
          out.push(full);
        }
      }
      return out.sort();
    };

    const auditRustProtocolSingleSource = (rustFiles: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      const sweepSingleSourcePatterns = [
        { label: 'const SWEEP_FRAME_CELL_BATCH', re: /\bconst\s+SWEEP_FRAME_CELL_BATCH\b/ },
        { label: 'const SWEEP_FRAME_FINAL_RESULT', re: /\bconst\s+SWEEP_FRAME_FINAL_RESULT\b/ },
        { label: 'const SWEEP_FINAL_FRAME_VERSION', re: /\bconst\s+SWEEP_FINAL_FRAME_VERSION\b/ },
        { label: 'fn encode_cell_batch_frame', re: /\bfn\s+encode_cell_batch_frame\b/ },
        { label: 'fn encode_final_result_frame', re: /\bfn\s+encode_final_result_frame\b/ },
        { label: 'struct BatchingBinarySink', re: /\bstruct\s+BatchingBinarySink\b/ },
        { label: 'fn build_empty_sweep_result', re: /\bfn\s+build_empty_sweep_result\b/ },
      ] as const;

      for (const [relPath, src] of rustFiles.entries()) {
        const prodSrc = src.split(/#\[cfg\(test\)\]\s*mod\s+tests\b/)[0] ?? src;
        if (relPath !== 'crates/fs01-physics/src/sweep.rs') {
          for (const pat of sweepSingleSourcePatterns) {
            if (pat.re.test(prodSrc)) {
              errors.push(
                `${relPath}: redefines ${pat.label}; import the single source of truth from fs01_physics::sweep`,
              );
            }
          }
        }
        if (/\bfrom_serde_value\b/.test(prodSrc)) {
          errors.push(
            `${relPath}: uses json_lite::from_serde_value; parse raw JSON strings directly via json_lite::parse`,
          );
        }
        if (relPath === 'apps/desktop/src-tauri/src/sweep_host.rs' && /\brequest\s*:\s*serde_json::Value\b/.test(prodSrc)) {
          errors.push(
            `${relPath}: fs01_sweep_start must accept request_json: String instead of serde_json::Value`,
          );
        }
        if (
          relPath !== 'crates/fs01-physics/src/episode/replay_v6.rs'
          && /"appVersion"\s*\|\s*"createdAt"|check_allowed_keys\s*\([\s\S]{0,200}"appVersion"/.test(prodSrc)
        ) {
          errors.push(
            `${relPath}: duplicates replay export request parser; delegate to fs01_physics::episode`,
          );
        }
        if (relPath.startsWith('apps/desktop/src-tauri/src/')) {
          if (
            relPath !== 'apps/desktop/src-tauri/src/file_io.rs'
            && /\bfn\s+(?:decode_percent_utf8|percent_decode)\b/.test(prodSrc)
          ) {
            errors.push(
              `${relPath}: duplicates percent-decoder; use crate::file_io::decode_percent_utf8`,
            );
          }
          if (relPath === 'apps/desktop/src-tauri/src/file_io.rs' && /\bfn\s+percent_decode\b/.test(prodSrc)) {
            errors.push(
              `${relPath}: lossy percent_decode is forbidden; use strict UTF-8 decode_percent_utf8`,
            );
          }
        }
      }
      return errors;
    };

    const auditR4WorkerProbeSingleSource = (toolFiles: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      for (const [relPath, src] of toolFiles.entries()) {
        if (
          relPath !== 'tools/lib/cdp.mjs'
          && (/\bBUSINESS_WORKER_PROBE_SCRIPT\s*=\s*`/.test(src) || /\bclass\s+ObservedWorker\s+extends\b/.test(src))
        ) {
          errors.push(
            `${relPath}: duplicates BUSINESS_WORKER_PROBE_SCRIPT; import buildBusinessWorkerProbeScript from ./lib/cdp.mjs`,
          );
        }
      }
      const cdpSrc = toolFiles.get('tools/lib/cdp.mjs') ?? '';
      if (
        !/\bfunction\s+buildBusinessWorkerProbeScript\b/.test(cdpSrc)
        || !cdpSrc.includes('__fs01Ktx2WorkerPoolCreate__')
        || !cdpSrc.includes('maxKtx2BlobWorkers')
      ) {
        errors.push(
          'tools/lib/cdp.mjs: buildBusinessWorkerProbeScript must enforce KTX2Loader call-stack attribution and maxKtx2BlobWorkers cap',
        );
      }
      return errors;
    };

    const rustMap = new Map<string, string>();
    for (const rootRel of ['crates', 'apps/desktop/src-tauri/src']) {
      for (const absPath of walkRustFiles(join(REPO_ROOT, rootRel))) {
        const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
        rustMap.set(rel, readFileSync(absPath, 'utf8'));
      }
    }
    expect(rustMap.has('crates/fs01-physics/src/episode/replay_v6.rs')).toBe(true);
    const rustSweepSrc = rustMap.get('crates/fs01-physics/src/sweep.rs') ?? '';
    const tsNativeSweepSrc = readRepoText('apps/web/src/platform/desktop/native-sweep.ts');
    expect(auditSweepFrameConstParity(rustSweepSrc, tsNativeSweepSrc)).toEqual([]);
    expect(auditRustProtocolSingleSource(rustMap)).toEqual([]);

    const rustMetricBlock = rustSweepSrc.match(/pub enum SweepMetric\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const rustMetricNames = [...rustMetricBlock.matchAll(/serde\(rename\s*=\s*"([^"]+)"\)/g)].map((m) => m[1]!);
    expect(rustMetricNames).toEqual([...SWEEP_METRIC_IDS]);
    expect(rustMetricNames).toContain('trimLatGAbs');
    expect(rustMetricNames).toContain('peakSteerCorrectionDeg');
    expect(rustMetricNames).toContain('peakLateralDriftM');
    expect(rustMetricNames).not.toContain('maxLatG');

    const rustOutcomeBlock = rustSweepSrc.match(/pub enum SweepCellOutcome\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const rustOutcomePairs = [
      ...rustOutcomeBlock.matchAll(/serde\(rename\s*=\s*"([^"]+)"\)\)\]\s*[A-Za-z0-9_]+\s*=\s*([0-9]+)/g),
    ].map((m) => [m[1]!, Number(m[2]!)] as const);
    expect(rustOutcomePairs).toEqual(
      SWEEP_CELL_OUTCOMES.map((outcome) => [outcome, sweepCellOutcomeToCode(outcome)] as const),
    );

    const toolMjsFiles = new Map<string, string>();
    const walkMjs = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkMjs(full);
        else if (entry.name.endsWith('.mjs')) {
          toolMjsFiles.set(relative(REPO_ROOT, full).split(sep).join('/'), readFileSync(full, 'utf8'));
        }
      }
    };
    walkMjs(join(REPO_ROOT, 'tools'));
    expect(auditR4WorkerProbeSingleSource(toolMjsFiles)).toEqual([]);

    const driftedTsSweep = tsNativeSweepSrc.replace(
      'export const SWEEP_FINAL_FRAME_VERSION = 3;',
      'export const SWEEP_FINAL_FRAME_VERSION = 4;',
    );
    expect(
      auditSweepFrameConstParity(rustSweepSrc, driftedTsSweep).some((e) =>
        e.includes('SWEEP_FINAL_FRAME_VERSION'),
      ),
    ).toBe(true);

    let historicalSweepHost = '';
    try {
      historicalSweepHost = execFileSync('git', ['show', 'b6c739d:apps/desktop/src-tauri/src/sweep_host.rs'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      historicalSweepHost = 'pub const SWEEP_FRAME_CELL_BATCH: u8 = 0x01;\npub fn encode_cell_batch_frame() {}';
    }
    const regressedRustMap = new Map(rustMap);
    regressedRustMap.set('apps/desktop/src-tauri/src/sweep_host.rs', historicalSweepHost);
    const dupSweepErrors = auditRustProtocolSingleSource(regressedRustMap);
    expect(dupSweepErrors.some((e) => e.includes('SWEEP_FRAME_CELL_BATCH'))).toBe(true);
    expect(dupSweepErrors.some((e) => e.includes('encode_cell_batch_frame'))).toBe(true);

    const rustStaticSolver = rustMap.get('crates/fs01-physics/src/static_solver.rs') ?? '';
    expect(parseRustConst(rustStaticSolver, 'BUMP_STOP_KNEE_M')).toBe(0.012);
    expect(parseRustConst(rustStaticSolver, 'BUMP_STOP_STIFFNESS_N_PER_M')).toBe(420000);
    for (const relPath of ['crates/fs01-physics/src/feasibility.rs', 'crates/fs01-physics/src/dynamics.rs']) {
      const prodSrc = (rustMap.get(relPath) ?? '').split(/#\[cfg\(test\)\]\s*mod\s+\w+\b/)[0] ?? '';
      expect(prodSrc, `${relPath} must import BUMP_STOP_STIFFNESS_N_PER_M from static_solver`).not.toMatch(/\b420000(?:\.0)?\b/);
    }

    const rustFeasibilityProd =
      (rustMap.get('crates/fs01-physics/src/feasibility.rs') ?? '').split(/#\[cfg\(test\)\]\s*mod\s+tests\b/)[0] ?? '';
    expect(rustFeasibilityProd).not.toMatch(/surface_grip:\s*1\.0\b/);

    const rustDynamicsProd =
      (rustMap.get('crates/fs01-physics/src/dynamics.rs') ?? '').split(/#\[cfg\(test\)\]\s*mod\s+dynamics_tests\b/)[0] ?? '';
    expect(rustDynamicsProd).toMatch(/\bpub\(crate\)\s+struct\s+MarkovSuspensionCache\b/);
    expect(rustDynamicsProd).toMatch(/\bpub\(crate\)\s+fn\s+evaluate_markov_suspension_into\b/);
    expect(rustDynamicsProd).toMatch(/\bpub\(crate\)\s+fn\s+evaluate_markov_from_suspension_into\b/);
    expect(rustDynamicsProd).toMatch(
      /pub\(crate\)\s+fn\s+evaluate_markov_from_suspension_into[\s\S]{0,600}debug_assert!/,
    );
    expect(rustDynamicsProd).not.toMatch(/\bpub\s+struct\s+MarkovSuspensionCache\b/);
    expect(rustDynamicsProd).not.toMatch(/\bpub\s+fn\s+evaluate_markov_suspension_into\b/);
    expect(rustDynamicsProd).not.toMatch(/\bpub\s+fn\s+evaluate_markov_from_suspension_into\b/);

    const episodeClientSrc = readRepoText('apps/web/src/runtime/episode-client.ts');
    expect(episodeClientSrc).not.toContain('evaluatePlantFeasibilityWasm');
    expect(episodeClientSrc).not.toContain('STATIC_PLANT_BOUNDARY');
    expect(episodeClientSrc).not.toMatch(/surfaceGrip:\s*1(?:\.0)?\b/);

    const validationSrc = readRepoText('packages/protocol/src/validation.ts');
    const replayCodecSrc = readRepoText('packages/protocol/src/replay-codec.ts');
    expect(validationSrc).not.toContain('!Object.isFrozen(');
    expect(replayCodecSrc).not.toContain('!Object.isFrozen(');
  });

  it('Lock 5: preserves GA-P2-07 single-source clusters, RA-02 skipLibCheck=false, dead-code removal, and zero always_on rules', () => {
    expect(SWEEP_METRIC_CATALOG).toBe(PROTOCOL_SWEEP_METRIC_CATALOG);
    expect(CARPET_METRIC_CATALOG).toBe(PROTOCOL_SWEEP_METRIC_CATALOG);
    expect(fpsCapToIntervalMs).toBe(computeFpsCapIntervalMs);

    const webSrcFiles = walkTsFiles(join(REPO_ROOT, 'apps/web/src'));
    const localForbiddenKeyDefs = webSrcFiles.filter((file) =>
      /\bfunction\s+hasForbiddenKeys\s*\(/.test(readFileSync(file, 'utf8')),
    );
    expect(localForbiddenKeyDefs).toEqual([]);

    const localStorageResolvers = webSrcFiles
      .filter((file) => /\bfunction\s+(?:resolveBrowserStorage|resolveDefaultStorage)\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(REPO_ROOT, file).split(sep).join('/'));
    expect(localStorageResolvers).toEqual(['apps/web/src/domain/persistence/storage.ts']);

    const tsconfig = JSON.parse(readRepoText('tsconfig.json')) as {
      compilerOptions?: { skipLibCheck?: boolean };
    };
    expect(tsconfig.compilerOptions?.skipLibCheck).toBe(false);

    expect(existsSync(join(REPO_ROOT, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(REPO_ROOT, 'GEMINI.md'))).toBe(false);
    expect(existsSync(join(REPO_ROOT, 'apps/web/src/ui/hooks/breakpoints.ts'))).toBe(false);
  });

  it('Lock 6: enforces explicit production responsibility allowlist for Tauri IPC commands across build.rs, lib.rs, and main.tsx reachable graph plus HostTaskRegistry cancellation wiring', () => {
    const extractProductionBuildCommands = (buildRs: string): string[] => {
      const prodBlock = buildRs.match(
        /#\[cfg\(not\(feature\s*=\s*"desktop-smoke"\)\)\]\s*const\s+APP_COMMANDS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
      );
      if (!prodBlock) return [];
      return [...prodBlock[1]!.matchAll(/"(fs01_[a-z0-9_]+)"/g)].map((m) => m[1]!);
    };

    const extractSmokeBuildCommands = (buildRs: string): string[] => {
      const smokeBlock = buildRs.match(
        /#\[cfg\(feature\s*=\s*"desktop-smoke"\)\]\s*const\s+APP_COMMANDS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
      );
      if (!smokeBlock) return [];
      return [...smokeBlock[1]!.matchAll(/"(fs01_[a-z0-9_]+)"/g)].map((m) => m[1]!);
    };

    const extractProductionLibHandlers = (libRs: string): string[] => {
      const handlerBlock = libRs.match(
        /#\[cfg\(not\(feature\s*=\s*"desktop-smoke"\)\)\]\s*(?:[^#\n]*\n?){0,3}?[^\n]*tauri::generate_handler!\[([\s\S]*?)\]/,
      );
      if (!handlerBlock) return [];
      return [...handlerBlock[1]!.matchAll(/\b(fs01_[a-z0-9_]+)\b/g)].map((m) => m[1]!);
    };

    const extractSmokeLibHandlers = (libRs: string): string[] => {
      const handlerBlock = libRs.match(
        /#\[cfg\(feature\s*=\s*"desktop-smoke"\)\]\s*(?:[^#\n]*\n?){0,3}?[^\n]*tauri::generate_handler!\[([\s\S]*?)\]/,
      );
      if (!handlerBlock) return [];
      return [...handlerBlock[1]!.matchAll(/\b(fs01_[a-z0-9_]+)\b/g)].map((m) => m[1]!);
    };

    const resolveRelativeFrontendModule = (
      fromRelFile: string,
      specifier: string,
      frontendFiles: ReadonlyMap<string, string>,
    ): string | null => {
      if (!specifier.startsWith('.')) return null;
      const cleanSpec = specifier.split(/[?#]/)[0]!.replace(/\.(?:[cm]?jsx?)$/, '');
      const joined = posix.normalize(posix.join(posix.dirname(fromRelFile), cleanSpec));
      const candidates = [
        joined,
        `${joined}.ts`,
        `${joined}.tsx`,
        `${joined}/index.ts`,
        `${joined}/index.tsx`,
      ];
      for (const candidate of candidates) {
        if (frontendFiles.has(candidate)) return candidate;
      }
      return null;
    };

    const isValueImportClause = (clause: ts.ImportClause | undefined): boolean => {
      if (!clause) return true;
      if (clause.isTypeOnly) return false;
      if (clause.name) return true;
      const bindings = clause.namedBindings;
      if (!bindings) return false;
      if (ts.isNamespaceImport(bindings)) return true;
      return bindings.elements.length === 0 || bindings.elements.some((el) => !el.isTypeOnly);
    };

    const isValueExportDeclaration = (decl: ts.ExportDeclaration): boolean => {
      if (decl.isTypeOnly) return false;
      if (!decl.exportClause) return true;
      if (ts.isNamespaceExport(decl.exportClause)) return true;
      return decl.exportClause.elements.length === 0 || decl.exportClause.elements.some((el) => !el.isTypeOnly);
    };

    const collectReachableFrontendModules = (
      frontendFiles: ReadonlyMap<string, string>,
      entryRelPath = 'apps/web/src/main.tsx',
    ): Set<string> => {
      const reachable = new Set<string>();
      if (!frontendFiles.has(entryRelPath)) return reachable;
      const queue: string[] = [entryRelPath];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (reachable.has(current) || current.endsWith('/smoke-driver.ts')) continue;
        const sourceText = frontendFiles.get(current);
        if (sourceText === undefined) continue;
        reachable.add(current);
        const sf = ts.createSourceFile(
          current,
          sourceText,
          ts.ScriptTarget.ESNext,
          true,
          current.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        );
        const enqueueSpecifier = (specNode: ts.Expression | undefined): void => {
          if (!specNode || !ts.isStringLiteralLike(specNode)) return;
          const resolved = resolveRelativeFrontendModule(current, specNode.text, frontendFiles);
          if (resolved && !reachable.has(resolved) && !resolved.endsWith('/smoke-driver.ts')) {
            queue.push(resolved);
          }
        };
        const visitImports = (node: ts.Node): void => {
          if (ts.isImportDeclaration(node)) {
            if (isValueImportClause(node.importClause)) {
              enqueueSpecifier(node.moduleSpecifier);
            }
          } else if (ts.isExportDeclaration(node)) {
            if (node.moduleSpecifier && isValueExportDeclaration(node)) {
              enqueueSpecifier(node.moduleSpecifier);
            }
          } else if (
            ts.isImportEqualsDeclaration(node)
            && !node.isTypeOnly
            && ts.isExternalModuleReference(node.moduleReference)
          ) {
            enqueueSpecifier(node.moduleReference.expression);
          } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            enqueueSpecifier(node.arguments[0]);
          }
          ts.forEachChild(node, visitImports);
        };
        visitImports(sf);
      }
      return reachable;
    };

    const auditTauriIpcCommandCoverage = (
      buildRs: string,
      libRs: string,
      frontendFiles: ReadonlyMap<string, string>,
      entryRelPath = 'apps/web/src/main.tsx',
      productionAllowlist: Readonly<Record<string, readonly string[]>> = LOCK6_TAURI_PRODUCTION_COMMAND_ALLOWLIST,
    ): string[] => {
      const errors: string[] = [];
      const expectedList = Object.values(productionAllowlist).flat();
      const uniqueExpected = [...new Set(expectedList)];
      if (uniqueExpected.length !== expectedList.length) {
        errors.push('Lock 6 production Tauri command allowlist contains duplicate command entries');
      }
      const smokeOnlySet = new Set<string>(LOCK6_TAURI_SMOKE_ONLY_COMMANDS);
      const leakedSmokeInAllowlist = uniqueExpected.filter((cmd) => smokeOnlySet.has(cmd));
      if (leakedSmokeInAllowlist.length > 0) {
        errors.push(
          `Lock 6 production Tauri command allowlist forbids desktop-smoke commands [${leakedSmokeInAllowlist.join(', ')}]`,
        );
      }
      const sortedExpected = [...uniqueExpected].sort();
      const expectedSet = new Set(sortedExpected);
      const sortedExpectedWithSmoke = [
        ...new Set([...sortedExpected, ...LOCK6_TAURI_SMOKE_ONLY_COMMANDS]),
      ].sort();

      const buildCmds = extractProductionBuildCommands(buildRs);
      const smokeBuildCmds = extractSmokeBuildCommands(buildRs);
      const libCmds = extractProductionLibHandlers(libRs);
      const smokeLibCmds = extractSmokeLibHandlers(libRs);
      if (buildCmds.length === 0) {
        errors.push('apps/desktop/src-tauri/build.rs: failed to parse production APP_COMMANDS');
        return errors;
      }
      if (new Set(buildCmds).size !== buildCmds.length) {
        errors.push('apps/desktop/src-tauri/build.rs: duplicate entries in production APP_COMMANDS');
      }
      if (new Set(libCmds).size !== libCmds.length) {
        errors.push('apps/desktop/src-tauri/src/lib.rs: duplicate entries in production generate_handler!');
      }
      const sortedBuild = [...buildCmds].sort();
      const sortedLib = [...libCmds].sort();
      if (JSON.stringify(sortedBuild) !== JSON.stringify(sortedExpected)) {
        errors.push(
          `apps/desktop/src-tauri/build.rs production APP_COMMANDS [${sortedBuild.join(', ')}] drifted from explicit production responsibility allowlist [${sortedExpected.join(', ')}]`,
        );
      }
      if (JSON.stringify(sortedLib) !== JSON.stringify(sortedExpected)) {
        errors.push(
          `apps/desktop/src-tauri/src/lib.rs production generate_handler! [${sortedLib.join(', ')}] drifted from explicit production responsibility allowlist [${sortedExpected.join(', ')}]`,
        );
      }
      if (JSON.stringify(sortedBuild) !== JSON.stringify(sortedLib)) {
        errors.push(
          `apps/desktop/src-tauri/build.rs APP_COMMANDS [${sortedBuild.join(', ')}] drifted from src/lib.rs generate_handler! [${sortedLib.join(', ')}]`,
        );
      }
      const sortedSmokeBuild = [...smokeBuildCmds].sort();
      const sortedSmokeLib = [...smokeLibCmds].sort();
      if (JSON.stringify(sortedSmokeBuild) !== JSON.stringify(sortedExpectedWithSmoke)) {
        errors.push(
          `apps/desktop/src-tauri/build.rs desktop-smoke APP_COMMANDS [${sortedSmokeBuild.join(', ')}] drifted from production allowlist + smoke-only commands [${sortedExpectedWithSmoke.join(', ')}]`,
        );
      }
      if (JSON.stringify(sortedSmokeLib) !== JSON.stringify(sortedExpectedWithSmoke)) {
        errors.push(
          `apps/desktop/src-tauri/src/lib.rs desktop-smoke generate_handler! [${sortedSmokeLib.join(', ')}] drifted from production allowlist + smoke-only commands [${sortedExpectedWithSmoke.join(', ')}]`,
        );
      }

      const reachableModules = collectReachableFrontendModules(frontendFiles, entryRelPath);
      if (reachableModules.size === 0) {
        errors.push(`Entry module "${entryRelPath}" is missing or has an empty reachable module graph`);
        return errors;
      }

      const invokedProductionCommands = new Set<string>();
      const cancelWrapperFunctions = new Map<string, Set<string>>();
      const allCallIdentifierNames = new Set<string>();

      for (const relFile of reachableModules) {
        const sourceText = frontendFiles.get(relFile)!;
        const sf = ts.createSourceFile(
          relFile,
          sourceText,
          ts.ScriptTarget.ESNext,
          true,
          relFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        );
        const enclosingFnStack: string[] = [];

        const visit = (node: ts.Node): void => {
          let pushedFn = false;
          if (ts.isFunctionDeclaration(node) && node.name) {
            enclosingFnStack.push(node.name.text);
            pushedFn = true;
          } else if (
            ts.isVariableDeclaration(node)
            && ts.isIdentifier(node.name)
            && node.initializer
            && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
          ) {
            enclosingFnStack.push(node.name.text);
            pushedFn = true;
          } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
            enclosingFnStack.push(node.name.text);
            pushedFn = true;
          }

          if (ts.isCallExpression(node)) {
            let calleeName: string | null = null;
            if (ts.isIdentifier(node.expression)) {
              calleeName = node.expression.text;
              allCallIdentifierNames.add(calleeName);
            } else if (ts.isPropertyAccessExpression(node.expression)) {
              calleeName = node.expression.name.text;
              allCallIdentifierNames.add(calleeName);
            }
            if (calleeName === 'addEventListener' && node.arguments.length >= 2) {
              const listenerArg = node.arguments[1]!;
              if (ts.isIdentifier(listenerArg)) {
                allCallIdentifierNames.add(listenerArg.text);
              }
            }
            if (
              (calleeName === 'tauriInvoke' || calleeName === 'tauriInvokeRaw' || calleeName === 'invoke')
              && node.arguments.length >= 1
            ) {
              const firstArg = node.arguments[0]!;
              if (ts.isStringLiteralLike(firstArg) && firstArg.text.startsWith('fs01_')) {
                const cmdName = firstArg.text;
                const enclosingFn = enclosingFnStack[enclosingFnStack.length - 1] ?? '';
                if (smokeOnlySet.has(cmdName)) {
                  const isGuardedSmokeHelper =
                    relFile === 'apps/web/src/platform/desktop/tauri-ipc.ts'
                    && enclosingFn === 'finishDesktopSmoke';
                  if (!isGuardedSmokeHelper) {
                    errors.push(
                      `${relFile}: desktop-smoke command "${cmdName}" must not be invoked outside tauri-ipc.ts#finishDesktopSmoke`,
                    );
                  }
                } else {
                  invokedProductionCommands.add(cmdName);
                  if (cmdName.includes('cancel') && enclosingFn.length > 0) {
                    let set = cancelWrapperFunctions.get(cmdName);
                    if (!set) {
                      set = new Set<string>();
                      cancelWrapperFunctions.set(cmdName, set);
                    }
                    set.add(enclosingFn);
                  }
                }
              }
            }
          }

          ts.forEachChild(node, visit);
          if (pushedFn) enclosingFnStack.pop();
        };

        visit(sf);
      }

      if (allCallIdentifierNames.has('finishDesktopSmoke')) {
        errors.push(
          `Reachable production graph from ${entryRelPath} must not call finishDesktopSmoke directly (only smoke-driver.ts may invoke it)`,
        );
      }

      const sortedInvoked = [...invokedProductionCommands].sort();
      if (JSON.stringify(sortedInvoked) !== JSON.stringify(sortedExpected)) {
        for (const cmd of sortedExpected) {
          if (!invokedProductionCommands.has(cmd)) {
            errors.push(
              `Dead or unreachable Tauri IPC command "${cmd}": wire a caller transitively reachable from ${entryRelPath}, or remove "${cmd}" from apps/desktop/src-tauri/build.rs and src/lib.rs`,
            );
          }
        }
        for (const cmd of sortedInvoked) {
          if (!expectedSet.has(cmd)) {
            errors.push(
              `Un-allowlisted Tauri IPC command "${cmd}" invoked from reachable frontend graph (${entryRelPath})`,
            );
          }
        }
      }

      for (const cmd of sortedExpected) {
        const wrappers = cancelWrapperFunctions.get(cmd);
        if (wrappers && wrappers.size > 0 && ![...wrappers].some((w) => allCallIdentifierNames.has(w))) {
          errors.push(
            `Unwired cancel wrapper "${[...wrappers].join(', ')}" for "${cmd}": call it from active frontend cancellation/abort paths reachable from ${entryRelPath}`,
          );
        }
      }
      return errors;
    };

    const extractProductionRustFunctions = (
      rustSrc: string,
    ): ReadonlyArray<{ readonly fnName: string; readonly body: string }> => {
      const testSplit = rustSrc.split(/#\[cfg\(test\)\]\s*mod\s+tests\b/)[0] ?? rustSrc;
      const fnDeclRe = /((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
      const matches = [...testSplit.matchAll(fnDeclRe)];
      const fns: Array<{ readonly fnName: string; readonly body: string }> = [];
      for (let i = 0; i < matches.length; i += 1) {
        const cur = matches[i]!;
        const start = cur.index ?? 0;
        const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? testSplit.length) : testSplit.length;
        const attrs = cur[1] ?? '';
        if (/#\[cfg\(test\)\]/.test(attrs)) continue;
        const fnName = cur[2] ?? '';
        const slice = testSplit.slice(start, end);
        const braceIdx = slice.indexOf('{');
        if (braceIdx < 0) continue;
        fns.push({ fnName, body: slice.slice(braceIdx + 1) });
      }
      return fns;
    };

    const auditDesktopHostCancellationWiring = (hostFiles: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      const acquiresGuardRe =
        /\bbegin_(?:compare|epoch|episode|feasibility|revision|sweep|task)(?:_for_session|_guarded|_owned)?\s*\(/;
      const noneCancelTokenRe =
        /\bevaluate_plant_feasibility_(?:parallel|cancellable)(?:_with_hook)?\s*\([^;]*,\s*None\s*,?\s*\)/;
      for (const [relFile, rustSrc] of hostFiles.entries()) {
        if (!rustSrc.includes('HostTaskRegistry')) continue;
        const productionFns = extractProductionRustFunctions(rustSrc);
        const productionBodies = productionFns.map((f) => f.body).join('\n');
        const hasTokenForwarding =
          /solve_episode_bundle_parallel_cancellable(?:_with_hook)?\s*\([^;]*\.token\(\)/.test(productionBodies)
          || /run_preset_comparison_parallel_cancellable(?:_with_hook)?\s*\([^;]*\.token\(\)/.test(productionBodies)
          || /evaluate_plant_feasibility_(?:parallel|cancellable)(?:_with_hook)?\s*\([^;]*\.token\(\)/.test(productionBodies)
          || /run_native_with_sink\s*\([^;]*&cancel_token/.test(productionBodies);
        if (!hasTokenForwarding) {
          errors.push(
            `${relFile}: uses HostTaskRegistry without passing task_guard.token() / cancel_token into a *_cancellable physics solver entrypoint`,
          );
        }
        let guardedFnCount = 0;
        for (const { fnName, body } of productionFns) {
          const isGuarded = !fnName.startsWith('begin_') && acquiresGuardRe.test(body);
          if (isGuarded) {
            guardedFnCount += 1;
          }
          if (/\brun_preset_comparison_parallel\s*\(/.test(body)) {
            errors.push(
              `${relFile} (${fnName}): calls uncancellable run_preset_comparison_parallel(...); use run_preset_comparison_parallel_cancellable_with_hook(..., task_guard.token(), ...)`,
            );
          }
          if (/\bsolve_episode_bundle(?:_parallel)?\s*\(/.test(body)) {
            errors.push(
              `${relFile} (${fnName}): calls uncancellable solve_episode_bundle(...); use solve_episode_bundle_parallel_cancellable(..., task_guard.token())`,
            );
          }
          if (/\bevaluate_feasibility_and_slices\s*\(/.test(body) || /\bevaluate_plant_feasibility\s*\(/.test(body)) {
            errors.push(
              `${relFile} (${fnName}): calls uncancellable feasibility entrypoint; pass task_guard.token() into evaluate_plant_feasibility_parallel / evaluate_plant_feasibility_cancellable`,
            );
          }
          if (noneCancelTokenRe.test(body)) {
            errors.push(
              `${relFile} (${fnName}): passes None cancellation token into cancellable feasibility solver; pass Some(task_guard.token())`,
            );
          }
          if (/\brun_sequential\s*\(/.test(body)) {
            errors.push(
              `${relFile} (${fnName}): calls uncancellable run_sequential(...) inside host task; use run_native_with_sink(..., &cancel_token, ...)`,
            );
          }
          if (isGuarded && /\bCancellationToken::new\s*\(/.test(body)) {
            errors.push(
              `${relFile} (${fnName}): constructs detached CancellationToken::new() inside a guarded host task; forward task_guard.cancel_token()`,
            );
          }
        }
        if (guardedFnCount < 1) {
          errors.push(
            `${relFile}: uses HostTaskRegistry but matched 0 guarded production functions (check acquiresGuard pattern and host guard wiring)`,
          );
        }
      }
      return errors;
    };

    const buildRs = readRepoText('apps/desktop/src-tauri/build.rs');
    const libRs = readRepoText('apps/desktop/src-tauri/src/lib.rs');
    const frontendMap = new Map<string, string>();
    for (const absPath of walkTsFiles(join(REPO_ROOT, 'apps/web/src'))) {
      const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
      frontendMap.set(rel, readFileSync(absPath, 'utf8'));
    }
    expect(auditTauriIpcCommandCoverage(buildRs, libRs, frontendMap)).toEqual([]);

    const hostMap = new Map<string, string>();
    for (const entry of readdirSync(join(REPO_ROOT, 'apps/desktop/src-tauri/src'), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.rs') && entry.name !== 'host_task_registry.rs') {
        const rel = `apps/desktop/src-tauri/src/${entry.name}`;
        hostMap.set(rel, readRepoText(rel));
      }
    }
    expect(auditDesktopHostCancellationWiring(hostMap)).toEqual([]);

    const deadUnmountedBuildRs = buildRs.replaceAll(
      '"fs01_host_info",',
      '"fs01_host_info",\n    "fs01_dead_unmounted_cmd",',
    );
    const deadUnmountedLibRs = libRs.replaceAll(
      'fs01_host_info,',
      'fs01_host_info,\n        fs01_dead_unmounted_cmd,',
    );
    const deadUnmountedFrontendMap = new Map(frontendMap);
    deadUnmountedFrontendMap.set(
      'apps/web/src/runtime/unmounted-dead-ipc.ts',
      `import { tauriInvoke } from '../platform/desktop/tauri-ipc';
       export async function callDeadUnmountedCmd() {
         return tauriInvoke('fs01_dead_unmounted_cmd', {});
       }`,
    );
    const unallowlistedIpcErrors = auditTauriIpcCommandCoverage(
      deadUnmountedBuildRs,
      deadUnmountedLibRs,
      deadUnmountedFrontendMap,
    );
    expect(
      unallowlistedIpcErrors.some(
        (e) => e.includes('fs01_dead_unmounted_cmd') && e.includes('explicit production responsibility allowlist'),
      ),
    ).toBe(true);

    const allowlistedDeadIpcErrors = auditTauriIpcCommandCoverage(
      deadUnmountedBuildRs,
      deadUnmountedLibRs,
      deadUnmountedFrontendMap,
      'apps/web/src/main.tsx',
      {
        ...LOCK6_TAURI_PRODUCTION_COMMAND_ALLOWLIST,
        syntheticDead: ['fs01_dead_unmounted_cmd'],
      },
    );
    expect(
      allowlistedDeadIpcErrors.some(
        (e) => e.includes('Dead or unreachable Tauri IPC command "fs01_dead_unmounted_cmd"'),
      ),
    ).toBe(true);

    const leakedSmokeProdBuildRs = buildRs.replace(
      '"fs01_host_info",',
      '"fs01_host_info",\n    "fs01_finish_smoke",',
    );
    const leakedSmokeProdLibRs = libRs.replace(
      /(#\[cfg\(not\(feature\s*=\s*"desktop-smoke"\)\)\][\s\S]*?tauri::generate_handler!\[[\s\S]*?)(fs01_host_info,)/,
      '$1$2\n        fs01_finish_smoke,',
    );
    expect(
      auditTauriIpcCommandCoverage(leakedSmokeProdBuildRs, leakedSmokeProdLibRs, frontendMap).some((e) =>
        e.includes('fs01_finish_smoke'),
      ),
    ).toBe(true);

    const realFeasibilityHostRs = hostMap.get('apps/desktop/src-tauri/src/feasibility_host.rs')!;
    const realEpisodeHostRs = hostMap.get('apps/desktop/src-tauri/src/episode_host.rs')!;
    const realSweepHostRs = hostMap.get('apps/desktop/src-tauri/src/sweep_host.rs')!;

    const feasibilityNoneTokenRs = realFeasibilityHostRs.replace(
      'evaluate_plant_feasibility_parallel(request, Some(task_guard.token()))',
      'evaluate_plant_feasibility_parallel(request, None)',
    );
    expect(feasibilityNoneTokenRs).not.toBe(realFeasibilityHostRs);
    const feasibilityNoneTokenMap = new Map(hostMap);
    feasibilityNoneTokenMap.set('apps/desktop/src-tauri/src/feasibility_host.rs', feasibilityNoneTokenRs);
    expect(
      auditDesktopHostCancellationWiring(feasibilityNoneTokenMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/feasibility_host.rs')
          && e.includes('passes None cancellation token'),
      ),
    ).toBe(true);

    const feasibilityUncancellableRs = realFeasibilityHostRs.replace(
      'evaluate_plant_feasibility_parallel(request, Some(task_guard.token()))',
      'Some(evaluate_feasibility_and_slices(request))',
    );
    expect(feasibilityUncancellableRs).not.toBe(realFeasibilityHostRs);
    const feasibilityUncancellableMap = new Map(hostMap);
    feasibilityUncancellableMap.set('apps/desktop/src-tauri/src/feasibility_host.rs', feasibilityUncancellableRs);
    expect(
      auditDesktopHostCancellationWiring(feasibilityUncancellableMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/feasibility_host.rs')
          && e.includes('evaluate_plant_feasibility_parallel'),
      ),
    ).toBe(true);

    const feasibilityNoGuardMatchRs = realFeasibilityHostRs.replace(
      /\bbegin_(?:revision|task)(?:_for_session|_owned)?\s*\(/g,
      'begin_unrecognized_guard(',
    );
    expect(feasibilityNoGuardMatchRs).not.toBe(realFeasibilityHostRs);
    const feasibilityNoGuardMatchMap = new Map(hostMap);
    feasibilityNoGuardMatchMap.set('apps/desktop/src-tauri/src/feasibility_host.rs', feasibilityNoGuardMatchRs);
    expect(
      auditDesktopHostCancellationWiring(feasibilityNoGuardMatchMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/feasibility_host.rs')
          && e.includes('matched 0 guarded production functions'),
      ),
    ).toBe(true);

    const episodeUncancellableRs = realEpisodeHostRs.replace(
      'solve_episode_bundle_parallel_cancellable(&req, task_guard.token())',
      'Some(solve_episode_bundle_parallel(&req))',
    );
    expect(episodeUncancellableRs).not.toBe(realEpisodeHostRs);
    const episodeUncancellableMap = new Map(hostMap);
    episodeUncancellableMap.set('apps/desktop/src-tauri/src/episode_host.rs', episodeUncancellableRs);
    expect(
      auditDesktopHostCancellationWiring(episodeUncancellableMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/episode_host.rs')
          && e.includes('solve_episode_bundle_parallel_cancellable'),
      ),
    ).toBe(true);

    const episodeUnguardedRawBytesRs = realEpisodeHostRs.replace(
      '#[cfg(test)]\npub fn solve_episode_bundle_raw_bytes(',
      'pub fn solve_episode_bundle_raw_bytes(',
    );
    expect(episodeUnguardedRawBytesRs).not.toBe(realEpisodeHostRs);
    const episodeUnguardedMap = new Map(hostMap);
    episodeUnguardedMap.set('apps/desktop/src-tauri/src/episode_host.rs', episodeUnguardedRawBytesRs);
    expect(
      auditDesktopHostCancellationWiring(episodeUnguardedMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/episode_host.rs')
          && e.includes('solve_episode_bundle_raw_bytes'),
      ),
    ).toBe(true);

    const sweepDetachedTokenRs = realSweepHostRs.replace(
      'let cancel_token = task_guard.cancel_token().clone();',
      'let cancel_token = CancellationToken::new();',
    );
    expect(sweepDetachedTokenRs).not.toBe(realSweepHostRs);
    const sweepDetachedTokenMap = new Map(hostMap);
    sweepDetachedTokenMap.set('apps/desktop/src-tauri/src/sweep_host.rs', sweepDetachedTokenRs);
    expect(
      auditDesktopHostCancellationWiring(sweepDetachedTokenMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/sweep_host.rs')
          && e.includes('CancellationToken::new()'),
      ),
    ).toBe(true);

    const sweepSequentialRs = realSweepHostRs.replace(
      'run_native_with_sink(&request, &cancel_token, &sink)',
      'run_sequential(&request)',
    );
    expect(sweepSequentialRs).not.toBe(realSweepHostRs);
    const sweepSequentialMap = new Map(hostMap);
    sweepSequentialMap.set('apps/desktop/src-tauri/src/sweep_host.rs', sweepSequentialRs);
    expect(
      auditDesktopHostCancellationWiring(sweepSequentialMap).some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/sweep_host.rs')
          && e.includes('run_sequential('),
      ),
    ).toBe(true);

    const readGitHistoricalOrFallback = (revPath: string, fallback: string): string => {
      try {
        return execFileSync('git', ['show', revPath], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return fallback;
      }
    };

    const historicalPresetCompareHostRs = readGitHistoricalOrFallback(
      '3ece231:apps/desktop/src-tauri/src/preset_compare_host.rs',
      `pub struct PresetCompareHostState { registry: HostTaskRegistry<String, ()> }
       pub fn run_preset_comparison_raw_bytes_with_state(req: &str, state: &PresetCompareHostState) {
         let Some(task_guard) = state.begin_compare(None) else { return; };
         let _ = run_preset_comparison_parallel(req);
       }`,
    );
    const regressedHostMap = new Map(hostMap);
    regressedHostMap.set('apps/desktop/src-tauri/src/preset_compare_host.rs', historicalPresetCompareHostRs);
    const hostRegressionErrors = auditDesktopHostCancellationWiring(regressedHostMap);
    expect(
      hostRegressionErrors.some(
        (e) =>
          e.includes('apps/desktop/src-tauri/src/preset_compare_host.rs')
          && e.includes('run_preset_comparison_parallel_cancellable'),
      ),
    ).toBe(true);
  });

  it('Lock 7: proves ci:docs incremental zero-comment lexer, duplicate-CI-suite detector, contract header/anchor bounds, and delivered-plan audit fail on real past mistakes', async () => {
    const docsVerifierUrl = new URL('../../../tools/verify-docs-and-versions.mjs', import.meta.url).href;
    const docsVerifier = (await import(docsVerifierUrl)) as {
      scanAddedCommentsInDiff: (diffText: string) => ReadonlyArray<{ file: string; line: number; comment: string }>;
      findDuplicateCiWorkflowSuites: (ciYmlText: string) => ReadonlyArray<string>;
      isDeliveredPlanIndexLine: (line: string) => boolean;
      validateContractDocVersionHeader: (
        contractText: string,
        currentVersion: string,
      ) => { ok: boolean; detail: string };
      auditActiveDocLinks: (
        markdownText: string,
        relDoc?: string,
        repoRoot?: string,
        lineCountCache?: Map<string, number>,
      ) => ReadonlyArray<string>;
      auditDeliveredPlanCheckboxes: (
        markdownText: string,
        relPath?: string,
      ) => ReadonlyArray<{
        file: string;
        line: number;
        parentLine?: number;
        kind: 'untagged-unchecked' | 'checked-parent-unchecked-child' | 'self-checked-review-gate';
        detail: string;
      }>;
      collectIncrementalCommentViolations: (
        repoRoot?: string,
        preferredBase?: string,
        options?: {
          env?: Record<string, string | undefined>;
          gitBin?: string;
          gitEnv?: Record<string, string | undefined>;
          maxBuffer?: number;
        },
      ) => {
        baseRef: string | null;
        skipped: boolean;
        skipReason: string | null;
        error: string | null;
        violations: ReadonlyArray<{ file: string; line: number; comment: string }>;
      };
      formatCommentAuditStatus: (audit: {
        baseRef: string | null;
        skipped: boolean;
        skipReason: string | null;
        error: string | null;
        violations: ReadonlyArray<{ file: string; line: number; comment: string }>;
      }) => { status: 'PASS' | 'FAIL' | 'SKIP'; detail: string };
    };

    const slash = '/';
    const star = '*';
    const lineCommentPrefix = slash + slash;
    const blockOpen = slash + star;
    const blockClose = star + slash;
    const htmlOpen = '<' + '!--';
    const htmlClose = '--' + '>';
    const wlOpen = '(' + '*';
    const wlClose = '*' + ')';

    const cleanDiff = [
      '+++ b/tools/sample.sh',
      '@@ -0,0 +1,2 @@',
      '+#!/usr/bin/env bash',
      '+if [ "${#debs[@]}" -ne 1 ]; then echo "https://example.com/#anchor"; fi',
      '+++ b/crates/fs01-physics/src/sample.rs',
      '@@ -10,0 +11,4 @@',
      '+let ratio = a',
      '+  * inverse;',
      "+let life: &'static str = \"permissions/autogenerated/*.toml\";",
      `+let raw = r#"http:${slash}${slash}127.0.0.1:4173"#;`,
      '+++ b/packages/protocol/src/sample.ts',
      '@@ -1,0 +2,3 @@',
      '+const re = /^file:\\/\\/\\/[A-Za-z0-9._~/-]/;',
      `+const url = \`https:${slash}${slash}example.com/a/*b*/\`;`,
      `+const nested = \`prefix \${({ ok: \`http:${slash}${slash}127.0.0.1\` }).ok} suffix\`;`,
      '+++ b/Cargo.toml',
      '@@ -1,0 +2,2 @@',
      '+description = "color #111214 and url https://example.com/#hash"',
      '+pattern = \'literal # inside single quotes\'',
      '+++ b/apps/desktop/src-tauri/permissions/autogenerated/fs01_run_self_tests.toml',
      '@@ -0,0 +1,2 @@',
      '+# Automatically generated - DO NOT EDIT!',
      '+[[permission]]',
    ].join('\n');
    expect(docsVerifier.scanAddedCommentsInDiff(cleanDiff)).toEqual([]);

    const dirtyDiff = [
      '+++ b/packages/protocol/src/bad.ts',
      '@@ -4,0 +5,4 @@',
      `+const x = 1; ${lineCommentPrefix} forbidden inline note`,
      `+const tplBlock = \`val=\${x ${blockOpen} hidden template block ${blockClose}}\`;`,
      '+const tplMulti = `${',
      `+  x ${lineCommentPrefix} hidden template line`,
      '+}`;',
      '+++ b/crates/fs01-physics/src/bad.rs',
      '@@ -8,0 +9,1 @@',
      `+${blockOpen} rust block note ${blockClose} let y = 2;`,
      '+++ b/apps/web/src/ui/styles/bad.css',
      '@@ -1,0 +2,1 @@',
      `+${blockOpen} css note ${blockClose}`,
      '+++ b/apps/web/index.html',
      '@@ -1,0 +2,1 @@',
      `+${htmlOpen} html note ${htmlClose}`,
      '+++ b/tools/physics-oracle/bad.wl',
      '@@ -1,0 +2,1 @@',
      `+x = 1; ${wlOpen} wl note ${wlClose}`,
      '+++ b/.github/workflows/ci.yml',
      '@@ -3,0 +4,1 @@',
      '+  # yaml note',
      '+++ b/apps/desktop/src-tauri/Cargo.toml',
      '@@ -1,0 +2,2 @@',
      '+# toml header note',
      '+edition = "2021" # toml inline note',
    ].join('\n');
    const hits = docsVerifier.scanAddedCommentsInDiff(dirtyDiff);
    expect(hits.map((h) => `${h.file}:${h.line}`)).toEqual([
      'packages/protocol/src/bad.ts:5',
      'packages/protocol/src/bad.ts:6',
      'packages/protocol/src/bad.ts:8',
      'crates/fs01-physics/src/bad.rs:9',
      'apps/web/src/ui/styles/bad.css:2',
      'apps/web/index.html:2',
      'tools/physics-oracle/bad.wl:2',
      '.github/workflows/ci.yml:4',
      'apps/desktop/src-tauri/Cargo.toml:2',
      'apps/desktop/src-tauri/Cargo.toml:3',
    ]);

    const bundleVerifierUrl = new URL('../../../tools/verify-desktop-bundle.mjs', import.meta.url).href;
    const bundleVerifier = (await import(bundleVerifierUrl)) as {
      installerFilenameMatchesVersion: (fileName: string, expectedVersion: string) => boolean;
    };
    const rootVersion = (JSON.parse(readRepoText('package.json')) as { version: string }).version;
    expect(
      bundleVerifier.installerFilenameMatchesVersion(
        `FS-01 Formula Simulator_${rootVersion}_amd64.deb`,
        rootVersion,
      ),
    ).toBe(true);
    expect(
      bundleVerifier.installerFilenameMatchesVersion(
        `FS-01 Formula Simulator_${rootVersion}_x64-setup.exe`,
        rootVersion,
      ),
    ).toBe(true);
    expect(
      bundleVerifier.installerFilenameMatchesVersion(
        'FS-01 Formula Simulator_0.12.4_amd64.deb',
        rootVersion,
      ),
    ).toBe(false);
    expect(
      bundleVerifier.installerFilenameMatchesVersion(
        `FS-01 Formula Simulator_1.${rootVersion}_x64-setup.exe`,
        rootVersion,
      ),
    ).toBe(false);

    const currentCiYml = readRepoText('.github/workflows/ci.yml');
    expect(docsVerifier.findDuplicateCiWorkflowSuites(currentCiYml)).toEqual([]);

    let historicalCiYml = '';
    try {
      historicalCiYml = execFileSync('git', ['show', '3ece231:.github/workflows/ci.yml'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      historicalCiYml = currentCiYml.replace(
        '      - name: Run workspace typecheck, unit tests & production build\n        run: npm run ci:r3:unit',
        '      - name: Run workspace typecheck, unit tests & production build\n        run: npm run ci:r3:unit\n      - name: Run @fs01/asset-pipeline unit tests on Node 24\n        run: pnpm --dir packages/asset-pipeline test',
      );
    }
    const ciDuplicates = docsVerifier.findDuplicateCiWorkflowSuites(historicalCiYml);
    expect(
      ciDuplicates.some(
        (msg) =>
          msg.includes('pnpm --dir packages/asset-pipeline test')
          && msg.includes('toolchain')
          && msg.includes('r2-node-determinism'),
      ),
    ).toBe(true);

    const gitAuditRoot = mkdtempSync(join(tmpdir(), 'fs01-docs-git-audit-'));
    try {
      const noGitDir = join(gitAuditRoot, 'no-git-archive');
      mkdirSync(noGitDir);
      const noGitAudit = docsVerifier.collectIncrementalCommentViolations(noGitDir, undefined, { env: {} });
      expect(noGitAudit).toEqual({
        baseRef: null,
        skipped: true,
        skipReason: 'no git base',
        error: null,
        violations: [],
      });
      const noGitStatus = docsVerifier.formatCommentAuditStatus(noGitAudit);
      expect(noGitStatus.status).toBe('SKIP');
      expect(noGitStatus.detail).toContain('SKIP no git base');

      const ciNoGitAudit = docsVerifier.collectIncrementalCommentViolations(noGitDir, undefined, {
        env: { GITHUB_ACTIONS: 'true' },
      });
      expect(ciNoGitAudit.skipped).toBe(false);
      expect(ciNoGitAudit.error).toContain('GITHUB_ACTIONS=true');
      expect(docsVerifier.formatCommentAuditStatus(ciNoGitAudit).status).toBe('FAIL');

      const parentGitDir = join(gitAuditRoot, 'parent-repo');
      mkdirSync(parentGitDir);
      execFileSync('git', ['init', '-q'], { cwd: parentGitDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: parentGitDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: parentGitDir });
      writeFileSync(join(parentGitDir, 'base.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', 'base.ts'], { cwd: parentGitDir });
      execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: parentGitDir });
      const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: parentGitDir, encoding: 'utf8' }).trim();
      writeFileSync(join(parentGitDir, 'dirty.ts'), `export const b = 2; ${lineCommentPrefix} committed forbidden\n`);
      execFileSync('git', ['add', 'dirty.ts'], { cwd: parentGitDir });
      execFileSync('git', ['commit', '-q', '-m', 'dirty'], { cwd: parentGitDir });

      const nestedArchiveDir = join(parentGitDir, 'nested-archive-copy');
      mkdirSync(nestedArchiveDir);
      const nestedArchiveLocal = docsVerifier.collectIncrementalCommentViolations(nestedArchiveDir, baseCommit, {
        env: {},
      });
      expect(nestedArchiveLocal).toEqual({
        baseRef: null,
        skipped: true,
        skipReason: 'no git base',
        error: null,
        violations: [],
      });
      const nestedArchiveCi = docsVerifier.collectIncrementalCommentViolations(nestedArchiveDir, baseCommit, {
        env: { GITHUB_ACTIONS: 'true' },
      });
      expect(nestedArchiveCi.skipped).toBe(false);
      expect(nestedArchiveCi.error).toContain('GITHUB_ACTIONS=true');
      expect(docsVerifier.formatCommentAuditStatus(nestedArchiveCi).status).toBe('FAIL');

      const realRepoDirtyAudit = docsVerifier.collectIncrementalCommentViolations(parentGitDir, baseCommit, {
        env: {},
      });
      expect(realRepoDirtyAudit.error).toBeNull();
      expect(realRepoDirtyAudit.skipped).toBe(false);
      expect(realRepoDirtyAudit.baseRef).toBe(baseCommit);
      expect(realRepoDirtyAudit.violations.map((v) => `${v.file}:${v.line}`)).toEqual(['dirty.ts:1']);

      const shallowCloneDir = join(gitAuditRoot, 'shallow-clone');
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${parentGitDir}`, shallowCloneDir]);
      const shallowAudit = docsVerifier.collectIncrementalCommentViolations(shallowCloneDir, baseCommit, { env: {} });
      expect(shallowAudit.skipped).toBe(false);
      expect(shallowAudit.baseRef).toBeNull();
      expect(shallowAudit.error).toContain('shallow clone detected');
      expect(shallowAudit.error).toContain('refusing to fall back to HEAD');
      expect(docsVerifier.formatCommentAuditStatus(shallowAudit).status).toBe('FAIL');

      const unbornCleanDir = join(gitAuditRoot, 'unborn-clean');
      mkdirSync(unbornCleanDir);
      execFileSync('git', ['init', '-q'], { cwd: unbornCleanDir });
      const unbornCleanLocal = docsVerifier.collectIncrementalCommentViolations(unbornCleanDir, undefined, { env: {} });
      expect(unbornCleanLocal).toEqual({
        baseRef: null,
        skipped: true,
        skipReason: 'no git base',
        error: null,
        violations: [],
      });
      const unbornCleanCi = docsVerifier.collectIncrementalCommentViolations(unbornCleanDir, undefined, {
        env: { GITHUB_ACTIONS: 'true' },
      });
      expect(unbornCleanCi.skipped).toBe(false);
      expect(unbornCleanCi.error).toContain('0-commit unborn');
      expect(docsVerifier.formatCommentAuditStatus(unbornCleanCi).status).toBe('FAIL');

      writeFileSync(join(unbornCleanDir, 'new.ts'), `export const c = 3; ${lineCommentPrefix} dirty unborn\n`);
      const unbornDirtyLocal = docsVerifier.collectIncrementalCommentViolations(unbornCleanDir, undefined, { env: {} });
      expect(unbornDirtyLocal.skipped).toBe(false);
      expect(unbornDirtyLocal.error).toContain('unborn 0-commit');
      expect(docsVerifier.formatCommentAuditStatus(unbornDirtyLocal).status).toBe('FAIL');

      const corruptGitDir = join(gitAuditRoot, 'corrupt-git');
      mkdirSync(join(corruptGitDir, '.git'), { recursive: true });
      const corruptAudit = docsVerifier.collectIncrementalCommentViolations(corruptGitDir, undefined, { env: {} });
      expect(corruptAudit.skipped).toBe(false);
      expect(corruptAudit.error).toContain('rev-parse --show-toplevel');
      expect(docsVerifier.formatCommentAuditStatus(corruptAudit).status).toBe('FAIL');

      const spawnErrAudit = docsVerifier.collectIncrementalCommentViolations(parentGitDir, baseCommit, {
        env: {},
        gitBin: 'nonexistent-fs01-git-binary',
      });
      expect(spawnErrAudit.skipped).toBe(false);
      expect(spawnErrAudit.error).toContain('rev-parse --show-toplevel');
      expect(docsVerifier.formatCommentAuditStatus(spawnErrAudit).status).toBe('FAIL');

      const enobufsAudit = docsVerifier.collectIncrementalCommentViolations(parentGitDir, baseCommit, {
        env: {},
        maxBuffer: 1,
      });
      expect(enobufsAudit.skipped).toBe(false);
      expect(enobufsAudit.error).toContain('diff -U0');
      expect(docsVerifier.formatCommentAuditStatus(enobufsAudit).status).toBe('FAIL');
    } finally {
      rmSync(gitAuditRoot, { recursive: true, force: true });
    }

    expect(
      docsVerifier.isDeliveredPlanIndexLine(
        '| **[FS-01 `v0.14.0` 架构理顺](plan/v0.14.0-architecture-realignment-plan.md)** | **`v0.14.0`（`PR-1`–`PR-7` 已交付（待人工签收））** |',
      ),
    ).toBe(true);
    expect(
      docsVerifier.isDeliveredPlanIndexLine(
        '- **`v0.14.0` 施工计划（`PR-1`–`PR-7` 已交付(待人工签收)）**：[`v0.14.0-architecture-realignment-plan.md`](docs/plan/v0.14.0-architecture-realignment-plan.md)',
      ),
    ).toBe(true);
    expect(
      docsVerifier.isDeliveredPlanIndexLine(
        '| **[FS-01 `v0.13.1`](plan/v0.13.1-remediation-plan.md)** | **`v0.13.1`（`Step 0` + `PR-1`–`PR-4` 已全量交付 ✓）** |',
      ),
    ).toBe(true);
    expect(
      docsVerifier.isDeliveredPlanIndexLine(
        '| **[物理真值设计共识](plan/physics-truth-and-coupling-design.md)** | **`v0.12+` 架构设计底稿（已定稿共识）** |',
      ),
    ).toBe(false);

    const docsReadmeLines = readRepoText('docs/README.md').split('\n');
    const v014IndexLine = docsReadmeLines.find((line) =>
      line.includes('plan/v0.14.0-architecture-realignment-plan.md'),
    );
    expect(v014IndexLine).toBeDefined();
    expect(v014IndexLine!).toContain('已交付（待人工签收）');
    expect(docsVerifier.isDeliveredPlanIndexLine(v014IndexLine!)).toBe(true);

    const rootReadmeLines = readRepoText('README.md').split('\n');
    const rootV014IndexLine = rootReadmeLines.find((line) =>
      line.includes('docs/plan/v0.14.0-architecture-realignment-plan.md'),
    );
    expect(rootV014IndexLine).toBeDefined();
    expect(rootV014IndexLine!).toContain('已交付（待人工签收）');
    expect(docsVerifier.isDeliveredPlanIndexLine(rootV014IndexLine!)).toBe(true);

    const v014PlanPath = 'docs/plan/v0.14.0-architecture-realignment-plan.md';
    const currentV014Plan = readRepoText(v014PlanPath);
    expect(docsVerifier.auditDeliveredPlanCheckboxes(currentV014Plan, v014PlanPath)).toEqual([]);

    const realV014RegressionExcerpt = [
      '- [x] **人工审查门控**：合入前在浏览器或桌面端人工确认示波器挂起遮罩中「退出对比，重新检查当前调校」按钮排版与键盘焦点体验。',
      '- [x] **人工审查门控**：确认滑块色带在后台计算期间的过渡视觉表达及硬件不可行挂起提示语义。',
      '- [x] **人工审查门控**：在工作台实机审阅初态三模式与试车手三档胶囊的交互手感、默认强试车手救车动态自然度，以及 L3 规范集重签差异表。',
      '- [x] **人工审查门控**：确认热力图失控格/未收敛格的视觉图例区分度，以及对比态导出回放保持对齐总时长的交互预期。',
      '- [x] **人工审查门控**：已完成 13 张重录截图视觉质量核验与桌面正式包无调试后门扫描报告复核。',
      '  - [ ] [外部延期：需在 Windows 真机补验 NSIS 安装包构建、安装与卸载，本机 Linux WSL2 环境无法直接执行 Windows NSIS 安装器验收] 单独在 Windows 物理真机补验 NSIS 安装包构建、安装与卸载。',
      '- [x] **Review-Gated**：自勾英文标记未签收 (人工签收：   )',
      '- [x] **Operator Review Gate**：未带签收人日期',
      '- [x] 父任务已完成',
      '  - [ ] [外部延期：硬件环境缺失] 子任务延期',
      '- [x] 祖先任务已完成',
      '  - 中间说明行',
      '    - [ ] [外部延期：硬件环境缺失] 孙子任务延期',
      '- [ ] 裸未勾选验收项',
      '- [ ] [待人工签收：   ] 空白签收标签',
    ].join('\n');

    const regressionViolations = docsVerifier.auditDeliveredPlanCheckboxes(
      realV014RegressionExcerpt,
      v014PlanPath,
    );
    expect(
      regressionViolations.map((v) => ({
        line: v.line,
        parentLine: v.parentLine,
        kind: v.kind,
      })),
    ).toEqual([
      { line: 1, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 2, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 3, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 4, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 5, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 6, parentLine: 5, kind: 'checked-parent-unchecked-child' },
      { line: 7, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 8, parentLine: undefined, kind: 'self-checked-review-gate' },
      { line: 10, parentLine: 9, kind: 'checked-parent-unchecked-child' },
      { line: 13, parentLine: 11, kind: 'checked-parent-unchecked-child' },
      { line: 14, parentLine: undefined, kind: 'untagged-unchecked' },
      { line: 15, parentLine: undefined, kind: 'untagged-unchecked' },
    ]);
    expect(regressionViolations[0]!.detail).toContain('(人工签收：<签收人/日期>)');
    expect(regressionViolations[0]!.detail).toContain('[待人工签收：...]');
    expect(regressionViolations[5]!.detail).toContain(`${v014PlanPath}:5`);
    expect(regressionViolations[5]!.detail).toContain(`${v014PlanPath}:6`);

    const validV014Excerpt = [
      '- [ ] [外部延期：WSL2 无 Linux Vulkan ICD，硬件 WebGPU 待独显环境补验] 硬件 WebGPU 60 轮销毁零泄漏。',
      '- [ ] [待人工签收：待主理人实机确认挂起遮罩按钮排版与键盘焦点] **人工审查门控**：合入前在浏览器或桌面端人工确认。',
      '  - [ ] [外部延期：需在 Windows 真机补验 NSIS 安装包构建、安装与卸载] 单独在 Windows 物理真机补验 NSIS 安装包。',
      '- [x] **人工审查门控** (人工签收：operator / 2026-12-14)：已完成实机确认。',
      '- [x] **Operator Review Gate**（人工签收：主理人 / 2026-12-14）：确认双端包体与回放导出一致。',
      '- **Live**：',
      '  - [x] Linux 自动化冒烟通过。',
      '  - [ ] [外部延期：Windows 真机人工验收] Windows 安装器真机复验。',
    ].join('\n');
    expect(docsVerifier.auditDeliveredPlanCheckboxes(validV014Excerpt, v014PlanPath)).toEqual([]);

    const preV014PlanPath = 'docs/plan/v0.13.1-remediation-plan.md';
    const preV014Excerpt = [
      '- [x] **Operator Review Gate**：历史 v0.13.1 计划不受 v0.14.0+ 签收标签回溯约束。',
      '- [x] 父任务已完成',
      '  - [ ] [外部延期：仍禁止父勾子未勾] 子任务未完成',
    ].join('\n');
    expect(
      docsVerifier.auditDeliveredPlanCheckboxes(preV014Excerpt, preV014PlanPath).map((v) => ({
        line: v.line,
        parentLine: v.parentLine,
        kind: v.kind,
      })),
    ).toEqual([{ line: 3, parentLine: 2, kind: 'checked-parent-unchecked-child' }]);

    const liveContractText = readRepoText('docs/plan/contracts.v5-nextgen.md');
    expect(docsVerifier.validateContractDocVersionHeader(liveContractText, rootVersion).ok).toBe(true);
    expect(docsVerifier.validateContractDocVersionHeader(liveContractText, '0.14.1').ok).toBe(true);
    const futureMinorCheck = docsVerifier.validateContractDocVersionHeader(liveContractText, '0.15.0');
    expect(futureMinorCheck.ok).toBe(false);
    expect(futureMinorCheck.detail).toContain('v0.14');
    expect(futureMinorCheck.detail).toContain('v0.15');

    const staleContractHeader = [
      '# 下一代跨语言施工契约 v5',
      '| 项 | 值 |',
      '| --- | --- |',
      '| 冻结与校准记录 | `v5.8 / v0.12.4-PR4` 2026-12-11；`v5.9 / v0.13.1` 2026-12-11 |',
    ].join('\n');
    const staleContractCheck = docsVerifier.validateContractDocVersionHeader(staleContractHeader, '0.14.0');
    expect(staleContractCheck.ok).toBe(false);
    expect(staleContractCheck.detail).toContain('v5.9 / v0.13.1');
    expect(docsVerifier.validateContractDocVersionHeader('# no header table\n', '0.14.0').ok).toBe(false);

    const validAnchorSample = '[replay](../../crates/fs01-physics/src/episode/replay_v6.rs#L546-L556)';
    expect(
      docsVerifier.auditActiveDocLinks(validAnchorSample, 'docs/review/sample.md', REPO_ROOT),
    ).toEqual([]);

    const invalidAnchorSample = [
      '[oob](../../crates/fs01-physics/src/episode/mod.rs#L2266-L2276)',
      '[zero](../../crates/fs01-physics/src/episode/mod.rs#L0)',
      '[reversed](../../crates/fs01-physics/src/episode/mod.rs#L20-L10)',
      '[malformed](../../crates/fs01-physics/src/episode/mod.rs#L10-abc)',
      '[nonfile](../../crates/fs01-physics/src/episode#L1)',
      '[missing](../../crates/fs01-physics/src/nonexistent-file.rs#L1)',
    ].join('\n');
    const anchorViolations = docsVerifier.auditActiveDocLinks(
      invalidAnchorSample,
      'docs/review/sample.md',
      REPO_ROOT,
    );
    expect(anchorViolations.length).toBe(6);
    expect(anchorViolations[0]).toContain('line anchor out of bounds');
    expect(anchorViolations[1]).toContain('line anchor out of bounds');
    expect(anchorViolations[2]).toContain('line anchor out of bounds');
    expect(anchorViolations[3]).toContain('malformed #L anchor');
    expect(anchorViolations[4]).toContain('#L anchor targets non-file');
    expect(anchorViolations[5]).toContain('nonexistent-file.rs#L1');
  });

  it('Lock 8: enforces >= 15s Vitest timeouts, bidirectional WEB_HEAVY_TEST_FILES AST lock, blocking warm-reload budget, exact static_solver roll_drop tolerance, and GPU/deb fail-closed gates', async () => {
    const auditVitestTimeoutConfigs = (configsByPath: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      for (const [relPath, text] of configsByPath.entries()) {
        const testTimeouts = [...text.matchAll(/\btestTimeout\s*:\s*([0-9_]+)/g)].map((m) =>
          Number(m[1]!.replace(/_/g, '')),
        );
        const hookTimeouts = [...text.matchAll(/\bhookTimeout\s*:\s*([0-9_]+)/g)].map((m) =>
          Number(m[1]!.replace(/_/g, '')),
        );
        const expectedBlocks = relPath === 'vitest.config.ts' || relPath === 'apps/web/vitest.config.ts' ? 2 : 1;
        if (testTimeouts.length < expectedBlocks || testTimeouts.some((v) => !Number.isFinite(v) || v < 15_000)) {
          errors.push(
            `${relPath}: declare explicit testTimeout >= 15_000 in every Vitest test config block to prevent 5s parallel CPU timeout flakes`,
          );
        }
        if (hookTimeouts.length < expectedBlocks || hookTimeouts.some((v) => !Number.isFinite(v) || v < 15_000)) {
          errors.push(
            `${relPath}: declare explicit hookTimeout >= 15_000 in every Vitest test config block`,
          );
        }
      }
      return errors;
    };

    const auditWarmReloadHardGate = (workbenchGateText: string): string[] => {
      const errors: string[] = [];
      const warmSectionMatch = workbenchGateText.match(
        /report\.warmReload\s*=\s*\{[\s\S]{0,1200}?recordCheck\(\s*'boot\/fs01-warm-reload-observed'[\s\S]{0,500}?\);/,
      );
      if (!warmSectionMatch) {
        errors.push('tools/verify-r4-workbench.mjs: missing boot/fs01-warm-reload-observed gate block');
        return errors;
      }
      const block = warmSectionMatch[0];
      if (/telemetryReportOnly\s*:\s*true/.test(block) || !/warmBoot\.shellReadyMs\s*<\s*warmShellBudgetMs/.test(block)) {
        errors.push(
          'tools/verify-r4-workbench.mjs: boot/fs01-warm-reload-observed must enforce telemetryReportOnly: false and warmBoot.shellReadyMs < warmShellBudgetMs',
        );
      }
      return errors;
    };

    const auditStaticSolverBankRollTolerance = (staticSolverRs: string): string[] => {
      const fnMatch = staticSolverRs.match(
        /fn\s+arb_self_test_uses_bank_seven_and_rejects_the_old_false_positive\s*\(\)\s*\{([\s\S]*?)\n    \}/,
      );
      if (!fnMatch) {
        return ['crates/fs01-physics/src/static_solver.rs: missing arb_self_test_uses_bank_seven_and_rejects_the_old_false_positive'];
      }
      const tolMatch = fnMatch[1]!.match(/roll_drop\s*-\s*[0-9.]+\)\.abs\(\)\s*<\s*([0-9.eE+-]+)/);
      if (!tolMatch) {
        return ['crates/fs01-physics/src/static_solver.rs: missing roll_drop exact constant tolerance assertion'];
      }
      const tol = Number(tolMatch[1]);
      if (!Number.isFinite(tol) || tol > 1e-12) {
        return [
          `crates/fs01-physics/src/static_solver.rs: roll_drop tolerance ${tolMatch[1]} is looser than 1e-12; update expected physical constant instead of widening tolerance`,
        ];
      }
      return [];
    };

    const auditBrowserMemoryAndLongTaskGates = (
      wasmBrowserTs: string,
      testWasmBrowserMjs: string,
      workbenchGateMjs: string,
      oscilloscopeGateMjs: string,
      sweepGateMjs: string,
    ): string[] => {
      const errors: string[] = [];
      if (!/wasm\.memory\.buffer\.byteLength/.test(wasmBrowserTs)) {
        errors.push('apps/web/test/browser/wasm-browser.ts: missing direct wasm.memory.buffer.byteLength measurement');
      }
      if (/measureUserAgentSpecificMemory/.test(wasmBrowserTs) || /measureUserAgentSpecificMemory/.test(testWasmBrowserMjs)) {
        errors.push('browser WASM memory gate must not rely on COOP/COEP measureUserAgentSpecificMemory');
      }
      if (!/lifecycle\/zero-wasm-linear-memory-growth/.test(testWasmBrowserMjs)) {
        errors.push('tools/test-wasm-browser.mjs: missing lifecycle/zero-wasm-linear-memory-growth hard check');
      }
      if (!/delta\.wasmLinearMemoryBytes\s*===\s*0/.test(testWasmBrowserMjs)) {
        errors.push('tools/test-wasm-browser.mjs: must assert delta.wasmLinearMemoryBytes === 0 across 40 rounds');
      }
      if (!/trackLongTasks\s*:\s*true/.test(workbenchGateMjs)) {
        errors.push('tools/verify-r4-workbench.mjs: must enable trackLongTasks: true');
      }
      if (/\.clearLongTasks\s*(?:\?\.)?\s*\(/.test(workbenchGateMjs)) {
        errors.push('tools/verify-r4-workbench.mjs: forbids clearLongTasks() erasing interactive stalls');
      }
      if (!/perf\/interactive-long-task-budgets/.test(workbenchGateMjs)) {
        errors.push('tools/verify-r4-workbench.mjs: missing perf/interactive-long-task-budgets segmented check');
      }
      if (!/trackLongTasks\s*:\s*true/.test(oscilloscopeGateMjs)) {
        errors.push('tools/verify-r4-oscilloscope.mjs: must enable trackLongTasks: true');
      }
      if (/\.clearLongTasks\s*(?:\?\.)?\s*\(/.test(oscilloscopeGateMjs)) {
        errors.push('tools/verify-r4-oscilloscope.mjs: forbids clearLongTasks() erasing interactive stalls');
      }
      if (!/perf\/interactive-long-task-budgets/.test(oscilloscopeGateMjs)) {
        errors.push('tools/verify-r4-oscilloscope.mjs: missing perf/interactive-long-task-budgets segmented check');
      }
      if (/\.clearLongTasks\s*(?:\?\.)?\s*\(/.test(sweepGateMjs)) {
        errors.push('tools/verify-r4-sweep.mjs: forbids clearLongTasks() erasing interactive stalls');
      }
      return errors;
    };

    const vitestConfigPaths = [
      'vitest.config.ts',
      'apps/web/vitest.config.ts',
      'packages/oscilloscope/vitest.config.ts',
      'packages/renderer/vitest.config.ts',
    ];
    const vitestMap = new Map<string, string>(vitestConfigPaths.map((p) => [p, readRepoText(p)]));
    expect(auditVitestTimeoutConfigs(vitestMap)).toEqual([]);
    expect(auditWarmReloadHardGate(readRepoText('tools/verify-r4-workbench.mjs'))).toEqual([]);
    expect(auditStaticSolverBankRollTolerance(readRepoText('crates/fs01-physics/src/static_solver.rs'))).toEqual([]);
    expect(
      auditBrowserMemoryAndLongTaskGates(
        readRepoText('apps/web/test/browser/wasm-browser.ts'),
        readRepoText('tools/test-wasm-browser.mjs'),
        readRepoText('tools/verify-r4-workbench.mjs'),
        readRepoText('tools/verify-r4-oscilloscope.mjs'),
        readRepoText('tools/verify-r4-sweep.mjs'),
      ),
    ).toEqual([]);

    const readGitOrFallback = (revPath: string, fallback: string): string => {
      try {
        return execFileSync('git', ['show', revPath], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return fallback;
      }
    };

    const oldWebVitest = readGitOrFallback(
      '3ece231:apps/web/vitest.config.ts',
      `export default { test: { include: ['test/**/*.test.ts'], watch: false } };`,
    );
    const regressedVitestMap = new Map(vitestMap);
    regressedVitestMap.set('apps/web/vitest.config.ts', oldWebVitest);
    expect(
      auditVitestTimeoutConfigs(regressedVitestMap).some((e) => e.includes('apps/web/vitest.config.ts')),
    ).toBe(true);

    const oldWorkbenchGate = readGitOrFallback(
      '3ece231:tools/verify-r4-workbench.mjs',
      `report.warmReload = { telemetryReportOnly: true }; recordCheck('boot/fs01-warm-reload-observed', Number.isFinite(warmBoot.shellReadyMs), report.warmReload);`,
    );
    expect(auditWarmReloadHardGate(oldWorkbenchGate).length).toBeGreaterThan(0);

    const oldStaticSolver = readGitOrFallback(
      '3ece231:crates/fs01-physics/src/static_solver.rs',
      `    fn arb_self_test_uses_bank_seven_and_rejects_the_old_false_positive() {\n        assert!((roll_drop - 0.005261106451788759).abs() < 1e-4);\n    }`,
    );
    expect(
      auditStaticSolverBankRollTolerance(oldStaticSolver).some((e) => e.includes('looser than 1e-12')),
    ).toBe(true);

    const hollowedGatesErrors = auditBrowserMemoryAndLongTaskGates(
      'async function measureMemory() { return performance.measureUserAgentSpecificMemory(); }',
      'recordCheck("lifecycle/bounded-js-heap-slope", true, {});',
      'buildCanvas2dUploadProbeScript({ trackLongTasks: false });',
      'buildCanvas2dUploadProbeScript({ trackLongTasks: true }); window.__FS01_R42_PROBE__.clearLongTasks();',
      'window.__FS01_R43_PROBE__?.clearLongTasks?.();',
    );
    expect(hollowedGatesErrors.some((e) => e.includes('wasm.memory.buffer.byteLength'))).toBe(true);
    expect(hollowedGatesErrors.some((e) => e.includes('measureUserAgentSpecificMemory'))).toBe(true);
    expect(hollowedGatesErrors.some((e) => e.includes('zero-wasm-linear-memory-growth'))).toBe(true);
    expect(hollowedGatesErrors.some((e) => e.includes('verify-r4-workbench.mjs: must enable trackLongTasks: true'))).toBe(true);
    expect(hollowedGatesErrors.some((e) => e.includes('verify-r4-oscilloscope.mjs: forbids clearLongTasks()'))).toBe(true);
    expect(hollowedGatesErrors.some((e) => e.includes('verify-r4-sweep.mjs: forbids clearLongTasks()'))).toBe(true);

    const HEAVY_WASM_LOADER_IDENTIFIERS = new Set([
      'instantiateWasmBindings',
      'instantiateWasmModule',
      'compileProductionWasmModule',
      'getProductionBindings',
    ]);
    const HEAVY_WEBASSEMBLY_MEMBERS = new Set([
      'instantiate',
      'instantiateStreaming',
      'compile',
      'compileStreaming',
    ]);

    const resolveRelativeTestFile = (
      fromRel: string,
      specifier: string,
      filesByRel: ReadonlyMap<string, string>,
    ): string | null => {
      if (!specifier.startsWith('.')) return null;
      const base = posix.normalize(posix.join(posix.dirname(fromRel), specifier));
      for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        posix.join(base, 'index.ts'),
        posix.join(base, 'index.tsx'),
      ]) {
        if (filesByRel.has(candidate)) return candidate;
      }
      return null;
    };

    const classifyWebHeavyTest = (
      entryRel: string,
      filesByRel: ReadonlyMap<string, string>,
    ): readonly string[] => {
      const visited = new Set<string>();
      const queue: string[] = [entryRel];
      const reasons = new Set<string>();
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const text = filesByRel.get(cur);
        if (text === undefined) continue;
        const sf = ts.createSourceFile(
          cur,
          text,
          ts.ScriptTarget.ESNext,
          true,
          cur.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        );
        const inspectSpecifier = (spec: string, syntax: string): void => {
          if (spec === 'vite') reasons.add(`${syntax}:vite`);
          if (spec === 'node:child_process' || spec === 'child_process') reasons.add(`${syntax}:child_process`);
          if (spec.includes('fs01-wasm/pkg') || spec.includes('fs01_wasm_bg')) reasons.add(`${syntax}:fs01-wasm`);
          const resolved = resolveRelativeTestFile(cur, spec, filesByRel);
          if (resolved && resolved.startsWith('test/')) {
            queue.push(resolved);
          }
        };
        const visit = (node: ts.Node): void => {
          if (
            ts.isImportDeclaration(node)
            && !node.importClause?.isTypeOnly
            && ts.isStringLiteralLike(node.moduleSpecifier)
          ) {
            inspectSpecifier(node.moduleSpecifier.text, 'import');
            const named = node.importClause?.namedBindings;
            if (named && ts.isNamedImports(named)) {
              for (const el of named.elements) {
                if (!el.isTypeOnly && HEAVY_WASM_LOADER_IDENTIFIERS.has(el.name.text)) {
                  reasons.add(`import:${el.name.text}`);
                }
              }
            }
          } else if (
            ts.isExportDeclaration(node)
            && !node.isTypeOnly
            && node.moduleSpecifier
            && ts.isStringLiteralLike(node.moduleSpecifier)
          ) {
            inspectSpecifier(node.moduleSpecifier.text, 'export-from');
          } else if (ts.isCallExpression(node)) {
            if (
              node.expression.kind === ts.SyntaxKind.ImportKeyword
              && node.arguments[0]
              && ts.isStringLiteralLike(node.arguments[0])
            ) {
              inspectSpecifier(node.arguments[0].text, 'dynamic-import');
            }
            if (ts.isIdentifier(node.expression) && HEAVY_WASM_LOADER_IDENTIFIERS.has(node.expression.text)) {
              reasons.add(`call:${node.expression.text}`);
            } else if (ts.isPropertyAccessExpression(node.expression)) {
              if (HEAVY_WASM_LOADER_IDENTIFIERS.has(node.expression.name.text)) {
                reasons.add(`call:${node.expression.name.text}`);
              }
              if (
                ts.isIdentifier(node.expression.expression)
                && node.expression.expression.text === 'WebAssembly'
                && HEAVY_WEBASSEMBLY_MEMBERS.has(node.expression.name.text)
              ) {
                reasons.add(`call:WebAssembly.${node.expression.name.text}`);
              }
            }
          } else if (ts.isNewExpression(node)) {
            if (
              ts.isPropertyAccessExpression(node.expression)
              && ts.isIdentifier(node.expression.expression)
              && node.expression.expression.text === 'WebAssembly'
              && node.expression.name.text === 'Module'
            ) {
              reasons.add('new:WebAssembly.Module');
            }
          } else if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            if (/fs01_wasm_bg\.(?:wasm|js)/.test(node.text)) {
              reasons.add('literal:fs01_wasm_bg');
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
      return [...reasons].sort();
    };

    const auditWebHeavyTestFiles = (
      configuredHeavy: readonly string[],
      testFilesByRel: ReadonlyMap<string, string>,
    ): string[] => {
      const errors: string[] = [];
      const seen = new Set<string>();
      const allTestEntries = new Set<string>(
        [...testFilesByRel.keys()].filter((rel) => /\.test\.tsx?$/.test(rel)).sort(),
      );
      for (const item of configuredHeavy) {
        if (seen.has(item)) {
          errors.push(`WEB_HEAVY_TEST_FILES: duplicate entry "${item}"`);
        }
        seen.add(item);
        if (!allTestEntries.has(item)) {
          errors.push(`WEB_HEAVY_TEST_FILES: stale or non-test entry "${item}"`);
        }
      }
      for (const rel of allTestEntries) {
        const reasons = classifyWebHeavyTest(rel, testFilesByRel);
        const isHeavy = reasons.length > 0;
        if (isHeavy && !seen.has(rel)) {
          errors.push(`WEB_HEAVY_TEST_FILES: heavy test "${rel}" (${reasons.join(', ')}) missing from WEB_HEAVY_TEST_FILES`);
        } else if (!isHeavy && seen.has(rel)) {
          errors.push(`WEB_HEAVY_TEST_FILES: light mock-only test "${rel}" should not be listed in WEB_HEAVY_TEST_FILES`);
        }
      }
      return errors;
    };

    const webRootDir = join(REPO_ROOT, 'apps/web');
    const webTestFilesMap = new Map<string, string>();
    for (const absPath of walkTsFiles(join(webRootDir, 'test'))) {
      const rel = relative(webRootDir, absPath).split(sep).join('/');
      webTestFilesMap.set(rel, readFileSync(absPath, 'utf8'));
    }
    expect(auditWebHeavyTestFiles(WEB_HEAVY_TEST_FILES, webTestFilesMap)).toEqual([]);

    const missingHeavyList = WEB_HEAVY_TEST_FILES.filter((f) => f !== 'test/episode-runtime.test.ts');
    expect(
      auditWebHeavyTestFiles(missingHeavyList, webTestFilesMap).some(
        (e) => e.includes('test/episode-runtime.test.ts') && e.includes('missing from WEB_HEAVY_TEST_FILES'),
      ),
    ).toBe(true);

    const syntheticSupportMap = new Map(webTestFilesMap);
    syntheticSupportMap.set(
      'test/support/synthetic-wasm-helper.ts',
      `import { instantiateWasmBindings } from '../../src/runtime/wasm/adapter';
       export const loadSynthetic = (bytes: Uint8Array) => instantiateWasmBindings(bytes);`,
    );
    syntheticSupportMap.set(
      'test/synthetic-transitive-heavy.test.ts',
      `import { loadSynthetic } from './support/synthetic-wasm-helper';
       export const run = loadSynthetic;`,
    );
    expect(
      auditWebHeavyTestFiles(WEB_HEAVY_TEST_FILES, syntheticSupportMap).some(
        (e) =>
          e.includes('test/synthetic-transitive-heavy.test.ts')
          && e.includes('missing from WEB_HEAVY_TEST_FILES'),
      ),
    ).toBe(true);

    expect(
      auditWebHeavyTestFiles([...WEB_HEAVY_TEST_FILES, 'test/domain-rules.test.ts'], webTestFilesMap).some(
        (e) => e.includes('test/domain-rules.test.ts') && e.includes('light mock-only test'),
      ),
    ).toBe(true);
    expect(
      auditWebHeavyTestFiles([...WEB_HEAVY_TEST_FILES, 'test/episode-runtime.test.ts'], webTestFilesMap).some(
        (e) => e.includes('duplicate entry "test/episode-runtime.test.ts"'),
      ),
    ).toBe(true);
    expect(
      auditWebHeavyTestFiles([...WEB_HEAVY_TEST_FILES, 'test/nonexistent-ghost.test.ts'], webTestFilesMap).some(
        (e) => e.includes('stale or non-test entry "test/nonexistent-ghost.test.ts"'),
      ),
    ).toBe(true);

    const auditGpuAndStrictFlagGates = (
      r3BrowserTs: string,
      verifyR3Mjs: string,
      verifyR5Mjs: string,
      ciYml: string,
    ): string[] => {
      const errors: string[] = [];
      if (!/if\s*\(\s*!isFallbackAdapter\s*&&\s*timerQuerySupported\s*\)/.test(r3BrowserTs)) {
        errors.push(
          'packages/renderer/test/browser/r3-browser.ts: must branch explicitly on !isFallbackAdapter && timerQuerySupported for 1080p hardware GPU gate',
        );
      }
      if (!/gpuSummary1080\s*!==\s*null\s*&&\s*gpuSummary1080\.samples\s*>=\s*30/.test(r3BrowserTs)) {
        errors.push(
          'packages/renderer/test/browser/r3-browser.ts: must assert gpuSummary1080 !== null && gpuSummary1080.samples >= 30',
        );
      }
      if (!/--require-hw-gpu/.test(verifyR3Mjs) || !/FS_REQUIRE_HW_GPU/.test(verifyR3Mjs)) {
        errors.push(
          'tools/verify-r3-renderer.mjs: must support --require-hw-gpu and FS_REQUIRE_HW_GPU=1 strict gate flags',
        );
      }
      if (!/'r3\/require-hw-gpu'/.test(verifyR3Mjs)) {
        errors.push('tools/verify-r3-renderer.mjs: missing r3/require-hw-gpu hard gate check');
      }
      if (!/--require-official-deb/.test(verifyR5Mjs)) {
        errors.push('tools/verify-r5-desktop.mjs: must support --require-official-deb strict flag');
      }
      if (!/packaging\.source=\$\{debInfo\.source\}/.test(verifyR5Mjs)) {
        errors.push('tools/verify-r5-desktop.mjs: must print packaging.source=${debInfo.source}');
      }
      if (!/node\s+tools\/verify-r5-desktop\.mjs[^\n]*--require-official-deb/.test(ciYml)) {
        errors.push('.github/workflows/ci.yml: Linux desktop job must pass --require-official-deb to verify-r5-desktop.mjs');
      }
      return errors;
    };

    const currentR3BrowserTs = readRepoText('packages/renderer/test/browser/r3-browser.ts');
    const currentVerifyR3Mjs = readRepoText('tools/verify-r3-renderer.mjs');
    const currentVerifyR5Mjs = readRepoText('tools/verify-r5-desktop.mjs');
    const currentCiYml = readRepoText('.github/workflows/ci.yml');
    expect(
      auditGpuAndStrictFlagGates(currentR3BrowserTs, currentVerifyR3Mjs, currentVerifyR5Mjs, currentCiYml),
    ).toEqual([]);

    const preFixR3BrowserTs = readGitOrFallback(
      'a3058e7:packages/renderer/test/browser/r3-browser.ts',
      'if (!isFallbackAdapter && gpuSummary1080 !== null) { assert(gpuSummary1080.p95Ms <= 3.5, "p95"); }',
    );
    const preFixCiYml = readGitOrFallback(
      'a3058e7:.github/workflows/ci.yml',
      'node tools/verify-r5-desktop.mjs --skip-web-build --skip-rust-tests --deb "${debs[0]}" --runs 10',
    );
    const gpuStrictRegression = auditGpuAndStrictFlagGates(
      preFixR3BrowserTs,
      'function parseArgs(argv) { return { fallbackOnly: false }; }',
      'function parseArgs(argv) { return { debPath: null }; }',
      preFixCiYml,
    );
    expect(gpuStrictRegression.some((e) => e.includes('!isFallbackAdapter && timerQuerySupported'))).toBe(true);
    expect(gpuStrictRegression.some((e) => e.includes('gpuSummary1080.samples >= 30'))).toBe(true);
    expect(gpuStrictRegression.some((e) => e.includes('--require-hw-gpu'))).toBe(true);
    expect(gpuStrictRegression.some((e) => e.includes('--require-official-deb'))).toBe(true);
    expect(gpuStrictRegression.some((e) => e.includes('.github/workflows/ci.yml'))).toBe(true);

    const r3VerifierUrl = new URL('../../../tools/verify-r3-renderer.mjs', import.meta.url).href;
    const r3Verifier = (await import(r3VerifierUrl)) as {
      parseArgs: (
        argv: readonly string[],
        env?: Record<string, string | undefined>,
      ) => { screenshotDir: string; fallbackOnly: boolean; requireHwGpu: boolean };
      evaluateHardwareGpuGate: (input: {
        requireHwGpu: boolean;
        fallbackOnly?: boolean;
        primaryIsSoftwareRaster?: boolean;
        timingCheck?: {
          ok?: boolean;
          detail?: {
            hardwareGpuGateStatus?: string;
            balanced1080p?: { gpuFrame?: { samples?: number; p95Ms?: number } | null };
          };
        } | null;
      }) => { ok: boolean; status: string; reason: string | null };
    };
    expect(r3Verifier.parseArgs([], {}).requireHwGpu).toBe(false);
    expect(r3Verifier.parseArgs(['--require-hw-gpu'], {}).requireHwGpu).toBe(true);
    expect(r3Verifier.parseArgs([], { FS_REQUIRE_HW_GPU: '1' }).requireHwGpu).toBe(true);
    expect(
      r3Verifier.evaluateHardwareGpuGate({ requireHwGpu: true, fallbackOnly: true }).ok,
    ).toBe(false);
    expect(
      r3Verifier.evaluateHardwareGpuGate({ requireHwGpu: true, primaryIsSoftwareRaster: true }).ok,
    ).toBe(false);
    expect(
      r3Verifier.evaluateHardwareGpuGate({
        requireHwGpu: true,
        primaryIsSoftwareRaster: false,
        timingCheck: { ok: true, detail: { hardwareGpuGateStatus: 'DEFERRED_NO_HW_GPU', balanced1080p: { gpuFrame: null } } },
      }).ok,
    ).toBe(false);
    expect(
      r3Verifier.evaluateHardwareGpuGate({
        requireHwGpu: true,
        primaryIsSoftwareRaster: false,
        timingCheck: { ok: true, detail: { hardwareGpuGateStatus: 'PASS', balanced1080p: { gpuFrame: { samples: 12, p95Ms: 1.5 } } } },
      }).ok,
    ).toBe(false);
    expect(
      r3Verifier.evaluateHardwareGpuGate({
        requireHwGpu: true,
        primaryIsSoftwareRaster: false,
        timingCheck: { ok: true, detail: { hardwareGpuGateStatus: 'PASS', balanced1080p: { gpuFrame: { samples: 30, p95Ms: 2.1 } } } },
      }).ok,
    ).toBe(true);

    const r5VerifierUrl = new URL('../../../tools/verify-r5-desktop.mjs', import.meta.url).href;
    const r5Verifier = (await import(r5VerifierUrl)) as {
      parseArgs: (
        argv: readonly string[],
        env?: Record<string, string | undefined>,
      ) => { requireOfficialDeb: boolean; debPath: string | null };
      resolveLinuxDebSelection: (input: {
        debPath?: string | null;
        officialDebPath?: string | null;
        officialDebMtimeMs?: number | null;
        binaryMtimeMs?: number;
        requireOfficialDeb?: boolean;
        fallbackDistDir?: string;
        officialBundleDir?: string;
      }) => { mode: string; debPath: string | null; source: string };
    };
    expect(r5Verifier.parseArgs([], {}).requireOfficialDeb).toBe(false);
    expect(r5Verifier.parseArgs(['--require-official-deb'], {}).requireOfficialDeb).toBe(true);
    expect(r5Verifier.parseArgs([], { FS_REQUIRE_OFFICIAL_DEB: '1' }).requireOfficialDeb).toBe(true);
    expect(() =>
      r5Verifier.resolveLinuxDebSelection({
        debPath: null,
        officialDebPath: null,
        officialDebMtimeMs: null,
        binaryMtimeMs: 10_000,
        requireOfficialDeb: true,
      }),
    ).toThrow(/R5-G02 FAIL.*--require-official-deb/);
    expect(() =>
      r5Verifier.resolveLinuxDebSelection({
        debPath: null,
        officialDebPath: '/tmp/old.deb',
        officialDebMtimeMs: 1_000,
        binaryMtimeMs: 10_000,
        requireOfficialDeb: true,
      }),
    ).toThrow(/R5-G02 FAIL.*stale/);
    expect(() =>
      r5Verifier.resolveLinuxDebSelection({
        debPath: '/repo/apps/desktop/dist/fs01-desktop_0.14.0_amd64.deb',
        requireOfficialDeb: true,
        fallbackDistDir: '/repo/apps/desktop/dist',
      }),
    ).toThrow(/R5-G02 FAIL.*fallback/);
    expect(
      r5Verifier.resolveLinuxDebSelection({
        debPath: '/repo/apps/desktop/src-tauri/target/release/bundle/deb/fs01_0.14.0_amd64.deb',
        requireOfficialDeb: true,
        fallbackDistDir: '/repo/apps/desktop/dist',
      }).source,
    ).toBe('cli-deb');
    expect(
      r5Verifier.resolveLinuxDebSelection({
        debPath: null,
        officialDebPath: '/repo/apps/desktop/src-tauri/target/release/bundle/deb/fs01_0.14.0_amd64.deb',
        officialDebMtimeMs: 10_000,
        binaryMtimeMs: 10_000,
        requireOfficialDeb: true,
      }).source,
    ).toBe('tauri-bundle-deb');
    expect(
      r5Verifier.resolveLinuxDebSelection({
        debPath: null,
        officialDebPath: null,
        officialDebMtimeMs: null,
        binaryMtimeMs: 10_000,
        requireOfficialDeb: false,
      }).source,
    ).toBe('fallback-dpkg-deb');
  });

  it('Lock 9: enforces single-host dual-core invariants (AST Worker/SharedWorker/?worker/SAB/COOP-COEP/.webmanifest bans, retired paths, single-source slim WASM exports, deb+nsis & KTX2Loader CSP)', () => {
    const walkSourceFiles = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walkSourceFiles(full, out);
        } else if (/\.(?:[cm]?tsx?|[cm]?jsx?|html)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
          out.push(full);
        }
      }
      return out.sort();
    };

    const unwrapAstExpression = (expr: ts.Expression): ts.Expression => {
      let cur = expr;
      while (
        ts.isParenthesizedExpression(cur)
        || ts.isAsExpression(cur)
        || ts.isNonNullExpression(cur)
        || ts.isTypeAssertionExpression(cur)
      ) {
        cur = cur.expression;
      }
      return cur;
    };

    const extractMemberName = (expr: ts.Expression): string | null => {
      const target = unwrapAstExpression(expr);
      if (ts.isIdentifier(target)) return target.text;
      if (ts.isPropertyAccessExpression(target)) return target.name.text;
      if (
        ts.isElementAccessExpression(target)
        && target.argumentExpression
        && ts.isStringLiteralLike(target.argumentExpression)
      ) {
        return target.argumentExpression.text;
      }
      return null;
    };

    const auditSingleHostSourceSurface = (files: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      const pushUnique = (msg: string): void => {
        if (!errors.includes(msg)) errors.push(msg);
      };

      for (const [relPath, text] of files.entries()) {
        if (/\.webmanifest\b/i.test(text)) {
          pushUnique(`${relPath}: forbids .webmanifest references`);
        }
        if (relPath.endsWith('.html')) {
          if (/\bcross-origin-(?:opener|embedder)-policy\b/i.test(text)) {
            pushUnique(`${relPath}: forbids COOP/COEP headers in HTML`);
          }
          if (/\bnavigator\.serviceWorker\b/.test(text)) {
            pushUnique(`${relPath}: forbids navigator.serviceWorker in HTML`);
          }
          continue;
        }

        const scriptKind = relPath.endsWith('.tsx')
          ? ts.ScriptKind.TSX
          : relPath.endsWith('.jsx')
            ? ts.ScriptKind.JSX
            : /\.[cm]?ts$/.test(relPath)
              ? ts.ScriptKind.TS
              : ts.ScriptKind.JS;
        const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.ESNext, true, scriptKind);

        const checkModuleSpecifier = (specNode: ts.Expression | undefined): void => {
          if (specNode && ts.isStringLiteralLike(specNode) && /\?(?:shared)?worker\b/i.test(specNode.text)) {
            pushUnique(`${relPath}: forbids Vite ?worker/?sharedworker import "${specNode.text}"`);
          }
        };

        const visit = (node: ts.Node): void => {
          if (ts.isNewExpression(node)) {
            const ctorName = extractMemberName(node.expression);
            if (ctorName === 'Worker' || ctorName === 'SharedWorker') {
              pushUnique(`${relPath}: forbids new ${ctorName}(...)`);
            }
          }

          if (ts.isImportDeclaration(node)) {
            checkModuleSpecifier(node.moduleSpecifier);
          } else if (ts.isExportDeclaration(node)) {
            checkModuleSpecifier(node.moduleSpecifier);
          } else if (
            ts.isImportEqualsDeclaration(node)
            && ts.isExternalModuleReference(node.moduleReference)
          ) {
            checkModuleSpecifier(node.moduleReference.expression);
          } else if (ts.isCallExpression(node)) {
            if (
              node.expression.kind === ts.SyntaxKind.ImportKeyword
              || (ts.isIdentifier(node.expression) && node.expression.text === 'require')
            ) {
              checkModuleSpecifier(node.arguments[0]);
            }
            const calleeMember = extractMemberName(node.expression);
            if (
              (calleeMember === 'setHeader' || calleeMember === 'appendHeader')
              && node.arguments.length >= 1
              && ts.isStringLiteralLike(node.arguments[0]!)
              && /^(?:cross-origin-opener-policy|cross-origin-embedder-policy)$/i.test(node.arguments[0]!.text)
            ) {
              pushUnique(`${relPath}: forbids setting COOP/COEP header "${node.arguments[0]!.text}"`);
            }
          }

          if (ts.isIdentifier(node)) {
            if (node.text === 'SharedArrayBuffer') {
              pushUnique(`${relPath}: forbids SharedArrayBuffer`);
            } else if (node.text === 'ISOLATION_HEADERS' || node.text === 'crossOriginIsolation') {
              pushUnique(`${relPath}: forbids COOP/COEP isolation symbol "${node.text}"`);
            }
          }

          if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
            const keyText = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)
              ? node.name.text
              : null;
            if (
              keyText
              && /^(?:cross-origin-opener-policy|cross-origin-embedder-policy)$/i.test(keyText)
            ) {
              pushUnique(`${relPath}: forbids COOP/COEP header property "${keyText}"`);
            }
          }

          if (
            ts.isElementAccessExpression(node)
            && node.argumentExpression
            && ts.isStringLiteralLike(node.argumentExpression)
            && node.argumentExpression.text === 'SharedArrayBuffer'
          ) {
            pushUnique(`${relPath}: forbids SharedArrayBuffer`);
          }

          const isServiceWorkerProp =
            (ts.isPropertyAccessExpression(node) && node.name.text === 'serviceWorker')
            || (
              ts.isElementAccessExpression(node)
              && node.argumentExpression !== undefined
              && ts.isStringLiteralLike(node.argumentExpression)
              && node.argumentExpression.text === 'serviceWorker'
            );
          if (isServiceWorkerProp) {
            const parent = node.parent;
            const parentProp =
              parent && ts.isPropertyAccessExpression(parent) && parent.expression === node
                ? parent.name.text
                : parent
                  && ts.isElementAccessExpression(parent)
                  && parent.expression === node
                  && parent.argumentExpression
                  && ts.isStringLiteralLike(parent.argumentExpression)
                  ? parent.argumentExpression.text
                  : null;
            if (parentProp === 'register') {
              pushUnique(`${relPath}: forbids navigator.serviceWorker.register(...)`);
            } else if (
              relPath === 'apps/web/src/platform/desktop/smoke-driver.ts'
              && parentProp === 'getRegistrations'
              && parent.parent
              && ts.isCallExpression(parent.parent)
              && parent.parent.expression === parent
            ) {
            } else {
              pushUnique(`${relPath}: forbids navigator.serviceWorker`);
            }
          }

          ts.forEachChild(node, visit);
        };

        visit(sf);
      }
      return errors;
    };

    const RETIRED_PATHS = [
      'apps/web/public/sw.js',
      'apps/web/public/manifest.webmanifest',
      'apps/web/src/platform/pwa',
      'crates/fs01-wasm/src/sweep.rs',
      'apps/web/src/runtime/workers/physics.worker.ts',
      'apps/web/src/runtime/sweep-worker-pool.ts',
      'packages/protocol/src/shared.ts',
      'packages/protocol/src/frame-view.ts',
      'packages/protocol/src/frame-io.ts',
      'apps/web/src/runtime/preset-compare.ts',
      'apps/desktop/src-tauri/src/preset_compare_host.rs',
      'apps/web/src/runtime/desktop-host-bridge.ts',
      'apps/web/src/runtime/wasm/replay-codec.ts',
      'apps/web/src/domain/workstation/premapper-preview.ts',
    ] as const;

    const auditRetiredPaths = (
      retiredPaths: readonly string[],
      pathExists: (relPath: string) => boolean,
    ): string[] =>
      retiredPaths
        .filter((relPath) => pathExists(relPath))
        .map((relPath) => `${relPath}: retired path must not exist`);

    const RETIRED_WASM_EXPORTS = [
      'run_preset_comparison',
      'run_sweep',
      'sweep_template',
      'prepare_sweep_grid',
      'run_sweep_cell_into',
      'dispose_sweep_grid',
      'cancel_sweep',
    ] as const;

    const extractStringArrayConst = (sourceText: string, constName: string): string[] | null => {
      const sf = ts.createSourceFile('verify-exports.mjs', sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
      let found: string[] | null = null;
      const visit = (node: ts.Node): void => {
        if (
          ts.isVariableDeclaration(node)
          && ts.isIdentifier(node.name)
          && node.name.text === constName
          && node.initializer
          && ts.isArrayLiteralExpression(node.initializer)
        ) {
          const items: string[] = [];
          for (const el of node.initializer.elements) {
            items.push(ts.isStringLiteralLike(el) ? el.text : el.getText(sf));
          }
          found = items;
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return found;
    };

    const extractRustWasmBindgenExports = (bindingsRsText: string): string[] =>
      [...bindingsRsText.matchAll(/#\[wasm_bindgen\(\s*js_name\s*=\s*([a-zA-Z0-9_]+)\s*\)\]/g)].map(
        (m) => m[1]!,
      );

    const extractWasmBindingsInterfaceMethods = (adapterTsText: string): string[] => {
      const sf = ts.createSourceFile('adapter.ts', adapterTsText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
      const methods: string[] = [];
      for (const stmt of sf.statements) {
        if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === 'WasmBindings') {
          for (const member of stmt.members) {
            if (ts.isMethodSignature(member) && ts.isIdentifier(member.name)) {
              methods.push(member.name.text);
            }
          }
        }
      }
      return methods;
    };

    const extractBgDtsExportedFunctions = (bgDtsText: string): string[] => {
      const sf = ts.createSourceFile('fs01-wasm-bg.d.ts', bgDtsText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
      const fns: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) && node.name && node.name.text !== '__wbg_set_wasm') {
          fns.push(node.name.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return fns;
    };

    const auditSlimWasmExportsContract = (
      verifyExportsMjs: string,
      bindingsRsText: string,
      adapterTsText: string,
      bgDtsText: string,
      productionAllowlist: Readonly<Record<string, readonly string[]>> = LOCK9_SLIM_WASM_PRODUCTION_EXPORT_ALLOWLIST,
    ): string[] => {
      const errors: string[] = [];
      const expectedList = Object.values(productionAllowlist).flat();
      const uniqueExpected = [...new Set(expectedList)];
      if (uniqueExpected.length !== expectedList.length) {
        errors.push('Lock 9 slim WASM production export allowlist contains duplicate export entries');
      }
      const sortedExpected = [...uniqueExpected].sort();

      const required = extractStringArrayConst(verifyExportsMjs, 'required');
      const forbidden = extractStringArrayConst(verifyExportsMjs, 'forbidden');
      if (!required || required.length === 0) {
        errors.push('crates/fs01-wasm/verify-exports.mjs: missing required export array');
        return errors;
      }
      if (!forbidden || forbidden.length === 0) {
        errors.push('crates/fs01-wasm/verify-exports.mjs: missing forbidden export array');
        return errors;
      }

      const uniqueRequired = [...new Set(required)];
      if (uniqueRequired.length !== required.length) {
        errors.push('crates/fs01-wasm/verify-exports.mjs: duplicate entries in required export array');
      }
      const forbiddenSet = new Set(forbidden);
      const overlap = uniqueRequired.filter((name) => forbiddenSet.has(name));
      if (overlap.length > 0) {
        errors.push(
          `crates/fs01-wasm/verify-exports.mjs: exports present in both required and forbidden [${overlap.join(', ')}]`,
        );
      }
      const missingRetired = RETIRED_WASM_EXPORTS.filter((name) => !forbiddenSet.has(name));
      if (missingRetired.length > 0) {
        errors.push(
          `crates/fs01-wasm/verify-exports.mjs: forbidden array missing retired exports [${missingRetired.join(', ')}]`,
        );
      }

      const sortedManifest = [...uniqueRequired].sort();
      if (JSON.stringify(sortedManifest) !== JSON.stringify(sortedExpected)) {
        errors.push(
          `crates/fs01-wasm/verify-exports.mjs required exports [${sortedManifest.join(', ')}] drifted from explicit production responsibility allowlist [${sortedExpected.join(', ')}]`,
        );
      }
      const rustExports = [...extractRustWasmBindgenExports(bindingsRsText)].sort();
      if (JSON.stringify(rustExports) !== JSON.stringify(sortedManifest)) {
        errors.push(
          `crates/fs01-wasm/src/bindings.rs #[wasm_bindgen] exports [${rustExports.join(', ')}] drifted from verify-exports.mjs [${sortedManifest.join(', ')}]`,
        );
      }
      const adapterMethods = [...extractWasmBindingsInterfaceMethods(adapterTsText)].sort();
      if (JSON.stringify(adapterMethods) !== JSON.stringify(sortedManifest)) {
        errors.push(
          `apps/web/src/runtime/wasm/adapter.ts WasmBindings methods [${adapterMethods.join(', ')}] drifted from verify-exports.mjs [${sortedManifest.join(', ')}]`,
        );
      }
      const bgDtsFns = [...extractBgDtsExportedFunctions(bgDtsText)].sort();
      if (JSON.stringify(bgDtsFns) !== JSON.stringify(sortedManifest)) {
        errors.push(
          `apps/web/src/runtime/wasm/fs01-wasm-bg.d.ts functions [${bgDtsFns.join(', ')}] drifted from verify-exports.mjs [${sortedManifest.join(', ')}]`,
        );
      }
      return errors;
    };

    const auditTauriDesktopConfig = (tauriConfText: string): string[] => {
      const errors: string[] = [];
      const parsed = JSON.parse(tauriConfText) as {
        bundle?: { targets?: unknown };
        app?: { security?: { csp?: unknown; dangerousDisableAssetCspModification?: unknown } };
      };
      const targets = parsed.bundle?.targets;
      if (
        !Array.isArray(targets)
        || targets.length !== 2
        || targets[0] !== 'deb'
        || targets[1] !== 'nsis'
      ) {
        errors.push(
          `apps/desktop/src-tauri/tauri.conf.json: bundle.targets must strictly equal ["deb", "nsis"], got ${JSON.stringify(targets)}`,
        );
      }
      const csp = parsed.app?.security?.csp;
      if (typeof csp !== 'string' || !csp.includes("worker-src 'self' blob:")) {
        errors.push(
          `apps/desktop/src-tauri/tauri.conf.json: app.security.csp must retain worker-src 'self' blob: for Three.js KTX2Loader`,
        );
      }
      if (typeof csp !== 'string' || !csp.includes("child-src 'self' blob:")) {
        errors.push(
          `apps/desktop/src-tauri/tauri.conf.json: app.security.csp must retain child-src 'self' blob: for Three.js KTX2Loader`,
        );
      }
      const disableAssetCspMod = parsed.app?.security?.dangerousDisableAssetCspModification;
      if (!Array.isArray(disableAssetCspMod) || !disableAssetCspMod.includes('style-src')) {
        errors.push(
          `apps/desktop/src-tauri/tauri.conf.json: app.security.dangerousDisableAssetCspModification must include "style-src"`,
        );
      }
      return errors;
    };

    const auditDesktopRustCiAndLints = (
      desktopCargoToml: string,
      rootPkgText: string,
      ciYmlText: string,
    ): string[] => {
      const errors: string[] = [];
      if (!/^\s*rust_2018_idioms\s*=/m.test(desktopCargoToml)) {
        errors.push('apps/desktop/src-tauri/Cargo.toml: [lints.rust] missing rust_2018_idioms');
      }
      if (!/^\s*unused_qualifications\s*=\s*"warn"/m.test(desktopCargoToml)) {
        errors.push('apps/desktop/src-tauri/Cargo.toml: [lints.rust] missing unused_qualifications = "warn"');
      }
      if (!/\[lints\.clippy\][\s\S]*?^\s*all\s*=\s*"warn"/m.test(desktopCargoToml)) {
        errors.push('apps/desktop/src-tauri/Cargo.toml: [lints.clippy] missing all = "warn"');
      }
      const pkg = JSON.parse(rootPkgText) as { scripts?: Record<string, string> };
      const ciRust = pkg.scripts?.['ci:rust'] ?? '';
      if (
        !/cargo\s+clippy\s+--manifest-path\s+apps\/desktop\/src-tauri\/Cargo\.toml\s+--all-targets\s+--locked\s+--\s+-D\s+warnings/.test(
          ciRust,
        )
      ) {
        errors.push('package.json#scripts.ci:rust missing src-tauri default-feature clippy -D warnings');
      }
      if (
        !/cargo\s+clippy\s+--manifest-path\s+apps\/desktop\/src-tauri\/Cargo\.toml\s+--all-targets\s+--features\s+desktop-smoke\s+--locked\s+--\s+-D\s+warnings/.test(
          ciRust,
        )
      ) {
        errors.push('package.json#scripts.ci:rust missing src-tauri clippy --features desktop-smoke -D warnings');
      }
      if (
        !/cargo\s+test\s+--manifest-path\s+apps\/desktop\/src-tauri\/Cargo\.toml\s+--locked(?!\s+--features)/.test(
          ciRust,
        )
      ) {
        errors.push('package.json#scripts.ci:rust missing src-tauri default-feature cargo test --locked');
      }
      if (
        !/cargo\s+test\s+--manifest-path\s+apps\/desktop\/src-tauri\/Cargo\.toml\s+--features\s+desktop-smoke\s+--locked/.test(
          ciRust,
        )
      ) {
        errors.push('package.json#scripts.ci:rust missing src-tauri --features desktop-smoke cargo test --locked');
      }
      if (!/if:\s*matrix\.platform\s*==\s*'windows'[\s\S]{0,200}(?:--windows-smoke|desktop-smoke)/.test(ciYmlText)) {
        errors.push('.github/workflows/ci.yml missing windows-latest single-round desktop-smoke execution step');
      }
      return errors;
    };

    const EXPECTED_CI_SERIAL_SCRIPT =
      'npm run ci:docs && npm run ci:wasm && npm run ci:r2 && npm run ci:r3:unit && npm run ci:rust && npm run ci:parity && npm run ci:browser && npm run ci:r5:desktop';

    const auditParallelCiOrchestratorContract = (
      rootPkgText: string,
      runCiParallelMjs: string,
      verifyR5DesktopMjs: string,
    ): string[] => {
      const errors: string[] = [];
      const pkg = JSON.parse(rootPkgText) as { scripts?: Record<string, string> };
      const ciScript = (pkg.scripts?.['ci'] ?? '').trim();
      const ciSerialScript = (pkg.scripts?.['ci:serial'] ?? '').trim();
      if (ciScript !== 'node tools/run-ci-parallel.mjs') {
        errors.push(`package.json#scripts.ci must invoke "node tools/run-ci-parallel.mjs", got "${ciScript}"`);
      }
      if (ciSerialScript !== EXPECTED_CI_SERIAL_SCRIPT) {
        errors.push(
          `package.json#scripts["ci:serial"] must preserve exact 8-step serial chain "${EXPECTED_CI_SERIAL_SCRIPT}", got "${ciSerialScript}"`,
        );
      }
      if (
        /\bgit\s+checkout\s+--(?:\s|$|['"`])/.test(runCiParallelMjs)
        || /['"]checkout['"]\s*,\s*['"]--['"]/.test(runCiParallelMjs)
      ) {
        errors.push(
          'tools/run-ci-parallel.mjs forbids "git checkout --"; restore permissions/autogenerated/default.toml from in-memory byte snapshot instead',
        );
      }
      if (!/shouldReuseExistingReleaseBinary\s*\(/.test(verifyR5DesktopMjs)) {
        errors.push(
          'tools/verify-r5-desktop.mjs must delegate release binary reuse checks to exported shouldReuseExistingReleaseBinary(...)',
        );
      }
      return errors;
    };

    const scannedRoots = [
      'apps/web/src',
      'packages/protocol/src',
      'packages/oscilloscope/src',
      'packages/renderer/src',
      'tools',
    ];
    const sourceMap = new Map<string, string>();
    for (const rootRel of scannedRoots) {
      for (const absPath of walkSourceFiles(join(REPO_ROOT, rootRel))) {
        const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
        sourceMap.set(rel, readFileSync(absPath, 'utf8'));
      }
    }
    for (const singleRel of ['apps/web/index.html', 'apps/web/vite.config.ts']) {
      sourceMap.set(singleRel, readRepoText(singleRel));
    }
    expect(sourceMap.size).toBeGreaterThan(0);
    expect(sourceMap.has('tools/run-ci-parallel.mjs')).toBe(true);
    expect(auditSingleHostSourceSurface(sourceMap)).toEqual([]);
    expect(auditRetiredPaths(RETIRED_PATHS, (rel) => existsSync(join(REPO_ROOT, rel)))).toEqual([]);

    const verifyExportsMjs = readRepoText('crates/fs01-wasm/verify-exports.mjs');
    const bindingsRs = readRepoText('crates/fs01-wasm/src/bindings.rs');
    const adapterTs = readRepoText('apps/web/src/runtime/wasm/adapter.ts');
    const bgDts = readRepoText('apps/web/src/runtime/wasm/fs01-wasm-bg.d.ts');
    expect(auditSlimWasmExportsContract(verifyExportsMjs, bindingsRs, adapterTs, bgDts)).toEqual([]);

    const tauriConfJson = readRepoText('apps/desktop/src-tauri/tauri.conf.json');
    expect(auditTauriDesktopConfig(tauriConfJson)).toEqual([]);
    const rootPkgText = readRepoText('package.json');
    const runCiParallelMjs = readRepoText('tools/run-ci-parallel.mjs');
    const verifyR5DesktopMjs = readRepoText('tools/verify-r5-desktop.mjs');
    expect(
      auditDesktopRustCiAndLints(
        readRepoText('apps/desktop/src-tauri/Cargo.toml'),
        rootPkgText,
        readRepoText('.github/workflows/ci.yml'),
      ),
    ).toEqual([]);
    expect(
      auditParallelCiOrchestratorContract(rootPkgText, runCiParallelMjs, verifyR5DesktopMjs),
    ).toEqual([]);

    const workerRegressed = new Map([
      [
        'apps/web/src/runtime/episode-client.ts',
        `${sourceMap.get('apps/web/src/runtime/episode-client.ts') ?? ''}\nconst leaked = new Worker(new URL('./physics.worker.ts', import.meta.url));`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(workerRegressed).some(
        (e) => e.includes('apps/web/src/runtime/episode-client.ts') && e.includes('new Worker'),
      ),
    ).toBe(true);

    const ktx2AssetsNoLongerExempt = new Map([
      [
        'packages/renderer/src/assets.ts',
        `${sourceMap.get('packages/renderer/src/assets.ts') ?? ''}\nconst rogueWorker = new globalThis.SharedWorker(blobUrl);`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(ktx2AssetsNoLongerExempt).some(
        (e) => e.includes('packages/renderer/src/assets.ts') && e.includes('new SharedWorker'),
      ),
    ).toBe(true);

    const viteWorkerQueryRegressed = new Map([
      [
        'apps/web/src/main.tsx',
        `import RogueWorker from './rogue.ts?worker';\n${sourceMap.get('apps/web/src/main.tsx') ?? ''}`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(viteWorkerQueryRegressed).some(
        (e) => e.includes('apps/web/src/main.tsx') && e.includes('?worker'),
      ),
    ).toBe(true);

    const viteCoopRegressed = new Map([
      [
        'apps/web/vite.config.ts',
        `${sourceMap.get('apps/web/vite.config.ts') ?? ''}\nexport const leak = { 'Cross-Origin-Opener-Policy': 'same-origin' };`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(viteCoopRegressed).some(
        (e) => e.includes('apps/web/vite.config.ts') && e.includes('Cross-Origin-Opener-Policy'),
      ),
    ).toBe(true);

    const htmlWebmanifestRegressed = new Map([
      [
        'apps/web/index.html',
        `${sourceMap.get('apps/web/index.html') ?? ''}\n<link rel="manifest" href="/manifest.webmanifest" />`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(htmlWebmanifestRegressed).some(
        (e) => e.includes('apps/web/index.html') && e.includes('.webmanifest'),
      ),
    ).toBe(true);

    const sabRegressed = new Map([
      [
        'packages/protocol/src/index.ts',
        `${sourceMap.get('packages/protocol/src/index.ts') ?? ''}\nexport const leakedSab = new SharedArrayBuffer(64);`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(sabRegressed).some(
        (e) => e.includes('packages/protocol/src/index.ts') && e.includes('SharedArrayBuffer'),
      ),
    ).toBe(true);

    const swRegisterInApp = new Map([
      [
        'apps/web/src/main.tsx',
        `${sourceMap.get('apps/web/src/main.tsx') ?? ''}\nvoid navigator.serviceWorker.register('/sw.js');`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(swRegisterInApp).some(
        (e) => e.includes('apps/web/src/main.tsx') && e.includes('navigator.serviceWorker.register'),
      ),
    ).toBe(true);

    const swRegisterInSmokeDriver = new Map([
      [
        'apps/web/src/platform/desktop/smoke-driver.ts',
        `${sourceMap.get('apps/web/src/platform/desktop/smoke-driver.ts') ?? ''}\nvoid navigator.serviceWorker.register('/sw.js');`,
      ],
    ]);
    expect(
      auditSingleHostSourceSurface(swRegisterInSmokeDriver).some(
        (e) => e.includes('smoke-driver.ts') && e.includes('navigator.serviceWorker.register'),
      ),
    ).toBe(true);

    expect(
      auditRetiredPaths(RETIRED_PATHS, (rel) => rel === 'apps/web/public/sw.js').some((e) =>
        e.includes('apps/web/public/sw.js'),
      ),
    ).toBe(true);

    const wasmAdapterDriftRegressed = `${adapterTs}\nexport interface Extra { noop(): void }`.replace(
      'run_self_tests(inputJson: string, stepHz?: number | null, seed?: number | null): string;',
      'run_self_tests(inputJson: string, stepHz?: number | null, seed?: number | null): string;\n  rogue_export(): void;',
    );
    expect(
      auditSlimWasmExportsContract(verifyExportsMjs, bindingsRs, wasmAdapterDriftRegressed, bgDts).some((e) =>
        e.includes('rogue_export'),
      ),
    ).toBe(true);

    const wasmUnallowlistedExportErrors = auditSlimWasmExportsContract(
      verifyExportsMjs.replace("'run_self_tests',", "'run_self_tests',\n  'rogue_wasm_export',"),
      `${bindingsRs}\n#[wasm_bindgen(js_name = rogue_wasm_export)]\npub fn wasm_rogue_wasm_export() {}`,
      adapterTs.replace(
        'run_self_tests(inputJson: string, stepHz?: number | null, seed?: number | null): string;',
        'run_self_tests(inputJson: string, stepHz?: number | null, seed?: number | null): string;\n  rogue_wasm_export(): void;',
      ),
      bgDts.replace(
        'export function init(): number;',
        'export function init(): number;\n  export function rogue_wasm_export(): void;',
      ),
    );
    expect(
      wasmUnallowlistedExportErrors.some(
        (e) => e.includes('rogue_wasm_export') && e.includes('explicit production responsibility allowlist'),
      ),
    ).toBe(true);

    const wasmMissingForbiddenRegressed = verifyExportsMjs.replace(/\s*'run_sweep',\r?\n/, '\n');
    expect(
      auditSlimWasmExportsContract(wasmMissingForbiddenRegressed, bindingsRs, adapterTs, bgDts).some((e) =>
        e.includes('run_sweep'),
      ),
    ).toBe(true);

    const strippedWorkerCspConf = tauriConfJson.replace(" worker-src 'self' blob:;", '');
    expect(
      auditTauriDesktopConfig(strippedWorkerCspConf).some((e) => e.includes("worker-src 'self' blob:")),
    ).toBe(true);

    const strippedStyleSrcDisableConf = tauriConfJson.replace('["style-src"]', '[]');
    expect(
      auditTauriDesktopConfig(strippedStyleSrcDisableConf).some((e) =>
        e.includes('dangerousDisableAssetCspModification'),
      ),
    ).toBe(true);

    const macosTargetConf = tauriConfJson.replace('["deb", "nsis"]', '["deb", "nsis", "dmg"]');
    expect(
      auditTauriDesktopConfig(macosTargetConf).some((e) => e.includes('bundle.targets')),
    ).toBe(true);

    const runCiWorkerRegressed = new Map([
      [
        'tools/run-ci-parallel.mjs',
        `${runCiParallelMjs}\nconst rogueWorker = new Worker(new URL('./worker.mjs', import.meta.url));\nconst rogueShared = new SharedWorker('./s.mjs');\nconst rogueSab = new SharedArrayBuffer(16);`,
      ],
    ]);
    const runCiSurfaceErrors = auditSingleHostSourceSurface(runCiWorkerRegressed);
    expect(runCiSurfaceErrors.some((e) => e.includes('tools/run-ci-parallel.mjs') && e.includes('new Worker'))).toBe(true);
    expect(runCiSurfaceErrors.some((e) => e.includes('tools/run-ci-parallel.mjs') && e.includes('new SharedWorker'))).toBe(true);
    expect(runCiSurfaceErrors.some((e) => e.includes('tools/run-ci-parallel.mjs') && e.includes('SharedArrayBuffer'))).toBe(true);

    const oldCiPkgText = JSON.stringify({
      scripts: {
        ci: EXPECTED_CI_SERIAL_SCRIPT,
      },
    });
    const oldCiErrors = auditParallelCiOrchestratorContract(oldCiPkgText, runCiParallelMjs, verifyR5DesktopMjs);
    expect(oldCiErrors.some((e) => e.includes('package.json#scripts.ci'))).toBe(true);
    expect(oldCiErrors.some((e) => e.includes('package.json#scripts["ci:serial"]'))).toBe(true);

    const gitCheckoutShellRegressed = `${runCiParallelMjs}\nconst bad = 'git checkout -- apps/desktop/src-tauri/permissions/autogenerated/default.toml';`;
    expect(
      auditParallelCiOrchestratorContract(rootPkgText, gitCheckoutShellRegressed, verifyR5DesktopMjs).some((e) =>
        e.includes('git checkout --'),
      ),
    ).toBe(true);

    const gitCheckoutArgsRegressed = `${runCiParallelMjs}\nconst badArgs = ['checkout', '--', 'default.toml'];`;
    expect(
      auditParallelCiOrchestratorContract(rootPkgText, gitCheckoutArgsRegressed, verifyR5DesktopMjs).some((e) =>
        e.includes('git checkout --'),
      ),
    ).toBe(true);

    const missingReusePredicateR5 = verifyR5DesktopMjs.replaceAll('shouldReuseExistingReleaseBinary', 'legacyReuse');
    expect(
      auditParallelCiOrchestratorContract(rootPkgText, runCiParallelMjs, missingReusePredicateR5).some((e) =>
        e.includes('shouldReuseExistingReleaseBinary'),
      ),
    ).toBe(true);
  });

  it('Lock 10: enforces zero dead public exports across @fs01/protocol, @fs01/oscilloscope, and @fs01/renderer via active consumer reachability', () => {
    const repoSources = readWorkspaceSourceMap(LOCK10_ACTIVE_CONSUMER_ROOTS);
    expect(auditCrossPackagePublicExportReachability(repoSources)).toEqual([]);

    const deadValueName = '__LOCK10_SYNTHETIC_DEAD_EXPORT__';
    const deadTypeName = '__LOCK10_SYNTHETIC_DEAD_TYPE__';
    const protocolIndexPath = 'packages/protocol/src/index.ts';
    const protocolIndexOriginal = repoSources.get(protocolIndexPath) ?? '';
    const injectedProtocolIndex = `${protocolIndexOriginal}\nexport const ${deadValueName} = 42;\nexport type ${deadTypeName} = { readonly orphan: true };\n`;

    const deadInjectedSources = new Map(repoSources);
    deadInjectedSources.set(protocolIndexPath, injectedProtocolIndex);
    deadInjectedSources.set(
      'packages/protocol/test/synthetic-self-ref.test.ts',
      `import { ${deadValueName}, type ${deadTypeName} } from '@fs01/protocol';\nexport const v: ${deadTypeName} = { orphan: ${deadValueName} > 0 };`,
    );
    deadInjectedSources.set(
      'apps/web/test/synthetic-web-test-ref.test.ts',
      `import { ${deadValueName}, type ${deadTypeName} } from '@fs01/protocol';\nexport const v: ${deadTypeName} = { orphan: ${deadValueName} > 0 };`,
    );
    deadInjectedSources.set(
      'packages/protocol/src/__synthetic_internal_ref__.ts',
      `import { ${deadValueName}, type ${deadTypeName} } from '@fs01/protocol';\nexport const v: ${deadTypeName} = { orphan: ${deadValueName} > 0 };`,
    );

    const deadOrphans = auditCrossPackagePublicExportReachability(deadInjectedSources);
    expect(deadOrphans).toContain(`@fs01/protocol: ${deadValueName}`);
    expect(deadOrphans).toContain(`@fs01/protocol: ${deadTypeName}`);

    const partiallyConsumedSources = new Map(deadInjectedSources);
    partiallyConsumedSources.set(
      'apps/web/src/__synthetic_active_consumer__.ts',
      `import { ${deadValueName} } from '@fs01/protocol';\nexport const used = ${deadValueName};`,
    );
    const remainingOrphans = auditCrossPackagePublicExportReachability(partiallyConsumedSources);
    expect(remainingOrphans).not.toContain(`@fs01/protocol: ${deadValueName}`);
    expect(remainingOrphans).toContain(`@fs01/protocol: ${deadTypeName}`);
  });

  it('Lock 11: forbids speculative sleep threads, setInterval polling, and un-allowlisted setTimeout workarounds across Rust and TS/TSX production code', () => {
    const rustRoots = collectLock11RustSourceRoots();
    for (const expectedRoot of [
      'apps/desktop/src-tauri/src',
      'crates/fs01-math/src',
      'crates/fs01-physics/src',
      'crates/fs01-wasm/src',
      'crates/fs01-parity-cli/src',
    ]) {
      expect(rustRoots, `expected Rust source root ${expectedRoot}`).toContain(expectedRoot);
    }

    const rustSources = readWorkspaceRustSourceMap(rustRoots);
    for (const rootRel of rustRoots) {
      const count = [...rustSources.keys()].filter((rel) => rel.startsWith(`${rootRel}/`)).length;
      expect(count, `expected .rs files under ${rootRel}`).toBeGreaterThan(0);
    }
    expect(auditRustProductionSleepCalls(rustSources)).toEqual([]);

    const tsSources = readWorkspaceSourceMap(LOCK11_TS_SOURCE_ROOTS);
    for (const rootRel of LOCK11_TS_SOURCE_ROOTS) {
      const count = [...tsSources.keys()].filter((rel) => rel.startsWith(`${rootRel}/`)).length;
      expect(count, `expected TS/TSX files under ${rootRel}`).toBeGreaterThan(0);
    }
    expect(auditTsProductionTimerCalls(tsSources)).toEqual([]);

    const libPath = 'apps/desktop/src-tauri/src/lib.rs';
    const libOriginal = rustSources.get(libPath) ?? '';
    const libRegressed = new Map(rustSources);
    libRegressed.set(
      libPath,
      libOriginal.replace(
        '#[cfg(test)]',
        `fn __lock11_regressed_reveal__(app_handle: &AppHandle) {\n    std::thread::spawn(move || { std::thread::sleep(std::time::Duration::from_millis(2500)); reveal_main_window_once(&app_handle); });\n}\n\n#[cfg(test)]`,
      ),
    );
    const libViolations = auditRustProductionSleepCalls(libRegressed);
    expect(
      libViolations.some(
        (msg) =>
          msg.includes(libPath)
          && msg.includes('fs01_report_milestone')
          && msg.includes('fs01-first-frame-fence')
          && !msg.includes('PageLoadEvent::Finished'),
      ),
    ).toBe(true);

    const physicsPath = 'crates/fs01-physics/src/episode/runner.rs';
    expect(rustSources.has(physicsPath)).toBe(true);
    const physicsOriginal = rustSources.get(physicsPath) ?? '';
    const physicsRegressed = new Map(rustSources);
    physicsRegressed.set(
      physicsPath,
      `fn __lock11_crate_sleep__() { std::thread::sleep(Duration::from_millis(10)); }\n${physicsOriginal}`,
    );
    expect(
      auditRustProductionSleepCalls(physicsRegressed).some((msg) => msg.includes(physicsPath)),
    ).toBe(true);

    const slash = '/';
    const libNonProductionExempt = new Map(rustSources);
    libNonProductionExempt.set(
      libPath,
      `${libOriginal}\n${slash}${slash} std::thread::sleep(Duration::from_millis(2500));\nconst __LOCK11_STR__: &str = "std::thread::sleep(Duration::from_millis(2500))";\n#[cfg(test)]\nmod __lock11_unit_only__ {\n    fn t() { std::thread::sleep(std::time::Duration::from_millis(1)); }\n}\n`,
    );
    expect(auditRustProductionSleepCalls(libNonProductionExempt)).toEqual([]);

    const recoveryPath = 'apps/desktop/src-tauri/src/webview_recovery.rs';
    const recoveryTightened = new Map(rustSources);
    recoveryTightened.set(
      recoveryPath,
      (rustSources.get(recoveryPath) ?? '').replace('std::thread::sleep(REBUILD_RETRY_DELAY);', '();'),
    );
    expect(
      auditRustProductionSleepCalls(recoveryTightened).some(
        (msg) => msg.includes(recoveryPath) && msg.includes('LOCK11_ALLOWED_RUST_SLEEP_COUNTS'),
      ),
    ).toBe(true);

    const rigPanePath = 'apps/web/src/ui/components/RigStagePane.tsx';
    const rigPaneRegressed = new Map(tsSources);
    rigPaneRegressed.set(
      rigPanePath,
      `${tsSources.get(rigPanePath) ?? ''}\nexport function __lock11_probe__(showOverlay: () => void) { setTimeout(() => showOverlay(), 2500); }\n`,
    );
    const rigPaneViolations = auditTsProductionTimerCalls(rigPaneRegressed);
    expect(
      rigPaneViolations.some(
        (msg) =>
          msg.includes(rigPanePath)
          && msg.includes('createDelayedBusy')
          && msg.includes('causal lifecycle receipts')
          && msg.includes('waitForVisiblePaintCommit')
          && !msg.includes('PageLoadEvent::Finished'),
      ),
    ).toBe(true);

    const virtualBudgetPath = 'apps/web/src/app/composition/__lock11_virtual_budget__.ts';
    const virtualBudgetPolicy: Readonly<Record<string, Lock11TsTimerDutyBudget>> = {
      [virtualBudgetPath]: {
        uiCosmeticAndResourceCleanup: 1,
      },
    };
    const virtualBudgetCounts = deriveLock11AllowedTsCounts(virtualBudgetPolicy);

    const virtualBudgetOverflow = new Map<string, string>([
      [
        virtualBudgetPath,
        `export function run(): void {\n  setTimeout(() => {}, 10);\n  window.setTimeout(() => {}, 100);\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        virtualBudgetOverflow,
        virtualBudgetCounts,
        virtualBudgetPolicy,
        {},
        0,
      ).some((msg) => msg.includes(virtualBudgetPath) && msg.includes('budget 1')),
    ).toBe(true);

    const virtualBudgetTightened = new Map<string, string>([
      [virtualBudgetPath, `export function run(): void {}\n`],
    ]);
    expect(
      auditTsProductionTimerCalls(
        virtualBudgetTightened,
        virtualBudgetCounts,
        virtualBudgetPolicy,
        {},
        0,
      ).some(
        (msg) =>
          msg.includes(virtualBudgetPath) && msg.includes('LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS'),
      ),
    ).toBe(true);

    const episodeClientPath = 'apps/web/src/runtime/episode-client.ts';
    const intervalRegressed = new Map(tsSources);
    intervalRegressed.set(
      episodeClientPath,
      `${tsSources.get(episodeClientPath) ?? ''}\nexport function __lock11_interval__() { globalThis.setInterval(() => {}, 250); }\n`,
    );
    expect(
      auditTsProductionTimerCalls(intervalRegressed).some(
        (msg) => msg.includes(episodeClientPath) && msg.includes('setInterval'),
      ),
    ).toBe(true);

    const parkTimeoutRegressed = new Map(rustSources);
    parkTimeoutRegressed.set(
      libPath,
      libOriginal.replace(
        '#[cfg(test)]',
        `fn __lock11_park_timeout__() { std::thread::park_timeout(std::time::Duration::from_millis(50)); }\n\n#[cfg(test)]`,
      ),
    );
    expect(
      auditRustProductionSleepCalls(parkTimeoutRegressed).some((msg) => msg.includes(libPath)),
    ).toBe(true);

    expect(
      auditLock11RustPolicyInvariants({
        ...LOCK11_ALLOWED_RUST_SLEEP_COUNTS,
        'apps/desktop/src-tauri/src/lib.rs': 1,
      }).some((msg) => msg.includes('lib.rs') && msg.includes('sacred zero-sleep Rust zone')),
    ).toBe(true);

    const machineSacredZonePolicy: Record<string, Lock11TsTimerDutyBudget> = {
      ...LOCK11_TS_SETTIMEOUT_POLICY,
      'apps/web/src/domain/machines/presentation-machine.ts': {
        reverseDeadmanWatchdog: 1,
      },
    };
    expect(
      auditLock11TsPolicyInvariants(machineSacredZonePolicy).some(
        (msg) => msg.includes('presentation-machine.ts') && msg.includes('sacred zero-timer zone'),
      ),
    ).toBe(true);

    const tsxSacredZonePolicy: Record<string, Lock11TsTimerDutyBudget> = {
      ...LOCK11_TS_SETTIMEOUT_POLICY,
      'apps/web/src/ui/components/RigStagePane.tsx': {
        uiCosmeticAndResourceCleanup: 1,
      },
    };
    expect(
      auditLock11TsPolicyInvariants(tsxSacredZonePolicy).some(
        (msg) => msg.includes('RigStagePane.tsx') && msg.includes('sacred zero-timer zone'),
      ),
    ).toBe(true);

    const newLegacyDebtPolicy: Record<string, Lock11TsTimerDutyBudget> = {
      ...LOCK11_TS_SETTIMEOUT_POLICY,
      'apps/web/src/app/composition/platform-ports.ts': {
        legacyLifecycleDebt: 1,
      },
    };
    expect(
      auditLock11TsPolicyInvariants(newLegacyDebtPolicy).some(
        (msg) => msg.includes('platform-ports.ts') && msg.includes('new legacyLifecycleDebt entry is forbidden'),
      ),
    ).toBe(true);

    const cameraMachinePath = 'apps/web/src/domain/machines/camera-machine.ts';
    const typeOnlyTimerRef = new Map(tsSources);
    typeOnlyTimerRef.set(
      cameraMachinePath,
      `${tsSources.get(cameraMachinePath) ?? ''}\nexport type __Lock11TypeOnlyHandle = ReturnType<typeof setTimeout> | null;\n`,
    );
    expect(auditTsProductionTimerCalls(typeOnlyTimerRef)).toEqual([]);

    const aliasRegressed = new Map(tsSources);
    aliasRegressed.set(
      cameraMachinePath,
      `${tsSources.get(cameraMachinePath) ?? ''}\nexport function __lock11_alias__() { const defer = globalThis.setTimeout; const { setInterval: poll } = globalThis; const bound = setTimeout.bind(globalThis); return [defer, poll, bound]; }\n`,
    );
    const aliasErrors = auditTsProductionTimerCalls(aliasRegressed);
    expect(
      aliasErrors.filter((msg) => msg.includes(cameraMachinePath) && msg.includes('forbids aliasing')).length,
    ).toBe(3);

    const virtualForwardPath = 'apps/web/src/app/composition/__lock11_virtual_forward__.ts';
    const virtualLegacyPolicy: Readonly<Record<string, Lock11TsTimerDutyBudget>> = {
      [virtualForwardPath]: {
        legacyLifecycleDebt: 1,
      },
    };
    const virtualLegacyCounts = deriveLock11AllowedTsCounts(virtualLegacyPolicy);
    const virtualLegacyCeilings: Readonly<Record<string, number>> = {
      [virtualForwardPath]: 1,
    };

    const forwardStateInBudgetedTimer = new Map<string, string>([
      [
        virtualForwardPath,
        `export function boot(setViewportMounted: (v: boolean) => void, onViewportMounted: () => void, invoke: () => void): void {\n  setTimeout(() => { setViewportMounted(true); onViewportMounted(); invoke(); }, 20);\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        forwardStateInBudgetedTimer,
        virtualLegacyCounts,
        virtualLegacyPolicy,
        virtualLegacyCeilings,
        1,
      ).some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('forbids driving forward readiness/presentation/milestone transitions')
          && msg.includes('setViewportMounted'),
      ),
    ).toBe(true);

    const commitReceiptInTimer = new Map<string, string>([
      [
        virtualForwardPath,
        `export function reveal(machine: { commitReceipt: (r: { targetId: string; epoch: number; frameToken: string }) => void }): void {\n  setTimeout(() => machine.commitReceipt({ targetId: 'rig', epoch: 1, frameToken: 'f1' }), 10);\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        commitReceiptInTimer,
        virtualLegacyCounts,
        virtualLegacyPolicy,
        virtualLegacyCeilings,
        1,
      ).some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('forbids driving forward readiness/presentation/milestone transitions')
          && msg.includes('commitReceipt'),
      ),
    ).toBe(true);

    const presentationSymbolsInTimer = new Map<string, string>([
      [
        virtualForwardPath,
        `export function reveal(machine: { beginUnveil: (r: unknown) => void; activateTarget: (id: string) => void }, onFirstFrameFenceReady: () => void): void {\n  setTimeout(() => { machine.beginUnveil({}); machine.activateTarget('rig'); onFirstFrameFenceReady(); }, 10);\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        presentationSymbolsInTimer,
        virtualLegacyCounts,
        virtualLegacyPolicy,
        virtualLegacyCeilings,
        1,
      ).some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('activateTarget')
          && msg.includes('beginUnveil')
          && msg.includes('onFirstFrameFenceReady'),
      ),
    ).toBe(true);

    const objectMethodWrapperTimer = new Map<string, string>([
      [
        virtualForwardPath,
        `export function mount(machine: { commitReceipt: (r: unknown) => void; beginUnveil: (r: unknown) => void }, onFirstFrameFenceReady: () => void): void {\n  const controller = {\n    finishUnveil() { machine.commitReceipt({}); },\n    triggerFence: () => { onFirstFrameFenceReady(); },\n  };\n  setTimeout(() => { controller.finishUnveil(); controller.triggerFence(); }, 10);\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        objectMethodWrapperTimer,
        virtualLegacyCounts,
        virtualLegacyPolicy,
        virtualLegacyCeilings,
        1,
      ).some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('forbids driving forward readiness/presentation/milestone transitions')
          && msg.includes('commitReceipt')
          && msg.includes('onFirstFrameFenceReady'),
      ),
    ).toBe(true);

    const classMethodWrapperTimer = new Map<string, string>([
      [
        virtualForwardPath,
        `class LifecycleBridge {\n  constructor(private readonly machine: { beginUnveil: (r: unknown) => void; activateTarget: (id: string) => void }) {}\n  promoteReady() { this.machine.beginUnveil({}); }\n  activateLater = () => { this.machine.activateTarget('rig'); };\n  run() {\n    setTimeout(() => { this.promoteReady(); this.activateLater(); }, 10);\n  }\n}\nexport { LifecycleBridge };\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        classMethodWrapperTimer,
        virtualLegacyCounts,
        virtualLegacyPolicy,
        virtualLegacyCeilings,
        1,
      ).some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('forbids driving forward readiness/presentation/milestone transitions')
          && msg.includes('activateTarget')
          && msg.includes('beginUnveil'),
      ),
    ).toBe(true);

    const forwardStateViaPaintHelper = new Map<string, string>([
      [
        virtualForwardPath,
        `export function deferPaint(scheduleAfterNextPaint: (fn: () => void, ms: number) => void, deferAfterSpinnerPaintOrHidden: (fn: () => void) => void, framePresented: () => void, machine: { commitReceipt: (r: unknown) => void }): void {\n  scheduleAfterNextPaint(() => framePresented(), 20);\n  deferAfterSpinnerPaintOrHidden(() => machine.commitReceipt({}));\n}\n`,
      ],
    ]);
    const paintHelperErrors = auditTsProductionTimerCalls(forwardStateViaPaintHelper, {}, {}, {}, 0);
    expect(
      paintHelperErrors.some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('forbids driving forward readiness/presentation/milestone transitions')
          && msg.includes('framePresented'),
      ),
    ).toBe(true);
    expect(
      paintHelperErrors.some(
        (msg) =>
          msg.includes(virtualForwardPath)
          && msg.includes('forbids driving forward readiness/presentation/milestone transitions')
          && msg.includes('commitReceipt'),
      ),
    ).toBe(true);

    const validVisiblePaintCommit = new Map<string, string>([
      [
        virtualForwardPath,
        `export function commitVisible(waitForVisiblePaintCommit: (hooks: { onBeforePaintInRaf: () => boolean; onPaintCommitted: () => void; onAbortedBeforeCommit?: () => void }) => void, machine: { beginUnveil: (r: unknown) => void; commitReceipt: (r: unknown) => void; cancelUnveil: (e: number) => void }): void {\n  waitForVisiblePaintCommit({\n    onBeforePaintInRaf: () => { machine.beginUnveil({}); return true; },\n    onPaintCommitted: () => { machine.commitReceipt({}); },\n    onAbortedBeforeCommit: () => { machine.cancelUnveil(1); },\n  });\n}\n`,
      ],
    ]);
    expect(auditTsProductionTimerCalls(validVisiblePaintCommit, {}, {}, {}, 0)).toEqual([]);

    const misusedVisiblePaintCommit = new Map<string, string>([
      [
        virtualForwardPath,
        `export function badVisible(waitForVisiblePaintCommit: (hooks: unknown) => void, machine: { commitReceipt: (r: unknown) => void; beginUnveil: (r: unknown) => void }, setAppReady: (v: boolean) => void): void {\n  waitForVisiblePaintCommit(() => machine.commitReceipt({}));\n  waitForVisiblePaintCommit({ onBeforePaintInRaf: () => { machine.commitReceipt({}); return true; }, onPaintCommitted: () => { setAppReady(true); } });\n  waitForVisiblePaintCommit({ onPaintCommitted: () => { machine.commitReceipt({}); } });\n}\n`,
      ],
    ]);
    const misusedVisibleErrors = auditTsProductionTimerCalls(misusedVisiblePaintCommit, {}, {}, {}, 0);
    expect(misusedVisibleErrors.length).toBe(3);
    expect(misusedVisibleErrors.some((msg) => msg.includes('commitReceipt'))).toBe(true);
    expect(misusedVisibleErrors.some((msg) => msg.includes('setAppReady'))).toBe(true);

    const virtualWatchdogPath = 'apps/web/src/platform/desktop/__lock11_virtual_watchdog__.ts';
    const virtualWatchdogPolicy: Readonly<Record<string, Lock11TsTimerDutyBudget>> = {
      [virtualWatchdogPath]: {
        reverseDeadmanWatchdog: 1,
      },
    };
    const virtualWatchdogCounts = deriveLock11AllowedTsCounts(virtualWatchdogPolicy);
    const watchdogForwardResolve = new Map<string, string>([
      [
        virtualWatchdogPath,
        `export function withInvokeTimeout<T>(timeoutMs: number): Promise<T> {\n  return new Promise<T>((resolve) => {\n    let settled = false;\n    const timer = setTimeout(() => { if (settled) return; settled = true; resolve(undefined as unknown as T); }, timeoutMs);\n    void timer;\n  });\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        watchdogForwardResolve,
        virtualWatchdogCounts,
        virtualWatchdogPolicy,
        {},
        0,
      ).some(
        (msg) =>
          msg.includes(virtualWatchdogPath)
          && msg.includes('reverseDeadmanWatchdog setTimeout callback must fail-closed'),
      ),
    ).toBe(true);

    const virtualDrainPath = 'packages/renderer/src/__lock11_virtual_drain__.ts';
    const virtualDrainPolicy: Readonly<Record<string, Lock11TsTimerDutyBudget>> = {
      [virtualDrainPath]: {
        boundedDisposalDrain: 2,
      },
    };
    const virtualDrainCounts = deriveLock11AllowedTsCounts(virtualDrainPolicy);
    const validDisposalDrainEngine = new Map<string, string>([
      [
        virtualDrainPath,
        `export class VirtualEngine {\n  private static disposeRendererGracefully(pending: Promise<void>): Promise<void> {\n    let timerId: ReturnType<typeof setTimeout> | null = null;\n    const timeoutPromise = new Promise<void>((resolve) => {\n      timerId = setTimeout(resolve, 500);\n    });\n    return Promise.race([pending, timeoutPromise]).finally(() => {\n      if (timerId !== null) clearTimeout(timerId);\n    });\n  }\n  dispose(pending: Promise<void>): Promise<void> {\n    let timerId: ReturnType<typeof setTimeout> | null = null;\n    const timeoutDrain = new Promise<void>((resolve) => {\n      timerId = setTimeout(resolve, 500);\n    });\n    return Promise.race([pending, timeoutDrain]).then(() => {\n      if (timerId !== null) clearTimeout(timerId);\n    });\n  }\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        validDisposalDrainEngine,
        virtualDrainCounts,
        virtualDrainPolicy,
        {},
        0,
      ),
    ).toEqual([]);

    const invalidDisposalDrainBlindSleep = new Map<string, string>([
      [
        virtualDrainPath,
        `export class VirtualEngine {\n  async rebuildRendererLocked(): Promise<void> {\n    await new Promise((resolve) => setTimeout(resolve, 50));\n  }\n  dispose(): Promise<void> {\n    return new Promise((resolve) => setTimeout(resolve, 50));\n  }\n}\n`,
      ],
    ]);
    expect(
      auditTsProductionTimerCalls(
        invalidDisposalDrainBlindSleep,
        virtualDrainCounts,
        virtualDrainPolicy,
        {},
        0,
      ).some(
        (msg) =>
          msg.includes(virtualDrainPath)
          && msg.includes('boundedDisposalDrain setTimeout callback must be a raced void drain resolve'),
      ),
    ).toBe(true);
  });

  it('Lock 12: enforces PR-3 CI DAG acyclicity, wave isolation, desktop-smoke ordering, serial coverage, and fresh release binary guard', async () => {
    expect(WEB_HEAVY_TEST_FILES).not.toContain('test/ci-orchestration-isolation.test.ts');

    type DagStep = {
      readonly cmd: string;
      readonly args: readonly string[];
      readonly envAdd?: Readonly<Record<string, string>>;
      readonly envDelete?: readonly string[];
    };
    type DagTask = {
      readonly id: string;
      readonly deps: readonly string[];
      readonly cpuSlots: number;
      readonly memMb: number;
      readonly chromeSlots: number;
      readonly phase: string;
      readonly mutexGroup?: string;
      readonly exclusive?: boolean;
      readonly steps?: readonly DagStep[];
    };

    const runCiParallelUrl = new URL('../../../tools/run-ci-parallel.mjs', import.meta.url).href;
    const ciParallel = (await import(runCiParallelUrl)) as {
      HARNESS_ISOLATED_DIST_REL: string;
      WAVE1_RUST_THREAD_ENV: Readonly<Record<string, string>>;
      CI_DAG_TASKS: readonly DagTask[];
      expandTaskDeps: (task: DagTask, tasks?: readonly DagTask[]) => readonly string[];
      computeResourceBudgets: (options?: {
        cpuCount?: number;
        totalMemMb?: number;
        parallelCargo?: boolean;
      }) => {
        cpuBudget: number;
        memBudgetMb: number;
        chromeBudget: number;
        enableCargoMutex: boolean;
      };
      planCiSchedule: (options?: {
        tasks?: readonly DagTask[];
        cpuBudget?: number;
        memBudgetMb?: number;
        chromeBudget?: number;
        enableCargoMutex?: boolean;
        durationsMs?: Readonly<Record<string, number>>;
      }) => {
        ok: boolean;
        cycle: readonly string[] | null;
        deadlock: boolean;
        order: readonly string[];
        timeline: ReadonlyArray<{ id: string; startMs: number; endMs: number }>;
        maxConcurrentChrome: number;
        maxConcurrentCpu: number;
        maxConcurrentMemMb: number;
      };
      verifySerialCoverage: (options: {
        packageJson: { scripts?: Record<string, string> };
        tasks?: readonly DagTask[];
      }) => { ok: boolean; missing: readonly string[]; covered: readonly string[] };
      restoreAutogeneratedPermissionsSnapshot: (options: {
        permissionsDir: string;
        defaultTomlSnapshot: Buffer | null;
      }) => { removedSmokeFile: boolean; restoredDefaultToml: boolean };
    };

    const r5VerifierUrl = new URL('../../../tools/verify-r5-desktop.mjs', import.meta.url).href;
    const r5Verifier = (await import(r5VerifierUrl)) as {
      shouldReuseExistingReleaseBinary: (options?: {
        debPath?: string | null;
        binaryExists?: boolean;
      }) => boolean;
    };

    const collectUpstream = (taskId: string, tasks: readonly DagTask[]): Set<string> => {
      const byId = new Map(tasks.map((task) => [task.id, task] as const));
      const visited = new Set<string>();
      const stack: string[] = [];
      const start = byId.get(taskId);
      if (!start) return visited;
      for (const dep of ciParallel.expandTaskDeps(start, tasks)) {
        stack.push(dep);
      }
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const depTask = byId.get(cur);
        if (depTask) {
          for (const nextDep of ciParallel.expandTaskDeps(depTask, tasks)) {
            if (!visited.has(nextDep)) stack.push(nextDep);
          }
        }
      }
      return visited;
    };

    const auditCiDagStructure = (
      tasks: readonly DagTask[],
      rootPkg: { scripts?: Record<string, string> },
    ): string[] => {
      const errors: string[] = [];
      const byId = new Map(tasks.map((task) => [task.id, task] as const));
      const durationsMs: Record<string, number> = {};
      for (const task of tasks) {
        durationsMs[task.id] = 1000;
      }

      for (const cpuCount of [4, 8, 20] as const) {
        for (const totalMemMb of [9930, 32_768] as const) {
          const budgets = ciParallel.computeResourceBudgets({ cpuCount, totalMemMb, parallelCargo: false });
          const planned = ciParallel.planCiSchedule({
            tasks,
            cpuBudget: budgets.cpuBudget,
            memBudgetMb: budgets.memBudgetMb,
            chromeBudget: budgets.chromeBudget,
            enableCargoMutex: budgets.enableCargoMutex,
            durationsMs,
          });
          if (!planned.ok || planned.deadlock || (planned.cycle && planned.cycle.length > 0)) {
            errors.push(`planCiSchedule failed for cpu=${cpuCount} mem=${totalMemMb}`);
          }
          if (totalMemMb < 16_000 && planned.maxConcurrentChrome > 2) {
            errors.push(`planCiSchedule exceeded 2 concurrent Chrome slots on < 16 GiB host (got ${planned.maxConcurrentChrome})`);
          }
        }
      }

      for (const task of tasks) {
        if (task.id === 'ci:docs') continue;
        if (!collectUpstream(task.id, tasks).has('ci:docs')) {
          errors.push(`CI_DAG_TASKS: "${task.id}" must be downstream of "ci:docs"`);
        }
      }

      if (!collectUpstream('ci:r3:browser', tasks).has('ci:r2')) {
        errors.push('CI_DAG_TASKS: "ci:r3:browser" must be downstream of "ci:r2"');
      }

      for (const tauriId of ['rust:desktop-lint-and-test', 'ci:r5:desktop-bundled'] as const) {
        if (!collectUpstream(tauriId, tasks).has('ci:r3:unit')) {
          errors.push(`CI_DAG_TASKS: "${tauriId}" must be downstream of "ci:r3:unit"`);
        }
      }

      const webBuild = byId.get('web:build-isolated');
      const desktopBuildStep = (webBuild?.steps ?? []).find(
        (step) => step.cmd === 'pnpm' && step.args.includes('build:desktop'),
      );
      if (
        !desktopBuildStep
        || desktopBuildStep.envAdd?.VITE_FS01_TAURI_BUILD !== '1'
        || !(desktopBuildStep.envDelete ?? []).includes('VITE_FS01_HARNESS')
        || !(desktopBuildStep.envDelete ?? []).includes('VITE_FS01_DESKTOP_SMOKE')
      ) {
        errors.push(
          'CI_DAG_TASKS: web:build-isolated build:desktop step must set VITE_FS01_TAURI_BUILD=1 and delete VITE_FS01_HARNESS + VITE_FS01_DESKTOP_SMOKE',
        );
      }

      const desktopRustSteps = byId.get('rust:desktop-lint-and-test')?.steps ?? [];
      const smokeClippyIdx = desktopRustSteps.findIndex(
        (step) => step.cmd === 'cargo' && step.args.includes('clippy') && step.args.includes('desktop-smoke'),
      );
      const smokeTestIdx = desktopRustSteps.findIndex(
        (step) => step.cmd === 'cargo' && step.args.includes('test') && step.args.includes('desktop-smoke'),
      );
      const prodClippyIdx = desktopRustSteps.findIndex(
        (step) => step.cmd === 'cargo' && step.args.includes('clippy') && !step.args.includes('desktop-smoke'),
      );
      const prodTestIdx = desktopRustSteps.findIndex(
        (step) => step.cmd === 'cargo' && step.args.includes('test') && !step.args.includes('desktop-smoke'),
      );
      if (
        smokeClippyIdx < 0
        || smokeTestIdx < 0
        || prodClippyIdx < 0
        || prodTestIdx < 0
        || Math.max(smokeClippyIdx, smokeTestIdx) >= Math.min(prodClippyIdx, prodTestIdx)
      ) {
        errors.push(
          'CI_DAG_TASKS: rust:desktop-lint-and-test must order --features desktop-smoke clippy & test strictly before default-feature clippy & test',
        );
      }

      const r4Chain = ['ci:r4:workbench', 'ci:r4:oscilloscope', 'ci:r4:sweep'] as const;
      for (const r4Id of r4Chain) {
        const node = byId.get(r4Id);
        if (!node || node.exclusive !== true || node.phase !== 'wave2-quiet') {
          errors.push(`CI_DAG_TASKS: "${r4Id}" must be marked exclusive: true in phase "wave2-quiet"`);
        }
      }
      if (!(byId.get('ci:r4:workbench')?.deps ?? []).includes('wave1:all')) {
        errors.push('CI_DAG_TASKS: "ci:r4:workbench" must depend on "wave1:all"');
      }
      if (!(byId.get('ci:r4:oscilloscope')?.deps ?? []).includes('ci:r4:workbench')) {
        errors.push('CI_DAG_TASKS: "ci:r4:oscilloscope" must depend on "ci:r4:workbench"');
      }
      if (!(byId.get('ci:r4:sweep')?.deps ?? []).includes('ci:r4:oscilloscope')) {
        errors.push('CI_DAG_TASKS: "ci:r4:sweep" must depend on "ci:r4:oscilloscope"');
      }

      const coverage = ciParallel.verifySerialCoverage({ packageJson: rootPkg, tasks });
      if (!coverage.ok || coverage.missing.length > 0) {
        errors.push(`CI_DAG_TASKS: incomplete ci:serial coverage, missing [${coverage.missing.join(', ')}]`);
      }

      return errors;
    };

    const rootPkg = JSON.parse(readRepoText('package.json')) as { scripts?: Record<string, string> };
    expect(auditCiDagStructure(ciParallel.CI_DAG_TASKS, rootPkg)).toEqual([]);

    expect(r5Verifier.shouldReuseExistingReleaseBinary({ debPath: null, binaryExists: true })).toBe(false);
    expect(r5Verifier.shouldReuseExistingReleaseBinary({ debPath: '', binaryExists: true })).toBe(false);
    expect(
      r5Verifier.shouldReuseExistingReleaseBinary({
        debPath: '/repo/apps/desktop/src-tauri/target/release/bundle/deb/fs01.deb',
        binaryExists: false,
      }),
    ).toBe(false);
    expect(
      r5Verifier.shouldReuseExistingReleaseBinary({
        debPath: '/repo/apps/desktop/src-tauri/target/release/bundle/deb/fs01.deb',
        binaryExists: true,
      }),
    ).toBe(true);

    const permTempDir = mkdtempSync(join(tmpdir(), 'fs01-lock12-perm-'));
    try {
      const initialSnapshot = Buffer.from('identifier = "default"\npermissions = ["fs01_host_info"]\n', 'utf8');
      writeFileSync(join(permTempDir, 'default.toml'), 'identifier = "mutated"\n', 'utf8');
      const restored = ciParallel.restoreAutogeneratedPermissionsSnapshot({
        permissionsDir: permTempDir,
        defaultTomlSnapshot: initialSnapshot,
      });
      expect(restored).toEqual({ removedSmokeFile: false, restoredDefaultToml: true });
      expect(readFileSync(join(permTempDir, 'default.toml')).equals(initialSnapshot)).toBe(true);
    } finally {
      rmSync(permTempDir, { recursive: true, force: true });
    }

    const swappedDesktopRustTasks = ciParallel.CI_DAG_TASKS.map((task) =>
      task.id === 'rust:desktop-lint-and-test'
        ? { ...task, steps: [...(task.steps ?? [])].reverse() }
        : task,
    );
    expect(
      auditCiDagStructure(swappedDesktopRustTasks, rootPkg).some((e) => e.includes('rust:desktop-lint-and-test')),
    ).toBe(true);

    const nonExclusiveR4Tasks = ciParallel.CI_DAG_TASKS.map((task) =>
      task.id === 'ci:r4:sweep' ? { ...task, exclusive: false } : task,
    );
    expect(
      auditCiDagStructure(nonExclusiveR4Tasks, rootPkg).some((e) => e.includes('ci:r4:sweep')),
    ).toBe(true);

    const leakyWebBuildTasks = ciParallel.CI_DAG_TASKS.map((task) =>
      task.id === 'web:build-isolated'
        ? {
            ...task,
            steps: (task.steps ?? []).map((step) =>
              step.args.includes('build:desktop') ? { ...step, envDelete: [] } : step,
            ),
          }
        : task,
    );
    expect(
      auditCiDagStructure(leakyWebBuildTasks, rootPkg).some((e) => e.includes('web:build-isolated')),
    ).toBe(true);

    const droppedLeafTasks = ciParallel.CI_DAG_TASKS.filter((task) => task.id !== 'ci:r4:sweep');
    expect(
      auditCiDagStructure(droppedLeafTasks, rootPkg).some((e) => e.includes('incomplete ci:serial coverage')),
    ).toBe(true);
  });
});

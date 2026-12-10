import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  SWEEP_METRIC_CATALOG as PROTOCOL_SWEEP_METRIC_CATALOG,
  asAlignedViewTimeSec,
  asSimTimeSec,
  computeFpsCapIntervalMs,
  toAlignedViewTimeSec,
  toSimTimeSec,
  type AlignedViewTimeSec,
  type SimTimeSec,
} from '@fs01/protocol';
import { CARPET_METRIC_CATALOG } from '@fs01/oscilloscope';
import { fpsCapToIntervalMs } from '@fs01/renderer';
import {
  BOUNDARY_NUMERIC_RANGES,
  EXCITATION_ENVELOPE_LIMITS,
  SETUP_NUMERIC_RANGES,
} from '../src/domain/machines/envelope';
import { EFFECTIVE_ZERO_SPEED_KPH } from '../src/domain/rules';
import { SWEEP_METRIC_CATALOG } from '../src/domain/sweep/catalog';
import {
  deriveWorkstationPermissions,
  deriveWorkstationSourceMode,
  type WorkspaceSurface,
  type WorkstationSourceMode,
} from '../src/domain/workstation/source-mode';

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

function resolveRelativeTsTarget(
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function findImportCycles(rootRelDir: string, includeTypeOnly: boolean): string[] {
  const rootDir = join(REPO_ROOT, rootRelDir);
  const files = walkTsFiles(rootDir);
  const fileSet = new Set(files);
  const adjacency = new Map<string, string[]>();

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const source = ts.createSourceFile(
      file,
      raw,
      ts.ScriptTarget.ESNext,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const deps: string[] = [];

    for (const stmt of source.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const clause = stmt.importClause;
        if (!includeTypeOnly) {
          if (!clause || clause.isTypeOnly) continue;
          let hasValueBinding = Boolean(clause.name);
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              hasValueBinding = true;
            } else if (ts.isNamedImports(clause.namedBindings)) {
              hasValueBinding = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
            }
          }
          if (!hasValueBinding) continue;
        }
        const target = resolveRelativeTsTarget(file, stmt.moduleSpecifier.text, fileSet);
        if (target) deps.push(target);
      } else if (
        ts.isExportDeclaration(stmt)
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        if (!includeTypeOnly && stmt.isTypeOnly) continue;
        const target = resolveRelativeTsTarget(file, stmt.moduleSpecifier.text, fileSet);
        if (target) deps.push(target);
      }
    }

    adjacency.set(file, [...new Set(deps)].sort());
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
        const chain = [...pathStack.slice(cycleStart), next].map((p) =>
          relative(rootDir, p).split(sep).join('/'),
        );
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
  it('Lock 1: proves ZERO circular imports across @fs01/oscilloscope, @fs01/protocol, and @fs01/web src', () => {
    expect(findImportCycles('packages/protocol/src', false)).toEqual([]);
    expect(findImportCycles('packages/oscilloscope/src', false)).toEqual([]);
    expect(findImportCycles('packages/oscilloscope/src', true)).toEqual([]);
    expect(findImportCycles('apps/web/src', false)).toEqual([]);
    expect(findImportCycles('apps/web/src', true)).toEqual([]);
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
    const rustConfig = readRepoText('crates/fs01-physics/src/config.rs');
    const minGripMatch = rustConfig.match(/pub const MIN_SURFACE_GRIP:\s*Scalar\s*=\s*([0-9.]+)\s*;/);
    const aeroClampMatch = rustConfig.match(
      /pub const AERO_BALANCE_PCT_CLAMP:\s*\(Scalar,\s*Scalar\)\s*=\s*\(([0-9.]+),\s*([0-9.]+)\)\s*;/,
    );
    const zeroSpeedMatch = rustConfig.match(
      /pub const EFFECTIVE_ZERO_SPEED_KPH:\s*Scalar\s*=\s*([0-9.]+)\s*;/,
    );

    expect(minGripMatch).not.toBeNull();
    expect(aeroClampMatch).not.toBeNull();
    expect(zeroSpeedMatch).not.toBeNull();

    const rustMinGrip = Number(minGripMatch![1]);
    const rustAeroMin = Number(aeroClampMatch![1]);
    const rustAeroMax = Number(aeroClampMatch![2]);
    const rustZeroSpeed = Number(zeroSpeedMatch![1]);

    expect(EXCITATION_ENVELOPE_LIMITS.gripScale[0]).toBe(rustMinGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[0]).toBeGreaterThanOrEqual(rustMinGrip);
    const premapperPreviewTs = readRepoText('apps/web/src/domain/workstation/premapper-preview.ts');
    expect(premapperPreviewTs).toContain(`Math.max(${rustMinGrip}, surfaceGrip)`);

    expect(SETUP_NUMERIC_RANGES.aeroBalance[0]).toBeGreaterThanOrEqual(rustAeroMin);
    expect(SETUP_NUMERIC_RANGES.aeroBalance[1]).toBeLessThanOrEqual(rustAeroMax);
    expect(SETUP_NUMERIC_RANGES.aeroBalance[0] + EXCITATION_ENVELOPE_LIMITS.copDeltaPct[0]).toBeGreaterThanOrEqual(
      rustAeroMin,
    );
    expect(SETUP_NUMERIC_RANGES.aeroBalance[1] + EXCITATION_ENVELOPE_LIMITS.copDeltaPct[1]).toBeLessThanOrEqual(
      rustAeroMax,
    );

    expect(EFFECTIVE_ZERO_SPEED_KPH).toBe(rustZeroSpeed);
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
});

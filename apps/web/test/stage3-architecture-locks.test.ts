import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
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
    const parseRustConst = (src: string, name: string): number => {
      const match = src.match(new RegExp(`pub const ${name}:\\s*Scalar\\s*=\\s*([0-9._]+)\\s*;`));
      expect(match, `missing Rust const ${name}`).not.toBeNull();
      return Number(match![1]!.replace(/_/g, ''));
    };
    const parseTsConst = (src: string, name: string): number => {
      const match = src.match(new RegExp(`\\bconst\\s+${name}\\s*=\\s*([0-9._]+)\\s*;`));
      expect(match, `missing TS const ${name}`).not.toBeNull();
      return Number(match![1]!.replace(/_/g, ''));
    };

    const rustConfig = readRepoText('crates/fs01-physics/src/config.rs');
    const aeroClampMatch = rustConfig.match(
      /pub const AERO_BALANCE_PCT_CLAMP:\s*\(Scalar,\s*Scalar\)\s*=\s*\(([0-9.]+),\s*([0-9.]+)\)\s*;/,
    );
    expect(aeroClampMatch).not.toBeNull();

    const rustMinGrip = parseRustConst(rustConfig, 'MIN_SURFACE_GRIP');
    const rustDefaultSurfaceGrip = parseRustConst(rustConfig, 'DEFAULT_SURFACE_GRIP');
    const rustAeroMin = Number(aeroClampMatch![1]);
    const rustAeroMax = Number(aeroClampMatch![2]);
    const rustZeroSpeed = parseRustConst(rustConfig, 'EFFECTIVE_ZERO_SPEED_KPH');

    expect(DEFAULT_BOUNDARY_CONDITION_V1.surfaceGrip).toBe(rustDefaultSurfaceGrip);
    expect(EXCITATION_ENVELOPE_LIMITS.gripScale[0]).toBe(rustMinGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[0]).toBeGreaterThanOrEqual(rustMinGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[0]).toBeLessThanOrEqual(rustDefaultSurfaceGrip);
    expect(BOUNDARY_NUMERIC_RANGES.surfaceGrip[1]).toBeGreaterThanOrEqual(rustDefaultSurfaceGrip);

    const premapperPreviewTs = readRepoText('apps/web/src/domain/workstation/premapper-preview.ts');
    expect(premapperPreviewTs).toContain('DEFAULT_BOUNDARY_CONDITION_V1.surfaceGrip');

    const rustTire = readRepoText('crates/fs01-physics/src/tire.rs');
    const rustTireNRef = parseRustConst(rustTire, 'TIRE_N_REF');
    const rustTireMinLoadRatio = parseRustConst(rustTire, 'TIRE_MIN_LOAD_RATIO');
    const rustTireMuMax = parseRustConst(rustTire, 'TIRE_MU_MAX');

    expect(parseTsConst(premapperPreviewTs, 'MIN_SURFACE_GRIP')).toBe(rustMinGrip);
    expect(parseTsConst(premapperPreviewTs, 'TIRE_N_REF')).toBe(rustTireNRef);
    expect(parseTsConst(premapperPreviewTs, 'TIRE_MIN_LOAD_RATIO')).toBe(rustTireMinLoadRatio);
    expect(parseTsConst(premapperPreviewTs, 'TIRE_MU_MAX')).toBe(rustTireMuMax);

    for (const compound of ['C1', 'C3', 'C5', 'Inter'] as const) {
      const rustCompoundMatch = rustTire.match(
        new RegExp(
          `TireCompound::${compound}\\s*=>\\s*CompoundSpec\\s*\\{[\\s\\S]*?grip_scale:\\s*([0-9._]+)[\\s\\S]*?k_load:\\s*([0-9._]+)`,
        ),
      );
      expect(rustCompoundMatch, `missing Rust CompoundSpec for ${compound}`).not.toBeNull();
      const rustGripScale = Number(rustCompoundMatch![1]!.replace(/_/g, ''));
      const rustKLoad = Number(rustCompoundMatch![2]!.replace(/_/g, ''));

      const tsCompoundMatch = premapperPreviewTs.match(
        new RegExp(
          `\\b${compound}\\s*:\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\{\\s*gripScale\\s*:\\s*([0-9._]+)\\s*,\\s*kLoad\\s*:\\s*([0-9._]+)\\s*\\}`,
        ),
      );
      expect(tsCompoundMatch, `missing TS COMPOUND_PARAMS for ${compound}`).not.toBeNull();
      expect(Number(tsCompoundMatch![1]!.replace(/_/g, ''))).toBe(rustGripScale);
      expect(Number(tsCompoundMatch![2]!.replace(/_/g, ''))).toBe(rustKLoad);
    }

    const tirePeakForceMatch = premapperPreviewTs.match(/function\s+tirePeakForce\b[\s\S]*?\n\}/);
    expect(tirePeakForceMatch).not.toBeNull();
    const resolveClampBound = (token: string): number =>
      /^[0-9.]+$/.test(token) ? Number(token) : parseTsConst(premapperPreviewTs, token);
    const muBaseFloorMatch = tirePeakForceMatch![0]!.match(
      /Math\.max\(\s*([A-Z0-9_]+|[0-9.]+)\s*,\s*surfaceGrip\s*\)/,
    );
    expect(muBaseFloorMatch).not.toBeNull();
    expect(resolveClampBound(muBaseFloorMatch![1]!)).toBe(rustMinGrip);
    const muEffClampMatch = tirePeakForceMatch![0]!.match(
      /const\s+muEff\s*=\s*clamp\s*\([\s\S]*?,\s*([A-Z0-9_]+|[0-9.]+)\s*,\s*([A-Z0-9_]+|[0-9.]+)\s*,?\s*\)/,
    );
    expect(muEffClampMatch).not.toBeNull();
    expect(resolveClampBound(muEffClampMatch![1]!)).toBe(rustMinGrip);
    expect(resolveClampBound(muEffClampMatch![2]!)).toBe(rustTireMuMax);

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
          relPath !== 'crates/fs01-physics/src/episode.rs'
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
    const rustSweepSrc = rustMap.get('crates/fs01-physics/src/sweep.rs') ?? '';
    const tsNativeSweepSrc = readRepoText('apps/web/src/platform/desktop/native-sweep.ts');
    expect(auditSweepFrameConstParity(rustSweepSrc, tsNativeSweepSrc)).toEqual([]);
    expect(auditRustProtocolSingleSource(rustMap)).toEqual([]);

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
      'export const SWEEP_FINAL_FRAME_VERSION = 2;',
      'export const SWEEP_FINAL_FRAME_VERSION = 3;',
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

  it('Lock 6: forbids dead Tauri IPC commands and uncancellable HostTaskRegistry solvers (proven on 3ece231 mistakes)', () => {
    const extractProductionBuildCommands = (buildRs: string): string[] => {
      const prodBlock = buildRs.match(
        /#\[cfg\(not\(feature\s*=\s*"desktop-smoke"\)\)\]\s*const\s+APP_COMMANDS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
      );
      if (!prodBlock) return [];
      return [...prodBlock[1]!.matchAll(/"(fs01_[a-z0-9_]+)"/g)].map((m) => m[1]!);
    };

    const extractProductionLibHandlers = (libRs: string): string[] => {
      const handlerBlock = libRs.match(
        /#\[cfg\(not\(feature\s*=\s*"desktop-smoke"\)\)\]\s*(?:[^#\n]*\n?){0,3}?[^\n]*tauri::generate_handler!\[([\s\S]*?)\]/,
      );
      if (!handlerBlock) return [];
      return [...handlerBlock[1]!.matchAll(/\b(fs01_[a-z0-9_]+)\b/g)].map((m) => m[1]!);
    };

    const auditTauriIpcCommandCoverage = (
      buildRs: string,
      libRs: string,
      frontendFiles: ReadonlyMap<string, string>,
    ): string[] => {
      const errors: string[] = [];
      const buildCmds = extractProductionBuildCommands(buildRs);
      const libCmds = extractProductionLibHandlers(libRs);
      if (buildCmds.length === 0) {
        errors.push('apps/desktop/src-tauri/build.rs: failed to parse production APP_COMMANDS');
        return errors;
      }
      const sortedBuild = [...buildCmds].sort();
      const sortedLib = [...libCmds].sort();
      if (JSON.stringify(sortedBuild) !== JSON.stringify(sortedLib)) {
        errors.push(
          `apps/desktop/src-tauri/build.rs APP_COMMANDS [${sortedBuild.join(', ')}] drifted from src/lib.rs generate_handler! [${sortedLib.join(', ')}]`,
        );
      }

      const invokedCommands = new Set<string>();
      const cancelWrapperFunctions = new Map<string, string>();
      const allCallIdentifierNames = new Set<string>();

      for (const [relFile, sourceText] of frontendFiles.entries()) {
        if (relFile.endsWith('/smoke-driver.ts')) continue;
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
            if (
              (calleeName === 'tauriInvoke' || calleeName === 'tauriInvokeRaw' || calleeName === 'invoke')
              && node.arguments.length >= 1
            ) {
              const firstArg = node.arguments[0]!;
              if (ts.isStringLiteralLike(firstArg) && firstArg.text.startsWith('fs01_')) {
                invokedCommands.add(firstArg.text);
                if (firstArg.text.includes('cancel') && enclosingFnStack.length > 0) {
                  cancelWrapperFunctions.set(firstArg.text, enclosingFnStack[enclosingFnStack.length - 1]!);
                }
              }
            }
          }

          ts.forEachChild(node, visit);
          if (pushedFn) enclosingFnStack.pop();
        };

        visit(sf);
      }

      for (const cmd of buildCmds) {
        if (!invokedCommands.has(cmd)) {
          errors.push(
            `Dead Tauri IPC command "${cmd}": wire a live tauriInvoke/bridge.invoke('${cmd}', ...) caller in apps/web/src/platform/desktop or apps/web/src/runtime, or remove "${cmd}" from apps/desktop/src-tauri/build.rs and src/lib.rs`,
          );
          continue;
        }
        const wrapperName = cancelWrapperFunctions.get(cmd);
        if (wrapperName && !allCallIdentifierNames.has(wrapperName)) {
          errors.push(
            `Unwired cancel wrapper "${wrapperName}" for "${cmd}": call ${wrapperName}(...) from active frontend cancellation/abort paths instead of leaving an unused export`,
          );
        }
      }
      return errors;
    };

    const auditDesktopHostCancellationWiring = (hostFiles: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      for (const [relFile, rustSrc] of hostFiles.entries()) {
        if (!rustSrc.includes('HostTaskRegistry')) continue;
        const testSplit = rustSrc.split(/#\[cfg\(test\)\]\s*mod\s+tests\b/)[0] ?? rustSrc;
        const hasTokenForwarding =
          /solve_episode_bundle_parallel_cancellable(?:_with_hook)?\s*\([^;]*\.token\(\)/.test(testSplit)
          || /run_preset_comparison_parallel_cancellable(?:_with_hook)?\s*\([^;]*\.token\(\)/.test(testSplit)
          || /run_native_with_sink\s*\([^;]*&cancel_token/.test(testSplit);
        if (!hasTokenForwarding) {
          errors.push(
            `${relFile}: uses HostTaskRegistry without passing task_guard.token() / cancel_token into a *_cancellable physics solver entrypoint`,
          );
        }
        const fnBlocks = testSplit.split(/\b(?:pub\s+)?(?:async\s+)?fn\s+/);
        for (const block of fnBlocks) {
          const acquiresGuard = /\bbegin_(?:compare|episode|sweep|task)(?:_for_session)?\s*\(/.test(block);
          if (!acquiresGuard) continue;
          if (/\brun_preset_comparison_parallel\s*\(/.test(block)) {
            errors.push(
              `${relFile}: calls uncancellable run_preset_comparison_parallel(...) inside a guarded host task; use run_preset_comparison_parallel_cancellable_with_hook(..., task_guard.token(), ...)`,
            );
          }
          if (/\bsolve_episode_bundle(?:_parallel)?\s*\(/.test(block)) {
            errors.push(
              `${relFile}: calls uncancellable solve_episode_bundle(...) inside a guarded host task; use solve_episode_bundle_parallel_cancellable(..., task_guard.token())`,
            );
          }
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

    const hostPaths = [
      'apps/desktop/src-tauri/src/episode_host.rs',
      'apps/desktop/src-tauri/src/preset_compare_host.rs',
      'apps/desktop/src-tauri/src/sweep_host.rs',
    ];
    const hostMap = new Map<string, string>(hostPaths.map((p) => [p, readRepoText(p)]));
    expect(auditDesktopHostCancellationWiring(hostMap)).toEqual([]);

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

    const historicalPresetCompareTs = readGitHistoricalOrFallback(
      '3ece231:apps/web/src/runtime/preset-compare.ts',
      `export async function runPresetComparisonDesktop(req: unknown, bridge: { invoke: (c: string, a: unknown) => Promise<unknown> }) {
        return bridge.invoke('fs01_run_preset_comparison', { requestJson: JSON.stringify(req) });
      }`,
    );
    const regressedFrontendMap = new Map(frontendMap);
    regressedFrontendMap.set('apps/web/src/runtime/preset-compare.ts', historicalPresetCompareTs);
    const ipcRegressionErrors = auditTauriIpcCommandCoverage(buildRs, libRs, regressedFrontendMap);
    expect(ipcRegressionErrors.some((e) => e.includes('fs01_cancel_preset_comparison'))).toBe(true);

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

  it('Lock 7: proves ci:docs incremental zero-comment lexer and duplicate-CI-suite detector fail on real past mistakes', async () => {
    const docsVerifierUrl = new URL('../../../tools/verify-docs-and-versions.mjs', import.meta.url).href;
    const docsVerifier = (await import(docsVerifierUrl)) as {
      scanAddedCommentsInDiff: (diffText: string) => ReadonlyArray<{ file: string; line: number; comment: string }>;
      findDuplicateCiWorkflowSuites: (ciYmlText: string) => ReadonlyArray<string>;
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
      '@@ -1,0 +2,2 @@',
      '+const re = /^file:\\/\\/\\/[A-Za-z0-9._~/-]/;',
      `+const url = \`https:${slash}${slash}example.com/a/*b*/\`;`,
    ].join('\n');
    expect(docsVerifier.scanAddedCommentsInDiff(cleanDiff)).toEqual([]);

    const dirtyDiff = [
      '+++ b/packages/protocol/src/bad.ts',
      '@@ -4,0 +5,1 @@',
      `+const x = 1; ${lineCommentPrefix} forbidden inline note`,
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
    ].join('\n');
    const hits = docsVerifier.scanAddedCommentsInDiff(dirtyDiff);
    expect(hits.map((h) => `${h.file}:${h.line}`)).toEqual([
      'packages/protocol/src/bad.ts:5',
      'crates/fs01-physics/src/bad.rs:9',
      'apps/web/src/ui/styles/bad.css:2',
      'apps/web/index.html:2',
      'tools/physics-oracle/bad.wl:2',
      '.github/workflows/ci.yml:4',
    ]);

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
  });

  it('Lock 8: enforces >= 15s Vitest timeouts, blocking warm-reload budget, and exact static_solver roll_drop tolerance', () => {
    const auditVitestTimeoutConfigs = (configsByPath: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      for (const [relPath, text] of configsByPath.entries()) {
        const testTimeouts = [...text.matchAll(/\btestTimeout\s*:\s*([0-9_]+)/g)].map((m) =>
          Number(m[1]!.replace(/_/g, '')),
        );
        const hookTimeouts = [...text.matchAll(/\bhookTimeout\s*:\s*([0-9_]+)/g)].map((m) =>
          Number(m[1]!.replace(/_/g, '')),
        );
        const expectedBlocks = relPath === 'vitest.config.ts' ? 2 : 1;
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
  });

  it('Lock 9: enforces single-host dual-core invariants (zero business Worker/SAB/SW, retired paths, 11-export slim WASM, deb+nsis targets & KTX2Loader blob worker CSP)', () => {
    const walkSourceFiles = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walkSourceFiles(full, out);
        } else if (/\.(?:tsx?|[cm]?js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
          out.push(full);
        }
      }
      return out.sort();
    };

    const auditSingleHostSourceSurface = (files: ReadonlyMap<string, string>): string[] => {
      const errors: string[] = [];
      for (const [relPath, text] of files.entries()) {
        if (relPath !== 'packages/renderer/src/assets.ts' && /\bnew\s+Worker\s*\(/.test(text)) {
          errors.push(`${relPath}: forbids new Worker(...) outside packages/renderer/src/assets.ts`);
        }
        if (/\bSharedArrayBuffer\b/.test(text)) {
          errors.push(`${relPath}: forbids SharedArrayBuffer`);
        }
        if (/\bnavigator\.serviceWorker\s*\.\s*register\b/.test(text)) {
          errors.push(`${relPath}: forbids navigator.serviceWorker.register(...)`);
        } else if (relPath === 'apps/web/src/platform/desktop/smoke-driver.ts') {
          const withoutReadonlyRegistrations = text.replace(
            /\bnavigator\.serviceWorker\s*\.\s*getRegistrations\s*\(\s*\)/g,
            '',
          );
          if (/\bnavigator\.serviceWorker\b/.test(withoutReadonlyRegistrations)) {
            errors.push(`${relPath}: only read-only navigator.serviceWorker.getRegistrations() is exempted`);
          }
        } else if (/\bnavigator\.serviceWorker\b/.test(text)) {
          errors.push(`${relPath}: forbids navigator.serviceWorker`);
        }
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
    ] as const;

    const auditRetiredPaths = (
      retiredPaths: readonly string[],
      pathExists: (relPath: string) => boolean,
    ): string[] =>
      retiredPaths
        .filter((relPath) => pathExists(relPath))
        .map((relPath) => `${relPath}: retired PWA/Worker/sweep path must not exist`);

    const EXPECTED_SLIM_WASM_EXPORTS = [
      'init',
      'evaluate_feasibility_and_slices',
      'compute_input_hash',
      'create_episode_job',
      'step_episode_job',
      'finish_episode_job',
      'cancel_episode_job',
      'export_episode_replay',
      'decode_replay_to_episode_bundle',
      'run_self_tests',
      'run_preset_comparison',
    ] as const;

    const RETIRED_WASM_SWEEP_EXPORTS = [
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

    const auditSlimWasmExportsContract = (verifyExportsMjs: string): string[] => {
      const errors: string[] = [];
      const required = extractStringArrayConst(verifyExportsMjs, 'required');
      const forbidden = extractStringArrayConst(verifyExportsMjs, 'forbidden');
      if (!required) {
        errors.push('crates/fs01-wasm/verify-exports.mjs: missing required export array');
      } else {
        const uniqueRequired = [...new Set(required)];
        const sortedActual = [...uniqueRequired].sort();
        const sortedExpected = [...EXPECTED_SLIM_WASM_EXPORTS].sort();
        if (
          required.length !== EXPECTED_SLIM_WASM_EXPORTS.length
          || JSON.stringify(sortedActual) !== JSON.stringify(sortedExpected)
        ) {
          errors.push(
            `crates/fs01-wasm/verify-exports.mjs: required exports [${required.join(', ')}] must strictly equal the 11 slim-core exports`,
          );
        }
      }
      if (!forbidden) {
        errors.push('crates/fs01-wasm/verify-exports.mjs: missing forbidden export array');
      } else {
        const forbiddenSet = new Set(forbidden);
        const missingRetired = RETIRED_WASM_SWEEP_EXPORTS.filter((name) => !forbiddenSet.has(name));
        if (missingRetired.length > 0) {
          errors.push(
            `crates/fs01-wasm/verify-exports.mjs: forbidden array missing retired sweep exports [${missingRetired.join(', ')}]`,
          );
        }
      }
      return errors;
    };

    const auditTauriDesktopConfig = (tauriConfText: string): string[] => {
      const errors: string[] = [];
      const parsed = JSON.parse(tauriConfText) as {
        bundle?: { targets?: unknown };
        app?: { security?: { csp?: unknown } };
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
      return errors;
    };

    const scannedRoots = [
      'apps/web/src',
      'packages/protocol/src',
      'packages/oscilloscope/src',
      'packages/renderer/src',
    ];
    const sourceMap = new Map<string, string>();
    for (const rootRel of scannedRoots) {
      for (const absPath of walkSourceFiles(join(REPO_ROOT, rootRel))) {
        const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
        sourceMap.set(rel, readFileSync(absPath, 'utf8'));
      }
    }
    expect(sourceMap.size).toBeGreaterThan(0);
    expect(auditSingleHostSourceSurface(sourceMap)).toEqual([]);
    expect(auditRetiredPaths(RETIRED_PATHS, (rel) => existsSync(join(REPO_ROOT, rel)))).toEqual([]);

    const verifyExportsMjs = readRepoText('crates/fs01-wasm/verify-exports.mjs');
    expect(auditSlimWasmExportsContract(verifyExportsMjs)).toEqual([]);

    const tauriConfJson = readRepoText('apps/desktop/src-tauri/tauri.conf.json');
    expect(auditTauriDesktopConfig(tauriConfJson)).toEqual([]);

    const workerRegressed = new Map(sourceMap);
    workerRegressed.set(
      'apps/web/src/runtime/episode-client.ts',
      `${sourceMap.get('apps/web/src/runtime/episode-client.ts') ?? ''}\nconst leaked = new Worker(new URL('./physics.worker.ts', import.meta.url));`,
    );
    expect(
      auditSingleHostSourceSurface(workerRegressed).some(
        (e) => e.includes('apps/web/src/runtime/episode-client.ts') && e.includes('new Worker'),
      ),
    ).toBe(true);

    const ktx2AssetsExempt = new Map(sourceMap);
    ktx2AssetsExempt.set(
      'packages/renderer/src/assets.ts',
      `${sourceMap.get('packages/renderer/src/assets.ts') ?? ''}\nconst ktx2BlobWorker = new Worker(blobUrl);`,
    );
    expect(auditSingleHostSourceSurface(ktx2AssetsExempt)).toEqual([]);

    const sabRegressed = new Map(sourceMap);
    sabRegressed.set(
      'packages/protocol/src/index.ts',
      `${sourceMap.get('packages/protocol/src/index.ts') ?? ''}\nexport const leakedSab = new SharedArrayBuffer(64);`,
    );
    expect(
      auditSingleHostSourceSurface(sabRegressed).some(
        (e) => e.includes('packages/protocol/src/index.ts') && e.includes('SharedArrayBuffer'),
      ),
    ).toBe(true);

    const swRegisterInApp = new Map(sourceMap);
    swRegisterInApp.set(
      'apps/web/src/main.tsx',
      `${sourceMap.get('apps/web/src/main.tsx') ?? ''}\nvoid navigator.serviceWorker.register('/sw.js');`,
    );
    expect(
      auditSingleHostSourceSurface(swRegisterInApp).some(
        (e) => e.includes('apps/web/src/main.tsx') && e.includes('navigator.serviceWorker.register'),
      ),
    ).toBe(true);

    const swRegisterInSmokeDriver = new Map(sourceMap);
    swRegisterInSmokeDriver.set(
      'apps/web/src/platform/desktop/smoke-driver.ts',
      `${sourceMap.get('apps/web/src/platform/desktop/smoke-driver.ts') ?? ''}\nvoid navigator.serviceWorker.register('/sw.js');`,
    );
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

    const wasmSweepRequiredRegressed = verifyExportsMjs.replace(
      "'run_preset_comparison',",
      "'run_preset_comparison',\n  'wasm_run_sweep',",
    );
    expect(
      auditSlimWasmExportsContract(wasmSweepRequiredRegressed).some((e) => e.includes('wasm_run_sweep')),
    ).toBe(true);

    const wasmMissingForbiddenRegressed = verifyExportsMjs.replace(/\s*'run_sweep',\r?\n/, '\n');
    expect(
      auditSlimWasmExportsContract(wasmMissingForbiddenRegressed).some((e) => e.includes('run_sweep')),
    ).toBe(true);

    const strippedWorkerCspConf = tauriConfJson.replace(" worker-src 'self' blob:;", '');
    expect(
      auditTauriDesktopConfig(strippedWorkerCspConf).some((e) => e.includes("worker-src 'self' blob:")),
    ).toBe(true);

    const macosTargetConf = tauriConfJson.replace('["deb", "nsis"]', '["deb", "nsis", "dmg"]');
    expect(
      auditTauriDesktopConfig(macosTargetConf).some((e) => e.includes('bundle.targets')),
    ).toBe(true);
  });
});

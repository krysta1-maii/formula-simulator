import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  validatePhysicsInput,
  validateReplayHeader,
} from '../src/validation';
import {
  EPISODE_BUNDLE_VERSION,
  compileTrackGeometrySnapshot,
  encodeEpisodeBundle,
} from '../src/episode-bundle';
import { TELEMETRY_SAMPLE_V6_WORD_COUNT } from '../src/frame-layout';
import { assertTrackGeometrySnapshotFields } from '../src/episode-bundle-constants';
import {
  compressDeterministicGzip,
  decodeReplayContainer,
  decodeReplayContainerBytes,
  encodeReplayContainer,
  formatTelemetrySeriesCsv,
  readReplayHeaderMeta,
} from '../src/replay-codec';
import { createDefaultPhysicsInputV1 } from '../src/schema';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(HERE, '../src');

function findValueImportCycles(dir: string): string[] {
  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith('.ts'))
    .sort();
  const fileSet = new Set(files);
  const adj = new Map<string, string[]>();

  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8');
    const source = ts.createSourceFile(file, raw, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const deps: string[] = [];

    for (const stmt of source.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const clause = stmt.importClause;
        if (!clause || clause.isTypeOnly) continue;
        let hasValue = Boolean(clause.name);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hasValue = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            hasValue = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
          }
        }
        if (!hasValue) continue;
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith('./')) continue;
        const target = `${spec.slice(2)}.ts`;
        if (fileSet.has(target)) deps.push(target);
      } else if (
        ts.isExportDeclaration(stmt)
        && !stmt.isTypeOnly
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith('./')) continue;
        const target = `${spec.slice(2)}.ts`;
        if (fileSet.has(target)) deps.push(target);
      }
    }

    adj.set(file, [...new Set(deps)]);
  }

  const cycles: string[] = [];
  for (const start of files) {
    const stack: Array<[string, string[]]> = [[start, [start]]];
    while (stack.length > 0) {
      const [current, trail] = stack.pop()!;
      for (const next of adj.get(current) ?? []) {
        if (next === start) {
          cycles.push([...trail, next].join(' -> '));
        } else if (!trail.includes(next)) {
          stack.push([next, [...trail, next]]);
        }
      }
    }
  }
  return cycles;
}

describe('GA-P2-04 protocol zero circular value imports and canonical replay codec', () => {
  it('loads validation.ts before episode-bundle.ts and vice versa without cycle', async () => {
    const input = createDefaultPhysicsInputV1();
    validatePhysicsInput(input);
    const geometrySnapshot = compileTrackGeometrySnapshot(input);
    expect(() => assertTrackGeometrySnapshotFields(geometrySnapshot, 'geometrySnapshot')).not.toThrow();
    expect(geometrySnapshot.dims.wheelbase).toBeGreaterThan(0);
    expect(EPISODE_BUNDLE_VERSION).toBe(2);

    vi.resetModules();
    const validationFirst = await import('../src/validation');
    const bundleSecond = await import('../src/episode-bundle');
    expect(typeof validationFirst.validatePhysicsInput).toBe('function');
    expect(typeof bundleSecond.decodeEpisodeBundle).toBe('function');

    vi.resetModules();
    const bundleFirst = await import('../src/episode-bundle');
    const validationSecond = await import('../src/validation');
    expect(typeof bundleFirst.encodeEpisodeBundle).toBe('function');
    expect(typeof validationSecond.validateReplayHeader).toBe('function');
  });

  it('has zero value-level circular imports across packages/protocol/src', () => {
    expect(findValueImportCycles(SRC_DIR)).toEqual([]);
  });

  it('roundtrips raw, gzip, header metadata, and CSV via canonical replay-codec', async () => {
    const input = createDefaultPhysicsInputV1();
    const geometrySnapshot = compileTrackGeometrySnapshot(input);
    const framesF64 = new Float64Array(174);
    const telemetryF64 = new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT);
    telemetryF64[0] = 0.0;
    const bundleBuffer = encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'steady_trim',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [
        {
          id: 'active',
          label: 'Active',
          sampleCount: 1,
          terminationKind: 'steady_point',
          settlingTimeS: null,
          activeExcitationDurationS: 0,
          totalDurationS: 0,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot,
          staticFeatures: null,
          summary: null,
          framesF64,
          telemetryF64,
        },
      ],
    });
    const header = validateReplayHeader({
      formatMajor: 2,
      formatMinor: 0,
      contract: 'fs01.contracts.v0.11',
      appVersion: '0.12.0',
      createdAt: '2026-12-10T00:00:00.000Z',
      stepHz: 500,
      sampleHz: 100,
      seed: 0,
      input,
      inputHash: 'a'.repeat(64),
      terminationKind: 'steady_point',
      activeExcitationDurationS: 0,
      totalDurationS: 0,
      settlingTimeS: null,
      sampleCount: 1,
      thermalModel: 'brake-disc-v1',
      initialTrim: null,
      staticFeatures: null,
      summary: null,
    });
    const rawBuf = encodeReplayContainer(header, bundleBuffer);
    const rawBytes = new Uint8Array(rawBuf);
    expect(readReplayHeaderMeta(rawBytes).inputHash).toBe('a'.repeat(64));

    const gzBuf = await compressDeterministicGzip(rawBytes);
    const gzBytes = new Uint8Array(gzBuf);
    expect(gzBytes[0]).toBe(0x1f);
    expect(gzBytes[1]).toBe(0x8b);
    expect(gzBytes[4]).toBe(0);
    expect(gzBytes[9]).toBe(3);

    const unpackedFromBuf = await decodeReplayContainerBytes(gzBuf);
    const unpackedFromU8 = await decodeReplayContainerBytes(gzBytes);
    expect(unpackedFromBuf).toEqual(rawBytes);
    expect(unpackedFromU8).toEqual(rawBytes);
    expect(decodeReplayContainer(unpackedFromBuf).header.inputHash).toBe('a'.repeat(64));

    const csvBuf = formatTelemetrySeriesCsv(telemetryF64, 1);
    const csvText = new TextDecoder().decode(csvBuf);
    const csvLines = csvText.split('\n');
    expect(csvLines.length).toBe(3);
    expect(csvLines[0]!.split(',').length).toBe(87);
    expect(csvLines[0]!.endsWith('driver_steer_correction_deg,driver_pedal_correction,driver_passive_lateral_drift_m')).toBe(true);
  });
});

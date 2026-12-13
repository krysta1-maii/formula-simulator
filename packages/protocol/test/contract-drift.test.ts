import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  EPISODE_BUNDLE_ALIGNMENT_BYTES,
  EPISODE_BUNDLE_HEADER_BYTES,
  EPISODE_BUNDLE_VERSION,
} from '../src/episode-bundle';
import {
  CORE_FRAME_DISCRETE_OFFSETS,
  CORE_FRAME_QUAT_OFFSETS,
  FRAME_EXTENSION_ANGLE_DEG_OFFSETS,
  FRAME_PAIR_DEGRADED_NAN_OFFSETS,
} from '../src/frame-interpolate';
import {
  CORE_FRAME_LAYOUT,
  CORE_FRAME_WORD_COUNT,
  DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS,
  FRAME_EXTENSION_LAYOUT,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_LAYOUT,
  TELEMETRY_SAMPLE_V6_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V6_LAYOUT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  isDegradedNaNAllowedFramePairSlot,
  type FrameLayout,
} from '../src/frame-layout';
import { EXCITATION_FUNCTIONS_V1_FIELDS } from '../src/excitation';
import {
  BOUNDARY_CONDITION_V1_FIELDS,
  SETUP_V1_FIELDS,
  VEHICLE_SPEC_V1_FIELDS,
} from '../src/schema';
import { SUBSYSTEM_IDS, SUBSYSTEM_REGISTRY } from '../src/subsystems';

const contractUrl = new URL('../../../docs/plan/contracts.v5-nextgen.md', import.meta.url);
const contract = readFileSync(contractUrl, 'utf8');
const localDeclarations = new Map<string, string>();

function section(startMarker: string, endMarker?: string): string {
  const start = contract.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`Cannot locate frozen contract section start: ${startMarker}`);
  }
  if (endMarker === undefined) {
    return contract.slice(start);
  }
  const end = contract.indexOf(endMarker, start + startMarker.length);
  if (end < 0) {
    throw new Error(`Cannot locate frozen contract section: ${startMarker} .. ${endMarker}`);
  }
  return contract.slice(start, end);
}

function parseLayout(startMarker: string, endMarker: string) {
  const rows = section(startMarker, endMarker).matchAll(
    /^\| `([^`]+)` \| ([^|]+?) \| ([^|]+?) \| (\d+) \|/gm,
  );

  return [...rows].map((match) => {
    const [, rawName, rawIndex, rawByte, rawLength] = match;
    if (rawName === undefined || rawIndex === undefined || rawByte === undefined || rawLength === undefined) {
      throw new Error('Malformed frozen layout row');
    }
    const indexParts = rawIndex.trim().split('..').map(Number);
    const byteParts = rawByte.trim().split('..').map(Number);
    const index = indexParts[0];
    const indexEnd = indexParts.length === 1 ? index : indexParts[1];
    const byteOffset = byteParts[0];
    const byteEnd = byteParts.length === 1 ? byteOffset : byteParts[1];
    const length = Number(rawLength);
    if (index === undefined || indexEnd === undefined || byteOffset === undefined || byteEnd === undefined) {
      throw new Error(`Malformed frozen layout range: ${rawName}`);
    }
    if (indexEnd - index + 1 !== length || byteEnd - byteOffset + 1 !== length * 8) {
      throw new Error(`Inconsistent frozen layout row: ${rawName}`);
    }
    return {
      name: rawName.replace(/\[[^\]]+\]/g, ''),
      index,
      length,
      byteOffset,
      byteEnd,
    };
  });
}

function comparableEntries(layout: FrameLayout) {
  return layout.entries.map(({ name, index, length, byteOffset, byteEnd }) => ({
    name, index, length, byteOffset, byteEnd,
  }));
}

function schemaFields(startMarker: string, endMarker: string): string[] {
  return [...section(startMarker, endMarker).matchAll(/^\| `([^`]+)` \/ `[^`]+` \|/gm)]
    .map((match) => {
      const field = match[1];
      if (field === undefined) throw new Error('Malformed schema field row');
      return field;
    });
}

const printer = ts.createPrinter({
  newLine: ts.NewLineKind.LineFeed,
  removeComments: true,
});

function declarationsIn(sourceText: string, fileName: string): Map<string, string> {
  const source = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const declarations = new Map<string, string>();
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      declarations.set(
        statement.name.text,
        printer.printNode(ts.EmitHint.Unspecified, statement, source),
      );
    }
  }
  return declarations;
}

for (const [fileName, url] of [
  ['schema.ts', new URL('../src/schema.ts', import.meta.url)],
  ['excitation.ts', new URL('../src/excitation.ts', import.meta.url)],
  ['feasibility.ts', new URL('../src/feasibility.ts', import.meta.url)],
  ['camera.ts', new URL('../src/camera.ts', import.meta.url)],
  ['playback.ts', new URL('../src/playback.ts', import.meta.url)],
  ['subsystems.ts', new URL('../src/subsystems.ts', import.meta.url)],
  ['departure.ts', new URL('../src/departure.ts', import.meta.url)],
  ['graphics.ts', new URL('../src/graphics.ts', import.meta.url)],
  ['backend.ts', new URL('../src/backend.ts', import.meta.url)],
  ['episode-bundle.ts', new URL('../src/episode-bundle.ts', import.meta.url)],
  ['messages.ts', new URL('../src/messages.ts', import.meta.url)],
  ['frame-layout.ts', new URL('../src/frame-layout.ts', import.meta.url)],
] as const) {
  for (const [name, declaration] of declarationsIn(readFileSync(url, 'utf8'), fileName)) {
    localDeclarations.set(name, declaration);
  }
}

const V0_14_EVOLVED_V11_DECLARATIONS = declarationsIn(
  `
export interface PhysicsInputV1 {
  vehicle: VehicleSpecV1;
  setup: SetupV1;
  boundary: BoundaryConditionV1;
  excitation: ExcitationFunctionsV1 | null;
  driver?: DriverSpecV1;
}

export interface EpisodeTrackMetaV2 {
  id: string;
  label: string;
  sampleCount: number;
  frameWordOffset: number;
  telemetryWordOffset: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  inputHash?: Sha256Hex;
  initialTrim?: TrimResult | null;
  departureReason?: string | null;
}

export interface EpisodeBundleMetaV2 {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  appVersion?: string;
  protocolVersion?: number;
  seed?: number;
  frameStride?: 174;
  telemetryStride?: 87;
  tracks: EpisodeTrackMetaV2[];
}

export interface EpisodeTrackDataV2 {
  id: string;
  label: string;
  sampleCount: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  inputHash?: Sha256Hex;
  initialTrim?: TrimResult | null;
  departureReason?: string | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleV2 {
  version: 2;
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  frameStride: 174;
  telemetryStride: 87;
  appVersion?: string;
  protocolVersion?: number;
  seed?: number;
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
  tracks: EpisodeTrackDataV2[];
}

export interface EpisodeSolveRequest {
  episodeEpoch: number;
  tracks: EpisodeTrackSpec[];
  boundary: BoundaryConditionV1;
  excitation: ExcitationFunctionsV1 | null;
  driver?: DriverSpecV1;
  stepHz: StepHz;
  seed: number;
  chunkSamples?: number;
}

export type SweepMetric =
  | 'cplvN'
  | 'minGapMm'
  | 'minRideHeightMm'
  | 'bottomMs'
  | 'liftMs'
  | 'brakeDistM'
  | 'peakDecelG'
  | 'peakLatG'
  | 'trimLatGAbs'
  | 'yawDelayMs'
  | 'steadyUndersteerDeg'
  | 'settlingTimeS'
  | 'peakSteerCorrectionDeg'
  | 'peakLateralDriftM';

export interface SweepResult {
  runId: string;
  status: 'completed' | 'cancelled' | 'failed';
  axes: [ResolvedSweepAxis, ResolvedSweepAxis];
  metrics: SweepMetricSeries[];
  cellStatus: Uint16Array;
  cellOutcome: Uint8Array;
  cellTrim: SweepTrimCell[];
  inputHash: Sha256Hex;
  sweepRequestHash: Sha256Hex;
  stepHz: StepHz;
  seed: number;
  completedCount: number;
  error: ProtocolError | null;
}
`,
  'v0.14.0-evolved.ts',
);

const V0_14_NEW_DECLARATIONS = declarationsIn(
  `
export type DriverRegulatorModeV1 = 'open_loop_hold' | 'f1_benchmark' | 'custom';

export interface DriverRegulatorParamsV1 {
  readonly previewTimeS: number;
  readonly yawDampingRatio: number;
  readonly actuatorLagS: number;
  readonly maxSteerRateDegS: number;
  readonly speedTimeConstantS: number;
}

export interface DriverSpecV1 {
  readonly mode: DriverRegulatorModeV1;
  readonly params: DriverRegulatorParamsV1;
}

export interface SolvedEpisodeSnapshot {
  readonly episodeEpoch: number;
  readonly solvedInput: PhysicsInputV1;
  readonly inputHash: string;
  readonly stepHz: StepHz;
  readonly seed: number;
  readonly bundle: EpisodeBundleV2;
  readonly trackHeaders: Readonly<Record<string, ReplayHeaderV2>>;
}

export type SweepCellOutcome =
  | 'settled'
  | 'stopped_and_settled'
  | 'unsettled_tail_cap'
  | 'global_time_cap'
  | 'departed_cutoff'
  | 'trim_unreachable'
  | 'plant_infeasible'
  | 'numerics_diverged';

export type SweepCellOutcomeCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
`,
  'v0.14.0-driver.ts',
);

function expectTypesMatchFrozenBlock(startMarker: string, endMarker?: string): void {
  const blocks = [...section(startMarker, endMarker).matchAll(/```ts\n([\s\S]*?)```/g)];
  expect(blocks.length, `${startMarker} must contain TypeScript declarations`).toBeGreaterThan(0);
  for (const [index, block] of blocks.entries()) {
    const expected = declarationsIn(block[1] ?? '', `${startMarker}:${index}`);
    expect(expected.size).toBeGreaterThan(0);
    for (const [name, declaration] of expected) {
      const evolved = V0_14_EVOLVED_V11_DECLARATIONS.get(name);
      expect(localDeclarations.get(name), `Frozen declaration ${name}`).toBe(evolved ?? declaration);
    }
  }
}

function expandInclusiveRange(start: number, end: number, baseOffset = 0): number[] {
  const slots: number[] = [];
  for (let idx = start; idx <= end; idx += 1) {
    slots.push(baseOffset + idx);
  }
  return slots;
}

function parseQuietNaNSlotsFromLayoutTable(
  startMarker: string,
  endMarker: string,
  baseOffset: number,
): number[] {
  const slots: number[] = [];
  const rows = section(startMarker, endMarker).matchAll(
    /^\| `([^`]+)` \| ([^|]+?) \| ([^|]+?) \| (\d+) \|(.+)$/gm,
  );
  for (const match of rows) {
    const rawIndex = match[2];
    const trailing = match[5] ?? '';
    if (!rawIndex || !/quiet\s+`?NaN`?/i.test(trailing)) continue;
    const parts = rawIndex.trim().split('..').map(Number);
    const start = parts[0];
    const end = parts.length === 1 ? start : parts[1];
    if (start === undefined || end === undefined || !Number.isInteger(start) || !Number.isInteger(end)) {
      throw new Error(`Malformed quiet-NaN index range: ${rawIndex}`);
    }
    slots.push(...expandInclusiveRange(start, end, baseOffset));
  }
  return slots;
}

function parseRustDegradedNaNSlots(): number[] {
  const rustLibSrc = readFileSync(
    new URL('../../../crates/fs01-physics/src/lib.rs', import.meta.url),
    'utf8',
  );
  const rustFramePackSrc = readFileSync(
    new URL('../../../crates/fs01-physics/src/frame_pack.rs', import.meta.url),
    'utf8',
  );
  const consts = new Map<string, number>();
  for (const src of [rustLibSrc, rustFramePackSrc]) {
    for (const m of src.matchAll(/pub const ([A-Z0-9_]+):\s*usize\s*=\s*(\d+)\s*;/g)) {
      consts.set(m[1]!, Number(m[2]!));
    }
  }
  const evalAdditiveExpr = (expr: string): number => {
    const terms = expr.split('+').map((t) => t.trim()).filter(Boolean);
    expect(terms.length, `Empty Rust constant expression: ${expr}`).toBeGreaterThan(0);
    let total = 0;
    for (const term of terms) {
      if (/^\d+$/.test(term)) {
        total += Number(term);
      } else {
        const val = consts.get(term);
        if (val === undefined) {
          throw new Error(`Unknown Rust usize constant in DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES: ${term}`);
        }
        total += val;
      }
    }
    return total;
  };
  const rangesMatch = rustFramePackSrc.match(
    /pub const DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES:\s*\[\(usize,\s*usize\);\s*(\d+)\]\s*=\s*\[([\s\S]*?)\];/,
  );
  expect(rangesMatch, 'Rust frame_pack.rs must define DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES').not.toBeNull();
  const expectedCount = Number(rangesMatch![1]!);
  const rangeTuples = [...rangesMatch![2]!.matchAll(/\(([^,()]+),([^,()]+)(?:,\s*)?\)/g)];
  expect(rangeTuples.length).toBe(expectedCount);
  const slots: number[] = [];
  for (const tuple of rangeTuples) {
    const start = evalAdditiveExpr(tuple[1]!);
    const end = evalAdditiveExpr(tuple[2]!);
    expect(end).toBeGreaterThan(start);
    for (let slot = start; slot < end; slot += 1) {
      slots.push(slot);
    }
  }
  expect(rustFramePackSrc).toMatch(
    /pub const fn is_degraded_nan_allowed_frame_pair_slot\(slot:\s*usize\)\s*->\s*bool[\s\S]*DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES/,
  );
  return slots;
}

describe('contracts.v5-nextgen drift guards (174 + 87 binary layout and v0.14.0 PR-5 freeze)', () => {
  it('preserves 100% of the frozen 144+30 render frame and 87-word 100 Hz telemetry offsets with Rust parity', () => {
    expect(comparableEntries(CORE_FRAME_LAYOUT)).toEqual(
      parseLayout('## 4. 核心 FrameTransportBuffer', '### 4.1'),
    );
    expect(comparableEntries(FRAME_EXTENSION_LAYOUT)).toEqual(
      parseLayout('## 5. 扩展 FrameExtensionBuffer', '## 6. SharedArrayBuffer'),
    );
    const v5HistoricalPrefix = parseLayout('#### 9.2.1 `100 Hz` 示波遥测采样记录布局', '#### 9.2.2');
    expect(comparableEntries(TELEMETRY_SAMPLE_LAYOUT)).toEqual(
      comparableEntries(TELEMETRY_SAMPLE_V6_LAYOUT),
    );
    const v6Base84Expected = parseLayout('#### 9.2.2', '### 9.3 隔离seek和恢复');
    const v6Actual = comparableEntries(TELEMETRY_SAMPLE_V6_LAYOUT);
    expect(v6Actual.slice(0, v6Base84Expected.length)).toEqual(v6Base84Expected);
    expect(v6Actual.slice(0, v5HistoricalPrefix.length)).toEqual(v5HistoricalPrefix);
    expect(v6Actual.slice(v6Base84Expected.length)).toEqual([
      { name: 'driver_steer_correction_deg', index: 84, length: 1, byteOffset: 672, byteEnd: 679 },
      { name: 'driver_pedal_correction', index: 85, length: 1, byteOffset: 680, byteEnd: 687 },
      { name: 'driver_passive_lateral_drift_m', index: 86, length: 1, byteOffset: 688, byteEnd: 695 },
    ]);
    expect(TELEMETRY_SAMPLE_V6_WORD_COUNT).toBe(87);
    expect(TELEMETRY_SAMPLE_V6_BYTE_LENGTH).toBe(696);

    const rustTelemetrySrc = readFileSync(
      new URL('../../../crates/fs01-physics/src/telemetry.rs', import.meta.url),
      'utf8',
    );
    const rustStrideMatch = rustTelemetrySrc.match(
      /pub const TELEMETRY_SAMPLE_SCALAR_COUNT:\s*usize\s*=\s*(\d+)\s*;/,
    );
    expect(rustStrideMatch, 'Rust telemetry.rs must define TELEMETRY_SAMPLE_SCALAR_COUNT').not.toBeNull();
    expect(Number(rustStrideMatch![1]!)).toBe(TELEMETRY_SAMPLE_V6_WORD_COUNT);
  });

  it('matches all v0.11.0 M0 canonical field tables in section 17.2', () => {
    expect([...VEHICLE_SPEC_V1_FIELDS]).toEqual(
      schemaFields('#### `vehicle`：`VehicleSpecV1`', '#### `setup`：`SetupV1`'),
    );
    expect([...SETUP_V1_FIELDS]).toEqual(
      schemaFields('#### `setup`：`SetupV1`', '#### `boundary`：`BoundaryConditionV1`'),
    );
    expect([...BOUNDARY_CONDITION_V1_FIELDS]).toEqual(
      schemaFields('#### `boundary`：`BoundaryConditionV1`', '#### `excitation`：`ExcitationFunctionsV1 | null`'),
    );
    expect([...EXCITATION_FUNCTIONS_V1_FIELDS]).toEqual(
      schemaFields('#### `excitation`：`ExcitationFunctionsV1 | null`', '```ts'),
    );
  });

  it('matches every frozen v0.11.0 TypeScript declaration in section 17 plus v0.14.0 PR-5 driver schema via compiler AST', () => {
    expectTypesMatchFrozenBlock('## 17. `v0.11.0`');
    for (const [name, declaration] of V0_14_NEW_DECLARATIONS) {
      expect(localDeclarations.get(name), `v0.14.0 declaration ${name}`).toBe(declaration);
    }
  });

  it('matches the 11-subsystem partition table over 100% of VehicleSpecV1 + SetupV1', () => {
    const rows = [
      ...section('### 17.3 11 逻辑子系统无漏分区', '### 17.4').matchAll(
        /^\| `([^`]+)` \| `([^`]+)` \| ([^|]+?) \| ([^|]+?) \|/gm,
      ),
    ];
    expect(rows.map((m) => m[1])).toEqual([...SUBSYSTEM_IDS]);
    for (const row of rows) {
      const id = row[1] as (typeof SUBSYSTEM_IDS)[number];
      const code = row[2];
      const rawVehicle = row[3]?.trim() ?? '';
      const rawSetup = row[4]?.trim() ?? '';
      const parseList = (raw: string) =>
        raw === '—' ? [] : raw.replace(/`/g, '').split(',').map((s) => s.trim()).filter(Boolean);
      const meta = SUBSYSTEM_REGISTRY[id];
      expect(meta.code).toBe(code);
      expect([...meta.vehicleFields]).toEqual(parseList(rawVehicle));
      expect([...meta.setupFields]).toEqual(parseList(rawSetup));
    }
  });

  it('matches frozen v0.11.0 FS02 v2 48 B header layout and interpolation offsets', () => {
    const headerRows = [
      ...section('#### `FS02` v2 固定二进制文件头', '#### `FS01RPL6`').matchAll(
        /^\| `([^`]+)` \| (\d+)\.\.(\d+) \| (\d+) \|/gm,
      ),
    ];
    expect(headerRows.length).toBe(12);
    let expectedOffset = 0;
    for (const row of headerRows) {
      const start = Number(row[2]);
      const end = Number(row[3]);
      const size = Number(row[4]);
      expect(start).toBe(expectedOffset);
      expect(end - start + 1).toBe(size);
      expect(size).toBe(4);
      expectedOffset += size;
    }
    expect(expectedOffset).toBe(EPISODE_BUNDLE_HEADER_BYTES);
    expect(EPISODE_BUNDLE_HEADER_BYTES % EPISODE_BUNDLE_ALIGNMENT_BYTES).toBe(0);
    expect(EPISODE_BUNDLE_VERSION).toBe(2);

    expect([...CORE_FRAME_DISCRETE_OFFSETS]).toEqual([0, 2, 3, 4, 134, 135, 136, 137]);
    expect([...CORE_FRAME_QUAT_OFFSETS]).toEqual([8, 34, 38, 42, 46]);
    expect([...FRAME_EXTENSION_ANGLE_DEG_OFFSETS]).toEqual([6, 7, 8]);
  });

  it('preserves frozen departure and graphics settings declarations from section 15.3-15.4', () => {
    expectTypesMatchFrozenBlock('### 15.3 失控包线诊断', '## 16. `v0.10.0`');
  });

  it('enforces 3-way bidirectional parity of degraded-NaN allowed frame-pair slots across contracts, TS, and Rust', () => {
    const tsDerivedSlots: number[] = [];
    for (const entry of CORE_FRAME_LAYOUT.entries) {
      if (entry.allowDegradedNaN) {
        for (let i = 0; i < entry.length; i += 1) {
          tsDerivedSlots.push(entry.index + i);
        }
      }
    }
    for (const entry of FRAME_EXTENSION_LAYOUT.entries) {
      if (entry.allowDegradedNaN) {
        for (let i = 0; i < entry.length; i += 1) {
          tsDerivedSlots.push(CORE_FRAME_WORD_COUNT + entry.index + i);
        }
      }
    }
    expect([...DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS]).toEqual(tsDerivedSlots);
    expect([...FRAME_PAIR_DEGRADED_NAN_OFFSETS]).toEqual(tsDerivedSlots);

    const tsPredicateSlots: number[] = [];
    for (let slot = 0; slot < FRAME_PAIR_WORD_COUNT; slot += 1) {
      if (isDegradedNaNAllowedFramePairSlot(slot)) {
        tsPredicateSlots.push(slot);
      }
    }
    expect(tsPredicateSlots).toEqual(tsDerivedSlots);
    expect(isDegradedNaNAllowedFramePairSlot(-1)).toBe(false);
    expect(isDegradedNaNAllowedFramePairSlot(FRAME_PAIR_WORD_COUNT)).toBe(false);
    expect(isDegradedNaNAllowedFramePairSlot(Number.NaN)).toBe(false);
    expect(isDegradedNaNAllowedFramePairSlot(86.5)).toBe(false);

    const contractTableSlots = [
      ...parseQuietNaNSlotsFromLayoutTable('## 4. 核心 FrameTransportBuffer', '### 4.1', 0),
      ...parseQuietNaNSlotsFromLayoutTable('## 5. 扩展 FrameExtensionBuffer', '## 6. SharedArrayBuffer', CORE_FRAME_WORD_COUNT),
    ];
    expect(contractTableSlots).toEqual(tsDerivedSlots);

    const sec41 = section('### 4.1 刚体与角点语义', '### 4.2');
    const sec41Item7 = sec41.match(/^7\.\s+.*$/m)?.[0] ?? '';
    const sec41Core = sec41Item7.match(/Core `\[(\d+)\.\.(\d+)\]`/);
    const sec41Ext = sec41Item7.match(/Extension `\[(\d+)\.\.(\d+)\]`/);
    const sec41Pair = sec41Item7.match(/成对帧 `\[(\d+)\.\.(\d+)\]`/);
    expect(sec41Item7).toContain('`motion_ratio`');
    expect(sec41Item7).toContain('`rocker_residual_mm`');
    expect(sec41Core).not.toBeNull();
    expect(sec41Ext).not.toBeNull();
    expect(sec41Pair).not.toBeNull();
    const sec41Slots = [
      ...expandInclusiveRange(Number(sec41Core![1]), Number(sec41Core![2]), 0),
      ...expandInclusiveRange(Number(sec41Ext![1]), Number(sec41Ext![2]), CORE_FRAME_WORD_COUNT),
    ];
    expect(expandInclusiveRange(Number(sec41Pair![1]), Number(sec41Pair![2]), 0)).toEqual(
      expandInclusiveRange(Number(sec41Ext![1]), Number(sec41Ext![2]), CORE_FRAME_WORD_COUNT),
    );
    expect(sec41Slots).toEqual(tsDerivedSlots);

    const sec162 = section('### 16.2 零分配帧间姿态插值规范', '### 16.3');
    const sec162Match = sec162.match(
      /Core `motion_ratio\[4\]` `\[(\d+)\.\.(\d+)\]` 与 Extension `rocker_residual_mm\[4\]` `\[(\d+)\.\.(\d+)\]`，成对帧 `\[(\d+)\.\.(\d+)\]` 与 `\[(\d+)\.\.(\d+)\]`/,
    );
    expect(sec162Match, 'Section 16.2 must declare Core, Extension, and paired degraded-NaN slot ranges').not.toBeNull();
    const sec162Slots = [
      ...expandInclusiveRange(Number(sec162Match![1]), Number(sec162Match![2]), 0),
      ...expandInclusiveRange(Number(sec162Match![3]), Number(sec162Match![4]), CORE_FRAME_WORD_COUNT),
    ];
    const sec162PairedSlots = [
      ...expandInclusiveRange(Number(sec162Match![5]), Number(sec162Match![6]), 0),
      ...expandInclusiveRange(Number(sec162Match![7]), Number(sec162Match![8]), 0),
    ];
    expect(sec162Slots).toEqual(tsDerivedSlots);
    expect(sec162PairedSlots).toEqual(tsDerivedSlots);

    const rustSlots = parseRustDegradedNaNSlots();
    expect(rustSlots).toEqual(tsDerivedSlots);

    const rustEpisodeSrc = ['mod.rs', 'termination.rs', 'replay_v6.rs', 'runner.rs']
      .map((name) =>
        readFileSync(new URL(`../../../crates/fs01-physics/src/episode/${name}`, import.meta.url), 'utf8'),
      )
      .join('\n');
    expect(rustEpisodeSrc).toContain('is_degraded_nan_allowed_frame_pair_slot(slot)');
    expect(rustEpisodeSrc).not.toMatch(/!\(86\.\.90\)/);
    expect(rustEpisodeSrc).not.toMatch(/!\(157\.\.161\)/);

    const tsEpisodeBundleSrc = readFileSync(new URL('../src/episode-bundle.ts', import.meta.url), 'utf8');
    expect(tsEpisodeBundleSrc).toContain('isDegradedNaNAllowedFramePairSlot');

    const tsInterpolateSrc = readFileSync(new URL('../src/frame-interpolate.ts', import.meta.url), 'utf8');
    expect(tsInterpolateSrc).toContain('isDegradedNaNAllowedFramePairSlot');
  });
});

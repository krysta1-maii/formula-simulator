import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_LAYOUT,
  FRAME_EXTENSION_LAYOUT,
  TELEMETRY_SAMPLE_LAYOUT,
  TELEMETRY_SAMPLE_V5_LAYOUT,
  TELEMETRY_SAMPLE_V6_LAYOUT,
  type FrameLayout,
} from '../src/frame-layout';
import {
  EPISODE_BUNDLE_ALIGNMENT_BYTES,
  EPISODE_BUNDLE_HEADER_BYTES,
} from '../src/episode-bundle';
import {
  CORE_FRAME_DISCRETE_OFFSETS,
  CORE_FRAME_QUAT_OFFSETS,
  FRAME_EXTENSION_ANGLE_DEG_OFFSETS,
} from '../src/frame-interpolate';
import { CACHE_BYPASS_REQUEST_TYPES } from '../src/messages';
import {
  CONDITION_V3_FIELDS,
  INPUT_V3_FIELDS,
  RIG_CONFIG_V3_FIELDS,
  SETUP_V3_FIELDS,
  SPEC_V3_FIELDS,
  VIEW_V3_FIELDS,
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
  return [...section(startMarker, endMarker).matchAll(/^\| `([^`]+)` \|/gm)]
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
  ['backend.ts', new URL('../src/backend.ts', import.meta.url)],
  ['subsystems.ts', new URL('../src/subsystems.ts', import.meta.url)],
  ['excitation-program.ts', new URL('../src/excitation-program.ts', import.meta.url)],
  ['departure.ts', new URL('../src/departure.ts', import.meta.url)],
  ['graphics.ts', new URL('../src/graphics.ts', import.meta.url)],
  ['episode-bundle.ts', new URL('../src/episode-bundle.ts', import.meta.url)],
  ['frame-layout.ts', new URL('../src/frame-layout.ts', import.meta.url)],
] as const) {
  for (const [name, declaration] of declarationsIn(readFileSync(url, 'utf8'), fileName)) {
    localDeclarations.set(name, declaration);
  }
}

function expectTypesMatchFrozenBlock(startMarker: string, endMarker?: string): void {
  const blocks = [...section(startMarker, endMarker).matchAll(/```ts\n([\s\S]*?)```/g)];
  expect(blocks.length, `${startMarker} must contain TypeScript declarations`).toBeGreaterThan(0);
  for (const [index, block] of blocks.entries()) {
    const expected = declarationsIn(block[1] ?? '', `${startMarker}:${index}`);
    expect(expected.size).toBeGreaterThan(0);
    for (const [name, declaration] of expected) {
      expect(localDeclarations.get(name), `Frozen declaration ${name}`).toBe(declaration);
    }
  }
}

describe('contracts.v5-nextgen drift guards', () => {
  it('matches every core, extension, and 100 Hz telemetry sample offset, length and order in the frozen tables', () => {
    expect(comparableEntries(CORE_FRAME_LAYOUT)).toEqual(
      parseLayout('## 4. 核心 FrameTransportBuffer', '### 4.1'),
    );
    expect(comparableEntries(FRAME_EXTENSION_LAYOUT)).toEqual(
      parseLayout('## 5. 扩展 FrameExtensionBuffer', '## 6. SharedArrayBuffer'),
    );
    expect(comparableEntries(TELEMETRY_SAMPLE_V5_LAYOUT)).toEqual(
      parseLayout('#### 9.2.1 `100 Hz` 示波遥测采样记录布局', '#### 9.2.2'),
    );
    expect(comparableEntries(TELEMETRY_SAMPLE_LAYOUT)).toEqual(
      comparableEntries(TELEMETRY_SAMPLE_V6_LAYOUT),
    );
    const v6Expected = parseLayout('#### 9.2.2', '### 9.3 隔离seek和恢复');
    expect(comparableEntries(TELEMETRY_SAMPLE_V6_LAYOUT)).toEqual(v6Expected);
    expect(comparableEntries(TELEMETRY_SAMPLE_V6_LAYOUT).slice(0, TELEMETRY_SAMPLE_V5_LAYOUT.entries.length))
      .toEqual(comparableEntries(TELEMETRY_SAMPLE_V5_LAYOUT));
  });

  it('matches all five schema field tables and the root layer order', () => {
    expect([...SPEC_V3_FIELDS]).toEqual(schemaFields('### 2.1 `spec`', '### 2.2 `setup`'));
    expect([...SETUP_V3_FIELDS]).toEqual(schemaFields('### 2.2 `setup`', '### 2.3 `condition`'));
    expect([...CONDITION_V3_FIELDS]).toEqual(schemaFields('### 2.3 `condition`', '### 2.4 `input`'));
    expect([...INPUT_V3_FIELDS]).toEqual(schemaFields('### 2.4 `input`', '### 2.5 `view`'));
    expect([...VIEW_V3_FIELDS]).toEqual(schemaFields('### 2.5 `view`', '### 2.6 清洗'));

    const rootBlock = section('五层根类型在两端一一对应', '下列各表中的');
    const rootFields = rootBlock.match(/export interface RigConfigV3 \{([\s\S]*?)\}/)?.[1] ?? '';
    expect([...rootFields.matchAll(/^\s{2}(spec|setup|condition|input|view):/gm)]
      .map((match) => match[1])).toEqual([...RIG_CONFIG_V3_FIELDS]);
  });

  it('matches frozen common, excitation and backend declarations through the TypeScript AST', () => {
    expectTypesMatchFrozenBlock('## 1. 通用标量', '## 2. 五层参数 Schema');
    expectTypesMatchFrozenBlock('### 2.4 `input`', '### 2.5 `view`');
    expectTypesMatchFrozenBlock('### 8.1 完整公开类型', '### 8.2 TrimResult');
  });

  it('matches frozen trim, timeline, snapshot and sweep dependency declarations', () => {
    expectTypesMatchFrozenBlock('### 8.2 TrimResult', '### 8.3 命令和事件信封');
    expectTypesMatchFrozenBlock('### 8.4 配置哈希', '### 8.5 冻结错误码');
    expectTypesMatchFrozenBlock('### 9.1 完整跨步状态审计', '### 9.2 采样和容量');
    expectTypesMatchFrozenBlock('### 10.1 请求', '### 10.2 duration');
  });

  it('matches frozen replay sample envelope and file declarations', () => {
    expectTypesMatchFrozenBlock('### 9.4', '## 10.');
  });

  it('matches frozen v0.9.0 (v6 backward-compatible extension) declarations and 11-subsystem partition', () => {
    expectTypesMatchFrozenBlock('## 15. `v0.9.0`', '## 16. `v0.10.0`');

    const rows = [
      ...section('### 15.1', '### 15.2').matchAll(
        /^\| `([^`]+)` \| `([^`]+)` \| ([^|]+?) \| ([^|]+?) \|/gm,
      ),
    ];
    expect(rows.map((m) => m[1])).toEqual([...SUBSYSTEM_IDS]);
    for (const row of rows) {
      const id = row[1] as (typeof SUBSYSTEM_IDS)[number];
      const code = row[2];
      const rawSpec = row[3]?.trim() ?? '';
      const rawSetup = row[4]?.trim() ?? '';
      const parseList = (raw: string) =>
        raw === '—' ? [] : raw.replace(/`/g, '').split(',').map((s) => s.trim()).filter(Boolean);
      const meta = SUBSYSTEM_REGISTRY[id];
      expect(meta.code).toBe(code);
      expect([...meta.specFields]).toEqual(parseList(rawSpec));
      expect([...meta.setupFields]).toEqual(parseList(rawSetup));
    }
  });

  it('matches frozen v0.10.0 M0 FS02 header layout, interpolation offsets, and dual state-machine declarations', () => {
    expectTypesMatchFrozenBlock('## 16. `v0.10.0`');

    const headerRows = [
      ...section('#### 固定二进制文件头', '#### 分段排列').matchAll(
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

    expect([...CORE_FRAME_DISCRETE_OFFSETS]).toEqual([0, 2, 3, 4, 134, 135, 136, 137]);
    expect([...CORE_FRAME_QUAT_OFFSETS]).toEqual([8, 34, 38, 42, 46]);
    expect([...FRAME_EXTENSION_ANGLE_DEG_OFFSETS]).toEqual([6, 7, 8]);
    expect(CACHE_BYPASS_REQUEST_TYPES.has('episodeSolve')).toBe(true);
    expect(CACHE_BYPASS_REQUEST_TYPES.has('episodeDecodeReplay')).toBe(true);
  });
});

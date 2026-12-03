import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_TARGETS,
  SOURCE_LAYERS,
  scanLayerImports,
  type LayerImport,
} from './support/layer-imports';

/**
 * P0-1 · 依赖方向门禁（零依赖单测，随 `pnpm -r test` 自动阻断）。
 *
 * 规则见 `support/layer-imports.ts`：`ui → domain` 合法；`ui/domain/runtime/platform` 不得反向或横向
 * 依赖；`app/**` 为唯一组合根。当前 17 处违规逐条登记为带期号的白名单，**P2-8 完工后整表删除**。
 */

interface IgnoreEntry {
  readonly file: string;
  readonly line: number;
  readonly from: string;
  readonly to: string;
  readonly kind: 'value' | 'type';
  /** 计划期号（P2-1 ~ P2-7）。 */
  readonly phase: string;
}

/** `docs/plan/ui-redesign-plan.md` §1.3 全表：值导入 14 处 / 9 文件，含 `import type` 共 17 处 / 11 文件。 */
const LAYER_BOUNDARY_IGNORE: readonly IgnoreEntry[] = [
  // P2-1 组合根外移（ui/stores/workbench.ts → app/composition/workbench.ts）
  { file: 'apps/web/src/ui/stores/workbench.ts', line: 14, from: 'ui', to: 'runtime', kind: 'value', phase: 'P2-1' },
  { file: 'apps/web/src/ui/stores/workbench.ts', line: 43, from: 'ui', to: 'platform', kind: 'value', phase: 'P2-1' },
  // P2-2 组件去平台化（isTauriDesktop() → store.capabilities()）
  { file: 'apps/web/src/ui/components/TopBar.tsx', line: 12, from: 'ui', to: 'platform', kind: 'value', phase: 'P2-2' },
  { file: 'apps/web/src/ui/components/LeftPanel.tsx', line: 18, from: 'ui', to: 'platform', kind: 'value', phase: 'P2-2' },
  { file: 'apps/web/src/ui/components/OscilloscopeDock.tsx', line: 3, from: 'ui', to: 'platform', kind: 'value', phase: 'P2-2' },
  { file: 'apps/web/src/ui/components/DetachedOscilloscopeApp.tsx', line: 3, from: 'ui', to: 'platform', kind: 'value', phase: 'P2-2' },
  // P2-3 domain 去 runtime（默认实现移到组合根注入）
  { file: 'apps/web/src/domain/sweep/controller.ts', line: 33, from: 'domain', to: 'runtime', kind: 'value', phase: 'P2-3' },
  { file: 'apps/web/src/domain/sweep/controller.ts', line: 34, from: 'domain', to: 'runtime', kind: 'value', phase: 'P2-3' },
  { file: 'apps/web/src/domain/sweep/controller.ts', line: 35, from: 'domain', to: 'runtime', kind: 'value', phase: 'P2-3' },
  { file: 'apps/web/src/domain/sweep/controller.ts', line: 36, from: 'domain', to: 'runtime', kind: 'type', phase: 'P2-3' },
  // P2-4 domain 去 platform（FileSink + OscBridgePort 两个端口）
  { file: 'apps/web/src/domain/export/poster.ts', line: 4, from: 'domain', to: 'platform', kind: 'value', phase: 'P2-4' },
  { file: 'apps/web/src/domain/replay/controller.ts', line: 24, from: 'domain', to: 'platform', kind: 'value', phase: 'P2-4' },
  { file: 'apps/web/src/domain/sweep/controller.ts', line: 42, from: 'domain', to: 'platform', kind: 'value', phase: 'P2-4' },
  // P2-5 domain 去 ui（纯格式函数与物理常量下沉到 domain/）
  { file: 'apps/web/src/domain/export/poster.ts', line: 3, from: 'domain', to: 'ui', kind: 'value', phase: 'P2-5' },
  // P2-6 runtime 去 platform（getRuntimeMode 迁入 app/）
  { file: 'apps/web/src/runtime/worker-client.ts', line: 7, from: 'runtime', to: 'platform', kind: 'value', phase: 'P2-6' },
  // P2-7 platform 去 ui / domain（提取最小接口由组合根注入）
  { file: 'apps/web/src/platform/desktop/smoke-driver.ts', line: 2, from: 'platform', to: 'ui', kind: 'type', phase: 'P2-7' },
  { file: 'apps/web/src/platform/desktop/detached-osc-controller.ts', line: 23, from: 'platform', to: 'domain', kind: 'type', phase: 'P2-7' },
];

const VALID_PHASES = new Set(['P2-1', 'P2-2', 'P2-3', 'P2-4', 'P2-5', 'P2-6', 'P2-7']);

function sortKey(entry: { readonly file: string; readonly line: number }): string {
  return `${entry.file}:${String(entry.line).padStart(4, '0')}`;
}

function toEntry(violation: LayerImport): IgnoreEntry {
  return {
    file: violation.file,
    line: violation.line,
    from: violation.from,
    to: violation.to,
    kind: violation.kind,
    phase: 'P2-?',
  };
}

function matches(violation: LayerImport, entry: IgnoreEntry): boolean {
  return (
    violation.file === entry.file
    && violation.line === entry.line
    && violation.from === entry.from
    && violation.to === entry.to
    && violation.kind === entry.kind
  );
}

describe('P0-1 依赖方向门禁', () => {
  const scan = scanLayerImports();

  it('规则表：四层单向，app 为唯一允许跨层的组合根', () => {
    expect([...Object.keys(FORBIDDEN_TARGETS)].sort()).toEqual([...SOURCE_LAYERS].sort());
    expect(FORBIDDEN_TARGETS.app).toEqual([]);
    expect(FORBIDDEN_TARGETS.ui).toEqual(['runtime', 'platform', 'app']);
    expect(FORBIDDEN_TARGETS.domain).toEqual(['runtime', 'platform', 'ui', 'app']);
    expect(FORBIDDEN_TARGETS.runtime).toEqual(['platform', 'ui', 'domain', 'app']);
    expect(FORBIDDEN_TARGETS.platform).toEqual(['ui', 'domain', 'app']);
    for (const layer of SOURCE_LAYERS) {
      for (const target of FORBIDDEN_TARGETS[layer]) {
        expect(SOURCE_LAYERS).toContain(target);
      }
    }
  });

  it('扫描覆盖 apps/web/src 全部 TS/TSX 文件，且无未解析 module specifier', () => {
    expect(scan.files.length).toBeGreaterThan(0);
    expect(scan.files.every((file) => /^apps\/web\/src\/.+\.tsx?$/.test(file))).toBe(true);
    expect(scan.unresolvedSpecifiers).toEqual([]);
    expect(scan.imports.length).toBeGreaterThan(scan.files.length);
  });

  it('覆盖 export ... from 重导出、import type 与动态 import()', () => {
    const reExports = scan.imports.filter((entry) => entry.syntax === 'export-from');
    expect(reExports.some((entry) => entry.file === 'apps/web/src/index.ts' && entry.to === 'ui')).toBe(true);
    expect(reExports.some((entry) => entry.file === 'apps/web/src/index.ts' && entry.to === 'domain')).toBe(true);
    expect(scan.imports.some((entry) => entry.kind === 'type')).toBe(true);
    expect(
      scan.imports.some((entry) => entry.syntax === 'dynamic-import' && entry.specifier === '@fs01/renderer'),
    ).toBe(true);
  });

  it('零未登记违规，且白名单无残留条目', () => {
    const unregistered = scan.violations.filter(
      (violation) => violation.inlineIgnore === null
        && !LAYER_BOUNDARY_IGNORE.some((entry) => matches(violation, entry)),
    );
    expect(unregistered).toEqual([]);

    const stale = LAYER_BOUNDARY_IGNORE.filter(
      (entry) => !scan.violations.some((violation) => matches(violation, entry)),
    );
    expect(stale).toEqual([]);

    // P0 不在源码内登记白名单（本期零源码改动）；P2 若改用内联标记，须同步删除本断言。
    expect(scan.violations.filter((violation) => violation.inlineIgnore !== null)).toEqual([]);

    for (const entry of LAYER_BOUNDARY_IGNORE) {
      expect(VALID_PHASES.has(entry.phase), `${entry.file}:${entry.line} 期号无效`).toBe(true);
      expect(entry.from).not.toBe('app');
    }
  });
});

/** §1.3 基线对账：证明门禁有效、不是空跑。**P2-8 删除白名单时整块删除本 describe。** */
describe('P0-1 §1.3 基线对账（白名单清空前有效）', () => {
  const scan = scanLayerImports();

  it('17 处违规与 §1.3 全表逐条一致（值 14 / type 3 / 11 文件）', () => {
    const discovered = scan.violations
      .map((violation) => ({ ...toEntry(violation), phase: 'P2-?' }))
      .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    const expected = [...LAYER_BOUNDARY_IGNORE].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

    expect(discovered.map(({ phase: _phase, ...rest }) => rest)).toEqual(
      expected.map(({ phase: _phase, ...rest }) => rest),
    );
    expect(scan.violations).toHaveLength(17);
    expect(scan.violations.filter((violation) => violation.kind === 'value')).toHaveLength(14);
    expect(scan.violations.filter((violation) => violation.kind === 'type')).toHaveLength(3);
    expect(new Set(scan.violations.map((violation) => violation.file)).size).toBe(11);
  });
});

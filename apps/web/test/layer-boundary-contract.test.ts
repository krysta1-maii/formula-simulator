import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_TARGETS,
  SOURCE_LAYERS,
  scanLayerImports,
} from './support/layer-imports';

describe('P0-1 依赖方向门禁', () => {
  const scan = scanLayerImports();

  it('规则表：四层单向，app 为唯一允许跨层的组合根', () => {
    expect([...Object.keys(FORBIDDEN_TARGETS)].sort()).toEqual([...SOURCE_LAYERS].sort());
    expect(FORBIDDEN_TARGETS.app).toEqual([]);
    expect(FORBIDDEN_TARGETS.ui).toEqual(['runtime', 'platform', 'app']);
    expect(FORBIDDEN_TARGETS.domain).toEqual(['runtime', 'platform', 'ui', 'app']);
    expect(FORBIDDEN_TARGETS.runtime).toEqual(['platform', 'ui', 'domain', 'app']);
    expect(FORBIDDEN_TARGETS.platform).toEqual(['runtime', 'ui', 'domain', 'app']);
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
    expect(reExports.some((entry) => entry.file === 'apps/web/src/index.ts' && entry.to === 'app')).toBe(true);
    expect(reExports.some((entry) => entry.file === 'apps/web/src/index.ts' && entry.to === 'domain')).toBe(true);
    expect(scan.imports.some((entry) => entry.kind === 'type')).toBe(true);
    expect(
      scan.imports.some((entry) => entry.syntax === 'dynamic-import' && entry.specifier === '@fs01/renderer'),
    ).toBe(true);
  });

  it('零跨层违规，且源码内不含内联白名单标记', () => {
    expect(scan.violations).toEqual([]);
    expect(scan.imports.filter((entry) => entry.inlineIgnore !== null)).toEqual([]);
  });
});

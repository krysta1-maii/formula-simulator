import { describe, expect, it } from 'vitest';
import {
  CHROME_CONTROL_SELECTORS,
  CONTROL_SELECTORS,
  TOKENS_STYLE_NAME,
  alphaTokensOf,
  collectBorderHits,
  collectControlHeightHits,
  collectFontSizeHits,
  collectRadiusHits,
  collectShadowHits,
  collectSpacingHits,
  findColorHitsInCode,
  findColorHitsInCss,
  listComponentFiles,
  listStyleFiles,
  radiusTokensOf,
  spacingTokensOf,
  stripCodeComments,
  stripCssComments,
  type ColorHit,
  type ScaleHit,
  type TextFile,
} from './support/style-metrics';

/**
 * P0-2 · token 纪律门禁（零依赖单测，随 `pnpm -r test` 自动阻断）。
 *
 * - **warn 模式（本期）**：只报计数与清单，不阻断合入；
 * - **error 模式（P1-8 起）**：裸 hex/rgba = 0，且圆角 / 字号 / 阴影 / 间距 / 控件高度 / 边框 alpha 取值 ⊆ 白名单。
 *
 * 白名单即 P1-1 的目标尺度（`docs/plan/ui-redesign-plan.md` §5.2 P1-1）。
 */

/** P1-8 把返回值从 `'warn'` 改为 `'error'`。 */
function gateMode(): 'warn' | 'error' {
  return 'warn';
}

const MODE = gateMode();

const ALLOWED_RADIUS_LITERALS = new Set(['0', '0px', '4px', '6px', '10px', '50%', '999px']);
const ALLOWED_RADIUS_REFS = /^var\(--r-(?:sm|md|lg)\)$/;

const ALLOWED_FONT_SIZES = new Set(['11px', '12px', '13px', '15px', '18px']);
const ALLOWED_FONT_SIZE_REFS = /^var\(--fs-(?:11|12|13|15|18)\)$/;

const ALLOWED_SHADOWS = new Set(['none']);
const ALLOWED_SHADOW_REFS = /^var\(--shadow-(?:panel|float)\)$/;

const ALLOWED_SPACING_REFS = /^var\(--sp-[1-8]\)$/;
const ALLOWED_CONTROL_HEIGHTS = new Set(['24px', '28px', '100%', 'auto', 'inherit']);
const ALLOWED_CONTROL_HEIGHT_REFS = /^var\(--ctl-h(?:-compact)?\)$/;

function cssFixture(name: string, raw: string): TextFile {
  return { name, abs: name, rel: `fixture/${name}`, raw, stripped: stripCssComments(raw) };
}

function codeFixture(name: string, raw: string): TextFile {
  return { name, abs: name, rel: `fixture/${name}`, raw, stripped: stripCodeComments(raw) };
}

function describeHit(hit: ScaleHit): string {
  return `${hit.rel}:${hit.line} ${hit.selector} { ${hit.prop}: ${hit.value} }`;
}

function describeColor(hit: ColorHit): string {
  return `${hit.file}:${hit.line} ${hit.value}`;
}

function radiusViolation(hit: ScaleHit): string | null {
  for (const token of radiusTokensOf(hit.value)) {
    if (ALLOWED_RADIUS_LITERALS.has(token) || ALLOWED_RADIUS_REFS.test(token)) continue;
    return `${describeHit(hit)} → 圆角取值 ${token}`;
  }
  return null;
}

function fontSizeViolation(hit: ScaleHit): string | null {
  const value = hit.value.replace(/\s*!important\s*$/i, '').trim();
  if (ALLOWED_FONT_SIZES.has(value) || ALLOWED_FONT_SIZE_REFS.test(value)) return null;
  return `${describeHit(hit)} → 字号取值 ${value}`;
}

function shadowViolation(hit: ScaleHit): string | null {
  const value = hit.value.replace(/\s*!important\s*$/i, '').trim();
  if (ALLOWED_SHADOWS.has(value) || ALLOWED_SHADOW_REFS.test(value)) return null;
  return `${describeHit(hit)} → 阴影取值 ${value}`;
}

function spacingTokenAllowed(token: string): boolean {
  if (token === '0' || token === 'auto') return true;
  if (ALLOWED_SPACING_REFS.test(token)) return true;
  const px = /^-?(\d*\.?\d+)px$/.exec(token);
  if (px === null) return false;
  const value = Number(px[1]);
  return Number.isFinite(value) && value % 4 === 0;
}

function spacingViolation(hit: ScaleHit): string | null {
  for (const token of spacingTokensOf(hit.value)) {
    if (spacingTokenAllowed(token)) continue;
    return `${describeHit(hit)} → 间距取值 ${token}（非 4px 栅格）`;
  }
  return null;
}

function controlHeightViolation(hit: ScaleHit): string | null {
  const value = hit.value.replace(/\s*!important\s*$/i, '').trim();
  if (ALLOWED_CONTROL_HEIGHTS.has(value) || ALLOWED_CONTROL_HEIGHT_REFS.test(value)) return null;
  return `${describeHit(hit)} → 控件高度取值 ${value}`;
}

function borderAlphaViolation(hit: ScaleHit): string | null {
  const alphas = alphaTokensOf(hit.value);
  if (alphas.length === 0) return null;
  return `${describeHit(hit)} → 边框裸 alpha ${alphas.join(', ')}（线色只走 --line-subtle / --line-strong）`;
}

function collectViolations(): Record<string, string[]> {
  const styleFiles = listStyleFiles();
  const styleFilesNoTokens = styleFiles.filter((file) => file.name !== TOKENS_STYLE_NAME);
  const componentFiles = listComponentFiles();

  const colors = [
    ...styleFilesNoTokens.flatMap(findColorHitsInCss),
    ...componentFiles.flatMap(findColorHitsInCode),
  ].map(describeColor);

  const toList = (hits: readonly ScaleHit[], check: (hit: ScaleHit) => string | null): string[] =>
    hits.map(check).filter((entry): entry is string => entry !== null);

  return {
    裸色值: colors,
    圆角: toList(collectRadiusHits(styleFiles), radiusViolation),
    字号: toList(collectFontSizeHits(styleFiles), fontSizeViolation),
    阴影: toList(collectShadowHits(styleFiles), shadowViolation),
    间距: toList(collectSpacingHits(styleFilesNoTokens), spacingViolation),
    控件高度: toList(collectControlHeightHits(styleFiles, CONTROL_SELECTORS), controlHeightViolation),
    边框alpha: toList(collectBorderHits(styleFiles), borderAlphaViolation),
  };
}

function formatReport(violations: Record<string, string[]>): string {
  const lines: string[] = ['[P0-2 token 纪律门禁 · warn 模式]'];
  for (const [category, entries] of Object.entries(violations)) {
    lines.push(`- ${category}: ${entries.length} 处`);
    for (const entry of entries.slice(0, 12)) lines.push(`    ${entry}`);
    if (entries.length > 12) lines.push(`    … 另有 ${entries.length - 12} 处`);
  }
  return lines.join('\n');
}

describe('P0-2 扫描器自检（证明门禁非空跑）', () => {
  it('CSS：命中裸 hex / rgba 与圆角 / 字号 / 阴影 / 间距 / 控件高度 / 边框 alpha，且注释内色值不误报', () => {
    const file = cssFixture(
      'fixture.css',
      [
        '/* #ffffff 注释内色值不应命中 */',
        '.btn {',
        '  height: 30px;',
        '  border-radius: 12px;',
        '  font-size: 12.5px;',
        '  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.44);',
        '  padding: 3px 7px;',
        '  border: 1px solid rgba(255, 255, 255, 0.08);',
        '  color: #45d9c8;',
        '}',
      ].join('\n'),
    );

    const colors = findColorHitsInCss(file);
    expect(colors).toHaveLength(3);
    expect(new Set(colors.map((hit) => hit.value))).toEqual(
      new Set(['rgba(0, 0, 0, 0.44)', 'rgba(255, 255, 255, 0.08)', '#45d9c8']),
    );
    expect(colors.some((hit) => hit.value === '#ffffff')).toBe(false);

    expect(collectRadiusHits([file]).map((hit) => hit.value)).toEqual(['12px']);
    expect(collectFontSizeHits([file]).map((hit) => hit.value)).toEqual(['12.5px']);
    expect(collectShadowHits([file]).map((hit) => hit.value)).toEqual(['0 3px 10px rgba(0, 0, 0, 0.44)']);
    expect(collectSpacingHits([file]).map((hit) => hit.value)).toEqual(['3px 7px']);
    expect(collectControlHeightHits([file], ['.btn']).map((hit) => hit.value)).toEqual(['30px']);
    expect(alphaTokensOf('1px solid rgba(255, 255, 255, 0.08)')).toEqual(['0.08']);
    expect(radiusTokensOf('12px 50%')).toEqual(['12px', '50%']);
    expect(spacingTokensOf('3px 7px')).toEqual(['3px', '7px']);
  });

  it('TSX：只命中字符串与模板字面量，注释不误报且行号准确', () => {
    const file = codeFixture(
      'fixture.tsx',
      [
        '// #ffffff 整行注释不应命中',
        '/* #abcdef 块注释不应命中 */',
        "const fallback = '#45d9c8';",
        'const soft = `rgba(69, 217, 200, 0.15)`;',
        "const id = 'app';",
      ].join('\n'),
    );

    const hits = findColorHitsInCode(file);
    expect(hits).toHaveLength(2);
    expect(hits.map((hit) => hit.value).sort()).toEqual(['#45d9c8', 'rgba(69, 217, 200, 0.15)'].sort());
    expect(hits.map((hit) => hit.line).sort()).toEqual([3, 4]);
  });

  it('白名单判定：越界取值必须被拦下', () => {
    const file = cssFixture(
      'violations.css',
      [
        '.btn {',
        '  height: 30px;',
        '  border-radius: 12px;',
        '  font-size: 12.5px;',
        '  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.44);',
        '  padding: 3px 7px;',
        '  border: 1px solid rgba(255, 255, 255, 0.08);',
        '}',
        '.ok {',
        '  height: var(--ctl-h-compact);',
        '  border-radius: var(--r-sm);',
        '  font-size: var(--fs-12);',
        '  box-shadow: var(--shadow-panel);',
        '  padding: var(--sp-1) var(--sp-2);',
        '  border: 1px solid var(--line-subtle);',
        '}',
      ].join('\n'),
    );

    expect(radiusViolation(collectRadiusHits([file])[0]!)).toContain('圆角取值 12px');
    expect(radiusViolation(collectRadiusHits([file])[1]!)).toBeNull();
    expect(fontSizeViolation(collectFontSizeHits([file])[0]!)).toContain('字号取值 12.5px');
    expect(fontSizeViolation(collectFontSizeHits([file])[1]!)).toBeNull();
    expect(shadowViolation(collectShadowHits([file])[0]!)).toContain('阴影取值');
    expect(shadowViolation(collectShadowHits([file])[1]!)).toBeNull();
    expect(spacingViolation(collectSpacingHits([file])[0]!)).toContain('非 4px 栅格');
    expect(spacingViolation(collectSpacingHits([file])[1]!)).toBeNull();
    expect(controlHeightViolation(collectControlHeightHits([file], ['.btn', '.ok'])[0]!)).toContain('控件高度取值 30px');
    expect(controlHeightViolation(collectControlHeightHits([file], ['.btn', '.ok'])[1]!)).toBeNull();
    expect(borderAlphaViolation(collectBorderHits([file])[0]!)).toContain('边框裸 alpha 0.08');
    expect(borderAlphaViolation(collectBorderHits([file])[1]!)).toBeNull();
  });

  it('控件高度口径：chrome 子集与全控件集合均非空且为超集', () => {
    expect(CHROME_CONTROL_SELECTORS.length).toBeGreaterThan(0);
    for (const selector of CHROME_CONTROL_SELECTORS) {
      expect(CONTROL_SELECTORS).toContain(selector);
    }
  });
});

describe('P0-2 token 纪律门禁', () => {
  const violations = collectViolations();
  const total = Object.values(violations).reduce((sum, entries) => sum + entries.length, 0);

  it.runIf(MODE === 'warn')('warn 模式：报出计数与清单，不阻断合入', () => {
    const report = formatReport(violations);
    console.warn(report);
    expect(report).toContain('[P0-2 token 纪律门禁 · warn 模式]');
    expect(Object.keys(violations)).toEqual(['裸色值', '圆角', '字号', '阴影', '间距', '控件高度', '边框alpha']);
    expect(total).toBeGreaterThanOrEqual(0);
  });

  it.runIf(MODE === 'error')('error 模式：裸 hex/rgba = 0 且各尺度取值 ⊆ 白名单', () => {
    expect(violations).toEqual({
      裸色值: [],
      圆角: [],
      字号: [],
      阴影: [],
      间距: [],
      控件高度: [],
      边框alpha: [],
    });
  });
});

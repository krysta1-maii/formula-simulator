/**
 * P0-2 / P0-5 · 零依赖样式与绘制色度量（不新增任何依赖；TS/TSX 侧复用仓内 `typescript@5.9.3` AST）。
 *
 * 统计口径（与 `docs/plan/ui-redesign-plan.md` §1.1 对齐，全部由脚本产出）：
 * - 样式文件：`apps/web/src/ui/styles/*.css`（8 个）；「去注释」= 剔除 CSS 块注释且**保留行数**（便于报行号）；
 * - 行数同时给 `wc -l` 口径（换行符数）与「按行分割」口径；
 * - 选择器块 = 去注释后 `{` 出现次数（含 `@media` / `@keyframes` 块）；
 * - 颜色字面量：样式侧统计**除 `tokens.css` 外**的 hex / rgb()/rgba()；组件侧用 AST 只扫字符串与模板字面量；
 * - 圆角 / 字号 / 阴影 / 间距 / 控件高度 / 边框 alpha 均为去注释后的**去重取值集合**。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));

/** `apps/web` 包根目录。 */
export const WEB_ROOT = resolve(HERE, '../..');
/** 仓库根目录。 */
export const REPO_ROOT = resolve(WEB_ROOT, '../..');
/** `apps/web/src/ui/styles` 目录。 */
export const STYLES_DIR = resolve(WEB_ROOT, 'src/ui/styles');
/** `apps/web/src/ui/components` 目录。 */
export const COMPONENTS_DIR = resolve(WEB_ROOT, 'src/ui/components');
/** token 唯一真源文件名。 */
export const TOKENS_STYLE_NAME = 'tokens.css';

export interface TextFile {
  readonly name: string;
  readonly abs: string;
  readonly rel: string;
  readonly raw: string;
  /** 去注释但保留行数与行号。 */
  readonly stripped: string;
}

export function toRepoPath(absPath: string): string {
  return relative(REPO_ROOT, absPath).split(sep).join('/');
}

/** 剔除 CSS 块注释，保留行数（换行符原样保留）。 */
export function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => '\n'.repeat(comment.split('\n').length - 1));
}

/** 剔除 TS/TSX 块注释与整行 `//` 注释，保留行数。 */
export function stripCodeComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => '\n'.repeat(comment.split('\n').length - 1))
    .replace(/^\s*\/\/.*$/gm, '');
}

export function normalizeWs(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function stripImportant(value: string): string {
  return normalizeWs(value.replace(/\s*!important\s*$/i, ''));
}

export function readTextFile(abs: string, strip: (source: string) => string): TextFile {
  const raw = readFileSync(abs, 'utf8');
  return { name: abs.split(sep).pop() ?? '', abs, rel: toRepoPath(abs), raw, stripped: strip(raw) };
}

export function listStyleFiles(): TextFile[] {
  return readdirSync(STYLES_DIR)
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => readTextFile(join(STYLES_DIR, name), stripCssComments));
}

export function listComponentFiles(): TextFile[] {
  return readdirSync(COMPONENTS_DIR)
    .filter((name) => /\.tsx?$/.test(name))
    .sort()
    .map((name) => readTextFile(join(COMPONENTS_DIR, name), stripCodeComments));
}

/** 由字符下标求 1-based 行号。 */
export function createLineLocator(text: string): (index: number) => number {
  const newlines: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines.push(i);
  }
  return (index: number): number => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((newlines[mid] ?? -1) < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

export interface CssDeclaration {
  readonly file: string;
  readonly rel: string;
  readonly line: number;
  readonly selector: string;
  readonly prop: string;
  readonly value: string;
}

/** 提取叶子规则块内匹配 `propPattern` 的声明（`@media` 内层规则同样覆盖）。 */
export function extractDeclarations(files: readonly TextFile[], propPattern: RegExp): CssDeclaration[] {
  const out: CssDeclaration[] = [];
  for (const file of files) {
    const locate = createLineLocator(file.stripped);
    for (const block of file.stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = normalizeWs(block[1] ?? '');
      const body = block[2] ?? '';
      const bodyStart = (block.index ?? 0) + block[0].indexOf('{') + 1;
      for (const decl of body.matchAll(/(?:^|;)\s*([a-zA-Z-]+)\s*:\s*([^;]+)/g)) {
        const prop = (decl[1] ?? '').toLowerCase();
        if (!propPattern.test(prop)) continue;
        out.push({
          file: file.name,
          rel: file.rel,
          line: locate(bodyStart + (decl.index ?? 0)),
          selector,
          prop,
          value: normalizeWs(decl[2] ?? ''),
        });
      }
    }
  }
  return out;
}

const HEX_PATTERN = /#[0-9a-fA-F]{3,8}\b/g;
const RGB_PATTERN = /rgba?\(\s*[^)]*\)/g;

export interface ColorHit {
  readonly file: string;
  readonly line: number;
  readonly kind: 'hex' | 'rgb';
  readonly value: string;
}

/** CSS 侧裸色值命中（已去注释，行号可用）。 */
export function findColorHitsInCss(file: TextFile): ColorHit[] {
  const locate = createLineLocator(file.stripped);
  const hits: ColorHit[] = [];
  for (const match of file.stripped.matchAll(HEX_PATTERN)) {
    hits.push({ file: file.rel, line: locate(match.index ?? 0), kind: 'hex', value: (match[0] ?? '').toLowerCase() });
  }
  for (const match of file.stripped.matchAll(RGB_PATTERN)) {
    hits.push({ file: file.rel, line: locate(match.index ?? 0), kind: 'rgb', value: normalizeWs(match[0] ?? '') });
  }
  return hits.sort((a, b) => a.line - b.line);
}

/** TS/TSX 侧裸色值命中：只扫字符串与模板字面量（注释、标识符、选择器不误报）。 */
export function findColorHitsInCode(file: TextFile): ColorHit[] {
  const source = ts.createSourceFile(
    file.abs,
    file.raw,
    ts.ScriptTarget.ESNext,
    true,
    file.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits: ColorHit[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(source);
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      for (const match of text.matchAll(HEX_PATTERN)) {
        hits.push({ file: file.rel, line, kind: 'hex', value: (match[0] ?? '').toLowerCase() });
      }
      for (const match of text.matchAll(RGB_PATTERN)) {
        hits.push({ file: file.rel, line, kind: 'rgb', value: normalizeWs(match[0] ?? '') });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

export interface TokenVar {
  readonly name: string;
  readonly value: string;
  readonly isColor: boolean;
  readonly isShadow: boolean;
}

export function collectTokenVars(file: TextFile): TokenVar[] {
  const out: TokenVar[] = [];
  for (const match of file.stripped.matchAll(/(--[A-Za-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1] ?? '';
    const value = normalizeWs(match[2] ?? '');
    out.push({
      name,
      value,
      isColor: /#[0-9a-fA-F]{3,8}\b|rgba?\(/i.test(value),
      isShadow: /shadow/i.test(name),
    });
  }
  return out;
}

export interface FileLineStats {
  readonly name: string;
  readonly newlineCount: number;
  readonly lineCount: number;
  readonly selectorBlocks: number;
}

export function collectFileLineStats(file: TextFile): FileLineStats {
  return {
    name: file.name,
    newlineCount: (file.raw.match(/\n/g) ?? []).length,
    lineCount: file.raw.split('\n').length,
    selectorBlocks: (file.stripped.match(/\{/g) ?? []).length,
  };
}

export const RADIUS_PROP = /^border(?:-(?:top|bottom)-(?:left|right))?-radius$/;
export const FONT_SIZE_PROP = /^font-size$/;
export const SHADOW_PROP = /^box-shadow$/;
export const SPACING_PROP = /^(?:gap|row-gap|column-gap|padding(?:-(?:top|right|bottom|left|inline|block))?|margin(?:-(?:top|right|bottom|left|inline|block))?)$/;
export const HEIGHT_PROP = /^(?:min-)?height$/;
export const BORDER_PROP = /^border(?:-(?:top|right|bottom|left))?(?:-(?:color|width|style))?$/;

/**
 * §1.1「按钮高度 7 档（20/22/24/26/30/32/36px）」**实测口径**：chrome 控件子集（含
 * `.brand-mark` / `.osc-dock-toolbar` / `.topbar-transport` / `.bottom-bar` 四个容器高度）。
 * 不含模态 / 面板次级按钮（`25/27/28/29px`）与 `.osc-dock-bar`（34px）。
 * 该集合只用于复现计划 §1.1 的基线数字，**不作为门禁口径**——门禁用 `CONTROL_SELECTORS`。
 */
export const CHROME_CONTROL_SELECTORS: readonly string[] = [
  '.tr-btn',
  '.tr-speed-pills',
  '.tr-speed-compact',
  '.tr-live-btn',
  '.tr-replay-pill',
  '.icon-btn',
  '.text-btn',
  '.tool-btn',
  '.brand-mark',
  '.panel-close',
  '.inline-num-edit',
  '.unit-toggle button',
  '.loop-bar',
  '.rh-strip',
  '.aero-strip',
  '.osc-btn',
  '.osc-tab',
  '.osc-baseline-pill',
  '.osc-dock-toolbar',
  '.topbar-transport',
  '.bottom-bar',
];

/**
 * **门禁口径**：全部按钮 / 按钮型控件（含模态与面板次级按钮），收敛到 `--ctl-h` / `--ctl-h-compact` 两档。
 * 刻意不含 `BAR_CONTAINER_SELECTORS`——那些是布局尺寸，按已评审的 P1-0 视觉稿保持不变。
 */
export const CONTROL_SELECTORS: readonly string[] = [
  '.tr-btn',
  '.tr-speed-pills',
  '.tr-speed-compact',
  '.tr-live-btn',
  '.tr-replay-pill',
  '.tr-rate-btn',
  '.tr-spd-btn',
  '.tr-spd-val',
  '.icon-btn',
  '.text-btn',
  '.tool-btn',
  '.topbar-transport',
  '.panel-close',
  '.panel-tab',
  '.btn',
  '.btn-exc',
  '.btn-maneuver',
  '.btn-aero',
  '.chip',
  '.unit-toggle button',
  '.inline-num-edit',
  '.loop-bar',
  '.rh-strip',
  '.aero-strip',
  '.osc-btn',
  '.osc-tab',
  '.osc-baseline-pill',
  '.sweep-select',
  '.sweep-num-input',
  '.sweep-hover-strip',
];

/**
 * 条 / 容器高度（布局尺寸，**不参与控件高度门禁**）：
 * `.brand-mark` 30px、`.osc-dock-toolbar` 30px、`.osc-dock-bar` 34px、`.bottom-bar` 36px，
 * 与 P1-0 视觉稿（`dock-top` 34px / `cam` 36px / `brand-mark` 30px）一致。
 */
export const BAR_CONTAINER_SELECTORS: readonly string[] = [
  '.brand-mark',
  '.osc-dock-toolbar',
  '.osc-dock-bar',
  '.bottom-bar',
];

export function selectorInScope(selector: string, scope: readonly string[]): boolean {
  const parts = selector.split(',').map((part) => normalizeWs(part));
  return parts.some((part) => scope.includes(part));
}

export function radiusTokensOf(value: string): string[] {
  return stripImportant(value)
    .split(/[\s/]+/)
    .filter((token) => token.length > 0);
}

/** 计数口径：`var(...)` 归一为 `var`，`12px` 归一为 `12`，`50%` / `inherit` 原样。 */
export function normalizeRadiusTokenForCount(token: string): string {
  if (token.startsWith('var(')) return 'var';
  if (/^-?\d*\.?\d+px$/.test(token)) return token.slice(0, -2);
  return token;
}

export function spacingTokensOf(value: string): string[] {
  return stripImportant(value)
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

export function alphaTokensOf(value: string): string[] {
  const out: string[] = [];
  for (const match of stripImportant(value).matchAll(/rgba?\([^)]*?,\s*([0-9.]+)\s*\)/g)) {
    const alpha = match[1];
    if (alpha !== undefined && alpha.length > 0) out.push(alpha);
  }
  return out;
}

export interface ScaleHit {
  readonly file: string;
  readonly rel: string;
  readonly line: number;
  readonly selector: string;
  readonly prop: string;
  readonly value: string;
}

function toScaleHit(declaration: CssDeclaration): ScaleHit {
  return {
    file: declaration.file,
    rel: declaration.rel,
    line: declaration.line,
    selector: declaration.selector,
    prop: declaration.prop,
    value: declaration.value,
  };
}

export function collectRadiusHits(files: readonly TextFile[]): ScaleHit[] {
  return extractDeclarations(files, RADIUS_PROP).map(toScaleHit);
}

export function collectFontSizeHits(files: readonly TextFile[]): ScaleHit[] {
  return extractDeclarations(files, FONT_SIZE_PROP).map(toScaleHit);
}

export function collectShadowHits(files: readonly TextFile[]): ScaleHit[] {
  return extractDeclarations(files, SHADOW_PROP).map(toScaleHit);
}

export function collectSpacingHits(files: readonly TextFile[]): ScaleHit[] {
  return extractDeclarations(files, SPACING_PROP).map(toScaleHit);
}

export function collectControlHeightHits(files: readonly TextFile[], scope: readonly string[]): ScaleHit[] {
  return extractDeclarations(files, HEIGHT_PROP)
    .filter((declaration) => selectorInScope(declaration.selector, scope))
    .map(toScaleHit);
}

export function collectBorderHits(files: readonly TextFile[]): ScaleHit[] {
  return extractDeclarations(files, BORDER_PROP).map(toScaleHit);
}

export function distinct(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export interface MediaQueryHit {
  readonly file: string;
  readonly line: number;
  readonly prelude: string;
  readonly feature: 'max-width' | 'min-width';
  readonly value: number;
}

/** 提取 `ui/styles` 全部像素型 `@media` 宽度条件（防断点漂移）。 */
export function collectPixelMediaQueries(files: readonly TextFile[]): MediaQueryHit[] {
  const out: MediaQueryHit[] = [];
  for (const file of files) {
    const locate = createLineLocator(file.stripped);
    for (const match of file.stripped.matchAll(/@media\s*([^{]+)\{/g)) {
      const prelude = normalizeWs(match[1] ?? '');
      const line = locate(match.index ?? 0);
      for (const width of prelude.matchAll(/\(\s*(max-width|min-width)\s*:\s*(\d+)px\s*\)/g)) {
        out.push({
          file: file.name,
          line,
          prelude,
          feature: (width[1] ?? 'max-width') as 'max-width' | 'min-width',
          value: Number(width[2] ?? '0'),
        });
      }
    }
  }
  return out;
}

export interface StyleMetrics {
  readonly files: readonly FileLineStats[];
  readonly totalNewlines: number;
  readonly totalLines: number;
  readonly totalSelectorBlocks: number;
  readonly tokenVars: readonly TokenVar[];
  readonly styleColorHits: readonly ColorHit[];
  readonly componentColorHits: readonly ColorHit[];
  readonly radiusKinds: readonly string[];
  readonly fontSizeKinds: readonly string[];
  readonly shadowKinds: readonly string[];
  readonly spacingKinds: readonly string[];
  readonly chromeControlHeightKinds: readonly string[];
  readonly controlHeightKinds: readonly string[];
  readonly borderAlphaKinds: readonly string[];
  readonly inlineStyleCount: number;
  readonly inlineStylePerFile: Readonly<Record<string, number>>;
}

export function collectStyleMetrics(): StyleMetrics {
  const styleFiles = listStyleFiles();
  const styleFilesNoTokens = styleFiles.filter((file) => file.name !== TOKENS_STYLE_NAME);
  const componentFiles = listComponentFiles();
  const tokensFile = styleFiles.find((file) => file.name === TOKENS_STYLE_NAME);

  const fileStats = styleFiles.map(collectFileLineStats);
  const styleColorHits = styleFilesNoTokens.flatMap(findColorHitsInCss);
  const componentColorHits = componentFiles.flatMap(findColorHitsInCode);

  const radiusKinds = distinct(
    collectRadiusHits(styleFiles).flatMap((hit) => radiusTokensOf(hit.value).map(normalizeRadiusTokenForCount)),
  );
  const fontSizeKinds = distinct(collectFontSizeHits(styleFiles).map((hit) => stripImportant(hit.value)));
  const shadowKinds = distinct(collectShadowHits(styleFiles).map((hit) => stripImportant(hit.value)));
  const spacingKinds = distinct(collectSpacingHits(styleFilesNoTokens).map((hit) => stripImportant(hit.value)));
  const chromeControlHeightKinds = distinct(
    collectControlHeightHits(styleFiles, CHROME_CONTROL_SELECTORS).map((hit) => stripImportant(hit.value)),
  );
  const controlHeightKinds = distinct(
    collectControlHeightHits(styleFiles, CONTROL_SELECTORS).map((hit) => stripImportant(hit.value)),
  );
  const borderAlphaKinds = distinct(collectBorderHits(styleFiles).flatMap((hit) => alphaTokensOf(hit.value)));

  const inlineStylePerFile: Record<string, number> = {};
  let inlineStyleCount = 0;
  for (const file of componentFiles) {
    const count = (file.stripped.match(/style=\{\{/g) ?? []).length;
    if (count > 0) {
      inlineStylePerFile[file.name] = count;
      inlineStyleCount += count;
    }
  }

  return {
    files: fileStats,
    totalNewlines: fileStats.reduce((sum, entry) => sum + entry.newlineCount, 0),
    totalLines: fileStats.reduce((sum, entry) => sum + entry.lineCount, 0),
    totalSelectorBlocks: fileStats.reduce((sum, entry) => sum + entry.selectorBlocks, 0),
    tokenVars: tokensFile ? collectTokenVars(tokensFile) : [],
    styleColorHits,
    componentColorHits,
    radiusKinds,
    fontSizeKinds,
    shadowKinds,
    spacingKinds,
    chromeControlHeightKinds,
    controlHeightKinds,
    borderAlphaKinds,
    inlineStyleCount,
    inlineStylePerFile,
  };
}

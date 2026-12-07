import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));

export const WEB_ROOT = resolve(HERE, '../..');
export const REPO_ROOT = resolve(WEB_ROOT, '../..');
export const STYLES_DIR = resolve(WEB_ROOT, 'src/ui/styles');
export const COMPONENTS_DIR = resolve(WEB_ROOT, 'src/ui/components');
export const TOKENS_STYLE_NAME = 'tokens.css';

export interface TextFile {
  readonly name: string;
  readonly abs: string;
  readonly rel: string;
  readonly raw: string;
  readonly stripped: string;
}

export function toRepoPath(absPath: string): string {
  return relative(REPO_ROOT, absPath).split(sep).join('/');
}

export function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => '\n'.repeat(comment.split('\n').length - 1));
}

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

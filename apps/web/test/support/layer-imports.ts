/**
 * P0-1 · 零依赖依赖方向扫描（复用仓内 `typescript@5.9.3` AST，不新增任何依赖）。
 *
 * 口径（与 `docs/plan/ui-redesign-plan.md` §1.3 一致）：
 * - 扫描 `apps/web/src` 全量 `.ts` / `.tsx`；
 * - 统计**全量 `from '...'` 语句**（含多行 import 的收尾行，行号取 module specifier 所在行）；
 * - 覆盖 `import ... from` / `export ... from` / `import type` / `export type` / 动态 `import()` / `import x = require()`；
 * - 源层取 `apps/web/src` 下首段目录（`app` / `domain` / `platform` / `runtime` / `ui`），根文件（`main.tsx` / `App.tsx` / `index.ts`）记为 `entry`；
 * - 目标层按相对 specifier 解析到 `apps/web/src` 内后取首段目录，包名（`@fs01/*` 等）记为 `external`。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));

/** `apps/web` 包根目录。 */
export const WEB_ROOT = resolve(HERE, '../..');
/** `apps/web/src` 源码根目录。 */
export const WEB_SRC_DIR = resolve(WEB_ROOT, 'src');
/** 仓库根目录。 */
export const REPO_ROOT = resolve(WEB_ROOT, '../..');

/** 参与依赖方向规则的五层（`app` 为唯一组合根）。 */
export const SOURCE_LAYERS = ['app', 'domain', 'platform', 'runtime', 'ui'] as const;

export type SourceLayer = (typeof SOURCE_LAYERS)[number];
export type Layer = SourceLayer | 'entry' | 'external';
export type ImportKind = 'value' | 'type';
export type ImportSyntax = 'import' | 'export-from' | 'dynamic-import' | 'import-equals';

/**
 * 依赖方向规则：`ui → domain` 合法，其余跨层一律禁止；
 * `app/**` 为唯一组合根，允许 import 全部层。
 */
export const FORBIDDEN_TARGETS: Readonly<Record<SourceLayer, readonly SourceLayer[]>> = {
  app: [],
  domain: ['runtime', 'platform', 'ui', 'app'],
  platform: ['ui', 'domain', 'app'],
  runtime: ['platform', 'ui', 'domain', 'app'],
  ui: ['runtime', 'platform', 'app'],
};

export interface LayerImport {
  /** 仓库相对路径（POSIX）。 */
  readonly file: string;
  /** module specifier 所在行（1-based；多行 import 取收尾行）。 */
  readonly line: number;
  readonly specifier: string;
  readonly from: Layer;
  readonly to: Layer;
  readonly kind: ImportKind;
  readonly syntax: ImportSyntax;
  /** 源码内联 `layer-boundary-ignore: <期号>` 标记（P0 不使用，仅为 P2 预留）。 */
  readonly inlineIgnore: string | null;
}

export interface LayerScanResult {
  readonly files: readonly string[];
  readonly imports: readonly LayerImport[];
  readonly violations: readonly LayerImport[];
  readonly unresolvedSpecifiers: readonly string[];
}

export function isSourceLayer(value: string): value is SourceLayer {
  return (SOURCE_LAYERS as readonly string[]).includes(value);
}

export function toRepoPath(absPath: string): string {
  return relative(REPO_ROOT, absPath).split(sep).join('/');
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function classifySourceLayer(absPath: string): Layer {
  const rel = relative(WEB_SRC_DIR, absPath);
  const first = rel.split(sep)[0] ?? '';
  return isSourceLayer(first) ? first : 'entry';
}

function classifyTargetLayer(fromFile: string, specifier: string): Layer {
  if (!specifier.startsWith('.')) return 'external';
  const resolved = resolve(dirname(fromFile), specifier);
  const rel = relative(WEB_SRC_DIR, resolved);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return 'external';
  const first = rel.split(sep)[0] ?? '';
  return isSourceLayer(first) ? first : 'entry';
}

function readInlineIgnore(source: ts.SourceFile, raw: string, node: ts.Node): string | null {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const end = source.getLineAndCharacterOfPosition(node.getEnd()).line;
  const lines = raw.split('\n').slice(start, end + 1).join('\n');
  const match = /layer-boundary-ignore:\s*([A-Za-z0-9._-]+)/.exec(lines);
  return match ? (match[1] ?? null) : null;
}

export function isLayerViolation(entry: LayerImport): boolean {
  if (!isSourceLayer(entry.from)) return false;
  const forbidden = FORBIDDEN_TARGETS[entry.from];
  return (forbidden as readonly string[]).includes(entry.to);
}

export function scanLayerImports(): LayerScanResult {
  const files = walkSourceFiles(WEB_SRC_DIR);
  const imports: LayerImport[] = [];
  const unresolvedSpecifiers: string[] = [];

  for (const abs of files) {
    const raw = readFileSync(abs, 'utf8');
    const source = ts.createSourceFile(
      abs,
      raw,
      ts.ScriptTarget.ESNext,
      true,
      abs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const from = classifySourceLayer(abs);
    const rel = toRepoPath(abs);

    const record = (
      node: ts.Node,
      specifier: ts.Node | undefined,
      kind: ImportKind,
      syntax: ImportSyntax,
    ): void => {
      if (specifier && ts.isStringLiteralLike(specifier)) {
        imports.push({
          file: rel,
          line: source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1,
          specifier: specifier.text,
          from,
          to: classifyTargetLayer(abs, specifier.text),
          kind,
          syntax,
          inlineIgnore: readInlineIgnore(source, raw, node),
        });
        return;
      }
      if (specifier) {
        const line = source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1;
        unresolvedSpecifiers.push(`${rel}:${line} (${syntax})`);
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        record(node, node.moduleSpecifier, node.importClause?.isTypeOnly ? 'type' : 'value', 'import');
      } else if (ts.isExportDeclaration(node)) {
        record(node, node.moduleSpecifier, node.isTypeOnly ? 'type' : 'value', 'export-from');
      } else if (ts.isImportEqualsDeclaration(node)) {
        const reference = node.moduleReference;
        record(
          node,
          ts.isExternalModuleReference(reference) ? reference.expression : undefined,
          node.isTypeOnly ? 'type' : 'value',
          'import-equals',
        );
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        record(node, node.arguments[0], 'value', 'dynamic-import');
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  imports.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));

  return {
    files: files.map(toRepoPath),
    imports,
    violations: imports.filter(isLayerViolation),
    unresolvedSpecifiers,
  };
}

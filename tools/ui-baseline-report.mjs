#!/usr/bin/env node

import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanLayerImports } from '../apps/web/test/support/layer-imports.ts';
import {
  collectStyleMetrics,
  createLineLocator,
  findColorHitsInCode,
  readTextFile,
  stripCodeComments,
  stripCssComments,
} from '../apps/web/test/support/style-metrics.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const VERBOSE = args.has('--verbose');
const AS_JSON = args.has('--json');
const CHECK_MODE = args.has('--check');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function colorStats(hits) {
  const hex = hits.filter((hit) => hit.kind === 'hex');
  const rgb = hits.filter((hit) => hit.kind === 'rgb');
  return {
    hexKinds: new Set(hex.map((hit) => hit.value)).size,
    hexOccurrences: hex.length,
    rgbaKinds: new Set(rgb.map((hit) => hit.value)).size,
    rgbaOccurrences: rgb.length,
    totalOccurrences: hits.length,
  };
}

const metrics = collectStyleMetrics();
const layerScan = scanLayerImports();

const styleColors = colorStats(metrics.styleColorHits);
const componentColors = colorStats(metrics.componentColorHits);

const paletteFiles = [
  ...walk(resolve(REPO_ROOT, 'packages/oscilloscope/src')),
  resolve(REPO_ROOT, 'apps/web/src/domain/export/poster.ts'),
].filter((file) => /\.tsx?$/.test(file));
const paletteHits = paletteFiles.flatMap((file) => findColorHitsInCode(readTextFile(file, stripCodeComments)));
const paletteColors = colorStats(paletteHits);

const DECORATIVE_CLASSES = ['brand-kicker', 'panel-kicker', 'modal-kicker', 'section-hint'];
const DECORATIVE_JSX_RE = new RegExp(
  `class="[^"]*\\b(?:${DECORATIVE_CLASSES.join('|')})\\b[^"]*"\\s*>\\s*([^<]{0,120}?)<`,
  'g',
);
const DECORATIVE_CSS_RE = new RegExp(`\\.(${DECORATIVE_CLASSES.join('|')})\\b`, 'g');
const srcFiles = walk(resolve(REPO_ROOT, 'apps/web/src')).filter((file) => /\.(?:ts|tsx|css)$/.test(file));
const decorativeHits = [];
for (const file of srcFiles) {
  const isCss = file.endsWith('.css');
  const textFile = readTextFile(file, isCss ? stripCssComments : stripCodeComments);
  const locate = createLineLocator(textFile.stripped);
  const pattern = isCss ? DECORATIVE_CSS_RE : DECORATIVE_JSX_RE;
  for (const match of textFile.stripped.matchAll(pattern)) {
    decorativeHits.push({
      file: textFile.rel,
      line: locate(match.index ?? 0),
      kind: isCss ? 'css-selector' : 'jsx',
      detail: isCss ? `.${match[1] ?? ''}` : (match[1] ?? '').trim(),
    });
  }
}

const valueViolations = layerScan.violations.filter((entry) => entry.kind === 'value');
const typeViolations = layerScan.violations.filter((entry) => entry.kind === 'type');
const violationFiles = new Set(layerScan.violations.map((entry) => entry.file));

const directionCounts = new Map();
for (const entry of layerScan.imports) {
  const key = `${entry.from} → ${entry.to}`;
  const bucket = directionCounts.get(key) ?? { value: 0, type: 0 };
  bucket[entry.kind] += 1;
  directionCounts.set(key, bucket);
}

const baselineChecks = [
  {
    name: 'five-layer-zero-violations',
    ok: layerScan.violations.length === 0,
    measured: `value=${valueViolations.length}, type=${typeViolations.length}, files=${violationFiles.size}`,
  },
  {
    name: 'zero-unresolved-specifiers',
    ok: layerScan.unresolvedSpecifiers.length === 0,
    measured: String(layerScan.unresolvedSpecifiers.length),
  },
  {
    name: 'zero-decorative-kicker-hits',
    ok: decorativeHits.length === 0,
    measured: String(decorativeHits.length),
  },
];
const baselineOk = baselineChecks.every((entry) => entry.ok);

const payload = {
  generatedAt: new Date().toISOString(),
  baselineVersion: 'v0.11',
  ok: baselineOk,
  styles: {
    files: metrics.files,
    totalNewlines: metrics.totalNewlines,
    totalLines: metrics.totalLines,
    totalSelectorBlocks: metrics.totalSelectorBlocks,
    colors: { styles: styleColors, components: componentColors },
    radiusKinds: metrics.radiusKinds,
    fontSizeKinds: metrics.fontSizeKinds,
    shadowKinds: metrics.shadowKinds,
    spacingKinds: metrics.spacingKinds,
    chromeControlHeightKinds: metrics.chromeControlHeightKinds,
    controlHeightKinds: metrics.controlHeightKinds,
    borderAlphaKinds: metrics.borderAlphaKinds,
    inlineStyle: { total: metrics.inlineStyleCount, perFile: metrics.inlineStylePerFile },
  },
  nonCssPalette: { files: paletteFiles.length, ...paletteColors },
  decorativeCopyHits: decorativeHits,
  layers: {
    scannedFiles: layerScan.files.length,
    imports: layerScan.imports.length,
    unresolvedSpecifiers: layerScan.unresolvedSpecifiers,
    violations: layerScan.violations,
    directions: [...directionCounts.entries()].map(([direction, counts]) => ({ direction, ...counts })),
  },
  baselineChecks,
};

if (AS_JSON) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(CHECK_MODE && !baselineOk ? 1 : 0);
}

const line = (label, value) => console.log(`  ${label.padEnd(30)} ${value}`);
const section = (title) => console.log(`\n=== ${title} ===`);

section('v0.11 样式基线');
line('样式文件数', metrics.files.length);
line('行数（wc -l）', metrics.totalNewlines);
line('行数（按行分割）', metrics.totalLines);
line('选择器块（{ 计数）', metrics.totalSelectorBlocks);
for (const entry of metrics.files) {
  console.log(`    ${entry.name.padEnd(18)} wc=${String(entry.newlineCount).padStart(5)} 行=${String(entry.lineCount).padStart(5)} 块=${entry.selectorBlocks}`);
}
line('样式裸色值', `hex ${styleColors.hexKinds} 种 / ${styleColors.hexOccurrences} 处；rgba ${styleColors.rgbaKinds} 种 / ${styleColors.rgbaOccurrences} 处；合计 ${styleColors.totalOccurrences} 处`);
line('组件裸色值', `hex ${componentColors.hexKinds} 种 / ${componentColors.hexOccurrences} 处；rgba ${componentColors.rgbaKinds} 种 / ${componentColors.rgbaOccurrences} 处；合计 ${componentColors.totalOccurrences} 处`);
line('圆角取值', `${metrics.radiusKinds.length} 种`);
line('阴影取值', `${metrics.shadowKinds.length} 种`);
line('字号取值', `${metrics.fontSizeKinds.length} 档`);
line('间距取值', `${metrics.spacingKinds.length} 种`);
line('控件高度（chrome / 全控件）', `${metrics.chromeControlHeightKinds.length} 档 / ${metrics.controlHeightKinds.length} 档`);
line(
  '边框 alpha',
  metrics.borderAlphaKinds.length > 0
    ? `${metrics.borderAlphaKinds.length} 档（${metrics.borderAlphaKinds[0]} → ${metrics.borderAlphaKinds[metrics.borderAlphaKinds.length - 1]}）`
    : '0 档',
);
line('组件内联 style={{}}', `${metrics.inlineStyleCount} 处`);
if (VERBOSE) {
  console.log('  -- 圆角 --'); console.log(`    ${metrics.radiusKinds.join(' / ')}`);
  console.log('  -- 阴影 --'); for (const value of metrics.shadowKinds) console.log(`    ${value}`);
  console.log('  -- 字号 --'); console.log(`    ${metrics.fontSizeKinds.join(' / ')}`);
  console.log('  -- 间距 --'); console.log(`    ${metrics.spacingKinds.join(' | ')}`);
  console.log('  -- 边框 alpha --'); console.log(`    ${metrics.borderAlphaKinds.join(' / ')}`);
  console.log('  -- 内联样式分布 --');
  for (const [file, count] of Object.entries(metrics.inlineStylePerFile)) console.log(`    ${file}: ${count}`);
}

section('非 CSS 绘制面色板');
line('扫描文件数', paletteFiles.length);
line('裸色值', `hex ${paletteColors.hexKinds} 种 / ${paletteColors.hexOccurrences} 处；rgba ${paletteColors.rgbaKinds} 种 / ${paletteColors.rgbaOccurrences} 处`);
if (VERBOSE) {
  for (const hit of paletteHits) console.log(`    ${hit.file}:${hit.line} ${hit.value}`);
}

section('装饰性文案 / kicker 检查');
line('命中数', `${decorativeHits.length}（JSX ${decorativeHits.filter((hit) => hit.kind === 'jsx').length} / CSS 选择器 ${decorativeHits.filter((hit) => hit.kind === 'css-selector').length}）`);
for (const hit of decorativeHits) console.log(`    ${hit.file}:${hit.line}  [${hit.kind}] ${hit.detail}`);

section('五层单向依赖方向');
line('扫描文件', layerScan.files.length);
line('import / export 语句', layerScan.imports.length);
line('未解析 specifier', layerScan.unresolvedSpecifiers.length);
line('违规（值 / type）', `${valueViolations.length} / ${typeViolations.length}`);
line('违规文件数', violationFiles.size);
for (const entry of layerScan.violations) {
  console.log(`    ${entry.file}:${entry.line}  ${entry.from} → ${entry.to}  [${entry.kind}]  ${entry.syntax}  '${entry.specifier}'`);
}
console.log('  -- 方向汇总 --');
for (const [direction, counts] of [...directionCounts.entries()].sort()) {
  console.log(`    ${direction.padEnd(22)} 值 ${String(counts.value).padStart(3)}  type ${String(counts.type).padStart(3)}`);
}

section('v0.11 基线守卫结论');
for (const row of baselineChecks) {
  console.log(`  [${row.ok ? 'PASS' : 'FAIL'}] ${row.name} (${row.measured})`);
}
console.log(`\n基线结论：${baselineOk ? 'PASS' : 'FAIL'}`);
if (CHECK_MODE && !baselineOk) {
  process.exit(1);
}

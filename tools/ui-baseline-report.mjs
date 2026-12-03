#!/usr/bin/env node
/**
 * P0-5 · UI 重做基线计数复现（零依赖；TS 支持模块由 Node 类型剥离直接加载）。
 *
 * 用法：
 *   node tools/ui-baseline-report.mjs            # 人类可读报告 + §1 对账表
 *   node tools/ui-baseline-report.mjs --verbose  # 额外打印各尺度完整取值清单
 *   node tools/ui-baseline-report.mjs --json     # 机器可读 JSON
 *
 * 口径与 `apps/web/test/support/style-metrics.ts`、`layer-imports.ts` 一致；
 * 报告最后一节把 `docs/plan/ui-redesign-plan.md` §1 的每个数字与实测逐条对账。
 */

import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanLayerImports } from '../apps/web/test/support/layer-imports.ts';
import {
  alphaTokensOf,
  collectBorderHits,
  collectStyleMetrics,
  createLineLocator,
  findColorHitsInCode,
  listStyleFiles,
  readTextFile,
  stripCodeComments,
  stripCssComments,
} from '../apps/web/test/support/style-metrics.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const VERBOSE = args.has('--verbose');
const AS_JSON = args.has('--json');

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

const styleFiles = listStyleFiles();
const borderHits = collectBorderHits(styleFiles);
const layoutBorderAlphas = [
  ...new Set(
    borderHits
      .filter((hit) => hit.file === 'layout.css' && /^(?:border|border-color)$/.test(hit.prop))
      .flatMap((hit) => alphaTokensOf(hit.value)),
  ),
].sort((a, b) => Number(a) - Number(b));

const tokenColorVars = metrics.tokenVars.filter((entry) => entry.isColor);
const tokenColorVarsNoShadow = tokenColorVars.filter((entry) => !entry.isShadow);
const tokenShadowVars = metrics.tokenVars.filter((entry) => entry.isShadow);

const styleColors = colorStats(metrics.styleColorHits);
const componentColors = colorStats(metrics.componentColorHits);

const paletteFiles = [
  ...walk(resolve(REPO_ROOT, 'packages/oscilloscope/src')),
  resolve(REPO_ROOT, 'apps/web/src/domain/export/poster.ts'),
].filter((file) => /\.tsx?$/.test(file));
const paletteHits = paletteFiles.flatMap((file) => findColorHitsInCode(readTextFile(file, stripCodeComments)));
const paletteColors = colorStats(paletteHits);

/**
 * §1.2 装饰性文案：按 class 扫描（比硬编码字符串更稳，新增 kicker 会自动入表）。
 * 覆盖 `brand-kicker` / `panel-kicker` / `modal-kicker` / `section-hint` 四个装饰类。
 */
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
const valueViolationFiles = new Set(valueViolations.map((entry) => entry.file));

const directionCounts = new Map();
for (const entry of layerScan.imports) {
  const key = `${entry.from} → ${entry.to}`;
  const bucket = directionCounts.get(key) ?? { value: 0, type: 0 };
  bucket[entry.kind] += 1;
  directionCounts.set(key, bucket);
}

const reconciliation = [
  {
    item: '样式规模（wc -l）',
    claim: '3,498 行',
    measured: `${metrics.totalNewlines} 行`,
    status: metrics.totalNewlines === 3498 ? '一致' : '不一致',
  },
  {
    item: '样式规模（按行分割）',
    claim: '3,506 行',
    measured: `${metrics.totalLines} 行`,
    status: metrics.totalLines === 3506 ? '一致' : '不一致',
  },
  {
    item: '选择器块',
    claim: '485',
    measured: String(metrics.totalSelectorBlocks),
    status: metrics.totalSelectorBlocks === 485 ? '一致' : '不一致',
  },
  {
    item: 'tokens.css 变量数',
    claim: '43',
    measured: String(metrics.tokenVars.length),
    status: metrics.tokenVars.length === 43 ? '一致' : '不一致',
  },
  {
    item: '其中颜色变量',
    claim: '约 24',
    measured: `${tokenColorVarsNoShadow.length}（排除阴影 token；含 ${tokenShadowVars.map((v) => v.name).join(' / ')} 则为 ${tokenColorVars.length}）`,
    status: tokenColorVarsNoShadow.length === 24 ? '一致' : '不一致',
  },
  {
    item: '样式裸 hex 种类',
    claim: '58',
    measured: String(styleColors.hexKinds),
    status: styleColors.hexKinds === 58 ? '一致' : '不一致',
  },
  {
    item: '样式裸 rgba 种类',
    claim: '132',
    measured: String(styleColors.rgbaKinds),
    status: styleColors.rgbaKinds === 132 ? '一致' : '不一致',
  },
  {
    item: '样式裸色值处数（除 tokens.css）',
    claim: '340',
    measured: String(styleColors.totalOccurrences),
    status: styleColors.totalOccurrences === 340 ? '一致' : '不一致',
  },
  {
    item: '圆角取值数',
    claim: '17（2/3/4/5/6/7/8/9/10/12/14/18/99/999/50%/inherit/var）',
    measured: `${metrics.radiusKinds.length}（${metrics.radiusKinds.join('/')}）`,
    status: metrics.radiusKinds.length === 17 ? '一致（清单口径差异）' : '不一致',
    note: '计划清单含 12（来自 tokens.css --radius），未含 0（来自 border-radius: 0）；数量一致',
  },
  {
    item: '阴影取值数',
    claim: '14',
    measured: String(metrics.shadowKinds.length),
    status: metrics.shadowKinds.length === 14 ? '一致' : '不一致',
  },
  {
    item: '字号档数',
    claim: '12（8.5px – 17px，基准 12.5px）',
    measured: `${metrics.fontSizeKinds.length}（${metrics.fontSizeKinds.join(' / ')}）`,
    status: metrics.fontSizeKinds.length === 12 ? '一致' : '不一致',
  },
  {
    item: '间距取值数（gap/padding/margin）',
    claim: '77',
    measured: String(metrics.spacingKinds.length),
    status: metrics.spacingKinds.length === 77 ? '一致' : '不一致',
    note: '按「去重后的完整声明取值」统计；任何文件子集与是否纳入组件内联样式均无法得到 77（组件内联仅 +1）',
  },
  {
    item: '按钮高度档数',
    claim: '7（20/22/24/26/30/32/36px）',
    measured: `chrome 口径 ${metrics.chromeControlHeightKinds.length}（${metrics.chromeControlHeightKinds.join('/')}）；全控件口径 ${metrics.controlHeightKinds.length}（${metrics.controlHeightKinds.join('/')}）`,
    status:
      metrics.chromeControlHeightKinds.length === 7
        ? '一致（chrome 子集口径）'
        : '不一致',
    note: '计划 7 档未含模态/面板次级按钮的 25/27/28/29px 与 .osc-dock-bar 的 34px；P1 需按全控件口径收敛到 2 档',
  },
  {
    item: '边框 alpha 档数',
    claim: '18（0.08 → 0.72）',
    measured: `全部 border 声明 ${metrics.borderAlphaKinds.length}（${metrics.borderAlphaKinds[0]} → ${metrics.borderAlphaKinds[metrics.borderAlphaKinds.length - 1]}）；仅 layout.css 的 border/border-color ${layoutBorderAlphas.length}（${layoutBorderAlphas[0]} → ${layoutBorderAlphas[layoutBorderAlphas.length - 1]}）`,
    status: metrics.borderAlphaKinds.length === 18 ? '一致' : '不一致',
    note: '18 档只在「仅 layout.css 的 border / border-color」口径下成立，且下限为 0.1 而非 0.08；全量口径为 ' + metrics.borderAlphaKinds.length + ' 档',
  },
  {
    item: '组件内联 style={{}} 处数',
    claim: '29',
    measured: String(metrics.inlineStyleCount),
    status: metrics.inlineStyleCount === 29 ? '一致' : '不一致',
  },
  {
    item: '跨层依赖违规',
    claim: '值 14 处 / 9 文件；含 type 共 17 处 / 11 文件',
    measured: `值 ${valueViolations.length} 处 / ${valueViolationFiles.size} 文件；含 type 共 ${layerScan.violations.length} 处 / ${violationFiles.size} 文件`,
    status:
      valueViolations.length === 14 && layerScan.violations.length === 17 && violationFiles.size === 11
        ? '一致'
        : '不一致',
  },
];

const payload = {
  generatedAt: new Date().toISOString(),
  styles: {
    files: metrics.files,
    totalNewlines: metrics.totalNewlines,
    totalLines: metrics.totalLines,
    totalSelectorBlocks: metrics.totalSelectorBlocks,
    tokens: {
      total: metrics.tokenVars.length,
      colorVars: tokenColorVars.map((entry) => entry.name),
      colorVarsNoShadow: tokenColorVarsNoShadow.map((entry) => entry.name),
      shadowVars: tokenShadowVars.map((entry) => entry.name),
    },
    colors: { styles: styleColors, components: componentColors },
    radiusKinds: metrics.radiusKinds,
    fontSizeKinds: metrics.fontSizeKinds,
    shadowKinds: metrics.shadowKinds,
    spacingKinds: metrics.spacingKinds,
    chromeControlHeightKinds: metrics.chromeControlHeightKinds,
    controlHeightKinds: metrics.controlHeightKinds,
    borderAlphaKinds: metrics.borderAlphaKinds,
    layoutBorderAlphaKinds: layoutBorderAlphas,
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
  reconciliation,
};

if (AS_JSON) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

const line = (label, value) => console.log(`  ${label.padEnd(30)} ${value}`);
const section = (title) => console.log(`\n=== ${title} ===`);

section('§1.1 样式尺度');
line('样式文件数', metrics.files.length);
line('行数（wc -l）', metrics.totalNewlines);
line('行数（按行分割）', metrics.totalLines);
line('选择器块（{ 计数）', metrics.totalSelectorBlocks);
for (const entry of metrics.files) {
  console.log(`    ${entry.name.padEnd(18)} wc=${String(entry.newlineCount).padStart(5)} 行=${String(entry.lineCount).padStart(5)} 块=${entry.selectorBlocks}`);
}
line('tokens.css 变量', `${metrics.tokenVars.length}（颜色 ${tokenColorVarsNoShadow.length}，阴影 ${tokenShadowVars.length}）`);
line('样式裸色值（除 tokens.css）', `hex ${styleColors.hexKinds} 种 / ${styleColors.hexOccurrences} 处；rgba ${styleColors.rgbaKinds} 种 / ${styleColors.rgbaOccurrences} 处；合计 ${styleColors.totalOccurrences} 处`);
line('组件裸色值', `hex ${componentColors.hexKinds} 种 / ${componentColors.hexOccurrences} 处；rgba ${componentColors.rgbaKinds} 种 / ${componentColors.rgbaOccurrences} 处；合计 ${componentColors.totalOccurrences} 处`);
line('圆角取值', `${metrics.radiusKinds.length} 种`);
line('阴影取值', `${metrics.shadowKinds.length} 种`);
line('字号取值', `${metrics.fontSizeKinds.length} 档`);
line('间距取值', `${metrics.spacingKinds.length} 种`);
line('按钮高度（chrome 口径）', `${metrics.chromeControlHeightKinds.length} 档：${metrics.chromeControlHeightKinds.join(' / ')}`);
line('按钮高度（全控件口径）', `${metrics.controlHeightKinds.length} 档：${metrics.controlHeightKinds.join(' / ')}`);
line('边框 alpha', `${metrics.borderAlphaKinds.length} 档（${metrics.borderAlphaKinds[0]} → ${metrics.borderAlphaKinds[metrics.borderAlphaKinds.length - 1]}）`);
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

section('§1.1 非 CSS 绘制面色板（P1-7 目标）');
line('扫描文件数', paletteFiles.length);
line('裸色值', `hex ${paletteColors.hexKinds} 种 / ${paletteColors.hexOccurrences} 处；rgba ${paletteColors.rgbaKinds} 种 / ${paletteColors.rgbaOccurrences} 处`);
if (VERBOSE) {
  for (const hit of paletteHits) console.log(`    ${hit.file}:${hit.line} ${hit.value}`);
}

section('§1.2 装饰性文案 / kicker 命中（P1-3 目标）');
line('命中数', `${decorativeHits.length}（JSX ${decorativeHits.filter((hit) => hit.kind === 'jsx').length} / CSS 选择器 ${decorativeHits.filter((hit) => hit.kind === 'css-selector').length}）`);
for (const hit of decorativeHits) console.log(`    ${hit.file}:${hit.line}  [${hit.kind}] ${hit.detail}`);

section('§1.3 依赖方向');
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

section('§1 对账（计划声明 vs 脚本实测）');
for (const row of reconciliation) {
  console.log(`  [${row.status}] ${row.item}`);
  console.log(`      计划：${row.claim}`);
  console.log(`      实测：${row.measured}`);
  if (row.note) console.log(`      口径：${row.note}`);
}

const mismatches = reconciliation.filter((row) => row.status === '不一致');
console.log(`\n对账结果：${reconciliation.length - mismatches.length} 项一致 / ${mismatches.length} 项不一致`);
if (mismatches.length > 0) {
  console.log('不一致项（以脚本实测为准，需在 P5-2 回填 §1）：');
  for (const row of mismatches) console.log(`  - ${row.item}：计划 ${row.claim}，实测 ${row.measured}`);
}

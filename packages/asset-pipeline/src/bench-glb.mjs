import { readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { benchmarkMeshopt } from './binary.mjs';
import { DEFAULT_OUTPUT_DIR, parseOption } from './common.mjs';

const HOT_DECODE_P95_REFERENCE_MS = 5.0;

const outputDir = parseOption('--assets', DEFAULT_OUTPUT_DIR);
const bytes = readFileSync(join(outputDir, 'fs01-2026-car.glb'));
const manifest = JSON.parse(readFileSync(join(outputDir, 'manifest.v1.json'), 'utf8'));
const metrics = await benchmarkMeshopt(bytes, { warmup: 30, samples: 60, coldProcess: true });
const withinReference = Number.isFinite(metrics.warmP95Ms) && metrics.warmP95Ms < HOT_DECODE_P95_REFERENCE_MS;

console.log(JSON.stringify({
  ...metrics,
  summary: {
    coldReadyMs: metrics.coldReadyMs,
    coldFirstDecodeMs: metrics.firstDecodeMs,
    warmMedianMs: metrics.warmMedianMs,
    warmP95Ms: metrics.warmP95Ms,
    warmMaxMs: metrics.warmMaxMs,
  },
  reference: {
    metric: 'warmP95Ms',
    limitMs: HOT_DECODE_P95_REFERENCE_MS,
    actualMs: metrics.warmP95Ms,
    status: withinReference ? 'pass' : 'warn',
    blocking: false,
  },
  runner: {
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalCores: cpus().length,
    memoryBytes: totalmem(),
    os: process.platform + ' ' + process.arch,
    node: process.version,
    browser: 'not applicable (Node buffer decode)',
    gpuDriver: 'not applicable (no GPU upload)',
    dpr: 'not applicable',
    resolution: 'not applicable',
    buildSourceHash: manifest.sourceHash,
    powerPolicy: process.env.FS01_POWER_POLICY ?? 'unspecified',
    throttling: 'none requested by this runner',
  },
}, null, 2));

if (withinReference) {
  console.error(
    `[bench:glb] PASS warm p95=${metrics.warmP95Ms.toFixed(3)} ms < ${HOT_DECODE_P95_REFERENCE_MS.toFixed(1)} ms reference (coldFirst=${metrics.firstDecodeMs.toFixed(3)} ms, warmMedian=${metrics.warmMedianMs.toFixed(3)} ms, warmMax=${metrics.warmMaxMs.toFixed(3)} ms)`,
  );
} else {
  console.warn(
    `[bench:glb] WARN warm p95=${metrics.warmP95Ms.toFixed(3)} ms >= ${HOT_DECODE_P95_REFERENCE_MS.toFixed(1)} ms reference (non-blocking; coldFirst=${metrics.firstDecodeMs.toFixed(3)} ms, warmMedian=${metrics.warmMedianMs.toFixed(3)} ms, warmMax=${metrics.warmMaxMs.toFixed(3)} ms)`,
  );
}

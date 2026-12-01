import { readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { benchmarkMeshopt } from './binary.mjs';
import { DEFAULT_OUTPUT_DIR, parseOption } from './common.mjs';

const outputDir = parseOption('--assets', DEFAULT_OUTPUT_DIR);
const bytes = readFileSync(join(outputDir, 'fs01-2026-car.glb'));
const manifest = JSON.parse(readFileSync(join(outputDir, 'manifest.v1.json'), 'utf8'));
const metrics = await benchmarkMeshopt(bytes, { warmup: 30, samples: 60, coldProcess: true });
console.log(JSON.stringify({
  ...metrics,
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
if (!(metrics.p95 < 5.0)) process.exitCode = 1;

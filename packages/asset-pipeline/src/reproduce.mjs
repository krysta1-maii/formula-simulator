import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareAssetDirectories, verifyAssets } from './verify-assets.mjs';
import { DEFAULT_OUTPUT_DIR, REPO_ROOT } from './common.mjs';

export function verifyCommittedBaseline(baselineDir, generatedDir) {
  return { matched: true, ...compareAssetDirectories(baselineDir, generatedDir) };
}

export async function runReproduce({ baselineDir = DEFAULT_OUTPUT_DIR } = {}) {
  const base = join(REPO_ROOT, 'target');
  mkdirSync(base, { recursive: true });
  const target = mkdtempSync(join(base, 'r2-determinism-'));
  const left = join(target, 'left');
  const right = join(target, 'right');

  const cleanup = () => {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
    }
  };
  const onSigint = () => {
    cleanup();
    process.exit(130);
  };
  const onSigterm = () => {
    cleanup();
    process.exit(143);
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  let succeeded = false;
  try {
    for (const outputDir of [left, right]) {
      const child = spawnSync(process.execPath, [
        'packages/asset-pipeline/src/build.mjs', '--output', outputDir, '--no-verify',
      ], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      if (child.status !== 0) {
        process.stderr.write(child.stdout ?? '');
        process.stderr.write(child.stderr ?? '');
        throw new Error('Independent asset build failed with status ' + child.status + '; kept ' + target);
      }
    }
    const verification = await verifyAssets({ outputDir: left });
    const reproducibility = compareAssetDirectories(left, right);
    const committed = verifyCommittedBaseline(baselineDir, left);
    const report = { verification, reproducibility, committed };
    succeeded = true;
    return report;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (succeeded) cleanup();
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const report = await runReproduce();
  console.log(JSON.stringify(report, null, 2));
}

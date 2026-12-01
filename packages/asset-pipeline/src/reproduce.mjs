import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { compareAssetDirectories, verifyAssets } from './verify-assets.mjs';
import { DEFAULT_OUTPUT_DIR, REPO_ROOT } from './common.mjs';

const base = join(REPO_ROOT, 'target');
mkdirSync(base, { recursive: true });
const target = mkdtempSync(join(base, 'r2-determinism-'));
const left = join(target, 'left');
const right = join(target, 'right');

const cleanup = () => {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors during signal shutdown.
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
  const committed = compareAssetDirectories(DEFAULT_OUTPUT_DIR, left);
  console.log(JSON.stringify({ verification, reproducibility, committed }, null, 2));
  succeeded = true;
} finally {
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
  if (succeeded) cleanup();
}

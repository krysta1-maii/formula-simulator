import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { compareAssetDirectories, verifyAssets } from './verify-assets.mjs';
import { REPO_ROOT } from './common.mjs';

const base = join(REPO_ROOT, 'target');
mkdirSync(base, { recursive: true });
const target = mkdtempSync(join(base, 'r2-determinism-'));
const left = join(target, 'left');
const right = join(target, 'right');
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
  console.log(JSON.stringify({ verification, reproducibility }, null, 2));
  succeeded = true;
} finally {
  if (succeeded) rmSync(target, { recursive: true, force: true });
}

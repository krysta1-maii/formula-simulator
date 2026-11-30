import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { PACKAGE_ROOT, listFilesRecursive } from './common.mjs';

const files = [...listFilesRecursive(join(PACKAGE_ROOT, 'src')), ...listFilesRecursive(join(PACKAGE_ROOT, 'test'))]
  .filter((path) => path.endsWith('.mjs'));
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? '');
    process.exit(result.status ?? 1);
  }
}
console.log('Syntax checked ' + files.length + ' asset-pipeline modules.');

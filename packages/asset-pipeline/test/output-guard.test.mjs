import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import test from 'node:test';
import {
  buildAssets,
  swapDirectoryAtomic,
  validateOutputDirectoryOwnership,
} from '../src/build.mjs';
import { DEFAULT_OUTPUT_DIR, PACKAGE_ROOT, REPO_ROOT } from '../src/common.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeValidManagedDir(dir) {
  mkdirSync(join(dir, 'textures'), { recursive: true });
  writeFileSync(join(dir, 'fs01-2026-car.glb'), 'fake-glb');
  writeFileSync(join(dir, 'studio-env.bin'), 'fake-env');
  writeFileSync(join(dir, 'textures', 'carbon.ktx2'), 'fake-ktx2');
  const manifest = {
    schema: 'fs01.assets.v1',
    version: 1,
    artifacts: [
      { url: 'fs01-2026-car.glb' },
      { url: 'studio-env.bin' },
      { url: 'textures/carbon.ktx2' },
    ],
  };
  writeFileSync(join(dir, 'manifest.v1.json'), JSON.stringify(manifest, null, 2));
}

test('ENG-01: refuses repository root, ancestors, filesystem root, and protected project directories', async () => {
  assert.throws(
    () => validateOutputDirectoryOwnership(REPO_ROOT),
    /repository root or an ancestor/i,
  );
  const repoParent = dirname(REPO_ROOT);
  if (repoParent !== REPO_ROOT) {
    assert.throws(
      () => validateOutputDirectoryOwnership(repoParent),
      /repository root or an ancestor/i,
    );
  }
  assert.throws(
    () => validateOutputDirectoryOwnership(parse(REPO_ROOT).root),
    /filesystem root/i,
  );
  assert.throws(
    () => validateOutputDirectoryOwnership(PACKAGE_ROOT),
    /protected project\/VCS marker.*package\.json/i,
  );

  for (const marker of ['package.json', 'Cargo.toml', '.git']) {
    const dir = makeTempDir('fs01-eng01-marker-');
    try {
      writeValidManagedDir(dir);
      if (marker === '.git') {
        mkdirSync(join(dir, '.git'));
      } else {
        writeFileSync(join(dir, marker), 'protected-sentinel');
      }
      assert.throws(
        () => validateOutputDirectoryOwnership(dir),
        new RegExp(`protected project/VCS marker.*${marker.replace('.', '\\.')}`, 'i'),
      );
      await assert.rejects(
        () => buildAssets({ outputDir: dir, verify: false }),
        /protected project\/VCS marker/i,
      );
      assert.equal(existsSync(join(dir, marker)), true, `${marker} must never be deleted`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('ENG-01: refuses non-empty directories without valid manifest.v1.json and preserves sentinel files', async () => {
  const noManifestDir = makeTempDir('fs01-eng01-nomanifest-');
  const badSchemaDir = makeTempDir('fs01-eng01-badschema-');
  try {
    const sentinelPath = join(noManifestDir, 'engineer-notes.txt');
    writeFileSync(sentinelPath, 'DO NOT DELETE ME');
    await assert.rejects(
      () => buildAssets({ outputDir: noManifestDir, verify: false }),
      /missing managed manifest\.v1\.json/i,
    );
    assert.equal(readFileSync(sentinelPath, 'utf8'), 'DO NOT DELETE ME');

    const badSentinel = join(badSchemaDir, 'source-artwork.psd');
    writeFileSync(badSentinel, 'ARTWORK-BYTES');
    writeFileSync(
      join(badSchemaDir, 'manifest.v1.json'),
      JSON.stringify({ schema: 'thirdparty.assets.v2', artifacts: [] }),
    );
    await assert.rejects(
      () => buildAssets({ outputDir: badSchemaDir, verify: false }),
      /schema must be "fs01\.assets\.v1"/i,
    );
    assert.equal(readFileSync(badSentinel, 'utf8'), 'ARTWORK-BYTES');
  } finally {
    rmSync(noManifestDir, { recursive: true, force: true });
    rmSync(badSchemaDir, { recursive: true, force: true });
  }
});

test('ENG-01: refuses managed directory containing any untracked sentinel file and lists offending paths', async () => {
  const dir = makeTempDir('fs01-eng01-sentinel-');
  try {
    writeValidManagedDir(dir);
    const rootSentinel = join(dir, 'user-notes.md');
    const nestedSentinel = join(dir, 'textures', 'raw-reference.png');
    const targetDirSentinel = join(dir, 'target', 'keep.bin');
    writeFileSync(rootSentinel, 'important-notes');
    writeFileSync(nestedSentinel, 'png-bytes');
    mkdirSync(join(dir, 'target'), { recursive: true });
    writeFileSync(targetDirSentinel, 'keep-bytes');

    await assert.rejects(
      () => buildAssets({ outputDir: dir, verify: false }),
      (error) => {
        assert.match(error.message, /untracked non-manifest file/i);
        assert.match(error.message, /user-notes\.md/);
        assert.match(error.message, /textures\/raw-reference\.png/);
        assert.match(error.message, /target\/keep\.bin/);
        return true;
      },
    );

    assert.equal(readFileSync(rootSentinel, 'utf8'), 'important-notes');
    assert.equal(readFileSync(nestedSentinel, 'utf8'), 'png-bytes');
    assert.equal(readFileSync(targetDirSentinel, 'utf8'), 'keep-bytes');
    assert.equal(readFileSync(join(dir, 'fs01-2026-car.glb'), 'utf8'), 'fake-glb');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ENG-01: accepts missing, empty, and cleanly managed output directories (including default assets dir)', () => {
  const parent = makeTempDir('fs01-eng01-valid-');
  try {
    const missingDir = join(parent, 'brand-new-output');
    const missingRes = validateOutputDirectoryOwnership(missingDir);
    assert.equal(missingRes.existed, false);

    const emptyDir = join(parent, 'empty-output');
    mkdirSync(emptyDir);
    const emptyRes = validateOutputDirectoryOwnership(emptyDir);
    assert.equal(emptyRes.existed, true);
    assert.equal(emptyRes.empty, true);

    const managedDir = join(parent, 'managed-output');
    writeValidManagedDir(managedDir);
    const managedRes = validateOutputDirectoryOwnership(managedDir);
    assert.equal(managedRes.existed, true);
    assert.equal(managedRes.empty, false);
    assert.equal(managedRes.managedManifest.schema, 'fs01.assets.v1');

    const defaultRes = validateOutputDirectoryOwnership(DEFAULT_OUTPUT_DIR);
    assert.equal(defaultRes.managedManifest.schema, 'fs01.assets.v1');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('ENG-01: swapDirectoryAtomic restores original directory intact when stage swap fails', () => {
  const parent = makeTempDir('fs01-eng01-swap-');
  try {
    const targetDir = join(parent, 'assets');
    const stageDir = join(parent, '.asset-stage-test');
    writeValidManagedDir(targetDir);
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, 'new.glb'), 'new-glb');

    let calls = 0;
    assert.throws(
      () =>
        swapDirectoryAtomic(stageDir, targetDir, {
          rename(from, to) {
            calls += 1;
            if (calls === 2) {
              throw new Error('simulated EXDEV / EACCES swap failure');
            }
            renameSync(from, to);
          },
        }),
      /simulated EXDEV/,
    );

    assert.equal(readFileSync(join(targetDir, 'fs01-2026-car.glb'), 'utf8'), 'fake-glb');
    assert.equal(readFileSync(join(targetDir, 'textures', 'carbon.ktx2'), 'utf8'), 'fake-ktx2');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

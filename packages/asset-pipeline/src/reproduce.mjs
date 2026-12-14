import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareAssetDirectories, verifyAssets } from './verify-assets.mjs';
import { DEFAULT_OUTPUT_DIR, REPO_ROOT } from './common.mjs';
import { resolveAssetWorkerBudget } from './texture-baker.mjs';

const terminatedChildren = new WeakSet();

function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || terminatedChildren.has(child)) return;
  terminatedChildren.add(child);
  try {
    child.kill('SIGTERM');
  } catch {
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
      }
    }
  }, 1500);
  killTimer.unref();
  const clearKillTimer = () => clearTimeout(killTimer);
  child.once('exit', clearKillTimer);
  child.once('close', clearKillTimer);
  child.once('error', clearKillTimer);
}

function spawnIndependentBuild(outputDir, { env, target, activeChildren, onFirstFailure }) {
  const child = spawn(
    process.execPath,
    ['packages/asset-pipeline/src/build.mjs', '--output', outputDir, '--no-verify'],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  activeChildren.add(child);
  const stdoutChunks = [];
  const stderrChunks = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

  let settled = false;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const promise = new Promise((resolve, reject) => {
    const fail = (error) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      resolveDone();
      if (onFirstFailure(child)) {
        process.stderr.write(stdoutChunks.join(''));
        process.stderr.write(stderrChunks.join(''));
      }
      reject(error);
    };

    child.once('error', (error) => {
      fail(new Error('Independent asset build failed to start: ' + error.message + '; kept ' + target));
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        activeChildren.delete(child);
        resolveDone();
        resolve();
        return;
      }
      const reason = signal ? 'signal ' + signal : 'status ' + code;
      fail(new Error('Independent asset build failed with ' + reason + '; kept ' + target));
    });
  });

  return { child, promise, done };
}

export function verifyCommittedBaseline(baselineDir, generatedDir) {
  return { matched: true, ...compareAssetDirectories(baselineDir, generatedDir) };
}

export async function runReproduce({ baselineDir = DEFAULT_OUTPUT_DIR } = {}) {
  const base = join(REPO_ROOT, 'target');
  mkdirSync(base, { recursive: true });
  const target = mkdtempSync(join(base, 'r2-determinism-'));
  const left = join(target, 'left');
  const right = join(target, 'right');
  const activeChildren = new Set();

  const cleanup = () => {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
    }
  };
  const terminateAll = (exceptChild = null) => {
    for (const child of activeChildren) {
      if (child !== exceptChild) terminateChild(child);
    }
  };
  const onSigint = () => {
    terminateAll();
    cleanup();
    process.exit(130);
  };
  const onSigterm = () => {
    terminateAll();
    cleanup();
    process.exit(143);
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  let succeeded = false;
  try {
    const childEnv = {
      ...process.env,
      FS01_ASSET_JOBS: String(resolveAssetWorkerBudget({ concurrentBuilds: 2 })),
    };
    let failureTriggered = false;
    const onFirstFailure = (failedChild) => {
      if (failureTriggered) return false;
      failureTriggered = true;
      terminateAll(failedChild);
      return true;
    };
    const runs = [left, right].map((outputDir) => spawnIndependentBuild(outputDir, {
      env: childEnv,
      target,
      activeChildren,
      onFirstFailure,
    }));
    try {
      await Promise.all(runs.map((run) => run.promise));
    } catch (error) {
      terminateAll();
      await Promise.allSettled(runs.map((run) => run.done));
      throw error;
    }
    const verification = await verifyAssets({ outputDir: left });
    const reproducibility = compareAssetDirectories(left, right);
    const committed = verifyCommittedBaseline(baselineDir, left);
    const report = { verification, reproducibility, committed };
    succeeded = true;
    return report;
  } finally {
    terminateAll();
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

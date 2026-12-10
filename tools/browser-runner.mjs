import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BrowserEnvError,
  CANDIDATES,
  ROOT,
  browserGate,
  findChrome,
  requiredChrome,
  sleep,
} from './lib/chrome.mjs';
import { launchCdpSession } from './lib/cdp.mjs';

export {
  BrowserEnvError,
  CANDIDATES,
  ROOT,
  browserGate,
  findChrome,
  requiredChrome,
  sleep,
};

export async function launchBrowser({
  chromePath,
  pagePath,
  pageUrl: explicitUrl,
  width = 1280,
  height = 900,
  timeoutMs = 90000,
  readyExpression = 'Boolean(window.FSApp && window.FSApp.ready)',
  enableLog = true,
  autoAttachWorkers = true,
} = {}) {
  if (!chromePath) throw new BrowserEnvError('no Chrome/Chromium path');
  let pageUrl = explicitUrl || null;
  if (!pageUrl) {
    if (!pagePath) {
      throw new BrowserEnvError('launchBrowser requires an explicit pagePath or pageUrl');
    }
    if (!existsSync(pagePath)) {
      throw new BrowserEnvError('pagePath does not exist: ' + pagePath);
    }
    pageUrl = pathToFileURL(pagePath).href;
  }

  let session = null;
  try {
    session = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-browser-',
      width,
      height,
      url: pageUrl,
      gpuMode: 'webgl-swiftshader',
      stderrLimit: 8000,
      cleanupDelayMs: 200,
      devToolsPortAttempts: 100,
      devToolsPortDelayMs: 100,
      devToolsErrorMessage: 'Chrome did not write DevToolsActivePort',
      matchPageUrl: pageUrl,
      targetAttempts: 120,
      targetDelayMs: 200,
      targetNotFoundMessage: 'Chrome did not expose the test page',
      timeoutMs,
      timeoutMessage: 'FAIL browser environment: timed out after ' + timeoutMs + ' ms',
      enablePage: true,
      enableRuntime: true,
      enableLog,
      enableNetwork: true,
      bringToFront: true,
      autoAttachWorkers,
      mergeConsoleIntoPageErrors: true,
      errorClass: BrowserEnvError,
    });

    if (readyExpression) {
      let ready = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (await session.evaluate(readyExpression).catch(() => false)) {
          ready = true;
          break;
        }
        await sleep(200);
      }
      if (!ready) throw new BrowserEnvError('Target page did not become ready');
      await sleep(600);
    }

    return {
      send: session.send,
      evaluate: session.evaluate,
      evaluateJson: session.evaluateJson,
      pageErrors: session.pageErrors,
      consoleErrors: session.consoleErrors,
      workerErrors: session.workerErrors,
      logErrors: session.logErrors,
      networkErrors: session.networkErrors,
      httpErrors: session.httpErrors,
      serverErrors: session.serverErrors,
      eventErrors: session.eventErrors,
      networkRequests: session.networkRequests,
      close: session.close,
      port: session.port,
    };
  } catch (error) {
    const stderr = session ? session.getStderr() : '';
    if (session) await session.close();
    if (error instanceof BrowserEnvError) throw error;
    const tail = stderr ? '; chrome stderr: ' + stderr.trim().split('\n').slice(-5).join(' | ') : '';
    throw new BrowserEnvError(error.message + tail);
  }
}

export const CI_BROWSER_SCRIPTS = Object.freeze([
  'ci:wasm:browser',
  'ci:r3:browser',
  'ci:r4:workbench',
  'ci:r4:oscilloscope',
  'ci:r4:sweep',
  'ci:ui:harness',
  'ci:r5:pwa',
]);

export function runCiBrowser() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  for (const script of CI_BROWSER_SCRIPTS) {
    const result = spawnSync(npm, ['run', script], {
      cwd: ROOT,
      stdio: 'inherit',
      env: Object.assign({}, process.env, { FS_REQUIRE_CHROME: '1' }),
    });
    if (result.error) {
      console.error('FAIL browser-runner --ci: ' + result.error.message);
      return 1;
    }
    if (result.status !== 0) return result.status === null ? 1 : result.status;
  }
  return 0;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  if (process.argv.includes('--ci')) process.exitCode = runCiBrowser();
  else {
    console.error('usage: node tools/browser-runner.mjs --ci');
    process.exitCode = 2;
  }
}

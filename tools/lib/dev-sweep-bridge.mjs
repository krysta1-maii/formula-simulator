import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_PRE_CANCELLED = 64;

export const DEFAULT_DEV_SWEEP_PREFIX = '/__fs01_dev_sweep';

export function resolveDevSweepCliBin({ root = DEFAULT_ROOT, binPath = null } = {}) {
  if (typeof binPath === 'string' && binPath.trim().length > 0) {
    return resolve(binPath.trim());
  }
  const envBin = process.env.FS01_PARITY_CLI_BIN;
  if (typeof envBin === 'string' && envBin.trim().length > 0) {
    return resolve(envBin.trim());
  }
  const exe = process.platform === 'win32' ? 'fs01-parity-cli.exe' : 'fs01-parity-cli';
  return resolve(root, 'target/release', exe);
}

function normalizePrefix(prefix) {
  const cleaned = String(prefix || DEFAULT_DEV_SWEEP_PREFIX).trim().replace(/^\/+|\/+$/g, '');
  return cleaned.length > 0 ? `/${cleaned}` : DEFAULT_DEV_SWEEP_PREFIX;
}

function sendJson(res, status, payload, isolationHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...isolationHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (status, code, message) => {
      if (settled) return;
      settled = true;
      rejectBody({ status, code, message });
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        fail(413, 'E_BAD_MESSAGE', `Request body exceeds ${MAX_BODY_BYTES} byte limit`);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('aborted', () => {
      fail(400, 'E_CANCELLED', 'Client aborted request body');
    });

    req.on('error', (error) => {
      fail(400, 'E_IO', error?.message || 'Failed to read request body');
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolveBody({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        resolveBody({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody({ status: 400, code: 'E_BAD_MESSAGE', message: 'Expected JSON object request body' });
          return;
        }
        resolveBody(parsed);
      } catch {
        rejectBody({ status: 400, code: 'E_BAD_MESSAGE', message: 'Malformed JSON request body' });
      }
    });
  });
}

function endChildStdin(run) {
  if (run.stdinEnded) return;
  run.stdinEnded = true;
  try {
    if (run.child.stdin && !run.child.stdin.destroyed && !run.child.stdin.writableEnded) {
      run.child.stdin.end();
    }
  } catch {
  }
}

function clearRunTimers(run) {
  if (run.killTimer) {
    clearTimeout(run.killTimer);
    run.killTimer = null;
  }
  if (run.forceKillTimer) {
    clearTimeout(run.forceKillTimer);
    run.forceKillTimer = null;
  }
}

function scheduleFallbackKill(run, termDelayMs = 2000, killDelayMs = 3500) {
  if (!run.killTimer) {
    run.killTimer = setTimeout(() => {
      run.killTimer = null;
      if (run.closed) return;
      try {
        if (run.child.exitCode === null && run.child.signalCode === null) {
          run.child.kill('SIGTERM');
        }
      } catch {
      }
    }, termDelayMs);
    run.killTimer.unref?.();
  }
  if (!run.forceKillTimer) {
    run.forceKillTimer = setTimeout(() => {
      run.forceKillTimer = null;
      if (run.closed) return;
      try {
        if (run.child.exitCode === null && run.child.signalCode === null) {
          run.child.kill('SIGKILL');
        }
      } catch {
      }
    }, killDelayMs);
    run.forceKillTimer.unref?.();
  }
}

export function createDevSweepBridge({
  root = DEFAULT_ROOT,
  binPath = null,
  prefix = DEFAULT_DEV_SWEEP_PREFIX,
  threads = null,
  requireBin = false,
} = {}) {
  const normalizedPrefix = normalizePrefix(prefix);
  const resolvedBin = resolveDevSweepCliBin({ root, binPath });
  if (requireBin && !existsSync(resolvedBin)) {
    throw new Error(
      `Missing native sweep CLI binary at ${resolvedBin}. Build with: cargo build --release --locked -p fs01-parity-cli`,
    );
  }

  const preCancelled = new Set();
  let activeRun = null;
  let closed = false;

  const rememberPreCancel = (runId) => {
    if (preCancelled.has(runId)) return;
    if (preCancelled.size >= MAX_PRE_CANCELLED) {
      const oldest = preCancelled.values().next().value;
      if (oldest !== undefined) preCancelled.delete(oldest);
    }
    preCancelled.add(runId);
  };

  const handleStart = async (req, res, isolationHeaders) => {
    if (closed) {
      sendJson(res, 503, { code: 'E_DISPOSED', message: 'Dev sweep bridge is closed' }, isolationHeaders);
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(
        res,
        err?.status || 400,
        { code: err?.code || 'E_BAD_MESSAGE', message: err?.message || 'Invalid sweep start request' },
        isolationHeaders,
      );
      return;
    }

    if (closed) {
      sendJson(res, 503, { code: 'E_DISPOSED', message: 'Dev sweep bridge is closed' }, isolationHeaders);
      return;
    }

    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    if (runId.length === 0) {
      sendJson(res, 400, { code: 'E_BAD_MESSAGE', message: 'SweepRequest requires a non-empty string runId' }, isolationHeaders);
      return;
    }

    if (!existsSync(resolvedBin)) {
      sendJson(
        res,
        503,
        {
          code: 'E_UNSUPPORTED',
          message: `Missing native sweep CLI binary at ${resolvedBin}. Build with: cargo build --release --locked -p fs01-parity-cli`,
        },
        isolationHeaders,
      );
      return;
    }

    if (activeRun !== null) {
      sendJson(
        res,
        409,
        { code: 'E_BUSY', message: `Sweep ${activeRun.runId} is already active` },
        isolationHeaders,
      );
      return;
    }

    const cliArgs = ['run-sweep-frames'];
    if (Number.isInteger(threads) && threads > 0) {
      cliArgs.push('--threads', String(threads));
    }

    const child = spawn(resolvedBin, cliArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let resolveClose = () => {};
    const closePromise = new Promise((r) => {
      resolveClose = r;
    });

    const run = {
      runId,
      child,
      cancelled: false,
      stdinEnded: false,
      sawStdout: false,
      closed: false,
      killTimer: null,
      forceKillTimer: null,
      closePromise,
      resolveClose,
    };
    activeRun = run;

    const stderrChunks = [];
    let stderrBytes = 0;

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const take = Math.min(chunk.byteLength, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
      stderrBytes += take;
    });

    child.stdin.on('error', () => {
    });

    child.stdout.on('data', (chunk) => {
      if (!chunk || chunk.byteLength === 0 || res.destroyed || res.writableEnded) {
        return;
      }
      if (!run.sawStdout) {
        run.sawStdout = true;
        res.socket?.setNoDelay?.(true);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...isolationHeaders,
        });
        res.flushHeaders?.();
      }
      const ok = res.write(chunk);
      if (!ok) {
        child.stdout.pause();
        res.once('drain', () => {
          if (!run.closed && !child.stdout.destroyed) {
            child.stdout.resume();
          }
        });
      }
    });

    const onClientAbort = () => {
      if (!res.writableEnded && !run.closed) {
        run.cancelled = true;
        endChildStdin(run);
        scheduleFallbackKill(run, 1500, 3000);
      }
    };
    res.once('close', onClientAbort);
    res.once('error', onClientAbort);

    const finalizeRun = () => {
      if (run.closed) return false;
      run.closed = true;
      clearRunTimers(run);
      if (activeRun === run) {
        activeRun = null;
      }
      run.resolveClose();
      return true;
    };

    child.once('error', (error) => {
      if (!finalizeRun()) return;
      if (!run.sawStdout && !res.headersSent) {
        sendJson(
          res,
          500,
          { code: 'E_INTERNAL', message: `Failed to spawn native sweep CLI: ${error.message}` },
          isolationHeaders,
        );
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy(error);
      }
    });

    child.once('close', (code, signal) => {
      if (!finalizeRun()) return;
      if (run.sawStdout) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }
      if (res.headersSent || res.writableEnded || res.destroyed) {
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      const status = code === 2 ? 400 : 500;
      if (stderrText.length > 0) {
        try {
          const parsed = JSON.parse(stderrText);
          if (parsed && typeof parsed === 'object' && typeof parsed.code === 'string' && typeof parsed.message === 'string') {
            sendJson(res, status, { code: parsed.code, message: parsed.message }, isolationHeaders);
            return;
          }
        } catch {
        }
      }
      sendJson(
        res,
        status,
        {
          code: code === 2 ? 'E_SWEEP_INVALID' : 'E_INTERNAL',
          message: stderrText || `fs01-parity-cli exited with code ${code ?? 'null'} signal ${signal ?? 'null'}`,
        },
        isolationHeaders,
      );
    });

    try {
      child.stdin.write(`${JSON.stringify(body)}\n`);
    } catch {
    }

    if (preCancelled.delete(runId)) {
      run.cancelled = true;
      endChildStdin(run);
      scheduleFallbackKill(run, 2000, 3500);
    }
  };

  const handleCancel = async (req, res, isolationHeaders) => {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(
        res,
        err?.status || 400,
        { code: err?.code || 'E_BAD_MESSAGE', message: err?.message || 'Invalid sweep cancel request' },
        isolationHeaders,
      );
      return;
    }

    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    if (runId.length === 0) {
      sendJson(res, 400, { code: 'E_BAD_MESSAGE', message: 'cancel requires a non-empty string runId' }, isolationHeaders);
      return;
    }

    if (activeRun && activeRun.runId === runId && !activeRun.closed) {
      activeRun.cancelled = true;
      endChildStdin(activeRun);
      scheduleFallbackKill(activeRun, 2000, 3500);
      sendJson(res, 200, { cancelled: true }, isolationHeaders);
      return;
    }

    rememberPreCancel(runId);
    sendJson(res, 200, { cancelled: false }, isolationHeaders);
  };

  const handleRelease = async (req, res, isolationHeaders) => {
    try {
      await readJsonBody(req);
    } catch {
    }
    sendJson(res, 200, { released: false }, isolationHeaders);
  };

  const handleRequest = async (req, res, { url, method, isolationHeaders = {} }) => {
    if (url.pathname !== normalizedPrefix && !url.pathname.startsWith(`${normalizedPrefix}/`)) {
      return false;
    }
    const subpath = url.pathname.slice(normalizedPrefix.length);
    if (method !== 'POST') {
      sendJson(
        res,
        405,
        { code: 'E_UNSUPPORTED', message: `Method ${method} not allowed on ${url.pathname}` },
        isolationHeaders,
      );
      return true;
    }
    if (subpath === '/start') {
      await handleStart(req, res, isolationHeaders);
      return true;
    }
    if (subpath === '/cancel') {
      await handleCancel(req, res, isolationHeaders);
      return true;
    }
    if (subpath === '/release') {
      await handleRelease(req, res, isolationHeaders);
      return true;
    }
    sendJson(
      res,
      404,
      { code: 'E_UNSUPPORTED', message: `Unknown dev sweep bridge route: ${url.pathname}` },
      isolationHeaders,
    );
    return true;
  };

  const buildInitScript = () =>
    `(() => { window.__FS01_DEV_SWEEP_ENDPOINT__ = ${JSON.stringify(normalizedPrefix)}; })();`;

  const close = async () => {
    closed = true;
    preCancelled.clear();
    const run = activeRun;
    if (!run || run.closed) return;
    activeRun = null;
    clearRunTimers(run);
    endChildStdin(run);
    try {
      if (run.child.exitCode === null && run.child.signalCode === null) {
        run.child.kill('SIGTERM');
      }
    } catch {
    }
    let timer = null;
    try {
      await Promise.race([
        run.closePromise,
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => {
            try {
              if (!run.closed && run.child.exitCode === null && run.child.signalCode === null) {
                run.child.kill('SIGKILL');
              }
            } catch {
            }
            resolveTimeout();
          }, 1500);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  return {
    prefix: normalizedPrefix,
    binPath: resolvedBin,
    handleRequest,
    buildInitScript,
    close,
  };
}

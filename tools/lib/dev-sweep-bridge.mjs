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

function readRawBytes(req) {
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
      resolveBody(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks));
    });
  });
}

function collapseUnquotedNewlines(buf) {
  let hasNewline = false;
  for (let i = 0; i < buf.byteLength; i += 1) {
    const b = buf[i];
    if (b === 0x0a || b === 0x0d) {
      hasNewline = true;
      break;
    }
  }
  if (!hasNewline) return buf;
  const out = Buffer.from(buf);
  let inString = false;
  let escaped = false;
  for (let i = 0; i < out.byteLength; i += 1) {
    const b = out[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (b === 0x5c) {
        escaped = true;
      } else if (b === 0x22) {
        inString = false;
      }
    } else if (b === 0x22) {
      inString = true;
    } else if (b === 0x0a || b === 0x0d) {
      out[i] = 0x20;
    }
  }
  return out;
}

function trimAsciiWhitespaceBytes(buf) {
  let start = 0;
  let end = buf.byteLength;
  while (start < end) {
    const b = buf[start];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) start += 1;
    else break;
  }
  while (end > start) {
    const b = buf[end - 1];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) end -= 1;
    else break;
  }
  return buf.subarray(start, end);
}

async function readRawSweepStartPayload(req) {
  const raw = trimAsciiWhitespaceBytes(await readRawBytes(req));
  if (raw.byteLength === 0) {
    throw { status: 400, code: 'E_BAD_MESSAGE', message: 'SweepRequest requires a non-empty JSON object body' };
  }
  const text = raw.toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw { status: 400, code: 'E_BAD_MESSAGE', message: 'Malformed JSON request body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw { status: 400, code: 'E_BAD_MESSAGE', message: 'Expected JSON object request body' };
  }
  const runId = typeof parsed.runId === 'string' ? parsed.runId.trim() : '';
  if (runId.length === 0) {
    throw { status: 400, code: 'E_BAD_MESSAGE', message: 'SweepRequest requires a non-empty string runId' };
  }
  return { runId, rawLine: collapseUnquotedNewlines(raw) };
}

async function readJsonBody(req) {
  const raw = trimAsciiWhitespaceBytes(await readRawBytes(req));
  if (raw.byteLength === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw { status: 400, code: 'E_BAD_MESSAGE', message: 'Malformed JSON request body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw { status: 400, code: 'E_BAD_MESSAGE', message: 'Expected JSON object request body' };
  }
  return parsed;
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
  onStderrError = null,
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

    let startPayload;
    try {
      startPayload = await readRawSweepStartPayload(req);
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

    const { runId, rawLine } = startPayload;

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

    const cliArgs = ['run-sweep-frames', '--ack-ready'];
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
      sawStreamReady: false,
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

    let readyPrefixBuf = Buffer.alloc(0);
    let readyPrefixChecked = false;
    let awaitingDrain = false;
    let frameHeaderStash = Buffer.alloc(0);
    let currentFrameRemaining = 0;
    let currentFrameNeedTag = false;
    let currentFrameTag = 0;

    const ensureStreamingHeaders = () => {
      if (run.sawStreamReady || res.headersSent || res.destroyed || res.writableEnded) return;
      run.sawStreamReady = true;
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...isolationHeaders,
      });
      res.flushHeaders?.();
    };

    const inspectOutboundFrames = (buf) => {
      let idx = 0;
      while (idx < buf.byteLength) {
        if (currentFrameRemaining === 0) {
          const needed = 4 - frameHeaderStash.byteLength;
          const take = Math.min(needed, buf.byteLength - idx);
          frameHeaderStash = frameHeaderStash.byteLength === 0 && take === 4
            ? buf.subarray(idx, idx + 4)
            : Buffer.concat([frameHeaderStash, buf.subarray(idx, idx + take)]);
          idx += take;
          if (frameHeaderStash.byteLength < 4) break;
          const len = frameHeaderStash.readUInt32LE(0);
          frameHeaderStash = Buffer.alloc(0);
          if (len === 0) continue;
          currentFrameRemaining = len;
          currentFrameNeedTag = true;
          currentFrameTag = 0;
        } else {
          if (currentFrameNeedTag) {
            currentFrameTag = buf[idx];
            currentFrameNeedTag = false;
          }
          const consume = Math.min(currentFrameRemaining, buf.byteLength - idx);
          currentFrameRemaining -= consume;
          idx += consume;
          if (currentFrameRemaining === 0 && currentFrameTag === 0x02) {
            endChildStdin(run);
          }
        }
      }
    };

    const onDrain = () => {
      awaitingDrain = false;
      if (!run.closed && !child.stdout.destroyed) {
        child.stdout.resume();
      }
    };

    const forwardStreamChunk = (outChunk) => {
      if (!outChunk || outChunk.byteLength === 0 || res.destroyed || res.writableEnded) return;
      ensureStreamingHeaders();
      inspectOutboundFrames(outChunk);
      const ok = res.write(outChunk);
      if (!ok && !awaitingDrain) {
        awaitingDrain = true;
        child.stdout.pause();
        res.once('drain', onDrain);
      }
    };

    child.stdout.on('data', (chunk) => {
      if (!chunk || chunk.byteLength === 0 || res.destroyed || res.writableEnded) {
        return;
      }
      if (!readyPrefixChecked) {
        readyPrefixBuf = readyPrefixBuf.byteLength === 0 ? chunk : Buffer.concat([readyPrefixBuf, chunk]);
        if (readyPrefixBuf.byteLength < 4) {
          return;
        }
        readyPrefixChecked = true;
        const firstWord = readyPrefixBuf.readUInt32LE(0);
        if (firstWord === 0) {
          ensureStreamingHeaders();
          const rest = readyPrefixBuf.subarray(4);
          readyPrefixBuf = Buffer.alloc(0);
          if (rest.byteLength > 0) {
            forwardStreamChunk(rest);
          }
        } else {
          const all = readyPrefixBuf;
          readyPrefixBuf = Buffer.alloc(0);
          forwardStreamChunk(all);
        }
        return;
      }
      forwardStreamChunk(chunk);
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
      if (awaitingDrain) {
        awaitingDrain = false;
        res.removeListener('drain', onDrain);
      }
      endChildStdin(run);
      clearRunTimers(run);
      if (activeRun === run) {
        activeRun = null;
      }
      run.resolveClose();
      return true;
    };

    child.once('error', (error) => {
      if (!finalizeRun()) return;
      if (!run.sawStreamReady && !res.headersSent) {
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
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      const cleanExit = code === 0 && signal === null;
      if (run.sawStreamReady || res.headersSent) {
        if (cleanExit) {
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }
        if (typeof onStderrError === 'function') {
          try {
            onStderrError({ runId, code, signal, stderr: stderrText });
          } catch {
          }
        } else if (!run.cancelled && stderrText.length > 0) {
          console.error(
            `[dev-sweep-bridge] fs01-parity-cli failed mid-stream (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrText}`,
          );
        }
        if (!res.writableEnded && !res.destroyed) {
          res.destroy(
            new Error(
              stderrText || `fs01-parity-cli terminated mid-stream (code ${code ?? 'null'}, signal ${signal ?? 'null'})`,
            ),
          );
        }
        return;
      }
      if (res.writableEnded || res.destroyed) {
        return;
      }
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
      child.stdin.write(rawLine);
      child.stdin.write('\n');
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

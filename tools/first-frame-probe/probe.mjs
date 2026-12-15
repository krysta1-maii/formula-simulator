import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const OUT_DIR = join(REPO_ROOT, 'target', 'first-frame-probe', 'latest');
const EXE_SRC = join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release', 'fs01-desktop.exe');
const TMP_DIR = join(tmpdir(), 'fs01-first-frame-probe');
const EXE_TMP = join(TMP_DIR, 'fs01-first-frame-probe.exe');
const AGENT_SOURCE = readFileSync(join(HERE, 'agent.js'), 'utf8');
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

export const CAPTURE_TIMEOUT_MS = 18000;
export const POST_3D_SETTLE_MS = 1500;
export const SCREENCAST_COMMIT_SLACK_MS = 80;
export const UNVEIL_BOUNDARY_MAX_GAP_MS = 35;
export const HOST_REVEAL_CLOCK_SKEW_MS = 5;

const TRACKED_MARK_KEYS = Object.freeze({
  'fs01-shell-ready': 'shellReady',
  'fs01-gpu-context-ready': 'gpuContextReady',
  'fs01-first-frame-fence': 'firstFrameFence',
  'fs01-app-ready': 'appReady',
  'fs01-boot-failed': 'bootFailed',
});

const TRACKED_MARK_NAMES = Object.keys(TRACKED_MARK_KEYS);

const HOST_REVEAL_FIELDS = Object.freeze([
  'spawnToWindowRevealedMs',
  'spawn_to_window_revealed_ms',
  'windowRevealedMs',
  'win32WindowVisibleMs',
]);

const HOST_CLOCK_REVEAL_FIELDS = new Set([
  'spawnToWindowRevealedMs',
  'spawn_to_window_revealed_ms',
]);

const SCREENCAST_OPTS = { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 };
const MAX_FRAMES = 1500;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const el = (t0) => performance.now() - t0;
const errText = (error) => (error && error.stack) ? String(error.stack) : String(error);

const JPEG_ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

const IDCT_COS = (() => {
  const table = new Float64Array(64);
  const invSqrt2 = 1 / Math.SQRT2;
  for (let x = 0; x < 8; x += 1) {
    for (let u = 0; u < 8; u += 1) {
      const cu = u === 0 ? invSqrt2 : 1;
      table[x * 8 + u] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

function clampByte(value) {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value | 0;
}

function buildHuffmanTable(counts, values) {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17);
  const valPtr = new Int32Array(17);
  const fastVal = new Int16Array(256);
  const fastLen = new Uint8Array(256);
  let code = 0;
  let idx = 0;
  for (let len = 1; len <= 16; len += 1) {
    minCode[len] = code;
    valPtr[len] = idx;
    const count = counts[len - 1];
    for (let k = 0; k < count; k += 1) {
      const sym = values[idx++];
      if (len <= 8) {
        const shift = 8 - len;
        const base = code << shift;
        const span = 1 << shift;
        for (let j = 0; j < span; j += 1) {
          fastVal[base + j] = sym;
          fastLen[base + j] = len;
        }
      }
      code += 1;
    }
    maxCode[len] = count > 0 ? code - 1 : -1;
    code <<= 1;
  }
  return { minCode, maxCode, valPtr, values, fastVal, fastLen };
}

function idct8x8(coeffs, out, tmp) {
  const c0 = IDCT_COS[0];
  for (let v = 0; v < 8; v += 1) {
    const rowOff = v * 8;
    const f0 = coeffs[rowOff];
    const f1 = coeffs[rowOff + 1];
    const f2 = coeffs[rowOff + 2];
    const f3 = coeffs[rowOff + 3];
    const f4 = coeffs[rowOff + 4];
    const f5 = coeffs[rowOff + 5];
    const f6 = coeffs[rowOff + 6];
    const f7 = coeffs[rowOff + 7];
    if ((f1 | f2 | f3 | f4 | f5 | f6 | f7) === 0) {
      const dc = f0 * c0;
      tmp[rowOff] = dc;
      tmp[rowOff + 1] = dc;
      tmp[rowOff + 2] = dc;
      tmp[rowOff + 3] = dc;
      tmp[rowOff + 4] = dc;
      tmp[rowOff + 5] = dc;
      tmp[rowOff + 6] = dc;
      tmp[rowOff + 7] = dc;
    } else {
      for (let x = 0; x < 8; x += 1) {
        const mOff = x * 8;
        tmp[rowOff + x] =
          f0 * IDCT_COS[mOff]
          + f1 * IDCT_COS[mOff + 1]
          + f2 * IDCT_COS[mOff + 2]
          + f3 * IDCT_COS[mOff + 3]
          + f4 * IDCT_COS[mOff + 4]
          + f5 * IDCT_COS[mOff + 5]
          + f6 * IDCT_COS[mOff + 6]
          + f7 * IDCT_COS[mOff + 7];
      }
    }
  }
  for (let x = 0; x < 8; x += 1) {
    const t0 = tmp[x];
    const t1 = tmp[8 + x];
    const t2 = tmp[16 + x];
    const t3 = tmp[24 + x];
    const t4 = tmp[32 + x];
    const t5 = tmp[40 + x];
    const t6 = tmp[48 + x];
    const t7 = tmp[56 + x];
    for (let y = 0; y < 8; y += 1) {
      const mOff = y * 8;
      const sum =
        t0 * IDCT_COS[mOff]
        + t1 * IDCT_COS[mOff + 1]
        + t2 * IDCT_COS[mOff + 2]
        + t3 * IDCT_COS[mOff + 3]
        + t4 * IDCT_COS[mOff + 4]
        + t5 * IDCT_COS[mOff + 5]
        + t6 * IDCT_COS[mOff + 6]
        + t7 * IDCT_COS[mOff + 7];
      out[y * 8 + x] = clampByte(Math.round(sum + 128));
    }
  }
}

export function readJpegDimensions(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('Invalid JPEG header: missing SOI');
  }
  let pos = 2;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    if (marker === 0xd9 || marker === 0xda) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (pos + 1 >= bytes.length) break;
    const len = (bytes[pos] << 8) | bytes[pos + 1];
    if (len < 2 || pos + len > bytes.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = (bytes[pos + 3] << 8) | bytes[pos + 4];
      const width = (bytes[pos + 5] << 8) | bytes[pos + 6];
      return { width, height, sof: marker };
    }
    pos += len;
  }
  throw new Error('JPEG missing SOF marker');
}

export function decodeJpegRgb(input, cropRect = null) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('Invalid JPEG header: missing SOI');
  }
  const quantTables = new Array(4).fill(null);
  const dcTables = new Array(4).fill(null);
  const acTables = new Array(4).fill(null);
  let restartInterval = 0;
  let width = 0;
  let height = 0;
  let components = null;
  let scanComponents = null;
  let scanStart = -1;

  let pos = 2;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];
    if (marker === 0xd9) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (pos + 1 >= bytes.length) throw new Error('Truncated JPEG marker length');
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > bytes.length) throw new Error('Invalid JPEG segment length');
    let p = pos + 2;

    if (marker === 0xdb) {
      while (p < segEnd) {
        const info = bytes[p++];
        const prec = info >> 4;
        const id = info & 0x0f;
        const table = new Int32Array(64);
        if (prec === 0) {
          for (let k = 0; k < 64; k += 1) table[k] = bytes[p++];
        } else {
          for (let k = 0; k < 64; k += 1) {
            table[k] = (bytes[p] << 8) | bytes[p + 1];
            p += 2;
          }
        }
        quantTables[id] = table;
      }
    } else if (marker === 0xc4) {
      while (p < segEnd) {
        const info = bytes[p++];
        const cls = info >> 4;
        const id = info & 0x0f;
        const counts = bytes.subarray(p, p + 16);
        p += 16;
        let total = 0;
        for (let k = 0; k < 16; k += 1) total += counts[k];
        const vals = bytes.subarray(p, p + total);
        p += total;
        const huff = buildHuffmanTable(counts, vals);
        if (cls === 0) dcTables[id] = huff;
        else acTables[id] = huff;
      }
    } else if (marker === 0xdd) {
      restartInterval = (bytes[p] << 8) | bytes[p + 1];
    } else if (marker === 0xc0 || marker === 0xc1) {
      const precision = bytes[p++];
      if (precision !== 8) throw new Error('Unsupported JPEG precision: ' + precision);
      height = (bytes[p] << 8) | bytes[p + 1];
      p += 2;
      width = (bytes[p] << 8) | bytes[p + 1];
      p += 2;
      const nf = bytes[p++];
      if (nf !== 1 && nf !== 3) throw new Error('Unsupported JPEG component count: ' + nf);
      components = [];
      for (let c = 0; c < nf; c += 1) {
        const id = bytes[p++];
        const hv = bytes[p++];
        const qtId = bytes[p++];
        components.push({ id, h: hv >> 4, v: hv & 0x0f, qtId, dcId: 0, acId: 0 });
      }
    } else if (marker === 0xc2) {
      throw new Error('Progressive JPEG (SOF2) is not supported');
    } else if (marker === 0xda) {
      if (!components) throw new Error('JPEG SOS encountered before SOF');
      const ns = bytes[p++];
      scanComponents = [];
      for (let c = 0; c < ns; c += 1) {
        const cs = bytes[p++];
        const tdta = bytes[p++];
        const comp = components.find((item) => item.id === cs);
        if (!comp) throw new Error('JPEG SOS references unknown component: ' + cs);
        comp.dcId = tdta >> 4;
        comp.acId = tdta & 0x0f;
        scanComponents.push(comp);
      }
      scanStart = segEnd;
      break;
    }
    pos = segEnd;
  }

  if (!components || !scanComponents || scanStart < 0 || width <= 0 || height <= 0) {
    throw new Error('Incomplete JPEG frame or scan');
  }

  let maxH = 1;
  let maxV = 1;
  for (const comp of scanComponents) {
    if (comp.h > maxH) maxH = comp.h;
    if (comp.v > maxV) maxV = comp.v;
    comp.quant = quantTables[comp.qtId];
    comp.dcTable = dcTables[comp.dcId];
    comp.acTable = acTables[comp.acId];
    if (!comp.quant || !comp.dcTable || !comp.acTable) {
      throw new Error('Missing JPEG quantization or Huffman table');
    }
    comp.blocks = [];
    for (let b = 0; b < comp.h * comp.v; b += 1) comp.blocks.push(new Uint8Array(64));
  }

  const mcuW = maxH * 8;
  const mcuH = maxV * 8;
  const mcuCols = Math.ceil(width / mcuW);
  const mcuRows = Math.ceil(height / mcuH);

  const cropX = cropRect ? Math.max(0, Math.min(width - 1, Math.floor(cropRect.x))) : 0;
  const cropY = cropRect ? Math.max(0, Math.min(height - 1, Math.floor(cropRect.y))) : 0;
  const cropW = cropRect ? Math.max(1, Math.min(width - cropX, Math.ceil(cropRect.width))) : width;
  const cropH = cropRect ? Math.max(1, Math.min(height - cropY, Math.ceil(cropRect.height))) : height;
  const cropXEnd = cropX + cropW;
  const cropYEnd = cropY + cropH;
  const mcuX0 = Math.floor(cropX / mcuW);
  const mcuX1 = Math.floor((cropXEnd - 1) / mcuW);
  const mcuY0 = Math.floor(cropY / mcuH);
  const mcuY1 = Math.floor((cropYEnd - 1) / mcuH);

  const out = new Uint8Array(cropW * cropH * 3);
  const coeffs = new Int32Array(64);
  const idctTmp = new Float64Array(64);
  const dcPred = new Int32Array(scanComponents.length);

  let streamPos = scanStart;
  let bitBuf = 0;
  let bitCount = 0;
  let pendingMarker = 0;

  const fillBits = () => {
    while (bitCount <= 16) {
      if (pendingMarker !== 0 || streamPos >= bytes.length) {
        bitBuf = (bitBuf << 8) >>> 0;
        bitCount += 8;
        continue;
      }
      const b = bytes[streamPos++];
      if (b === 0xff) {
        while (streamPos < bytes.length && bytes[streamPos] === 0xff) streamPos += 1;
        if (streamPos >= bytes.length) {
          pendingMarker = 0xd9;
          bitBuf = (bitBuf << 8) >>> 0;
          bitCount += 8;
          continue;
        }
        const next = bytes[streamPos++];
        if (next === 0x00) {
          bitBuf = ((bitBuf << 8) | 0xff) >>> 0;
          bitCount += 8;
        } else {
          pendingMarker = next;
          bitBuf = (bitBuf << 8) >>> 0;
          bitCount += 8;
        }
      } else {
        bitBuf = ((bitBuf << 8) | b) >>> 0;
        bitCount += 8;
      }
    }
  };

  const readBits = (n) => {
    if (n === 0) return 0;
    if (bitCount < n) fillBits();
    bitCount -= n;
    return (bitBuf >>> bitCount) & ((1 << n) - 1);
  };

  const decodeHuff = (table) => {
    if (bitCount < 16) fillBits();
    const peek8 = (bitBuf >>> (bitCount - 8)) & 0xff;
    const flen = table.fastLen[peek8];
    if (flen > 0) {
      bitCount -= flen;
      return table.fastVal[peek8];
    }
    let code = (bitBuf >>> (bitCount - 8)) & 0xff;
    bitCount -= 8;
    for (let len = 9; len <= 16; len += 1) {
      if (bitCount < 1) fillBits();
      bitCount -= 1;
      code = (code << 1) | ((bitBuf >>> bitCount) & 1);
      const maxC = table.maxCode[len];
      if (maxC >= 0 && code <= maxC) {
        return table.values[table.valPtr[len] + (code - table.minCode[len])];
      }
    }
    throw new Error('Invalid JPEG Huffman code');
  };

  const consumeRestart = () => {
    bitBuf = 0;
    bitCount = 0;
    dcPred.fill(0);
    if (pendingMarker >= 0xd0 && pendingMarker <= 0xd7) {
      pendingMarker = 0;
      return;
    }
    while (streamPos + 1 < bytes.length) {
      if (bytes[streamPos] === 0xff) {
        while (streamPos < bytes.length && bytes[streamPos] === 0xff) streamPos += 1;
        if (streamPos < bytes.length) {
          const m = bytes[streamPos++];
          if (m >= 0xd0 && m <= 0xd7) return;
          if (m === 0xd9) {
            pendingMarker = 0xd9;
            return;
          }
        }
      } else {
        streamPos += 1;
      }
    }
  };

  let mcuCount = 0;
  for (let my = 0; my < mcuRows; my += 1) {
    if (my > mcuY1) break;
    const rowInCrop = my >= mcuY0 && my <= mcuY1;
    for (let mx = 0; mx < mcuCols; mx += 1) {
      if (restartInterval > 0 && mcuCount > 0 && (mcuCount % restartInterval) === 0) {
        consumeRestart();
      }
      const inCrop = rowInCrop && mx >= mcuX0 && mx <= mcuX1;
      for (let ci = 0; ci < scanComponents.length; ci += 1) {
        const comp = scanComponents[ci];
        const quant = comp.quant;
        const dcT = comp.dcTable;
        const acT = comp.acTable;
        const blockCount = comp.h * comp.v;
        for (let bi = 0; bi < blockCount; bi += 1) {
          const s = decodeHuff(dcT);
          let diff = 0;
          if (s > 0) {
            const bits = readBits(s);
            diff = bits < (1 << (s - 1)) ? bits - ((1 << s) - 1) : bits;
          }
          dcPred[ci] += diff;
          if (inCrop) {
            coeffs.fill(0);
            coeffs[0] = dcPred[ci] * quant[0];
          }
          let k = 1;
          while (k < 64) {
            const rs = decodeHuff(acT);
            const r = rs >> 4;
            const sz = rs & 0x0f;
            if (sz === 0) {
              if (r === 15) {
                k += 16;
                continue;
              }
              break;
            }
            k += r;
            if (k >= 64) break;
            const bits = readBits(sz);
            if (inCrop) {
              const val = bits < (1 << (sz - 1)) ? bits - ((1 << sz) - 1) : bits;
              coeffs[JPEG_ZIGZAG[k]] = val * quant[k];
            }
            k += 1;
          }
          if (inCrop) {
            idct8x8(coeffs, comp.blocks[bi], idctTmp);
          }
        }
      }
      mcuCount += 1;
      if (!inCrop) continue;

      const baseX = mx * mcuW;
      const baseY = my * mcuH;
      const yStart = Math.max(baseY, cropY);
      const yEnd = Math.min(baseY + mcuH, cropYEnd);
      const xStart = Math.max(baseX, cropX);
      const xEnd = Math.min(baseX + mcuW, cropXEnd);

      if (scanComponents.length === 1) {
        const c0 = scanComponents[0];
        for (let py = yStart; py < yEnd; py += 1) {
          const ly = py - baseY;
          const by = (ly >> 3) * c0.h;
          const ry = (ly & 7) * 8;
          let outOff = ((py - cropY) * cropW + (xStart - cropX)) * 3;
          for (let px = xStart; px < xEnd; px += 1) {
            const lx = px - baseX;
            const yVal = c0.blocks[by + (lx >> 3)][ry + (lx & 7)];
            out[outOff++] = yVal;
            out[outOff++] = yVal;
            out[outOff++] = yVal;
          }
        }
      } else {
        const cY = scanComponents[0];
        const cCb = scanComponents[1];
        const cCr = scanComponents[2];
        const fast420 = cY.h === 2 && cY.v === 2 && cCb.h === 1 && cCb.v === 1 && cCr.h === 1 && cCr.v === 1;
        for (let py = yStart; py < yEnd; py += 1) {
          const ly = py - baseY;
          let outOff = ((py - cropY) * cropW + (xStart - cropX)) * 3;
          if (fast420) {
            const yRowBlock = (ly >> 3) * 2;
            const yPixRow = (ly & 7) * 8;
            const cPixRow = (ly >> 1) * 8;
            const cbBlk = cCb.blocks[0];
            const crBlk = cCr.blocks[0];
            for (let px = xStart; px < xEnd; px += 1) {
              const lx = px - baseX;
              const yVal = cY.blocks[yRowBlock + (lx >> 3)][yPixRow + (lx & 7)];
              const cIdx = cPixRow + (lx >> 1);
              const cb = cbBlk[cIdx] - 128;
              const cr = crBlk[cIdx] - 128;
              out[outOff++] = clampByte(Math.round(yVal + 1.402 * cr));
              out[outOff++] = clampByte(Math.round(yVal - 0.344136 * cb - 0.714136 * cr));
              out[outOff++] = clampByte(Math.round(yVal + 1.772 * cb));
            }
          } else {
            const yCy = Math.floor((ly * cY.v) / maxV);
            const cbCy = Math.floor((ly * cCb.v) / maxV);
            const crCy = Math.floor((ly * cCr.v) / maxV);
            const yRowBlock = (yCy >> 3) * cY.h;
            const cbRowBlock = (cbCy >> 3) * cCb.h;
            const crRowBlock = (crCy >> 3) * cCr.h;
            const yPixRow = (yCy & 7) * 8;
            const cbPixRow = (cbCy & 7) * 8;
            const crPixRow = (crCy & 7) * 8;
            for (let px = xStart; px < xEnd; px += 1) {
              const lx = px - baseX;
              const yCx = Math.floor((lx * cY.h) / maxH);
              const cbCx = Math.floor((lx * cCb.h) / maxH);
              const crCx = Math.floor((lx * cCr.h) / maxH);
              const yVal = cY.blocks[yRowBlock + (yCx >> 3)][yPixRow + (yCx & 7)];
              const cb = cCb.blocks[cbRowBlock + (cbCx >> 3)][cbPixRow + (cbCx & 7)] - 128;
              const cr = cCr.blocks[crRowBlock + (crCx >> 3)][crPixRow + (crCx & 7)] - 128;
              out[outOff++] = clampByte(Math.round(yVal + 1.402 * cr));
              out[outOff++] = clampByte(Math.round(yVal - 0.344136 * cb - 0.714136 * cr));
              out[outOff++] = clampByte(Math.round(yVal + 1.772 * cb));
            }
          }
        }
      }
    }
  }

  return { width, height, cropX, cropY, cropWidth: cropW, cropHeight: cropH, data: out };
}

export function resolveViewportCrop(imageWidth, imageHeight, options = {}) {
  if (!Number.isFinite(imageWidth) || imageWidth <= 0 || !Number.isFinite(imageHeight) || imageHeight <= 0) {
    throw new Error('Invalid image dimensions for viewport crop: ' + String(imageWidth) + 'x' + String(imageHeight));
  }
  const winW = options.windowSize && Number.isFinite(options.windowSize.width) && options.windowSize.width > 0
    ? options.windowSize.width
    : (Number.isFinite(options.metadataDeviceWidth) && options.metadataDeviceWidth > 0 ? options.metadataDeviceWidth : imageWidth);
  const winH = options.windowSize && Number.isFinite(options.windowSize.height) && options.windowSize.height > 0
    ? options.windowSize.height
    : (Number.isFinite(options.metadataDeviceHeight) && options.metadataDeviceHeight > 0 ? options.metadataDeviceHeight : imageHeight);
  const rawScaleX = imageWidth / winW;
  const rawScaleY = imageHeight / winH;
  const scale = Math.min(rawScaleX, rawScaleY);
  const anisotropicRatio = Number(Math.max(rawScaleX / rawScaleY, rawScaleY / rawScaleX).toFixed(4));

  let vx;
  let vy;
  let vw;
  let vh;
  const rect = options.viewportRect;
  if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0) {
    const rectX = Number.isFinite(rect.x) ? rect.x : 0;
    const rectY = Number.isFinite(rect.y) ? rect.y : 0;
    vx = Math.max(0, Math.min(imageWidth - 1, Math.round(rectX * scale)));
    vy = Math.max(0, Math.min(imageHeight - 1, Math.round(rectY * scale)));
    vw = Math.max(1, Math.min(imageWidth - vx, Math.round(rect.width * scale)));
    vh = Math.max(1, Math.min(imageHeight - vy, Math.round(rect.height * scale)));
  } else {
    const contentW = Math.min(imageWidth, Math.round(winW * scale));
    const contentH = Math.min(imageHeight, Math.round(winH * scale));
    vx = 0;
    vy = Math.max(0, Math.min(imageHeight - 1, Math.round(0.0444 * contentH)));
    vw = Math.max(1, Math.min(imageWidth - vx, Math.round(0.6354 * contentW)));
    vh = Math.max(1, Math.min(imageHeight - vy, Math.round(0.6156 * contentH)));
  }

  const padX = Math.max(Math.round(8 * scale), Math.round(vw * 0.02));
  const padTop = Math.max(Math.round(48 * scale), Math.round(vh * 0.13));
  const padBottom = Math.max(Math.round(48 * scale), Math.round(vh * 0.13));
  let ix0 = vx + padX;
  let ix1 = vx + vw - padX;
  let iy0 = vy + padTop;
  let iy1 = vy + vh - padBottom;
  if (ix1 - ix0 < 32 || iy1 - iy0 < 32) {
    ix0 = vx;
    ix1 = vx + vw;
    iy0 = vy;
    iy1 = vy + vh;
  }
  return {
    viewportCrop: { x: vx, y: vy, width: vw, height: vh },
    innerCrop: { x: ix0, y: iy0, width: Math.max(1, ix1 - ix0), height: Math.max(1, iy1 - iy0) },
    scale: Number(scale.toFixed(6)),
    rawScaleX: Number(rawScaleX.toFixed(6)),
    rawScaleY: Number(rawScaleY.toFixed(6)),
    anisotropicRatio,
  };
}

export function classifyRgbRegion(rgb, width, height) {
  const totalPixels = width * height;
  const lumArr = new Float32Array(totalPixels);
  const hist = new Uint32Array(256);

  const cx0 = Math.floor(width * 0.25);
  const cx1 = Math.floor(width * 0.75);
  const cy0 = Math.floor(height * 0.30);
  const cy1 = Math.floor(height * 0.70);

  let sumLum = 0;
  let sumLumSq = 0;
  let maxLum = 0;
  let bright40 = 0;
  let nonAmberBright = 0;
  let centerCount = 0;
  let centerSum = 0;
  let centerSumSq = 0;
  let centerAmber = 0;
  let outerCount = 0;
  let outerSum = 0;
  let outerSumSq = 0;
  let outerBright40 = 0;
  let outerAmber = 0;

  let pOff = 0;
  for (let y = 0; y < height; y += 1) {
    const inCy = y >= cy0 && y < cy1;
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const r = rgb[pOff++];
      const g = rgb[pOff++];
      const b = rgb[pOff++];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumArr[rowOff + x] = lum;
      hist[Math.min(255, Math.max(0, Math.round(lum)))] += 1;
      sumLum += lum;
      sumLumSq += lum * lum;
      if (lum > maxLum) maxLum = lum;
      if (lum > 40) bright40 += 1;
      const rbDiff = r - b;
      if (lum > 42 && rbDiff <= 20) nonAmberBright += 1;
      const isAmber = rbDiff > 25 && r > 70 && g > 45;
      const isCenter = inCy && x >= cx0 && x < cx1;
      if (isCenter) {
        centerCount += 1;
        centerSum += lum;
        centerSumSq += lum * lum;
        if (isAmber) centerAmber += 1;
      } else {
        outerCount += 1;
        outerSum += lum;
        outerSumSq += lum * lum;
        if (lum > 40) outerBright40 += 1;
        if (isAmber) outerAmber += 1;
      }
    }
  }

  const meanLum = sumLum / Math.max(1, totalPixels);
  const stdLum = Math.sqrt(Math.max(0, sumLumSq / Math.max(1, totalPixels) - meanLum * meanLum));
  const centerMean = centerSum / Math.max(1, centerCount);
  const centerStdLum = Math.sqrt(Math.max(0, centerSumSq / Math.max(1, centerCount) - centerMean * centerMean));
  const outerMean = outerSum / Math.max(1, outerCount);
  const outerStdLum = Math.sqrt(Math.max(0, outerSumSq / Math.max(1, outerCount) - outerMean * outerMean));

  const p99Target = Math.floor(totalPixels * 0.99);
  let p99Cum = 0;
  let p99Lum = 0;
  for (let bin = 0; bin < 256; bin += 1) {
    p99Cum += hist[bin];
    if (p99Cum >= p99Target) {
      p99Lum = bin;
      break;
    }
  }

  let edgeTotal = 0;
  let edgeStrong = 0;
  let outerEdgeTotal = 0;
  let outerEdgeStrong = 0;
  let centerEdgeTotal = 0;
  let centerEdgeStrong = 0;
  for (let y = 0; y < height - 1; y += 1) {
    const inCy = y >= cy0 && y < cy1;
    const rowOff = y * width;
    const nextRowOff = rowOff + width;
    for (let x = 0; x < width - 1; x += 1) {
      const cur = lumArr[rowOff + x];
      const gx = Math.abs(lumArr[rowOff + x + 1] - cur);
      const gy = Math.abs(lumArr[nextRowOff + x] - cur);
      const isStrong = gx > 12 || gy > 12;
      edgeTotal += 1;
      if (isStrong) edgeStrong += 1;
      if (inCy && x >= cx0 && x < cx1) {
        centerEdgeTotal += 1;
        if (isStrong) centerEdgeStrong += 1;
      } else {
        outerEdgeTotal += 1;
        if (isStrong) outerEdgeStrong += 1;
      }
    }
  }

  const tileCols = 8;
  const tileRows = 6;
  const tw = Math.max(1, Math.floor(width / tileCols));
  const th = Math.max(1, Math.floor(height / tileRows));
  let activeTiles = 0;
  let outerActiveTiles = 0;
  for (let ty = 0; ty < tileRows; ty += 1) {
    const y0 = ty * th;
    const y1 = Math.min(height, y0 + th);
    for (let tx = 0; tx < tileCols; tx += 1) {
      const x0 = tx * tw;
      const x1 = Math.min(width, x0 + tw);
      let tCount = 0;
      let tSum = 0;
      let tSumSq = 0;
      let tBright = 0;
      for (let py = y0; py < y1; py += 1) {
        const rOff = py * width;
        for (let px = x0; px < x1; px += 1) {
          const l = lumArr[rOff + px];
          tCount += 1;
          tSum += l;
          tSumSq += l * l;
          if (l > 42) tBright += 1;
        }
      }
      const tMean = tSum / Math.max(1, tCount);
      const tStd = Math.sqrt(Math.max(0, tSumSq / Math.max(1, tCount) - tMean * tMean));
      if (tStd > 5.0 || (tBright / Math.max(1, tCount)) > 0.03) {
        activeTiles += 1;
        if (tx < 2 || tx >= 6 || ty < 2 || ty >= 4) {
          outerActiveTiles += 1;
        }
      }
    }
  }

  const bright40Ratio = bright40 / Math.max(1, totalPixels);
  const nonAmberBrightRatio = nonAmberBright / Math.max(1, totalPixels);
  const outerBright40Ratio = outerBright40 / Math.max(1, outerCount);
  const centerAmberRatio = centerAmber / Math.max(1, centerCount);
  const outerAmberRatio = outerAmber / Math.max(1, outerCount);
  const edgeStrongRatio = edgeStrong / Math.max(1, edgeTotal);
  const outerEdgeStrongRatio = outerEdgeStrong / Math.max(1, outerEdgeTotal);
  const centerEdgeStrongRatio = centerEdgeStrong / Math.max(1, centerEdgeTotal);

  const isRendered3dCar =
    stdLum >= 12.0
    && outerStdLum >= 8.0
    && edgeStrongRatio >= 0.05
    && outerEdgeStrongRatio >= 0.03
    && activeTiles >= 12
    && outerActiveTiles >= 8
    && p99Lum >= 70
    && bright40Ratio >= 0.04
    && nonAmberBrightRatio >= 0.03;

  const isLoaderMask =
    !isRendered3dCar
    && outerStdLum < 6.5
    && outerBright40Ratio < 0.03
    && outerEdgeStrongRatio < 0.03
    && outerActiveTiles <= 4
    && (centerAmberRatio >= 0.0015 || (centerEdgeStrongRatio >= 0.005 && centerStdLum >= 4.5 && maxLum >= 60));

  const label = isRendered3dCar
    ? 'rendered-3d-car'
    : (isLoaderMask ? 'loader-mask' : 'blank-stage-floor');

  return {
    label,
    metrics: {
      meanLum: Number(meanLum.toFixed(2)),
      stdLum: Number(stdLum.toFixed(2)),
      p99Lum: Number(p99Lum.toFixed(1)),
      maxLum: Number(maxLum.toFixed(1)),
      bright40Ratio: Number(bright40Ratio.toFixed(4)),
      nonAmberBrightRatio: Number(nonAmberBrightRatio.toFixed(4)),
      outerStdLum: Number(outerStdLum.toFixed(2)),
      outerBright40Ratio: Number(outerBright40Ratio.toFixed(4)),
      edgeStrongRatio: Number(edgeStrongRatio.toFixed(4)),
      outerEdgeStrongRatio: Number(outerEdgeStrongRatio.toFixed(4)),
      centerAmberRatio: Number(centerAmberRatio.toFixed(5)),
      outerAmberRatio: Number(outerAmberRatio.toFixed(5)),
      activeTiles,
      outerActiveTiles,
    },
  };
}

export function classifyViewportFrame(jpegBuffer, options = {}) {
  const dims = readJpegDimensions(jpegBuffer);
  const { viewportCrop, innerCrop } = resolveViewportCrop(dims.width, dims.height, options);
  const decoded = decodeJpegRgb(jpegBuffer, innerCrop);
  const classified = classifyRgbRegion(decoded.data, decoded.cropWidth, decoded.cropHeight);
  return {
    label: classified.label,
    imageSize: { width: dims.width, height: dims.height },
    viewportCrop,
    crop: { x: decoded.cropX, y: decoded.cropY, width: decoded.cropWidth, height: decoded.cropHeight },
    metrics: classified.metrics,
  };
}

function resolveFrameTimestampMs(frame) {
  if (frame && typeof frame.compositorSpawnMs === 'number' && Number.isFinite(frame.compositorSpawnMs)) {
    return frame.compositorSpawnMs;
  }
  if (frame && typeof frame.receivedMs === 'number' && Number.isFinite(frame.receivedMs)) {
    return frame.receivedMs;
  }
  return null;
}

export function shouldBringProbePageToFront(summary, options = {}) {
  if (options.alreadyBroughtToFront) return false;
  if (!summary || typeof summary !== 'object') return false;
  const appPage = typeof summary.href === 'string' && summary.href.length > 0 && !summary.href.startsWith('about:');
  if (!appPage || summary.readyState === 'loading') return false;
  const markNames = new Set(
    Array.isArray(summary.marks)
      ? summary.marks
        .map((m) => (m && typeof m === 'object' ? (m.n ?? m.name ?? null) : null))
        .filter((name) => typeof name === 'string')
      : [],
  );
  return markNames.has('fs01-first-frame-fence')
    || markNames.has('fs01-app-ready')
    || markNames.has('fs01-boot-failed');
}

export function createScreencastFrameCollector({
  maxFrames = MAX_FRAMES,
  writeFrameAsync,
  ackFrame,
  onError = () => {},
  nowMs = () => performance.now(),
  spawnEpochMs = Date.now(),
} = {}) {
  const frames = [];
  const pendingWrites = [];
  const screencast = { active: false, starting: false, received: 0, dropped: 0, errors: [], starts: [] };

  const onFrame = (params) => {
    const receivedMs = nowMs();
    if (params && params.sessionId != null && typeof ackFrame === 'function') {
      Promise.resolve(ackFrame(params.sessionId)).catch((error) => {
        const message = String(error && error.message || error);
        screencast.errors.push({ ms: Math.round(receivedMs), reason: 'ack', message });
        onError('ack screencast 帧失败: ' + message);
      });
    }
    screencast.received += 1;
    const index = screencast.received - 1;
    if (frames.length < maxFrames && params && params.data) {
      const filename = String(index).padStart(4, '0') + '-' + String(Math.round(receivedMs)).padStart(6, '0') + 'ms.jpg';
      const md = params.metadata || null;
      const metadataTimestamp = md && typeof md.timestamp === 'number' && Number.isFinite(md.timestamp) ? md.timestamp : null;
      const metadataDeviceWidth = md && typeof md.deviceWidth === 'number' && Number.isFinite(md.deviceWidth) ? md.deviceWidth : null;
      const metadataDeviceHeight = md && typeof md.deviceHeight === 'number' && Number.isFinite(md.deviceHeight) ? md.deviceHeight : null;
      const compositorSpawnMs = metadataTimestamp != null ? Math.round(metadataTimestamp * 1000 - spawnEpochMs) : null;
      const frameEntry = {
        index,
        file: 'frames/' + filename,
        receivedMs: Math.round(receivedMs),
        metadataTimestamp,
        metadataDeviceWidth,
        metadataDeviceHeight,
        compositorSpawnMs,
      };
      frames.push(frameEntry);
      const payload = Buffer.from(params.data, 'base64');
      if (typeof writeFrameAsync === 'function') {
        const writePromise = Promise.resolve()
          .then(() => writeFrameAsync(filename, payload))
          .catch((error) => {
            const message = errText(error);
            frameEntry.writeError = message;
            onError('写 screencast 帧失败 (' + filename + '): ' + message);
          });
        pendingWrites.push(writePromise);
      }
    } else {
      screencast.dropped += 1;
    }
  };

  const flush = async () => {
    if (pendingWrites.length > 0) {
      await Promise.allSettled(pendingWrites);
    }
  };

  return { frames, screencast, pendingWrites, onFrame, flush };
}

export function evaluateFrameTimeline(frames, marksSpawn = {}, options = {}) {
  const slackMs = Number.isFinite(options.screencastCommitSlackMs)
    ? options.screencastCommitSlackMs
    : SCREENCAST_COMMIT_SLACK_MS;
  const unveilBoundaryMaxGapLimitMs = Number.isFinite(options.unveilBoundaryMaxGapMs) && options.unveilBoundaryMaxGapMs >= 0
    ? options.unveilBoundaryMaxGapMs
    : UNVEIL_BOUNDARY_MAX_GAP_MS;
  const rawDropped = options.dropped === undefined ? 0 : options.dropped;
  const dropped = Number.isInteger(rawDropped) && rawDropped >= 0 ? rawDropped : -1;
  const zeroDroppedFrames = dropped === 0;
  const counts = { 'loader-mask': 0, 'blank-stage-floor': 0, 'rendered-3d-car': 0 };
  for (const frame of frames) {
    if (frame.classification && Object.prototype.hasOwnProperty.call(counts, frame.classification)) {
      counts[frame.classification] += 1;
    }
  }

  const shellReadySpawnMs = Number.isFinite(marksSpawn?.shellReady?.spawnMs) ? marksSpawn.shellReady.spawnMs : null;
  const postShellFrames = frames.filter((frame) => {
    const t = resolveFrameTimestampMs(frame);
    return shellReadySpawnMs === null || (t !== null && t >= shellReadySpawnMs - 20);
  });

  const firstNonLoaderIdx = postShellFrames.findIndex((frame) => frame.classification !== 'loader-mask');
  const postUnveilFrames = firstNonLoaderIdx >= 0 ? postShellFrames.slice(firstNonLoaderIdx) : [];
  const blank3dFrames = postUnveilFrames.filter((frame) => frame.classification === 'blank-stage-floor');
  const firstLoaderFrame = postShellFrames.find((frame) => frame.classification === 'loader-mask') || null;
  let lastLoaderFrame = null;
  let lastLoaderPostShellIdx = -1;
  for (let i = postShellFrames.length - 1; i >= 0; i -= 1) {
    if (postShellFrames[i].classification === 'loader-mask') {
      lastLoaderFrame = postShellFrames[i];
      lastLoaderPostShellIdx = i;
      break;
    }
  }
  const first3dFrame = postShellFrames.find((frame) => frame.classification === 'rendered-3d-car') || null;
  const firstBlank3dFrame = blank3dFrames[0] || null;

  let maxGapMs = null;
  let maxReceivedGapMs = null;
  for (let i = 1; i < frames.length; i += 1) {
    const curT = resolveFrameTimestampMs(frames[i]);
    const prevT = resolveFrameTimestampMs(frames[i - 1]);
    if (curT !== null && prevT !== null) {
      const gap = Math.max(0, curT - prevT);
      if (maxGapMs === null || gap > maxGapMs) maxGapMs = gap;
    }
    if (Number.isFinite(frames[i].receivedMs) && Number.isFinite(frames[i - 1].receivedMs)) {
      const recvGap = Math.max(0, frames[i].receivedMs - frames[i - 1].receivedMs);
      if (maxReceivedGapMs === null || recvGap > maxReceivedGapMs) maxReceivedGapMs = recvGap;
    }
  }

  let zeroNewFrameWindowMs = 0;
  let receivedZeroNewFrameWindowMs = 0;
  const first3dPostShellIdx = first3dFrame ? postShellFrames.indexOf(first3dFrame) : -1;
  const pre3dEndIdx = first3dPostShellIdx >= 0 ? first3dPostShellIdx : postShellFrames.length - 1;
  for (let i = 1; i <= pre3dEndIdx; i += 1) {
    const curT = resolveFrameTimestampMs(postShellFrames[i]);
    const prevT = resolveFrameTimestampMs(postShellFrames[i - 1]);
    if (curT !== null && prevT !== null) {
      const gap = Math.max(0, curT - prevT);
      if (gap > zeroNewFrameWindowMs) zeroNewFrameWindowMs = gap;
    }
    if (Number.isFinite(postShellFrames[i].receivedMs) && Number.isFinite(postShellFrames[i - 1].receivedMs)) {
      const recvGap = Math.max(0, postShellFrames[i].receivedMs - postShellFrames[i - 1].receivedMs);
      if (recvGap > receivedZeroNewFrameWindowMs) receivedZeroNewFrameWindowMs = recvGap;
    }
  }

  const firstFrameFenceSpawnMs = Number.isFinite(marksSpawn?.firstFrameFence?.spawnMs)
    ? marksSpawn.firstFrameFence.spawnMs
    : null;
  const unveilBoundaryIndices = new Set();
  if (lastLoaderPostShellIdx >= 0 && first3dPostShellIdx > lastLoaderPostShellIdx) {
    for (let i = lastLoaderPostShellIdx + 1; i <= first3dPostShellIdx; i += 1) {
      unveilBoundaryIndices.add(i);
    }
  }
  if (first3dPostShellIdx >= 1) {
    unveilBoundaryIndices.add(first3dPostShellIdx);
  }
  if (firstFrameFenceSpawnMs !== null) {
    for (let i = 1; i < postShellFrames.length; i += 1) {
      const prevT = resolveFrameTimestampMs(postShellFrames[i - 1]);
      const curT = resolveFrameTimestampMs(postShellFrames[i]);
      if (prevT === null || curT === null) continue;
      if (prevT <= firstFrameFenceSpawnMs && curT >= firstFrameFenceSpawnMs) {
        unveilBoundaryIndices.add(i);
      } else if (first3dPostShellIdx >= 0 && i <= first3dPostShellIdx && prevT >= firstFrameFenceSpawnMs) {
        unveilBoundaryIndices.add(i);
      }
    }
  }

  let unveilBoundaryMaxGapMs = null;
  for (const idx of unveilBoundaryIndices) {
    const prevT = resolveFrameTimestampMs(postShellFrames[idx - 1]);
    const curT = resolveFrameTimestampMs(postShellFrames[idx]);
    if (prevT === null || curT === null) continue;
    const gap = Math.max(0, curT - prevT);
    if (unveilBoundaryMaxGapMs === null || gap > unveilBoundaryMaxGapMs) {
      unveilBoundaryMaxGapMs = gap;
    }
  }
  const unveilBoundaryGapOk = Boolean(
    first3dFrame
    && (unveilBoundaryMaxGapMs === null || unveilBoundaryMaxGapMs <= unveilBoundaryMaxGapLimitMs),
  );

  const first3dCompositorSpawnMs = first3dFrame ? resolveFrameTimestampMs(first3dFrame) : null;
  const first3dReceivedMs = first3dFrame ? first3dFrame.receivedMs : null;
  const appReadySpawnMs = Number.isFinite(marksSpawn?.appReady?.spawnMs) ? marksSpawn.appReady.spawnMs : null;
  const appReadyPageMs = Number.isFinite(marksSpawn?.appReady?.pageMs) ? marksSpawn.appReady.pageMs : null;
  const firstFrameFencePageMs = Number.isFinite(marksSpawn?.firstFrameFence?.pageMs) ? marksSpawn.firstFrameFence.pageMs : null;

  const appReadyAfterFirstFrameFence = Boolean(
    firstFrameFencePageMs !== null
    && appReadyPageMs !== null
    && appReadyPageMs >= firstFrameFencePageMs
    && (firstFrameFenceSpawnMs === null || appReadySpawnMs === null || appReadySpawnMs >= firstFrameFenceSpawnMs),
  );
  const appReadyToFirst3dCompositorMs = (appReadySpawnMs !== null && first3dCompositorSpawnMs !== null)
    ? first3dCompositorSpawnMs - appReadySpawnMs
    : null;
  const appReadyToFirst3dRecvMs = (appReadySpawnMs !== null && first3dReceivedMs !== null)
    ? first3dReceivedMs - appReadySpawnMs
    : null;
  const appReadyNotBeforeFirst3d = Boolean(
    first3dFrame
    && appReadySpawnMs !== null
    && appReadyAfterFirstFrameFence
    && appReadyToFirst3dCompositorMs !== null
    && appReadyToFirst3dCompositorMs <= slackMs,
  );

  return {
    count: frames.length,
    postShellFrameCount: postShellFrames.length,
    postUnveilFrameCount: postUnveilFrames.length,
    classificationCounts: counts,
    dropped,
    zeroDroppedFrames,
    maxGapMs,
    maxReceivedGapMs,
    zeroNewFrameWindowMs,
    receivedZeroNewFrameWindowMs,
    unveilBoundaryMaxGapMs,
    unveilBoundaryMaxGapLimitMs,
    unveilBoundaryGapOk,
    firstFrameMs: frames.length ? resolveFrameTimestampMs(frames[0]) : null,
    lastFrameMs: frames.length ? resolveFrameTimestampMs(frames[frames.length - 1]) : null,
    firstLoaderFrameMs: firstLoaderFrame ? resolveFrameTimestampMs(firstLoaderFrame) : null,
    lastLoaderFrameMs: lastLoaderFrame ? resolveFrameTimestampMs(lastLoaderFrame) : null,
    firstBlank3dFrameMs: firstBlank3dFrame ? resolveFrameTimestampMs(firstBlank3dFrame) : null,
    blank3dFrameCount: blank3dFrames.length,
    first3dFrameIndex: first3dFrame ? first3dFrame.index : null,
    first3dFrameFile: first3dFrame ? first3dFrame.file : null,
    first3dFrameMs: first3dCompositorSpawnMs,
    first3dCompositorSpawnMs,
    first3dReceivedMs,
    appReadyToFirst3dCompositorMs,
    appReadyToFirst3dRecvMs,
    screencastCommitSlackMs: slackMs,
    appReadyAfterFirstFrameFence,
    appReadyNotBeforeFirst3d,
  };
}

export function buildHostWindowRevealPayload(hostMilestoneRecord, win32WindowVisibleMs = null) {
  const rec = hostMilestoneRecord && typeof hostMilestoneRecord === 'object' ? hostMilestoneRecord : null;
  const payload = {};
  const copyFinite = (srcKey, dstKey = srcKey) => {
    if (rec && typeof rec[srcKey] === 'number' && Number.isFinite(rec[srcKey])) {
      payload[dstKey] = Number(rec[srcKey].toFixed(2));
    }
  };
  copyFinite('spawnToWindowRevealedMs');
  copyFinite('spawnToFirstFrameFenceMs');
  copyFinite('spawnToShellReadyMs');
  copyFinite('spawnToGpuContextReadyMs');
  copyFinite('spawnToAppReadyMs');
  if (rec && typeof rec.deferredNoHwGpu === 'boolean') {
    payload.deferredNoHwGpu = rec.deferredNoHwGpu;
  }
  if (typeof win32WindowVisibleMs === 'number' && Number.isFinite(win32WindowVisibleMs)) {
    payload.win32WindowVisibleMs = Number(win32WindowVisibleMs.toFixed(2));
  }
  return Object.keys(payload).length > 0 ? payload : null;
}

export function validateHostWindowRevealTiming(revealTiming, marksSpawn = {}, framesSummary = null, options = {}) {
  const requireRevealTimestamp = Boolean(options.requireRevealTimestamp);
  const clockSkewToleranceMs = Number.isFinite(options.clockSkewToleranceMs) && options.clockSkewToleranceMs >= 0
    ? options.clockSkewToleranceMs
    : HOST_REVEAL_CLOCK_SKEW_MS;
  const maxPostRevealToFirst3dMs = Number.isFinite(options.maxPostRevealToFirst3dMs) && options.maxPostRevealToFirst3dMs >= 0
    ? options.maxPostRevealToFirst3dMs
    : (Number.isFinite(options.screencastCommitSlackMs) ? options.screencastCommitSlackMs : SCREENCAST_COMMIT_SLACK_MS);
  const deferredNoHwGpu = Boolean(options.deferredNoHwGpu ?? revealTiming?.deferredNoHwGpu);
  const errors = [];

  if (revealTiming != null && typeof revealTiming !== 'object') {
    errors.push('host window reveal payload must be an object or null');
    return {
      ok: false,
      status: 'failed',
      revealMs: null,
      sourceField: null,
      hostToSpawnOffsetMs: 0,
      fenceToRevealMs: null,
      postRevealToFirst3dMs: null,
      errors,
    };
  }

  const presentFields = [];
  if (revealTiming && typeof revealTiming === 'object') {
    for (const field of HOST_REVEAL_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(revealTiming, field) && revealTiming[field] !== undefined) {
        presentFields.push({ field, value: revealTiming[field] });
      }
    }
  }

  const nonNullFields = presentFields.filter((entry) => entry.value !== null);
  if (nonNullFields.length === 0) {
    if (requireRevealTimestamp) {
      errors.push('missing required host window reveal timestamp (spawnToWindowRevealedMs / windowRevealedMs / win32WindowVisibleMs)');
    }
    return {
      ok: errors.length === 0,
      status: errors.length === 0 ? 'unreported' : 'missing',
      revealMs: null,
      sourceField: null,
      hostToSpawnOffsetMs: 0,
      fenceToRevealMs: null,
      postRevealToFirst3dMs: null,
      errors,
    };
  }

  let primaryRevealMs = null;
  let primarySourceField = null;
  let primaryRevealIsHostClock = false;
  let primaryRevealSpawnMs = null;
  const hostFenceMs = Number.isFinite(revealTiming?.spawnToFirstFrameFenceMs)
    ? revealTiming.spawnToFirstFrameFenceMs
    : (Number.isFinite(revealTiming?.spawn_to_first_frame_fence_ms) ? revealTiming.spawn_to_first_frame_fence_ms : null);
  const hostShellMs = Number.isFinite(revealTiming?.spawnToShellReadyMs)
    ? revealTiming.spawnToShellReadyMs
    : (Number.isFinite(revealTiming?.spawn_to_shell_ready_ms) ? revealTiming.spawn_to_shell_ready_ms : null);
  const markFenceSpawnMs = Number.isFinite(marksSpawn?.firstFrameFence?.spawnMs) ? marksSpawn.firstFrameFence.spawnMs : null;
  const markShellSpawnMs = Number.isFinite(marksSpawn?.shellReady?.spawnMs) ? marksSpawn.shellReady.spawnMs : null;
  const first3dMs = Number.isFinite(framesSummary?.first3dCompositorSpawnMs)
    ? framesSummary.first3dCompositorSpawnMs
    : (Number.isFinite(framesSummary?.first3dFrameMs) ? framesSummary.first3dFrameMs : null);
  let hostToSpawnOffsetMs = 0;
  if (markFenceSpawnMs !== null && hostFenceMs !== null) {
    hostToSpawnOffsetMs = Math.max(0, markFenceSpawnMs - hostFenceMs);
  } else if (markShellSpawnMs !== null && hostShellMs !== null) {
    hostToSpawnOffsetMs = Math.max(0, markShellSpawnMs - hostShellMs);
  }

  for (const { field, value } of nonNullFields) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      errors.push('invalid host window reveal timestamp ' + field + '=' + String(value));
      continue;
    }
    const isHostClock = HOST_CLOCK_REVEAL_FIELDS.has(field);
    const spawnClockMs = isHostClock ? value + hostToSpawnOffsetMs : value;
    if (primaryRevealMs === null) {
      primaryRevealMs = Number(value.toFixed(2));
      primarySourceField = field;
      primaryRevealIsHostClock = isHostClock;
      primaryRevealSpawnMs = Number(spawnClockMs.toFixed(2));
    }
    if (hostShellMs !== null) {
      if (isHostClock) {
        if (value < hostShellMs) {
          errors.push('host window reveal ' + field + ' (' + value + 'ms) preceded host shellReady (' + hostShellMs + 'ms)');
        }
      } else if (value + clockSkewToleranceMs < hostShellMs + hostToSpawnOffsetMs) {
        errors.push('host window reveal ' + field + ' (' + value + 'ms) preceded host shellReady (' + Number((hostShellMs + hostToSpawnOffsetMs).toFixed(2)) + 'ms)');
      }
    }
    if (markShellSpawnMs !== null && spawnClockMs + clockSkewToleranceMs < markShellSpawnMs) {
      errors.push('host window reveal ' + field + ' (' + value + 'ms) preceded shellReady (' + markShellSpawnMs + 'ms)');
    }
    if (!deferredNoHwGpu) {
      if (hostFenceMs !== null) {
        if (isHostClock) {
          if (value < hostFenceMs) {
            errors.push('host window reveal ' + field + ' (' + value + 'ms) preceded host firstFrameFence (' + hostFenceMs + 'ms)');
          }
        } else if (value + clockSkewToleranceMs < hostFenceMs + hostToSpawnOffsetMs) {
          errors.push('host window reveal ' + field + ' (' + value + 'ms) preceded host firstFrameFence (' + Number((hostFenceMs + hostToSpawnOffsetMs).toFixed(2)) + 'ms)');
        }
      }
      if (markFenceSpawnMs !== null && spawnClockMs + clockSkewToleranceMs < markFenceSpawnMs) {
        errors.push('host window reveal ' + field + ' (' + value + 'ms) preceded firstFrameFence (' + markFenceSpawnMs + 'ms)');
      }
      if (first3dMs !== null && first3dMs - spawnClockMs > maxPostRevealToFirst3dMs) {
        errors.push(
          'post-reveal lag to first3d exceeded limit: '
          + field + '=' + value + 'ms, first3d=' + first3dMs
          + 'ms (delta=' + Number((first3dMs - spawnClockMs).toFixed(2)) + 'ms > ' + maxPostRevealToFirst3dMs + 'ms)',
        );
      }
    }
  }

  let fenceToRevealMs = null;
  if (primaryRevealMs !== null) {
    if (primaryRevealIsHostClock && hostFenceMs !== null) {
      fenceToRevealMs = Number((primaryRevealMs - hostFenceMs).toFixed(2));
    } else if (primaryRevealSpawnMs !== null && markFenceSpawnMs !== null) {
      fenceToRevealMs = Number((primaryRevealSpawnMs - markFenceSpawnMs).toFixed(2));
    } else if (primaryRevealSpawnMs !== null && hostFenceMs !== null) {
      fenceToRevealMs = Number((primaryRevealSpawnMs - (hostFenceMs + hostToSpawnOffsetMs)).toFixed(2));
    }
  }
  const postRevealToFirst3dMs = primaryRevealSpawnMs !== null && first3dMs !== null
    ? Number((first3dMs - primaryRevealSpawnMs).toFixed(2))
    : null;

  return {
    ok: errors.length === 0,
    status: errors.length === 0 ? 'verified' : 'failed',
    revealMs: primaryRevealMs,
    sourceField: primarySourceField,
    hostToSpawnOffsetMs: Number(hostToSpawnOffsetMs.toFixed(2)),
    fenceToRevealMs,
    postRevealToFirst3dMs,
    errors,
  };
}

export function evaluateProbeRun(run, options = {}) {
  const failures = [];
  if (!run || typeof run !== 'object') {
    return {
      ok: false,
      outcome: 'failed',
      failures: ['probe run payload missing'],
      revealCheck: validateHostWindowRevealTiming(null, {}, null, options),
    };
  }
  const existingErrors = Array.isArray(run.errors)
    ? run.errors.filter((item) => typeof item === 'string' && item.trim().length > 0)
    : [];
  for (const err of existingErrors) {
    failures.push(err);
  }
  const screencastErrors = Array.isArray(run.screencast?.errors) ? run.screencast.errors : [];
  if (screencastErrors.length > 0) {
    failures.push('screencast 记录到错误: count=' + screencastErrors.length);
  }
  const persistedMode = run.presentationSummary ? run.presentationSummary.persistedWorkspaceMode : null;
  const liveMode = run.presentationSummary ? run.presentationSummary.workspaceMode : null;
  if (persistedMode !== null && persistedMode !== 'rig') {
    failures.push('持久化工作区模式非 rig: ' + String(persistedMode));
  }
  if (liveMode !== null && liveMode !== 'rig') {
    failures.push('最终工作区模式非 rig: ' + String(liveMode));
  }
  if (run.marksSpawn && run.marksSpawn.bootFailed) {
    failures.push('记录到 fs01-boot-failed 标记 (spawn~' + run.marksSpawn.bootFailed.spawnMs + 'ms)');
  }
  const fs = run.framesSummary || null;
  if (!fs) {
    failures.push('缺少帧时间线汇总 framesSummary');
  } else {
    if (fs.first3dFrameIndex === null) {
      failures.push('未观测到首张 rendered-3d-car 帧 (totalFrames=' + fs.count + ')');
    }
    if (fs.blank3dFrameCount !== 0) {
      failures.push('撤罩后检测到空白 3D 帧: blank3dFrameCount=' + fs.blank3dFrameCount + ', firstBlank3dFrameMs=' + String(fs.firstBlank3dFrameMs));
    }
    if (fs.zeroDroppedFrames !== true || fs.dropped !== 0) {
      failures.push('screencast 存在丢帧: dropped=' + String(fs.dropped));
    }
    if (fs.unveilBoundaryGapOk !== true) {
      failures.push(
        '撤罩边界帧间隔过大或缺少首帧: unveilBoundaryMaxGapMs='
        + String(fs.unveilBoundaryMaxGapMs)
        + ' (limit<=' + String(fs.unveilBoundaryMaxGapLimitMs) + 'ms)',
      );
    }
    if (fs.appReadyNotBeforeFirst3d !== true) {
      failures.push(
        'appReady 早于首张 rendered-3d-car 帧或缺少首帧栅栏: appReadySpawnMs='
        + String(run.marksSpawn?.appReady?.spawnMs ?? null)
        + ', firstFrameFenceSpawnMs=' + String(run.marksSpawn?.firstFrameFence?.spawnMs ?? null)
        + ', first3dCompositorSpawnMs=' + String(fs.first3dCompositorSpawnMs)
        + ', deltaMs=' + String(fs.appReadyToFirst3dCompositorMs)
        + ' (limit<=' + fs.screencastCommitSlackMs + 'ms)',
      );
    }
  }
  const revealCheck = validateHostWindowRevealTiming(
    run.hostWindowReveal ?? run.hostMilestones ?? null,
    run.marksSpawn || {},
    fs,
    options,
  );
  if (!revealCheck.ok) {
    for (const err of revealCheck.errors) {
      failures.push(err);
    }
  }
  if (run.outcome === 'failed' && failures.length === 0) {
    failures.push('探针运行已标记为 failed');
  }
  const dedupedFailures = [...new Set(failures)];
  const ok = dedupedFailures.length === 0;
  return {
    ok,
    outcome: ok ? 'captured' : 'failed',
    failures: dedupedFailures,
    revealCheck,
  };
}

const SUMMARY_EXPR = `(() => {
  const a = window.__ffpAgent;
  const fb = document.querySelector('.rig-stage-fallback');
  const rig = document.querySelector('#rigStagePane canvas');
  const vp = document.querySelector('#viewport');
  const vpRectRaw = vp ? vp.getBoundingClientRect() : null;
  const viewportRect = vpRectRaw ? {
    x: Math.round(vpRectRaw.left * 100) / 100,
    y: Math.round(vpRectRaw.top * 100) / 100,
    width: Math.round(vpRectRaw.width * 100) / 100,
    height: Math.round(vpRectRaw.height * 100) / 100
  } : null;
  const tracked = new Set(['fs01-shell-ready', 'fs01-gpu-context-ready', 'fs01-first-frame-fence', 'fs01-app-ready', 'fs01-boot-failed']);
  const marks = performance.getEntriesByType('mark').map((e) => ({ n: e.name, t: e.startTime })).filter((m) => tracked.has(m.n));
  const markNames = new Set(marks.map((m) => m.n));
  const shellEl = document.querySelector('#workstationShell');
  let workspaceMode = shellEl ? shellEl.getAttribute('data-workspace') : null;
  try {
    const ws = window.__FS01_WORKSTATION__;
    if (!workspaceMode && ws && ws.store && typeof ws.store.workspaceMode === 'function') workspaceMode = ws.store.workspaceMode();
  } catch {}
  let persistedWorkspaceMode = 'rig';
  try {
    const raw = localStorage.getItem('fs01.v011.ui-layout');
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      persistedWorkspaceMode = parsed && typeof parsed === 'object'
        ? (parsed.layout && typeof parsed.layout.workspaceMode === 'string'
          ? parsed.layout.workspaceMode
          : (typeof parsed.workspaceMode === 'string' ? parsed.workspaceMode : 'rig'))
        : 'rig';
    }
  } catch { persistedWorkspaceMode = null; }
  let presentationState = null;
  try {
    const ws = window.__FS01_WORKSTATION__;
    if (ws && ws.store && ws.store.viewport && typeof ws.store.viewport.presentationState === 'function') {
      presentationState = ws.store.viewport.presentationState();
    }
  } catch {}
  if (!presentationState) {
    const bootErrEl = document.querySelector('.rig-boot-error');
    const fbErr = !!(fb && fb.classList && fb.classList.contains('is-error'));
    if (markNames.has('fs01-boot-failed') || bootErrEl || fbErr) presentationState = 'failed';
    else if (workspaceMode && workspaceMode !== 'rig') presentationState = 'dormant';
    else {
      const rigPane = document.querySelector('#rigStagePane');
      if (!rigPane) presentationState = 'booting';
      else {
        const underlay = document.querySelector('#rigStageUnderlay');
        const inert = !!(underlay && (underlay.hasAttribute('inert') || underlay.inert === true));
        const suspended = rigPane.getAttribute('data-suspended') === 'true';
        if (!fb && (!inert || (suspended && (markNames.has('fs01-first-frame-fence') || markNames.has('fs01-app-ready'))))) presentationState = 'presenting';
        else if (fb || inert || (rig && rig.width > 0) || markNames.has('fs01-first-frame-fence')) presentationState = 'preparing';
        else presentationState = 'booting';
      }
    }
  }
  const bootErrEl = document.querySelector('.rig-boot-error-text') || document.querySelector('.rig-boot-error');
  return {
    at: performance.now(),
    epoch: performance.timeOrigin,
    href: location.href,
    readyState: document.readyState,
    visibility: document.visibilityState,
    dpr: window.devicePixelRatio || 1,
    windowSize: { width: window.innerWidth, height: window.innerHeight },
    viewportRect,
    workspaceMode,
    persistedWorkspaceMode,
    presentationState,
    bootErrorText: bootErrEl ? (bootErrEl.textContent || '').trim() : null,
    agent: !!a,
    agentInjectedAt: a ? a.injectedAt : null,
    fallback: !!fb,
    fallbackSub: fb ? ((fb.querySelector('.rig-stage-fallback-sub') || {}).textContent || '').trim() : null,
    rigCanvas: rig ? { w: rig.width, h: rig.height, cw: rig.clientWidth, ch: rig.clientHeight } : null,
    canvases: Array.from(document.querySelectorAll('canvas')).map((c) => ({ id: c.id || null, cls: c.className || null, w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight })),
    marks,
    agentEvents: a ? a.events.slice(-6) : null,
    agentTimerGaps: a ? a.timerGaps.slice(-3) : null,
    agentRafGaps: a ? a.raf.gaps.slice(-3) : null,
    agentLongTasks: a ? a.longTasks.slice(-3) : null,
    agentErrors: a ? a.errors.slice(-2) : null
  };
})()`;

const FINAL_EXPR = `(() => {
  const a = window.__ffpAgent;
  const marks = performance.getEntriesByType('mark').map((e) => ({ name: e.name, startTime: e.startTime, entryType: e.entryType }));
  const markNames = new Set(marks.map((m) => m.name));
  const resources = performance.getEntriesByType('resource').map((e) => ({ name: e.name, initiatorType: e.initiatorType, startTime: e.startTime, duration: e.duration, responseEnd: e.responseEnd, transferSize: e.transferSize || 0, encodedBodySize: e.encodedBodySize || 0, decodedBodySize: e.decodedBodySize || 0 }));
  const nav = performance.getEntriesByType('navigation')[0];
  const paints = performance.getEntriesByType('paint').map((e) => ({ name: e.name, startTime: e.startTime }));
  const fb = document.querySelector('.rig-stage-fallback');
  const rig = document.querySelector('#rigStagePane canvas');
  const vp = document.querySelector('#viewport');
  const vpRectRaw = vp ? vp.getBoundingClientRect() : null;
  const viewportRect = vpRectRaw ? {
    x: Math.round(vpRectRaw.left * 100) / 100,
    y: Math.round(vpRectRaw.top * 100) / 100,
    width: Math.round(vpRectRaw.width * 100) / 100,
    height: Math.round(vpRectRaw.height * 100) / 100
  } : null;
  const storage = {};
  for (const key of ['fs01.v011.display-preferences', 'fs01.v011.ui-layout']) {
    try { storage[key] = localStorage.getItem(key) === null ? null : JSON.parse(localStorage.getItem(key)); } catch (e) { storage[key] = 'parse-error: ' + String(e); }
  }
  const layoutEntry = storage['fs01.v011.ui-layout'];
  const persistedWorkspaceMode = layoutEntry === null
    ? 'rig'
    : (layoutEntry && typeof layoutEntry === 'object'
      ? (layoutEntry.layout && typeof layoutEntry.layout.workspaceMode === 'string'
        ? layoutEntry.layout.workspaceMode
        : (typeof layoutEntry.workspaceMode === 'string' ? layoutEntry.workspaceMode : 'rig'))
      : null);
  const shellEl = document.querySelector('#workstationShell');
  let workspaceMode = shellEl ? shellEl.getAttribute('data-workspace') : null;
  try {
    const ws = window.__FS01_WORKSTATION__;
    if (!workspaceMode && ws && ws.store && typeof ws.store.workspaceMode === 'function') workspaceMode = ws.store.workspaceMode();
  } catch {}
  let presentationState = null;
  try {
    const ws = window.__FS01_WORKSTATION__;
    if (ws && ws.store && ws.store.viewport && typeof ws.store.viewport.presentationState === 'function') {
      presentationState = ws.store.viewport.presentationState();
    }
  } catch {}
  if (!presentationState) {
    const bootErrEl = document.querySelector('.rig-boot-error');
    const fbErr = !!(fb && fb.classList && fb.classList.contains('is-error'));
    if (markNames.has('fs01-boot-failed') || bootErrEl || fbErr) presentationState = 'failed';
    else if (workspaceMode && workspaceMode !== 'rig') presentationState = 'dormant';
    else {
      const rigPane = document.querySelector('#rigStagePane');
      if (!rigPane) presentationState = 'booting';
      else {
        const underlay = document.querySelector('#rigStageUnderlay');
        const inert = !!(underlay && (underlay.hasAttribute('inert') || underlay.inert === true));
        const suspended = rigPane.getAttribute('data-suspended') === 'true';
        if (!fb && (!inert || (suspended && (markNames.has('fs01-first-frame-fence') || markNames.has('fs01-app-ready'))))) presentationState = 'presenting';
        else if (fb || inert || (rig && rig.width > 0) || markNames.has('fs01-first-frame-fence')) presentationState = 'preparing';
        else presentationState = 'booting';
      }
    }
  }
  const bootErrEl = document.querySelector('.rig-boot-error-text') || document.querySelector('.rig-boot-error');
  return {
    href: location.href,
    title: document.title,
    readyState: document.readyState,
    visibilityState: document.visibilityState,
    epoch: performance.timeOrigin,
    now: performance.now(),
    marks,
    paints,
    navigation: nav ? { type: nav.type, startTime: nav.startTime, fetchStart: nav.fetchStart, requestStart: nav.requestStart, responseStart: nav.responseStart, responseEnd: nav.responseEnd, domInteractive: nav.domInteractive, domContentLoadedEventStart: nav.domContentLoadedEventStart, domContentLoadedEventEnd: nav.domContentLoadedEventEnd, loadEventStart: nav.loadEventStart, loadEventEnd: nav.loadEventEnd, duration: nav.duration } : null,
    resources,
    fallback: !!fb,
    fallbackSub: fb ? ((fb.querySelector('.rig-stage-fallback-sub') || {}).textContent || '').trim() : null,
    viewportRect,
    windowSize: { width: window.innerWidth, height: window.innerHeight },
    workspaceMode,
    persistedWorkspaceMode,
    presentationState,
    bootErrorText: bootErrEl ? (bootErrEl.textContent || '').trim() : null,
    rigCanvas: rig ? { w: rig.width, h: rig.height, cw: rig.clientWidth, ch: rig.clientHeight } : null,
    canvases: Array.from(document.querySelectorAll('canvas')).map((c) => ({ id: c.id || null, cls: c.className || null, w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight })),
    storage,
    localStorageKeys: Object.keys(localStorage),
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    dpr: devicePixelRatio,
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth },
    ua: navigator.userAgent,
    language: navigator.language,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory || null,
    agent: a ? { injectedAt: a.injectedAt, hrefAtInstall: a.hrefAtInstall, readyStateAtInstall: a.readyStateAtInstall, visibilityAtInstall: a.visibilityAtInstall, events: a.events, stateChanges: a.stateChanges, timerGaps: a.timerGaps, raf: a.raf, longTasks: a.longTasks, errors: a.errors, marksFromObserver: a.marksFromObserver, marksByName: a.marksByName || {}, markObserverError: a.markObserverError || null, longTaskObserverError: a.longTaskObserverError || null, backendSubText: a.backendSubText || null, lastViewportRect: a.lastViewportRect || null, lastWindowSize: a.lastWindowSize || null, hostMilestoneRecord: a.hostMilestoneRecord || null } : null
  };
})()`;

const HOST_MILESTONE_READBACK_EXPR = `(async () => {
  const a = window.__ffpAgent;
  const cached = a && a.hostMilestoneRecord && typeof a.hostMilestoneRecord === 'object' ? a.hostMilestoneRecord : null;
  if (cached && typeof cached.spawnToWindowRevealedMs === 'number' && Number.isFinite(cached.spawnToWindowRevealedMs)) {
    return { source: 'agent-hook', record: cached };
  }
  const hasAppReady = performance.getEntriesByName('fs01-app-ready', 'mark').length > 0;
  if (!hasAppReady) {
    return { source: cached ? 'agent-hook-pre-ready' : 'unavailable', record: cached };
  }
  try {
    const internals = window.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      const record = await internals.invoke('fs01_report_milestone', {
        payload: { milestone: 'fs01-app-ready' },
      });
      if (record && typeof record === 'object') {
        if (a) a.hostMilestoneRecord = record;
        return { source: 'post-settle-readback', record };
      }
    }
  } catch (error) {
    return { source: 'error', record: cached, error: String(error && error.message || error) };
  }
  return { source: cached ? 'agent-hook-partial' : 'unavailable', record: cached };
})()`;

const GPU_EXPR = `(async () => {
  const out = {};
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        const info = adapter.info || {};
        out.adapter = { vendor: info.vendor || null, architecture: info.architecture || null, device: info.device || null, description: info.description || null, isFallbackAdapter: adapter.isFallbackAdapter === undefined ? null : !!adapter.isFallbackAdapter, features: Array.from(adapter.features || []).slice(0, 40) };
      } else { out.adapter = null; }
      try { out.preferredCanvasFormat = navigator.gpu.getPreferredCanvasFormat(); } catch (e) { out.preferredCanvasFormatError = String(e); }
    } else { out.hasNavigatorGpu = false; }
  } catch (e) { out.webgpuError = String(e && e.stack || e); }
  try {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const gl = c.getContext('webgl2', { powerPreference: 'high-performance' });
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      out.webgl2 = { vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER), version: gl.getParameter(gl.VERSION), unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null, unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null };
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } else { out.webgl2 = null; }
  } catch (e) { out.webgl2Error = String(e && e.stack || e); }
  return out;
})()`;

const GFX_MODAL_EXPR = `(async () => {
  try {
    const btn = document.querySelector('#btnGfxModal');
    if (!btn) return { error: 'btnGfxModal not found' };
    btn.click();
    await new Promise((r) => setTimeout(r, 450));
    const text = (sel) => { const el = document.querySelector(sel); return el ? (el.textContent || '').trim() : null; };
    const result = { modalVisible: !!document.querySelector('#graphicsSettingsModal'), adapterName: text('.hw-gpu-name'), backendBadge: text('.hw-badge'), fps: text('#hwFps'), frameMs: text('#hwMs') };
    const close = document.querySelector('#btnCloseGfx');
    if (close) close.click();
    return result;
  } catch (e) { return { error: String(e && e.stack || e) }; }
})()`;

function fetchJson(url, timeoutMs = 1500) {
  return (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  })();
}

async function freePort() {
  return await new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      server.close(() => resolvePromise(port));
    });
  });
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(pending.method + ': ' + (message.error.message || JSON.stringify(message.error))));
        else pending.resolve(message.result);
        return;
      }
      if (message.method) {
        const handlers = this.listeners.get(message.method);
        if (!handlers) return;
        for (const handler of handlers) {
          try { handler(message.params || {}); } catch {}
        }
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
    ws.addEventListener('error', () => {
      this.emit('__socket_error', {});
    });
  }
  static connect(url, timeoutMs = 3000) {
    return new Promise((resolvePromise, rejectPromise) => {
      let ws;
      try { ws = new WebSocket(url); } catch (error) { rejectPromise(error); return; }
      const timer = setTimeout(() => { try { ws.close(); } catch {} rejectPromise(new Error('CDP websocket open timed out')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolvePromise(new CdpConnection(ws)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); rejectPromise(new Error('CDP websocket connection failed')); }, { once: true });
    });
  }
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }
  emit(method, params) {
    const handlers = this.listeners.get(method) || [];
    for (const handler of handlers) { try { handler(params); } catch {} }
  }
  send(method, params = {}, timeoutMs = 20000) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (this.closed) { rejectPromise(new Error('CDP connection is closed')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error('CDP command timed out: ' + method));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, method });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(error);
      }
    });
  }
  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

function tasklistImageNames() {
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    const names = [];
    for (const line of out.split(/\r?\n/)) {
      const match = line.match(/^"([^"]+)"/);
      if (match) names.push(match[1]);
    }
    return names;
  } catch { return []; }
}

function detectRunningApp() {
  const names = tasklistImageNames();
  return names.filter((name) => /^fs01-desktop\.exe$/i.test(name) || /^FS-01.*\.exe$/i.test(name));
}

async function waitForAppExit(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null) return;
  await Promise.race([new Promise((resolvePromise) => child.once('exit', resolvePromise)), sleep(timeoutMs)]);
}

async function killApp(child) {
  if (!child) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  await waitForAppExit(child, 5000);
  try { execFileSync('taskkill', ['/IM', 'fs01-first-frame-probe.exe', '/T', '/F'], { stdio: 'ignore' }); } catch {}
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
}

const WIN32_VISIBILITY_WATCHER_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$src = @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class Fs01WinVis {',
  '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
  '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);',
  '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
  '  public static bool HasVisibleTopWindow(uint targetPid) {',
  '    bool found = false;',
  '    EnumWindows((hWnd, lParam) => {',
  '      uint pid = 0;',
  '      GetWindowThreadProcessId(hWnd, out pid);',
  '      if (pid != targetPid) return true;',
  '      if (GetWindow(hWnd, 4) != IntPtr.Zero) return true;',
  '      if (!IsWindowVisible(hWnd)) return true;',
  '      RECT r;',
  '      if (!GetWindowRect(hWnd, out r)) return true;',
  '      if ((r.Right - r.Left) < 200 || (r.Bottom - r.Top) < 150) return true;',
  '      found = true;',
  '      return false;',
  '    }, IntPtr.Zero);',
  '    return found;',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $src -Language CSharp',
  '[Console]::Out.WriteLine("READY")',
  '[Console]::Out.Flush()',
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  $trimmed = $line.Trim()',
  '  if ($trimmed -eq "EXIT") { break }',
  '  $parts = $trimmed.Split(" ")',
  '  if ($parts.Length -lt 2) { continue }',
  '  $targetPid = [uint32]$parts[0]',
  '  $deadlineMs = [int]$parts[1]',
  '  $sw = [System.Diagnostics.Stopwatch]::StartNew()',
  '  $visible = $false',
  '  while ($sw.ElapsedMilliseconds -lt $deadlineMs) {',
  '    if ([Fs01WinVis]::HasVisibleTopWindow($targetPid)) {',
  '      [Console]::Out.WriteLine("VISIBLE " + $targetPid)',
  '      [Console]::Out.Flush()',
  '      $visible = $true',
  '      break',
  '    }',
  '    if ($sw.ElapsedMilliseconds -gt 200) {',
  '      $proc = $null',
  '      try { $proc = [System.Diagnostics.Process]::GetProcessById([int]$targetPid) } catch {}',
  '      if ($null -eq $proc -or $proc.HasExited) { break }',
  '    }',
  '    [System.Threading.Thread]::Sleep(5)',
  '  }',
  '  if (-not $visible) {',
  '    [Console]::Out.WriteLine("DONE " + $targetPid)',
  '    [Console]::Out.Flush()',
  '  }',
  '}',
].join('\n');

async function createWin32VisibilityWatcher() {
  if (process.platform !== 'win32') return null;
  const encoded = Buffer.from(WIN32_VISIBILITY_WATCHER_PS, 'utf16le').toString('base64');
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  let stdoutBuf = '';
  let stderrText = '';
  let activeWatch = null;
  let readyResolve = null;
  let readyReject = null;
  const readyPromise = new Promise((resolvePromise, rejectPromise) => {
    readyResolve = resolvePromise;
    readyReject = rejectPromise;
  });

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    if (line === 'READY') {
      if (readyResolve) {
        const fn = readyResolve;
        readyResolve = null;
        readyReject = null;
        fn(true);
      }
      return;
    }
    if (!activeWatch) return;
    const parts = line.split(/\s+/);
    const kind = parts[0];
    const pidNum = Number(parts[1]);
    if (pidNum !== activeWatch.pid) return;
    const current = activeWatch;
    activeWatch = null;
    if (kind === 'VISIBLE') {
      current.resolve(Number(el(current.t0).toFixed(2)));
    } else {
      current.resolve(null);
    }
  };

  ps.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl = stdoutBuf.indexOf('\n');
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      handleLine(line);
      nl = stdoutBuf.indexOf('\n');
    }
  });
  ps.stderr.on('data', (chunk) => {
    if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
  });
  ps.on('exit', (code) => {
    if (readyReject) {
      const fn = readyReject;
      readyResolve = null;
      readyReject = null;
      fn(new Error('Win32 visibility watcher exited before READY (code=' + String(code) + '): ' + stderrText.trim()));
    }
    if (activeWatch) {
      const current = activeWatch;
      activeWatch = null;
      current.resolve(null);
    }
  });
  ps.on('error', (error) => {
    if (readyReject) {
      const fn = readyReject;
      readyResolve = null;
      readyReject = null;
      fn(error);
    }
    if (activeWatch) {
      const current = activeWatch;
      activeWatch = null;
      current.resolve(null);
    }
  });

  const readyTimer = setTimeout(() => {
    if (readyReject) {
      const fn = readyReject;
      readyResolve = null;
      readyReject = null;
      fn(new Error('Win32 visibility watcher READY timed out: ' + stderrText.trim()));
    }
  }, 10000);
  try {
    await readyPromise;
  } finally {
    clearTimeout(readyTimer);
  }

  return {
    watchPid(pid, t0, timeoutMs = CAPTURE_TIMEOUT_MS + POST_3D_SETTLE_MS + 4000) {
      if (!pid || ps.exitCode !== null || ps.stdin.destroyed) {
        return Promise.resolve(null);
      }
      return new Promise((resolvePromise) => {
        activeWatch = { pid, t0, resolve: resolvePromise };
        try {
          ps.stdin.write(String(pid) + ' ' + String(Math.max(1000, Math.round(timeoutMs))) + '\n');
        } catch {
          activeWatch = null;
          resolvePromise(null);
        }
      });
    },
    async close() {
      try {
        if (ps.exitCode === null && !ps.stdin.destroyed) {
          ps.stdin.write('EXIT\n');
          ps.stdin.end();
        }
      } catch {}
      await waitForAppExit(ps, 1500);
      if (ps.exitCode === null) {
        try { ps.kill('SIGKILL'); } catch {}
      }
    },
  };
}

function buildSummary(run) {
  const lines = [];
  const t0Epoch = run.spawnEpochMs;
  const page = run.finalPage;
  lines.push('run ' + run.runIndex + ' · ' + run.outcome);
  lines.push('  webview: ' + (run.webviewVersion || 'unknown'));
  if (page) {
    lines.push('  page: ' + page.href + ' | readyState=' + page.readyState + ' | visibility=' + page.visibilityState + ' | workspace=' + (page.workspaceMode || 'unknown') + ' (persisted=' + (page.persistedWorkspaceMode || 'unknown') + ') | presentation=' + (page.presentationState || 'unknown') + ' | dpr=' + page.dpr);
    for (const markName of TRACKED_MARK_NAMES) {
      const mark = (page.marks || []).find((m) => m.name === markName);
      if (mark) {
        lines.push('  mark ' + mark.name + ': page=' + Math.round(mark.startTime) + ' ms, spawn~' + Math.round(page.epoch + mark.startTime - t0Epoch) + ' ms');
      }
    }
  }
  if (run.marksSpawn) lines.push('  marks(spawn-relative): ' + JSON.stringify(run.marksSpawn));
  if (run.hostWindowReveal) lines.push('  hostWindowReveal: ' + JSON.stringify(run.hostWindowReveal));
  if (run.hostRevealSummary) lines.push('  hostRevealSummary: ' + JSON.stringify(run.hostRevealSummary));
  if (run.presentationSummary) lines.push('  presentation: ' + JSON.stringify(run.presentationSummary));
  if (run.pollSummary) lines.push('  poll: ' + JSON.stringify(run.pollSummary));
  if (run.agentSummary) lines.push('  agent: ' + JSON.stringify(run.agentSummary));
  if (run.backendSummary) lines.push('  backend: ' + JSON.stringify(run.backendSummary));
  if (run.framesSummary) lines.push('  frames: ' + JSON.stringify(run.framesSummary));
  if (run.errors && run.errors.length) lines.push('  errors: ' + run.errors.slice(0, 8).join(' | '));
  return lines.join('\n');
}

function computeDerived(run) {
  const page = run.finalPage;
  if (!page) return;
  const marks = {};
  for (const mark of page.marks || []) {
    const key = TRACKED_MARK_KEYS[mark.name];
    if (key && !marks[key]) {
      marks[key] = {
        pageMs: Math.round(mark.startTime),
        spawnMs: Math.round(page.epoch + mark.startTime - run.spawnEpochMs),
        afterNavMs: Math.round(mark.startTime),
      };
    }
  }
  run.marksSpawn = marks;
  const agent = page.agent;
  if (agent) {
    const timerGaps = (agent.timerGaps || []).map((g) => ({ startMs: Math.round(g.from), endMs: Math.round(g.to), gapMs: Math.round(g.gap) }));
    const rafGaps = (agent.raf && agent.raf.gaps || []).map((g) => ({ startMs: Math.round(g.from), endMs: Math.round(g.to), gapMs: Math.round(g.gap) }));
    const longTasks = (agent.longTasks || []).map((t) => ({ startMs: Math.round(t.startTime), durationMs: Math.round(t.duration) }));
    const changes = agent.stateChanges || [];
    const fallbackOn = changes.find((s) => s.fallback === true);
    const fallbackOff = fallbackOn ? changes.find((s) => s.t >= fallbackOn.t && s.fallback === false) : null;
    const firstRigCanvas = changes.find((s) => s.rigCanvas && s.rigCanvas.w > 0);
    const firstPresenting = changes.find((s) => s.presentationState === 'presenting');
    run.agentSummary = {
      timerGaps,
      rafGaps,
      longTasks,
      fallbackOnAtPageMs: fallbackOn ? Math.round(fallbackOn.t) : null,
      fallbackOffAtPageMs: fallbackOff ? Math.round(fallbackOff.t) : null,
      firstRigCanvasAtPageMs: firstRigCanvas ? Math.round(firstRigCanvas.t) : null,
      firstPresentingAtPageMs: firstPresenting ? Math.round(firstPresenting.t) : null,
      backendSubText: agent.backendSubText || null,
      stateChanges: changes.length,
      injectedAtPageMs: agent.injectedAt != null ? Math.round(agent.injectedAt) : null,
      hrefAtInstall: agent.hrefAtInstall || null,
      readyStateAtInstall: agent.readyStateAtInstall || null
    };
  }
  const polls = run.polls || [];
  const gaps = [];
  for (let i = 1; i < polls.length; i += 1) {
    const gap = polls[i].sentMs - polls[i - 1].recvMs;
    if (gap > 150) gaps.push({ fromMs: Math.round(polls[i - 1].recvMs), toMs: Math.round(polls[i].sentMs), gapMs: Math.round(gap) });
  }
  const slowPolls = polls.filter((p) => p.rttMs != null && p.rttMs > 500).map((p) => ({ sentMs: Math.round(p.sentMs), recvMs: Math.round(p.recvMs), rttMs: Math.round(p.rttMs) }));
  run.pollSummary = {
    count: polls.length,
    maxRttMs: polls.reduce((m, p) => Math.max(m, p.rttMs || 0), 0),
    slowPolls,
    serviceGaps: gaps,
    timeouts: polls.filter((p) => p.timeout).length
  };
  run.presentationSummary = {
    workspaceMode: page.workspaceMode ?? null,
    persistedWorkspaceMode: page.persistedWorkspaceMode ?? null,
    presentationState: page.presentationState ?? null,
    bootErrorText: page.bootErrorText ?? null,
    dpr: page.dpr ?? null,
    viewportRect: page.viewportRect || (agent && agent.lastViewportRect) || null,
    windowSize: page.windowSize || (agent && agent.lastWindowSize) || null,
  };
  run.backendSummary = {
    fallbackSub: page.fallbackSub || (agent && agent.backendSubText) || null,
    gfxModal: run.gfxModal || null,
    gpu: run.gpu || null,
    reducedMotion: page.reducedMotion,
    visibility: page.visibilityState
  };
}

function classifyRunFrames(run, runDir, geometry) {
  for (const frame of run.frames) {
    const absPath = join(runDir, frame.file);
    try {
      const jpegBuf = readFileSync(absPath);
      const result = classifyViewportFrame(jpegBuf, {
        viewportRect: geometry.viewportRect,
        windowSize: geometry.windowSize,
        metadataDeviceWidth: frame.metadataDeviceWidth,
        metadataDeviceHeight: frame.metadataDeviceHeight,
      });
      frame.classification = result.label;
      frame.imageSize = result.imageSize;
      frame.viewportCrop = result.viewportCrop;
      frame.innerCrop = result.crop;
      frame.metrics = result.metrics;
    } catch (error) {
      frame.classification = 'blank-stage-floor';
      frame.classifyError = String(error && error.message || error);
      run.errors.push('分类帧失败 (' + frame.file + '): ' + frame.classifyError);
    }
  }
  const summary = evaluateFrameTimeline(run.frames, run.marksSpawn || {}, {
    dropped: run.screencast.dropped,
  });
  summary.viewportRect = geometry.viewportRect || null;
  summary.windowSize = geometry.windowSize || null;
  summary.dpr = geometry.dpr ?? null;
  return summary;
}

async function runOnce(runIndex, visibilityWatcher = null) {
  const runDir = join(OUT_DIR, 'run-' + runIndex);
  const framesDir = join(runDir, 'frames');
  mkdirSync(framesDir, { recursive: true });
  const t0 = performance.now();
  const spawnEpochMs = Date.now();
  const port = await freePort();
  let cdp = null;
  const run = {
    runIndex,
    t0NodePerf: t0,
    spawnEpochMs,
    port,
    outcome: 'started',
    spawnMs: null,
    bringToFrontMs: null,
    hostWindowReveal: null,
    hostRevealSummary: null,
    errors: [],
    events: [],
    navigations: [],
    loadEvents: [],
    consoleMessages: [],
    logEntries: [],
    exceptions: [],
    polls: [],
    screenshots: [],
    frames: [],
    agentInjectionMode: 'new-document',
    profiler: { active: false, starting: false, startedOnce: false, errors: [], starts: [] },
    screencast: null,
    framesDir: relative(REPO_ROOT, framesDir),
    profilerFile: null,
    startedAt: new Date().toISOString()
  };
  const frameCollector = createScreencastFrameCollector({
    maxFrames: MAX_FRAMES,
    writeFrameAsync: (filename, payload) => writeFile(join(framesDir, filename), payload),
    ackFrame: (sessionId) => (cdp ? cdp.send('Page.screencastFrameAck', { sessionId }, 5000) : Promise.resolve()),
    onError: (message) => { run.errors.push(message); },
    nowMs: () => el(t0),
    spawnEpochMs,
  });
  run.frames = frameCollector.frames;
  run.screencast = frameCollector.screencast;
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port + ' --remote-allow-origins=*' };
  let child = null;
  let win32VisiblePromise = null;
  let win32WindowVisibleMs = null;
  let hostMilestoneReadback = null;
  let latestViewportRect = null;
  let latestWindowSize = null;
  let latestDpr = null;
  try {
    child = spawn(EXE_TMP, [], { env, stdio: 'ignore', windowsHide: false });
    run.pid = child.pid;
    if (visibilityWatcher && child.pid) {
      win32VisiblePromise = visibilityWatcher.watchPid(child.pid, t0).then((ms) => {
        if (typeof ms === 'number' && Number.isFinite(ms)) {
          win32WindowVisibleMs = ms;
        }
        return ms;
      });
    }
    child.on('exit', (code, signal) => { run.exit = { code, signal, atMs: Math.round(el(t0)) }; });
    run.spawnMs = Math.round(el(t0));
    let browserVersion = null;
    let target = null;
    let firstPageSeenMs = null;
    const connectDeadline = performance.now() + 15000;
    while (performance.now() < connectDeadline) {
      if (child.exitCode !== null) throw new Error('桌面端进程提前退出，exit=' + child.exitCode);
      try {
        if (!browserVersion) browserVersion = await fetchJson('http://127.0.0.1:' + port + '/json/version');
        const list = await fetchJson('http://127.0.0.1:' + port + '/json/list');
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) { target = page; firstPageSeenMs = el(t0); break; }
      } catch {}
      await sleep(10);
    }
    if (!target) throw new Error('等待 WebView2 调试目标超时');
    run.webviewVersion = browserVersion ? browserVersion.Browser : null;
    run.browserVersion = browserVersion;
    run.firstTargetSeenMs = Math.round(firstPageSeenMs);
    run.targetAtConnect = { type: target.type, url: target.url, title: target.title };
    let lastConnectError = null;
    for (let attempt = 0; attempt < 30 && !cdp; attempt += 1) {
      try {
        cdp = await CdpConnection.connect(target.webSocketDebuggerUrl, 3000);
      } catch (error) {
        lastConnectError = error;
        await sleep(50);
        try {
          const list = await fetchJson('http://127.0.0.1:' + port + '/json/list');
          const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) target = page;
        } catch {}
      }
    }
    if (!cdp) throw lastConnectError || new Error('CDP websocket 连接失败');
    run.connectMs = Math.round(el(t0));
    const rawSend = cdp.send.bind(cdp);
    cdp.send = (method, params = {}, timeoutMs = 20000) => rawSend(method, params, timeoutMs);
    const recordEvent = (type, extra) => {
      run.events.push(Object.assign({ ms: Math.round(el(t0)) }, { type }, extra || {}));
      if (run.events.length > 800) run.events.splice(0, 200);
    };
    cdp.on('Page.frameNavigated', (params) => {
      const frame = params.frame || {};
      if (!frame.parentId) {
        const entry = { ms: Math.round(el(t0)), url: frame.url || frame.urlFragment || null, loaderId: frame.loaderId || null };
        run.navigations.push(entry);
        recordEvent('frameNavigated', entry);
      }
    });
    cdp.on('Page.loadEventFired', () => {
      const entry = { ms: Math.round(el(t0)) };
      run.loadEvents.push(entry);
      recordEvent('loadEventFired', entry);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (run.consoleMessages.length >= 200) return;
      const args = (params.args || []).map((arg) => {
        if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value.slice(0, 500) : JSON.stringify(arg.value).slice(0, 500);
        return String(arg.description || arg.type || '').slice(0, 500);
      });
      run.consoleMessages.push({ ms: Math.round(el(t0)), type: params.type, text: args.join(' ') });
    });
    cdp.on('Log.entryAdded', (params) => {
      if (run.logEntries.length >= 200) return;
      const entry = params.entry || {};
      run.logEntries.push({ ms: Math.round(el(t0)), source: entry.source || null, level: entry.level || null, text: String(entry.text || '').slice(0, 1000), url: entry.url || null });
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      if (run.exceptions.length >= 100) return;
      const details = params.exceptionDetails || {};
      const exception = details.exception || {};
      run.exceptions.push({ ms: Math.round(el(t0)), text: String(details.text || ''), description: String(exception.description || '').slice(0, 1200), url: details.url || null, lineNumber: details.lineNumber ?? null });
    });
    cdp.on('Page.screencastFrame', (params) => {
      frameCollector.onFrame(params);
    });
    cdp.on('Inspector.targetCrashed', () => { run.crashedAtMs = Math.round(el(t0)); recordEvent('targetCrashed'); });

    async function startProfiler(reason) {
      if (run.profiler.active || run.profiler.starting || run.profiler.startedOnce) return;
      run.profiler.starting = true;
      run.profiler.startedOnce = true;
      try {
        await cdp.send('Profiler.enable', {}, 5000);
        await cdp.send('Profiler.setSamplingInterval', { interval: 500 }, 5000);
        await cdp.send('Profiler.start', {}, 5000);
        run.profiler.active = true;
        run.profiler.startedMs = Math.round(el(t0));
        run.profiler.reason = reason;
        run.profiler.starts.push({ ms: run.profiler.startedMs, reason });
      } catch (error) {
        run.profiler.errors.push({ ms: Math.round(el(t0)), reason, message: errText(error) });
      } finally {
        run.profiler.starting = false;
      }
    }
    async function startScreencast(reason) {
      if (run.screencast.active || run.screencast.starting) return;
      run.screencast.starting = true;
      try {
        await cdp.send('Page.startScreencast', SCREENCAST_OPTS, 5000);
        run.screencast.active = true;
        run.screencast.starts.push({ ms: Math.round(el(t0)), reason });
      } catch (error) {
        if (run.screencast.errors.length < 20) run.screencast.errors.push({ ms: Math.round(el(t0)), reason, message: String(error && error.message || error) });
      } finally {
        run.screencast.starting = false;
      }
    }

    let addScriptId = null;
    try { addScriptId = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: AGENT_SOURCE }); } catch (error) { run.errors.push('addScriptToEvaluateOnNewDocument: ' + errText(error)); }
    await cdp.send('Page.enable', {}, 5000);
    await cdp.send('Runtime.enable', {}, 5000);
    await cdp.send('Log.enable', {}, 5000);
    await cdp.send('Performance.enable', {}, 5000);
    run.agentScriptId = addScriptId ? (addScriptId.identifier || null) : null;
    await startScreencast('initial');

    let lastSummary = null;
    let readySinceMs = null;
    let fallbackAgentInstalled = false;
    let broughtToFront = false;
    let consecutiveTimeouts = 0;
    let captureCompleted = false;
    const captureDeadline = performance.now() + CAPTURE_TIMEOUT_MS;
    while (performance.now() < captureDeadline) {
      if (child.exitCode !== null) {
        run.outcome = 'failed';
        run.errors.push('桌面端进程在采样期提前退出 (exit=' + child.exitCode + ')');
        break;
      }
      const sentMs = el(t0);
      let result;
      let timedOut = false;
      try {
        result = await cdp.send('Runtime.evaluate', { expression: SUMMARY_EXPR, returnByValue: true, awaitPromise: false }, 12000);
      } catch (error) {
        if (String(error && error.message || error).includes('timed out')) timedOut = true;
        run.polls.push({ sentMs: Math.round(sentMs), recvMs: Math.round(el(t0)), rttMs: Math.round(el(t0) - sentMs), timeout: timedOut, error: String(error && error.message || error), agent: false });
        consecutiveTimeouts += 1;
        if (consecutiveTimeouts >= 2 || cdp.closed) {
          run.outcome = 'failed';
          run.errors.push('CDP 轮询连续超时或连接关闭: ' + String(error && error.message || error));
          break;
        }
        await sleep(150);
        continue;
      }
      const recvMs = el(t0);
      consecutiveTimeouts = 0;
      const value = result && result.result ? result.result.value : null;
      if (result && result.exceptionDetails) {
        run.polls.push({ sentMs: Math.round(sentMs), recvMs: Math.round(recvMs), rttMs: Math.round(recvMs - sentMs), agent: false, exception: String(result.exceptionDetails.text || 'evaluate exception') });
        await sleep(100);
        continue;
      }
      if (!value) { await sleep(100); continue; }
      lastSummary = value;
      if (value.viewportRect && value.viewportRect.width > 0 && value.viewportRect.height > 0) {
        latestViewportRect = value.viewportRect;
      }
      if (value.windowSize && value.windowSize.width > 0 && value.windowSize.height > 0) {
        latestWindowSize = value.windowSize;
      }
      if (typeof value.dpr === 'number' && value.dpr > 0) {
        latestDpr = value.dpr;
      }
      const poll = {
        sentMs: Math.round(sentMs),
        recvMs: Math.round(recvMs),
        rttMs: Math.round(recvMs - sentMs),
        pageMs: Math.round(value.at),
        epoch: value.epoch,
        href: value.href,
        readyState: value.readyState,
        visibility: value.visibility,
        dpr: value.dpr,
        windowSize: value.windowSize,
        viewportRect: value.viewportRect,
        workspaceMode: value.workspaceMode,
        persistedWorkspaceMode: value.persistedWorkspaceMode,
        presentationState: value.presentationState,
        bootErrorText: value.bootErrorText,
        agent: value.agent,
        fallback: value.fallback,
        fallbackSub: value.fallbackSub,
        rigCanvas: value.rigCanvas,
        canvases: value.canvases,
        marks: value.marks,
        agentInjectedAt: value.agentInjectedAt,
        agentTimerGaps: value.agentTimerGaps,
        agentRafGaps: value.agentRafGaps,
        agentLongTasks: value.agentLongTasks,
        agentErrors: value.agentErrors
      };
      run.polls.push(poll);
      const appPage = value.href && !value.href.startsWith('about:');
      if (appPage) {
        if (!run.profiler.startedOnce) {
          void startProfiler('app-page');
        }
        if (!run.screencast.active && !run.screencast.starting) {
          void startScreencast('app-page');
        }
      }
      const markSet = new Set((value.marks || []).map((m) => m.n));
      const hasAppReadyMark = markSet.has('fs01-app-ready');
      const hasBootFailedMark = markSet.has('fs01-boot-failed');

      if (shouldBringProbePageToFront(value, { alreadyBroughtToFront: broughtToFront })) {
        broughtToFront = true;
        run.bringToFrontMs = Math.round(recvMs);
        cdp.send('Page.bringToFront', {}, 3000).catch((error) => {
          run.errors.push('Page.bringToFront: ' + errText(error));
        });
      }
      if (appPage && !value.agent && !fallbackAgentInstalled && value.readyState !== 'loading') {
        fallbackAgentInstalled = true;
        run.agentInjectionMode = 'runtime-fallback';
        try { await cdp.send('Runtime.evaluate', { expression: AGENT_SOURCE, returnByValue: true }, 5000); } catch (error) { run.errors.push('fallback agent: ' + errText(error)); }
      }

      if (appPage && value.readyState !== 'loading') {
        if (value.persistedWorkspaceMode != null && value.persistedWorkspaceMode !== 'rig') {
          run.outcome = 'failed';
          run.errors.push('持久化工作区模式非 rig: persistedWorkspaceMode=' + String(value.persistedWorkspaceMode));
          break;
        }
        if (value.workspaceMode != null && value.workspaceMode !== 'rig') {
          run.outcome = 'failed';
          run.errors.push('当前工作区模式非 rig: workspaceMode=' + String(value.workspaceMode));
          break;
        }
        if (hasBootFailedMark || value.presentationState === 'failed') {
          run.outcome = 'failed';
          run.errors.push('检测到启动失败里程碑或故障态: ' + (value.bootErrorText || 'fs01-boot-failed'));
          break;
        }
      }

      const ready =
        value.readyState !== 'loading'
        && value.workspaceMode === 'rig'
        && value.presentationState === 'presenting'
        && !value.fallback
        && value.rigCanvas
        && value.rigCanvas.w > 0
        && value.rigCanvas.h > 0
        && hasAppReadyMark
        && run.frames.length > 0;
      if (ready) {
        if (readySinceMs == null) readySinceMs = recvMs;
        if (recvMs - readySinceMs >= POST_3D_SETTLE_MS) {
          captureCompleted = true;
          break;
        }
      } else {
        readySinceMs = null;
      }
      await sleep(60);
    }

    if (run.screencast.active) {
      run.screencast.active = false;
      try { await cdp.send('Page.stopScreencast', {}, 3000); } catch (error) { run.errors.push('Page.stopScreencast: ' + errText(error)); }
    }
    await frameCollector.flush();

    if (run.outcome === 'started' && !captureCompleted) {
      run.outcome = 'failed';
      run.errors.push(
        CAPTURE_TIMEOUT_MS + 'ms 超时未观测到完整首帧呈现: presentationState='
        + String(lastSummary ? lastSummary.presentationState : null)
        + ', workspaceMode=' + String(lastSummary ? lastSummary.workspaceMode : null)
        + ', frames=' + run.frames.length,
      );
    }
    run.lastSummary = lastSummary;

    if (run.profiler.active) {
      try {
        const stopped = await cdp.send('Profiler.stop', {}, 10000);
        if (stopped && stopped.profile) {
          const profileFile = join(runDir, 'profile.cpuprofile');
          writeFileSync(profileFile, JSON.stringify(stopped.profile));
          run.profilerFile = 'profile.cpuprofile';
          run.profiler.stoppedMs = Math.round(el(t0));
        }
      } catch (error) { run.profiler.errors.push({ ms: Math.round(el(t0)), reason: 'stop', message: errText(error) }); }
      run.profiler.active = false;
    }

    if (captureCompleted) {
      try {
        const readback = await cdp.send('Runtime.evaluate', { expression: HOST_MILESTONE_READBACK_EXPR, returnByValue: true, awaitPromise: true }, 5000);
        hostMilestoneReadback = readback && readback.result ? readback.result.value : null;
      } catch (error) { run.errors.push('host milestone readback: ' + errText(error)); }
    }

    try {
      const finalResult = await cdp.send('Runtime.evaluate', { expression: FINAL_EXPR, returnByValue: true }, 12000);
      run.finalPage = finalResult && finalResult.result ? finalResult.result.value : null;
    } catch (error) { run.errors.push('final evaluate: ' + errText(error)); }

    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 8000);
      if (shot && shot.data) {
        writeFileSync(join(runDir, 'final.png'), Buffer.from(shot.data, 'base64'));
        run.screenshots.push({ atMs: Math.round(el(t0)), file: 'final.png' });
      }
    } catch (error) { run.errors.push('final screenshot: ' + errText(error)); }

    try {
      const gfx = await cdp.send('Runtime.evaluate', { expression: GFX_MODAL_EXPR, returnByValue: true, awaitPromise: true }, 6000);
      run.gfxModal = gfx && gfx.result ? gfx.result.value : null;
      if (gfx && gfx.exceptionDetails) run.errors.push('gfx modal eval exception: ' + String(gfx.exceptionDetails.text || ''));
    } catch (error) { run.errors.push('gfx modal: ' + errText(error)); }

    try {
      const gpu = await cdp.send('Runtime.evaluate', { expression: GPU_EXPR, returnByValue: true, awaitPromise: true }, 10000);
      run.gpu = gpu && gpu.result ? gpu.result.value : null;
    } catch (error) { run.errors.push('gpu probe: ' + errText(error)); }

    try {
      const metrics = await cdp.send('Performance.getMetrics', {}, 5000);
      run.performanceMetrics = (metrics && metrics.metrics || []).reduce((acc, m) => { acc[m.name] = m.value; return acc; }, {});
    } catch (error) { run.errors.push('performance metrics: ' + errText(error)); }
  } catch (error) {
    run.outcome = 'failed';
    run.errors.push('probe: ' + errText(error));
  } finally {
    await frameCollector.flush();
    try { if (cdp) cdp.close(); } catch {}
    await killApp(child);
    if (win32VisiblePromise) {
      await Promise.race([win32VisiblePromise, sleep(1000)]);
    }
    run.killedAtMs = Math.round(el(t0));
  }

  if (run.finalPage) {
    computeDerived(run);
    run.agentSummary = run.agentSummary || null;
  }
  const hostMilestoneRecord =
    (hostMilestoneReadback && hostMilestoneReadback.record)
    || (run.finalPage && run.finalPage.agent && run.finalPage.agent.hostMilestoneRecord)
    || null;
  run.hostWindowReveal = buildHostWindowRevealPayload(hostMilestoneRecord, win32WindowVisibleMs);
  run.profilerFile = run.profilerFile || null;

  const finalViewportRect = (run.finalPage && run.finalPage.viewportRect && run.finalPage.viewportRect.width > 0)
    ? run.finalPage.viewportRect
    : ((run.finalPage && run.finalPage.agent && run.finalPage.agent.lastViewportRect) || latestViewportRect);
  const finalWindowSize = (run.finalPage && run.finalPage.windowSize && run.finalPage.windowSize.width > 0)
    ? run.finalPage.windowSize
    : ((run.finalPage && run.finalPage.agent && run.finalPage.agent.lastWindowSize) || latestWindowSize);
  const finalDpr = (run.finalPage && run.finalPage.dpr) || latestDpr || null;

  run.framesSummary = classifyRunFrames(run, runDir, {
    viewportRect: finalViewportRect,
    windowSize: finalWindowSize,
    dpr: finalDpr,
  });

  const verdict = evaluateProbeRun(run, { requireRevealTimestamp: true });
  run.hostRevealSummary = verdict.revealCheck;
  for (const failure of verdict.failures) {
    if (!run.errors.includes(failure)) {
      run.errors.push(failure);
    }
  }
  run.outcome = verdict.outcome;

  const report = { runIndex, ...run };
  writeFileSync(join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(runDir, 'summary.txt'), buildSummary(run));
  return run;
}

function parseRunCount() {
  let runCount = Number(process.env.FFP_RUNS || '2');
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith('--runs=')) runCount = Number(arg.slice('--runs='.length));
    else if (arg === '--runs' && process.argv[i + 1]) { runCount = Number(process.argv[i + 1]); i += 1; }
  }
  return Math.max(1, Math.min(4, Number.isFinite(runCount) ? runCount : 2));
}

async function main() {
  const RUN_COUNT = parseRunCount();
  process.stdout.write('FS-01 首帧诊断探针\n');
  process.stdout.write('将启动桌面端 ' + RUN_COUNT + ' 次（每次约 5–8 秒），期间请不要操作窗口。\n');
  if (process.platform !== 'win32') throw new Error('此探针需要用 Windows Node 运行（' + process.platform + '）');
  if (!existsSync(EXE_SRC)) throw new Error('找不到 Windows 桌面端可执行文件: ' + EXE_SRC);
  const running = detectRunningApp();
  if (running.length) {
    process.stdout.write('检测到正在运行的 FS-01（' + running.join(', ') + '）。请先关闭它，再重新运行本命令。\n');
    process.exitCode = 2;
    return;
  }
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(TMP_DIR, { recursive: true });
  for (const existing of readdirSync(OUT_DIR)) {
    if (/^run-\d+$/.test(existing)) rmSync(join(OUT_DIR, existing), { recursive: true, force: true });
  }
  copyFileSync(EXE_SRC, EXE_TMP);
  const exeStat = statSync(EXE_SRC);
  process.stdout.write('桌面端: ' + EXE_SRC + '（' + Math.round(exeStat.size / 1024) + ' KiB，修改于 ' + exeStat.mtime.toISOString() + '）\n');
  const meta = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    repoRoot: REPO_ROOT,
    appVersion: PKG.version,
    exeSource: EXE_SRC,
    exeSizeBytes: exeStat.size,
    exeMtime: exeStat.mtime.toISOString(),
    runs: RUN_COUNT,
    webviewArgs: 'remote-debugging-port + remote-allow-origins=*',
    sourceAgent: 'agent.js'
  };
  const runs = [];
  let visibilityWatcher = null;
  try {
    visibilityWatcher = await createWin32VisibilityWatcher();
  } catch (error) {
    process.stderr.write('Win32 窗口可见性监听器启动失败（将仅依赖 Rust IPC 亮窗时间戳）: ' + errText(error) + '\n');
  }
  try {
    for (let i = 1; i <= RUN_COUNT; i += 1) {
      try { execFileSync('taskkill', ['/IM', 'fs01-first-frame-probe.exe', '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await sleep(300);
      process.stdout.write('\n[' + i + '/' + RUN_COUNT + '] 启动并采样…\n');
      const run = await runOnce(i, visibilityWatcher);
      runs.push(run);
      const mark = run.marksSpawn || {};
      const summaryBits = [];
      if (mark.shellReady) summaryBits.push('shellReady~' + mark.shellReady.spawnMs + 'ms');
      if (mark.gpuContextReady) summaryBits.push('gpuReady~' + mark.gpuContextReady.spawnMs + 'ms');
      if (mark.firstFrameFence) summaryBits.push('fence~' + mark.firstFrameFence.spawnMs + 'ms');
      if (run.hostRevealSummary && run.hostRevealSummary.revealMs != null) {
        summaryBits.push('reveal~' + run.hostRevealSummary.revealMs + 'ms(' + run.hostRevealSummary.sourceField + ')');
      }
      if (mark.appReady) summaryBits.push('appReady~' + mark.appReady.spawnMs + 'ms');
      if (run.framesSummary) {
        summaryBits.push('first3d~' + String(run.framesSummary.first3dFrameMs) + 'ms');
        summaryBits.push('blank3d=' + run.framesSummary.blank3dFrameCount);
        summaryBits.push('dropped=' + run.framesSummary.dropped);
        summaryBits.push('unveilGap=' + String(run.framesSummary.unveilBoundaryMaxGapMs) + 'ms');
        summaryBits.push('appReadyOk=' + String(run.framesSummary.appReadyNotBeforeFirst3d));
        summaryBits.push('帧 ' + run.framesSummary.count + ' 张');
      }
      if (run.pollSummary) summaryBits.push('主线程最长轮询 ' + Math.round(run.pollSummary.maxRttMs) + 'ms');
      if (run.agentSummary) {
        const timerMax = Math.max(0, ...run.agentSummary.timerGaps.map((g) => g.gapMs));
        const rafMax = Math.max(0, ...run.agentSummary.rafGaps.map((g) => g.gapMs));
        summaryBits.push('Timer停顿 ' + timerMax + 'ms');
        summaryBits.push('rAF停顿 ' + rafMax + 'ms');
      }
      summaryBits.push('结果 ' + run.outcome);
      process.stdout.write('  完成: ' + summaryBits.join(' | ') + '\n');
      if (run.outcome === 'failed') process.stdout.write('  失败: ' + (run.errors.join(' ; ') || '未知') + '\n');
      await sleep(1500);
    }
  } finally {
    if (visibilityWatcher) {
      await visibilityWatcher.close();
    }
  }
  const allPassed = runs.length > 0 && runs.every((run) => evaluateProbeRun(run, { requireRevealTimestamp: true }).ok);
  const report = { meta, allPassed, runs };
  writeFileSync(join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  const overall = {
    meta,
    allPassed,
    generatedAt: new Date().toISOString(),
    runSummaries: runs.map((run) => ({
      run: run.runIndex,
      outcome: run.outcome,
      marksSpawn: run.marksSpawn || null,
      presentationSummary: run.presentationSummary || null,
      hostWindowReveal: run.hostWindowReveal || null,
      hostRevealSummary: run.hostRevealSummary || null,
      pollSummary: run.pollSummary || null,
      agentSummary: run.agentSummary ? { ...run.agentSummary, stateChanges: undefined } : null,
      backendSummary: run.backendSummary || null,
      framesSummary: run.framesSummary || null,
      profilerErrors: run.profiler ? run.profiler.errors.length : 0,
      screencastErrors: run.screencast ? run.screencast.errors.length : 0,
      profilerFile: run.profilerFile || null,
      errors: run.errors,
    })),
  };
  writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(overall, null, 2));
  writeFileSync(join(OUT_DIR, 'summary.txt'), runs.map(buildSummary).join('\n\n'));
  process.stdout.write('\n全部完成。报告与逐帧截图已写入: ' + relative(REPO_ROOT, OUT_DIR) + '\n');
  process.stdout.write('原始产物位于 target/（Git 忽略）；需要留档时请按 tools/first-frame-probe/README.md 归档。\n');
  if (!allPassed) {
    process.stderr.write('首帧门禁未通过：存在失败运行、错误记录、丢帧、撤罩边界大间隔、宿主亮窗乱序、空白 3D 帧或 appReady 早于首张 rendered-3d-car 帧。\n');
    process.exitCode = 1;
  }
}

const isMain = Boolean(
  process.argv[1]
  && (process.platform === 'win32'
    ? resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
    : resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])),
);
if (isMain) {
  main().catch((error) => {
    process.stderr.write('探针失败: ' + errText(error) + '\n');
    process.exitCode = 1;
  });
}

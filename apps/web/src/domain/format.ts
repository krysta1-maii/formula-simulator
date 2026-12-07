import type { LoadUnit } from '@fs01/protocol';

export const GRAVITY = 9.80665;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeSignedZero(value: number, digits: number): number {
  const threshold = Math.pow(10, -digits) * 0.5;
  return Math.abs(value) < threshold ? 0 : value;
}

function signedPrefix(clean: number): string {
  return clean > 0 ? '+' : clean < 0 ? '−' : '';
}

export function formatSigned(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const clean = normalizeSignedZero(value, digits);
  return `${signedPrefix(clean)}${Math.abs(clean).toFixed(digits)}`;
}

export function fmtCompact(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1000) return String(Math.round(value));
  if (abs >= 100) return value.toFixed(0);
  return normalizeSignedZero(value, digits).toFixed(digits);
}

export function fmtSigned(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  const clean = normalizeSignedZero(value, digits);
  return `${signedPrefix(clean)}${fmtCompact(Math.abs(clean), digits)}`;
}

export function formatLoad(newtons: number, units: LoadUnit): string {
  if (!Number.isFinite(newtons)) return '—';
  if (units === 'kg') {
    const kg = newtons / GRAVITY;
    return (Math.abs(kg) < 0.05 ? 0 : kg).toFixed(1);
  }
  return String(Math.abs(newtons) < 0.5 ? 0 : Math.round(newtons));
}

export function formatSignedLoad(newtons: number, units: LoadUnit): string {
  if (!Number.isFinite(newtons)) return '—';
  if (units === 'kg') {
    return formatSigned(newtons / GRAVITY, 1);
  }
  return formatSigned(newtons, 0);
}

export function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

export interface TauriInvokeOptions {
  readonly headers?: Record<string, string>;
}

export interface TauriInternals {
  invoke: (cmd: string, payload?: unknown, options?: TauriInvokeOptions) => Promise<unknown>;
  transformCallback: (callback: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback: (id: number) => void;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

function readRawTauriInternals(): unknown {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    return window.__TAURI_INTERNALS__;
  }
  if (typeof globalThis !== 'undefined' && '__TAURI_INTERNALS__' in globalThis) {
    return (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
  }
  return undefined;
}

export function hasTauriInternals(): boolean {
  const raw = readRawTauriInternals();
  return typeof raw === 'object' && raw !== null;
}

export function getTauriInternals(): TauriInternals | null {
  const raw = readRawTauriInternals();
  if (
    raw
    && typeof raw === 'object'
    && typeof (raw as Partial<TauriInternals>).invoke === 'function'
    && typeof (raw as Partial<TauriInternals>).transformCallback === 'function'
  ) {
    return raw as TauriInternals;
  }
  return null;
}

export function isTauriDesktopHost(): boolean {
  if (getTauriInternals() !== null) return true;
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol;
    const host = window.location.hostname;
    if (proto === 'tauri:' || host === 'tauri.localhost' || host.endsWith('.tauri.localhost')) {
      return true;
    }
  }
  return false;
}

export function isTauriDesktop(): boolean {
  return isTauriDesktopHost();
}

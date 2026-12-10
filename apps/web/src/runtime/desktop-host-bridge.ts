export interface RuntimeDesktopHostInvokeOptions {
  readonly timeoutMs?: number;
}

export interface RuntimeDesktopHostBridge {
  readonly isDesktopHost: () => boolean;
  readonly getSessionToken?: () => string;
  readonly invoke: <T = unknown>(
    cmd: string,
    args?: Record<string, unknown>,
    options?: RuntimeDesktopHostInvokeOptions,
  ) => Promise<T>;
}

let activeDesktopHostBridge: RuntimeDesktopHostBridge | null = null;

export function registerRuntimeDesktopHostBridge(
  bridge: RuntimeDesktopHostBridge | null,
): void {
  activeDesktopHostBridge = bridge;
}

export function getRuntimeDesktopHostBridge(): RuntimeDesktopHostBridge | null {
  return activeDesktopHostBridge;
}

export function isRuntimeDesktopHost(): boolean {
  return activeDesktopHostBridge?.isDesktopHost() ?? false;
}

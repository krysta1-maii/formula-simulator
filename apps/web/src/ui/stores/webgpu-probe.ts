import type { RendererEngine } from '@fs01/renderer';

export interface SoftwareGpuProbeResult {
  readonly deferredNoHwGpu: boolean;
  readonly gpuAdapterInfo: string | null;
}

export const SOFTWARE_GPU_PATTERN =
  /swiftshader|llvmpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;

export function evaluateWebGpuAdapterInfo(
  info: Record<string, unknown> | null,
  adapterFallback: boolean,
): SoftwareGpuProbeResult {
  const parts = info
    ? [info.vendor, info.architecture, info.device, info.description]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const infoStr = parts.length > 0 ? parts.join(' / ') : null;
  const vendor = typeof info?.vendor === 'string' ? info.vendor.trim().toLowerCase() : '';
  const isFallback = adapterFallback || info?.isFallbackAdapter === true || vendor === 'google';
  return {
    deferredNoHwGpu: isFallback || (infoStr !== null && SOFTWARE_GPU_PATTERN.test(infoStr)),
    gpuAdapterInfo: infoStr,
  };
}

export async function detectSoftwareGpuFallback(
  engine: RendererEngine,
  backend: 'webgpu' | 'webgl2',
): Promise<SoftwareGpuProbeResult> {
  try {
    if (backend === 'webgpu') {
      const internalBackend = (engine as unknown as {
        renderer?: { backend?: { adapter?: any; device?: { adapterInfo?: any } } };
      }).renderer?.backend;
      const internalAdapter = internalBackend?.adapter;
      const deviceAdapterInfo = internalBackend?.device?.adapterInfo;
      if (deviceAdapterInfo && typeof deviceAdapterInfo === 'object') {
        return evaluateWebGpuAdapterInfo(
          deviceAdapterInfo as Record<string, unknown>,
          internalAdapter?.isFallbackAdapter === true,
        );
      }
      const gpuNav = typeof navigator !== 'undefined'
        ? (navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<any> } }).gpu
        : undefined;
      const adapter = internalAdapter ?? (await gpuNav?.requestAdapter?.().catch(() => null));
      if (adapter) {
        let info: Record<string, unknown> | null = null;
        if (adapter.info && typeof adapter.info === 'object') {
          info = adapter.info as Record<string, unknown>;
        } else if (typeof adapter.requestAdapterInfo === 'function') {
          try {
            info = (await adapter.requestAdapterInfo()) as Record<string, unknown> | null;
          } catch {
            info = null;
          }
        }
        return evaluateWebGpuAdapterInfo(info, adapter.isFallbackAdapter === true);
      }
      return { deferredNoHwGpu: false, gpuAdapterInfo: null };
    }

    const canvas = engine.getCanvas();
    const gl = canvas?.getContext('webgl2');
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const unmasked = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : '';
      const standard = String(gl.getParameter(gl.RENDERER) ?? '');
      const rendererStr = unmasked || standard || null;
      return {
        deferredNoHwGpu: rendererStr !== null && SOFTWARE_GPU_PATTERN.test(rendererStr),
        gpuAdapterInfo: rendererStr,
      };
    }
  } catch {
    // Ignore probe errors.
  }
  return { deferredNoHwGpu: false, gpuAdapterInfo: null };
}

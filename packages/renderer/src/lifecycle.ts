import type {
  LifecycleResourceKind,
  LifecycleStats,
  LifecycleTrackerLike,
} from './types';

interface TrackedEntry {
  readonly kind: LifecycleResourceKind;
  readonly label: string | undefined;
  readonly disposeFn: () => void;
}

const MATERIAL_TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'bumpMap',
  'displacementMap',
  'alphaMap',
  'envMap',
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'anisotropyMap',
  'specularColorMap',
  'specularIntensityMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'transmissionMap',
  'thicknessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
] as const;

/**
 * Deterministic resource accounting for geometries, materials, textures,
 * render targets, and GPU passes. Guarantees idempotent disposal with 0 leaks.
 */
export class LifecycleTracker implements LifecycleTrackerLike {
  private readonly active = new Map<unknown, TrackedEntry>();
  private totalCreatedCount = 0;
  private totalDisposedCount = 0;

  private trackInternal<T extends { dispose?: () => void }>(
    kind: LifecycleResourceKind,
    resource: T,
    label?: string,
  ): T {
    if (resource == null || typeof resource !== 'object') {
      return resource;
    }
    if (!this.active.has(resource)) {
      const disposeFn =
        typeof resource.dispose === 'function'
          ? () => {
              resource.dispose?.();
            }
          : () => {};
      this.active.set(resource, { kind, label, disposeFn });
      this.totalCreatedCount += 1;
    }
    return resource;
  }

  trackGeometry<T extends { dispose?: () => void }>(geometry: T, label?: string): T {
    return this.trackInternal('geometry', geometry, label);
  }

  trackMaterial<T extends { dispose?: () => void }>(material: T, label?: string): T {
    return this.trackInternal('material', material, label);
  }

  trackTexture<T extends { dispose?: () => void }>(texture: T, label?: string): T {
    return this.trackInternal('texture', texture, label);
  }

  trackRenderTarget<T extends { dispose?: () => void }>(target: T, label?: string): T {
    return this.trackInternal('renderTarget', target, label);
  }

  trackGpuPass<T extends { dispose?: () => void }>(pass: T, label?: string): T {
    return this.trackInternal('gpuPass', pass, label);
  }

  trackObjectTree(root: any, labelPrefix?: string): void {
    if (!root || typeof root !== 'object') return;
    const visit = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      const prefix = labelPrefix ? `${labelPrefix}:` : '';
      const nodeName = typeof node.name === 'string' && node.name.length > 0 ? node.name : 'node';
      if (node.geometry) {
        this.trackGeometry(node.geometry, `${prefix}${nodeName}.geometry`);
      }
      if (node.material) {
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (let i = 0; i < materials.length; i += 1) {
          const mat = materials[i];
          if (!mat) continue;
          this.trackMaterial(mat, `${prefix}${nodeName}.material[${i}]`);
          for (const slot of MATERIAL_TEXTURE_SLOTS) {
            const tex = mat[slot];
            if (tex && typeof tex === 'object') {
              this.trackTexture(tex, `${prefix}${nodeName}.${slot}`);
            }
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    if (typeof root.traverse === 'function') {
      root.traverse((obj: any) => {
        const prefix = labelPrefix ? `${labelPrefix}:` : '';
        const nodeName = typeof obj.name === 'string' && obj.name.length > 0 ? obj.name : 'node';
        if (obj.geometry) {
          this.trackGeometry(obj.geometry, `${prefix}${nodeName}.geometry`);
        }
        if (obj.material) {
          const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (let i = 0; i < materials.length; i += 1) {
            const mat = materials[i];
            if (!mat) continue;
            this.trackMaterial(mat, `${prefix}${nodeName}.material[${i}]`);
            for (const slot of MATERIAL_TEXTURE_SLOTS) {
              const tex = mat[slot];
              if (tex && typeof tex === 'object') {
                this.trackTexture(tex, `${prefix}${nodeName}.${slot}`);
              }
            }
          }
        }
      });
    } else {
      visit(root);
    }
  }

  untrack(resource: unknown): boolean {
    return this.active.delete(resource);
  }

  disposeResource(resource: unknown): boolean {
    const entry = this.active.get(resource);
    if (!entry) return false;
    this.active.delete(resource);
    entry.disposeFn();
    this.totalDisposedCount += 1;
    return true;
  }

  getStats(): LifecycleStats {
    let geometries = 0;
    let materials = 0;
    let textures = 0;
    let renderTargets = 0;
    let gpuPasses = 0;
    let other = 0;

    for (const entry of this.active.values()) {
      switch (entry.kind) {
        case 'geometry':
          geometries += 1;
          break;
        case 'material':
          materials += 1;
          break;
        case 'texture':
          textures += 1;
          break;
        case 'renderTarget':
          renderTargets += 1;
          break;
        case 'gpuPass':
          gpuPasses += 1;
          break;
        default:
          other += 1;
          break;
      }
    }

    const totalActive = this.active.size;
    return {
      geometries,
      materials,
      textures,
      renderTargets,
      gpuPasses,
      other,
      totalActive,
      totalCreated: this.totalCreatedCount,
      totalDisposed: this.totalDisposedCount,
      leakCount: totalActive,
    };
  }

  dispose(): void {
    if (this.active.size === 0) return;
    const entries = Array.from(this.active.values());
    // Clear before invoking dispose callbacks so re-entrant calls remain idempotent.
    this.active.clear();
    for (const entry of entries) {
      try {
        entry.disposeFn();
      } finally {
        this.totalDisposedCount += 1;
      }
    }
  }
}

export function createLifecycleTracker(): LifecycleTracker {
  return new LifecycleTracker();
}

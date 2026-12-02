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

const MATERIAL_NODE_SLOTS = [
  'envNode',
  'colorNode',
  'roughnessNode',
  'metalnessNode',
  'normalNode',
  'emissiveNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'clearcoatNormalNode',
  'opacityNode',
  'positionNode',
  'vertexNode',
  'fragmentNode',
  'mrtNode',
  'backdropNode',
  'castShadowNode',
  'receivedShadowNode',
] as const;

function severMaterialNodeSlots(resource: unknown): void {
  if (!resource || typeof resource !== 'object') return;
  const mat = resource as Record<string, unknown>;
  if (mat.isMaterial !== true) return;
  for (const slot of MATERIAL_NODE_SLOTS) {
    if (mat[slot] != null) {
      mat[slot] = null;
    }
  }
}

/**
 * Deterministic resource accounting for geometries, materials, textures,
 * render targets, and GPU passes. Guarantees idempotent disposal with 0 leaks.
 */
export class LifecycleTracker implements LifecycleTrackerLike {
  private readonly active = new Map<unknown, TrackedEntry>();
  private readonly inFlight = new Set<unknown>();
  private readonly disposedDirect = new WeakSet<object>();
  private readonly disposeErrors: unknown[] = [];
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

  trackOther<T extends { dispose?: () => void }>(resource: T, label?: string): T {
    return this.trackInternal('other', resource, label);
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
    if (this.inFlight.has(resource)) return true;
    this.inFlight.add(resource);
    try {
      if (entry.kind === 'material') {
        severMaterialNodeSlots(resource);
      }
      entry.disposeFn();
    } catch (err) {
      this.disposeErrors.push(err);
    } finally {
      this.inFlight.delete(resource);
      this.active.delete(resource);
      if (resource != null && typeof resource === 'object') {
        this.disposedDirect.add(resource);
      }
      this.totalDisposedCount += 1;
    }
    return true;
  }

  /**
   * Disposes a tracked resource through the ledger, OR directly invokes `.dispose()`
   * on lazily-created untracked Three.js objects (e.g. BloomNode internal NodeMaterials,
   * runtime shadow.map RenderTargets/DepthTextures) so GPU disposal is never skipped.
   */
  disposeTrackedOrDirect(resource: unknown): boolean {
    if (resource == null || typeof resource !== 'object') return false;
    if (this.active.has(resource)) {
      return this.disposeResource(resource);
    }
    if (this.disposedDirect.has(resource)) {
      return false;
    }
    const disposable = resource as { dispose?: () => void };
    if (typeof disposable.dispose !== 'function') {
      return false;
    }
    this.disposedDirect.add(resource);
    try {
      severMaterialNodeSlots(resource);
      disposable.dispose();
    } catch (err) {
      this.disposeErrors.push(err);
    } finally {
      this.totalDisposedCount += 1;
    }
    return true;
  }

  getDisposeErrors(): readonly unknown[] {
    return this.disposeErrors;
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
    // Snapshot without clearing this.active upfront; iterate in reverse (LIFO) with per-item
    // error isolation and delete each entry after attempting disposal.
    const snapshot = Array.from(this.active.entries());
    for (let i = snapshot.length - 1; i >= 0; i -= 1) {
      const [resource, entry] = snapshot[i]!;
      if (!this.active.has(resource) || this.inFlight.has(resource)) continue;
      this.inFlight.add(resource);
      try {
        if (entry.kind === 'material') {
          severMaterialNodeSlots(resource);
        }
        entry.disposeFn();
      } catch (err) {
        this.disposeErrors.push(err);
      } finally {
        this.inFlight.delete(resource);
        this.active.delete(resource);
        if (resource != null && typeof resource === 'object') {
          this.disposedDirect.add(resource);
        }
        this.totalDisposedCount += 1;
      }
    }
  }
}

export function createLifecycleTracker(): LifecycleTracker {
  return new LifecycleTracker();
}

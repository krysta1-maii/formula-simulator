import { Vector3 } from 'three/webgpu';
import { instanceIndex, uniformArray } from 'three/tsl';
import type { BrakeGlowHook, LifecycleTrackerLike } from '../types';

/** Contract §11.7 brake disc thermal glow constants. */
export const BRAKE_GLOW_THRESHOLD_C = 350;
export const BRAKE_GLOW_TEMP_SPAN_C = 850;
export const BRAKE_GLOW_MIN_KELVIN = 673.15;
export const BRAKE_GLOW_MAX_KELVIN = 1673.15;
/**
 * Calibrated HDR radiation gain against raised bloom thresholds (`1.35 / 1.40 / 1.48`).
 * At 559 °C (`u ≈ 0.246`), produces `emissive.r ≈ 9.34` and linear Rec.709 luminance `≈ 2.24`
 * so heavy-braking rotors trigger warm red-orange bloom cleanly while clearcoat sidepod reflections
 * stay crisp with zero white bloom blowout.
 */
export const BRAKE_GLOW_HDR_GAIN = 38.0;

export interface BrakeGlowSample {
  intensity: number;
  kelvin: number;
  rgb: [number, number, number];
  emissive: [number, number, number];
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Contract §11.7 intensity mapping:
 * `u = clamp((T_C - 350) / 850, 0, 1)`, strictly `0` for `T_C <= 350`.
 */
export function computeBrakeGlowIntensity(tempC: number): number {
  if (!Number.isFinite(tempC) || tempC <= BRAKE_GLOW_THRESHOLD_C) {
    return 0;
  }
  return clamp01((tempC - BRAKE_GLOW_THRESHOLD_C) / BRAKE_GLOW_TEMP_SPAN_C);
}

/**
 * Contract §11.7 color temperature mapping:
 * `K = clamp(T_C + 273.15, 673.15, 1673.15)`.
 */
export function computeBrakeGlowKelvin(tempC: number): number {
  const safeTempC = Number.isFinite(tempC) ? tempC : 20;
  const kelvin = safeTempC + 273.15;
  if (kelvin <= BRAKE_GLOW_MIN_KELVIN) return BRAKE_GLOW_MIN_KELVIN;
  if (kelvin >= BRAKE_GLOW_MAX_KELVIN) return BRAKE_GLOW_MAX_KELVIN;
  return kelvin;
}

/**
 * Smooth linear-RGB blackbody ramp for `[673.15 K, 1673.15 K]`,
 * transitioning monotonically from deep dark red -> warm red-orange -> bright orange.
 */
export function blackbodyColorFromKelvin(
  kelvin: number,
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const clampedK = !Number.isFinite(kelvin)
    ? BRAKE_GLOW_MIN_KELVIN
    : Math.min(BRAKE_GLOW_MAX_KELVIN, Math.max(BRAKE_GLOW_MIN_KELVIN, kelvin));
  const t = (clampedK - BRAKE_GLOW_MIN_KELVIN) / (BRAKE_GLOW_MAX_KELVIN - BRAKE_GLOW_MIN_KELVIN);
  const blueNorm = Math.max(0, (t - 0.25) / 0.75);

  out[0] = 1.0;
  out[1] = 0.015 + 0.385 * Math.pow(t, 1.55);
  out[2] = 0.075 * Math.pow(blueNorm, 2.1);
  return out;
}

/**
 * Evaluates full contract §11.7 brake disc thermal glow state into `out` without allocation.
 */
export function computeBrakeGlowSample(
  tempC: number,
  out: BrakeGlowSample = {
    intensity: 0,
    kelvin: BRAKE_GLOW_MIN_KELVIN,
    rgb: [0, 0, 0],
    emissive: [0, 0, 0],
  },
): BrakeGlowSample {
  const intensity = computeBrakeGlowIntensity(tempC);
  const kelvin = computeBrakeGlowKelvin(tempC);
  out.intensity = intensity;
  out.kelvin = kelvin;

  if (intensity <= 0) {
    out.rgb[0] = 0;
    out.rgb[1] = 0;
    out.rgb[2] = 0;
    out.emissive[0] = 0;
    out.emissive[1] = 0;
    out.emissive[2] = 0;
    return out;
  }

  blackbodyColorFromKelvin(kelvin, out.rgb);
  const gain = intensity * BRAKE_GLOW_HDR_GAIN;
  out.emissive[0] = out.rgb[0] * gain;
  out.emissive[1] = out.rgb[1] * gain;
  out.emissive[2] = out.rgb[2] * gain;
  return out;
}

/**
 * R3-4 Brake Disc Thermal Glow pass.
 *
 * Lazily allocates its TSL `uniformArray` emissive hook only when `showBrakeGlow === true`
 * and disposes it immediately when toggled off (0 GPU passes when disabled, 0 extra draw calls
 * because emission is evaluated directly on the 4-instance brake rotor `InstancedMesh`).
 */
export class BrakeGlowFx {
  private readonly tracker: LifecycleTrackerLike | null;
  private enabled = false;
  private hook: BrakeGlowHook | null = null;
  private uniformVectors: [Vector3, Vector3, Vector3, Vector3] | null = null;
  private gpuPassHandle: { dispose: () => void } | null = null;
  private readonly intensities = new Float32Array(4);
  private readonly rgbScratch: [number, number, number] = [0, 0, 0];

  constructor(enabled: boolean, tracker: LifecycleTrackerLike | null = null) {
    this.tracker = tracker;
    if (enabled) {
      this.allocateGpuResources();
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  getHook(): BrakeGlowHook | null {
    return this.hook;
  }

  getActivePassCount(): number {
    return this.enabled && this.gpuPassHandle !== null ? 1 : 0;
  }

  getActiveDrawCalls(): number {
    // Emissive hook rides directly on the rotor InstancedMesh shader (0 extra draw calls).
    return 0;
  }

  readIntensities(out: [number, number, number, number]): [number, number, number, number] {
    out[0] = this.intensities[0] ?? 0;
    out[1] = this.intensities[1] ?? 0;
    out[2] = this.intensities[2] ?? 0;
    out[3] = this.intensities[3] ?? 0;
    return out;
  }

  setEnabled(next: boolean): void {
    if (next === this.enabled) return;
    if (next) {
      this.allocateGpuResources();
    } else {
      this.dispose();
    }
  }

  updateFromTemps(tempsC: readonly [number, number, number, number]): void {
    if (!this.enabled || !this.hook || !this.uniformVectors) {
      this.intensities.fill(0);
      return;
    }

    for (let i = 0; i < 4; i += 1) {
      const tempC = tempsC[i] ?? 20;
      const intensity = computeBrakeGlowIntensity(tempC);
      this.intensities[i] = intensity;
      this.hook.intensities[i] = intensity;

      const vec = this.uniformVectors[i];
      if (!vec) continue;

      if (intensity <= 0) {
        vec.set(0, 0, 0);
      } else {
        const kelvin = computeBrakeGlowKelvin(tempC);
        blackbodyColorFromKelvin(kelvin, this.rgbScratch);
        const gain = intensity * BRAKE_GLOW_HDR_GAIN;
        vec.set(
          this.rgbScratch[0] * gain,
          this.rgbScratch[1] * gain,
          this.rgbScratch[2] * gain,
        );
      }
    }
  }

  reset(): void {
    this.intensities.fill(0);
    if (this.hook) {
      this.hook.intensities.fill(0);
    }
    if (this.uniformVectors) {
      for (let i = 0; i < 4; i += 1) {
        this.uniformVectors[i]?.set(0, 0, 0);
      }
    }
  }

  dispose(): void {
    this.enabled = false;
    this.intensities.fill(0);
    if (this.gpuPassHandle) {
      const handle = this.gpuPassHandle;
      this.gpuPassHandle = null;
      if (this.tracker) {
        this.tracker.disposeResource(handle);
      } else {
        handle.dispose();
      }
    }
    this.hook = null;
    this.uniformVectors = null;
  }

  private allocateGpuResources(): void {
    if (this.enabled) return;

    const vectors: [Vector3, Vector3, Vector3, Vector3] = [
      new Vector3(0, 0, 0),
      new Vector3(0, 0, 0),
      new Vector3(0, 0, 0),
      new Vector3(0, 0, 0),
    ];
    const emissiveArray = uniformArray(vectors, 'vec3');
    const emissiveNode = emissiveArray.element(instanceIndex);
    const hookIntensities = new Float32Array(4);

    const hook: BrakeGlowHook = {
      emissiveNode,
      intensities: hookIntensities,
      updateFromTemps: (tempsC) => {
        this.updateFromTemps(tempsC);
      },
    };

    const passHandle = {
      dispose: () => {
        vectors[0].set(0, 0, 0);
        vectors[1].set(0, 0, 0);
        vectors[2].set(0, 0, 0);
        vectors[3].set(0, 0, 0);
        hookIntensities.fill(0);
      },
    };

    this.uniformVectors = vectors;
    this.hook = hook;
    this.gpuPassHandle = this.tracker
      ? this.tracker.trackGpuPass(passHandle, 'fx:brakeGlow')
      : passHandle;
    this.enabled = true;
  }
}

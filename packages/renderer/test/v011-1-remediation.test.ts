import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  type CameraPoseSnapshotV1,
} from '@fs01/protocol';
import { RendererEngine } from '../src/index';
import {
  CAMERA_MIN_ZOOM,
  createCameraController,
} from '../src/camera';
import { AnalyticSubsystemPicker } from '../src/picking';
import { createDeformUniforms } from '../src/shaders/bodyDeform';
import { computeBarReferenceParams } from '../src/shaders/torsionBar';
import {
  buildInternalKitGeometry,
  cloneTrackGeometrySnapshot,
  cornersFromTrackGeometry,
  arbsFromTrackGeometry,
  createDefaultTrackGeometrySnapshot,
  createSuspensionAssembly,
} from '../src/suspension';
import {
  RIG_SHAKER_MAX_ROAD_Y,
  RIG_SHAKER_MIN_ROAD_Y,
  createVenue,
} from '../src/venue';

function makeTestFrame(overrides?: {
  roadUMm?: readonly [number, number, number, number];
  loads?: readonly [number, number, number, number];
  fx?: readonly [number, number, number, number];
  fy?: readonly [number, number, number, number];
  contactXZ?: readonly [number, number, number, number, number, number, number, number];
}) {
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const extension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  core[CORE_FRAME_OFFSETS.body_pos + 1] = 0.35;
  core[CORE_FRAME_OFFSETS.body_quat] = 1;
  const loads = overrides?.loads ?? [2100, 2100, 2300, 2300];
  const fx = overrides?.fx ?? [600, 600, 600, 600];
  const fy = overrides?.fy ?? [400, 400, 400, 400];
  const roadUMm = overrides?.roadUMm ?? [0, 0, 0, 0];
  const xz = overrides?.contactXZ ?? [1.7, -0.8, 1.7, 0.8, -1.7, -0.755, -1.7, 0.755];
  for (let i = 0; i < 4; i += 1) {
    core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 0] = xz[i * 2]!;
    core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = 0.355;
    core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 2] = xz[i * 2 + 1]!;
    core[CORE_FRAME_OFFSETS.wheel_quat + i * 4] = 1;
    core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 0] = xz[i * 2]!;
    core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 1] = roadUMm[i]! * 0.001;
    core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 2] = xz[i * 2 + 1]!;
    core[CORE_FRAME_OFFSETS.normal_load + i] = loads[i]!;
    core[CORE_FRAME_OFFSETS.tire_fx + i] = fx[i]!;
    core[CORE_FRAME_OFFSETS.tire_fy + i] = fy[i]!;
    extension[FRAME_EXTENSION_OFFSETS.road_u_mm + i] = roadUMm[i]!;
  }
  extension[FRAME_EXTENSION_OFFSETS.cg_world + 0] = 0.05;
  extension[FRAME_EXTENSION_OFFSETS.cg_world + 1] = 0.31;
  extension[FRAME_EXTENSION_OFFSETS.cg_world + 2] = 0;
  extension[FRAME_EXTENSION_OFFSETS.proj_world + 0] = 0.05;
  extension[FRAME_EXTENSION_OFFSETS.proj_world + 1] = 0;
  extension[FRAME_EXTENSION_OFFSETS.proj_world + 2] = 0;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 0] = -0.1;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 1] = 0.3;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 2] = 0;
  core[CORE_FRAME_OFFSETS.aero_downforce_n] = 3500;
  return { core, extension };
}

describe('v0.11.1 renderer remediation: V-P1-15, V-P1-23, RO-P1-3, RO-P2-2..RO-P2-7', () => {
  it('V-P1-15: emits pose change on zoomAt boundary early-return cancelling transition and on setReducedMotion(true) settling flight', () => {
    const events: Array<{ reason: string; snap: CameraPoseSnapshotV1 }> = [];
    const cam = createCameraController({
      width: 1280,
      height: 720,
      reducedMotion: false,
      onPoseChange: (snap, reason) => events.push({ reason, snap }),
    });

    cam.setPose({ zoom: CAMERA_MIN_ZOOM }, { immediate: true });
    cam.driveToAnchor('front', { immediate: false });
    expect(cam.getSnapshot().transitioning).toBe(true);
    expect(cam.getAnchorAlignment('front')).toBe('transitioning');

    events.length = 0;
    cam.zoomAt(640, 360, 0.5);
    expect(cam.getSnapshot().transitioning).toBe(false);
    expect(cam.getAnchorAlignment('front')).not.toBe('transitioning');
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[events.length - 1]!.snap.transitioning).toBe(false);

    cam.driveToAnchor('rear', { immediate: false });
    cam.update(0.1);
    expect(cam.getSnapshot().transitioning).toBe(true);
    expect(cam.getAnchorAlignment('rear')).toBe('transitioning');

    events.length = 0;
    cam.setReducedMotion(true);
    expect(cam.getSnapshot().transitioning).toBe(false);
    expect(cam.getAnchorAlignment('rear')).toBe('aligned');
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[events.length - 1]!.reason).toBe('settled');
    expect(events[events.length - 1]!.snap.transitioning).toBe(false);

    cam.dispose();
  });

  it('V-P1-23: keeps internalKitGeo rigid-delta baseline isolated from upright rebuilds so inboard kit never permanently misaligns', () => {
    const s0 = createDefaultTrackGeometrySnapshot();
    const uniforms = createDeformUniforms(s0.dims);
    const susp = createSuspensionAssembly({ textures: {}, uniforms, trackGeometry: s0 });

    const shiftInboardAndUpright = (dxF: number, uprightShift: number) => {
      const next = cloneTrackGeometrySnapshot(s0);
      next.dims.frontAxleX += dxF;
      next.dims.wheelbase += dxF;
      next.cartridges[0].boxCenter[0] += dxF;
      next.cartridges[0].arbBarCenter[0] += dxF;
      next.cartridges[0].damperMidpointLeft[0] += dxF;
      next.cartridges[0].damperMidpointRight[0] += dxF;
      for (const idx of [0, 1] as const) {
        next.corners[idx].rockerPivot[0] += dxF;
        next.corners[idx].damperInner[0] += dxF;
        next.corners[idx].tieRodInner[0] += dxF;
        next.corners[idx].diffInner[0] += dxF;
        next.corners[idx].restHubCenter[0] += dxF;
        next.corners[idx].lowerBallJoint[0] += uprightShift;
      }
      return next;
    };

    const s1 = shiftInboardAndUpright(0.15, 0.015);
    const s2 = shiftInboardAndUpright(0.15, 0.025);
    const s3 = shiftInboardAndUpright(0.0, 0.025);

    const internalGeoBefore = susp.meshes.internalKit.geometry;
    susp.setTrackGeometry(s1);
    expect(susp.meshes.internalKit.geometry).toBe(internalGeoBefore);
    susp.setTrackGeometry(s2);
    expect(susp.meshes.internalKit.geometry).toBe(internalGeoBefore);

    const verifyMatchesFresh = (targetSnap: typeof s0) => {
      const actual = susp.getInternalSamplePoints(targetSnap, [0, 0, 0, 0]);
      const freshGeo = buildInternalKitGeometry(
        cornersFromTrackGeometry(targetSnap),
        arbsFromTrackGeometry(targetSnap),
        'standard',
      );
      const freshPos = freshGeo.getAttribute('position');
      expect(actual.length).toBe(freshPos.count * 3);
      let maxErr = 0;
      for (let i = 0; i < freshPos.count; i += 1) {
        const dx = Math.abs(actual[i * 3]! - freshPos.getX(i));
        const dy = Math.abs(actual[i * 3 + 1]! - freshPos.getY(i));
        const dz = Math.abs(actual[i * 3 + 2]! - freshPos.getZ(i));
        maxErr = Math.max(maxErr, dx, dy, dz);
      }
      freshGeo.dispose();
      expect(maxErr).toBeLessThan(1e-5);
    };

    verifyMatchesFresh(s2);
    susp.setTrackGeometry(s3);
    verifyMatchesFresh(s3);
    susp.setTrackGeometry(s0);
    verifyMatchesFresh(s0);

    susp.dispose();
  });

  it('RO-P1-3 & RO-P2-5: re-applies lastCanonicalSlot to venue on setSceneOverlays while paused and updates on dryMass/aero/slope track switch', async () => {
    const venue = createVenue({ textures: {} });
    const venueApplySpy = vi.spyOn(venue, 'applyFrame');
    const carSetGeomSpy = vi.fn();
    const carApplyFrameSpy = vi.fn();
    const mockCar = {
      root: new THREE.Group(),
      bodyPivot: new THREE.Group(),
      applyView: vi.fn(),
      setBodyOpaque: vi.fn(),
      setForceLayers: vi.fn(),
      setTrackGeometry: carSetGeomSpy,
      updateDims: vi.fn(),
      applyFrame: carApplyFrameSpy,
      getMechanicsPoints: () => ({
        steeringPoint: [1.58, 0.34, 0] as [number, number, number],
        diffPoint: [-1.64, 0.28, 0] as [number, number, number],
        arbFront: [1.515, 0.4, 0] as [number, number, number],
        arbRear: [-1.275, 0.27, 0] as [number, number, number],
        frontAxleX: 1.7,
        rearAxleX: -1.7,
        frontCartridge: [1.35, 0.4, 0] as [number, number, number],
        rearCartridge: [-1.34, 0.28, 0] as [number, number, number],
      }),
      dispose: vi.fn(),
    };
    const mockRenderer = {
      domElement: { width: 640, height: 360 } as unknown as HTMLCanvasElement,
      info: { render: { drawCalls: 10, triangles: 100 }, reset: vi.fn() },
      init: vi.fn(async () => {}),
      setPixelRatio: vi.fn(),
      setSize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
    };
    const container = { clientWidth: 640, clientHeight: 360, appendChild: vi.fn(), removeChild: vi.fn() } as unknown as HTMLElement;
    const assets = {
      manifest: { version: '1.0', artifacts: [] },
      carRoot: new THREE.Group(),
      textures: {},
      studioEnv: {
        width: 16,
        height: 16,
        cubeUvWidth: 16,
        cubeUvHeight: 16,
        cubeUvMaxMip: 1,
        cubeUvTexelWidth: 1 / 16,
        cubeUvTexelHeight: 1 / 16,
        maxMip: 1,
        sh9: new Float32Array(27),
        sh9Coefficients: new Float32Array(27),
        sh9Vectors: Array.from({ length: 9 }, () => [0.5, 0.5, 0.5] as [number, number, number]),
        cubeUvData: new Uint16Array(16 * 16 * 4),
        texture: new THREE.DataTexture(new Uint8Array(16), 2, 2),
      },
      dispose: vi.fn(),
    };
    const engine = await RendererEngine.create({
      container,
      width: 640,
      height: 360,
      renderBackend: 'webgl2',
      assets: assets as any,
      rendererFactory: { create: () => mockRenderer },
      autoAssemble: false,
    });
    engine.attachModules({ car: mockCar as any, venue });

    engine.setSceneOverlays({ showTireForces: false, showCG: false, showLoads: true });
    const frame = makeTestFrame();
    await engine.renderFrame({ core: frame.core, extension: frame.extension, frameSeq: 1, simTime: 0.1 }, 0.016);

    venueApplySpy.mockClear();
    engine.setSceneOverlays({ showTireForces: true, showCG: true });
    expect(venueApplySpy).toHaveBeenCalledTimes(1);

    const tiresMesh = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;
    const matArr = tiresMesh.instanceMatrix.array as Float32Array;
    expect(Math.hypot(matArr[0]!, matArr[1]!, matArr[2]!)).toBeGreaterThan(0.1);

    carSetGeomSpy.mockClear();
    carApplyFrameSpy.mockClear();
    venueApplySpy.mockClear();

    const sBase = engine.getTrackGeometry();
    const sAero = cloneTrackGeometrySnapshot(sBase);
    sAero.setup.aeroLevel = sBase.setup.aeroLevel + 0.15;
    engine.setTrackGeometry(sAero);
    expect(carSetGeomSpy).toHaveBeenCalledTimes(1);
    expect(venueApplySpy).toHaveBeenCalledTimes(1);

    carSetGeomSpy.mockClear();
    const sAeroBal = cloneTrackGeometrySnapshot(sAero);
    sAeroBal.setup.aeroBalance = sAero.setup.aeroBalance + 2.0;
    engine.setTrackGeometry(sAeroBal);
    expect(carSetGeomSpy).toHaveBeenCalledTimes(1);

    carSetGeomSpy.mockClear();
    const sMass = cloneTrackGeometrySnapshot(sAeroBal);
    sMass.inputSnapshot = {
      ...(sMass.inputSnapshot ?? ({} as any)),
      vehicle: {
        ...(sMass.inputSnapshot?.vehicle ?? ({} as any)),
        dryMass: 850,
      },
    } as any;
    engine.setTrackGeometry(sMass);
    expect(carSetGeomSpy).toHaveBeenCalledTimes(1);

    venueApplySpy.mockClear();
    const sSloped = cloneTrackGeometrySnapshot(sMass);
    sSloped.slopeDeg = 6.0;
    sSloped.bankDeg = 4.0;
    engine.setTrackGeometry(sSloped);
    expect(venueApplySpy).toHaveBeenCalledTimes(1);
    expect(engine.roadGroup.quaternion.equals(new THREE.Quaternion())).toBe(false);

    engine.dispose();
  });

  it('RO-P2-2, RO-P2-3, RO-P2-4: guards shader atan(0,0), uses road-normal height, and clamps/guards force arrows to shaker discs', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const venueSrc = readFileSync(resolve(here, '../src/venue.ts'), 'utf8');
    const postSrc = readFileSync(resolve(here, '../src/postprocessing.ts'), 'utf8');
    expect(venueSrc).toContain('select(r.lessThan(float(1e-4))');
    expect(venueSrc).toContain('dot(cameraPosition.sub(positionWorld), normalize(normalWorld))');
    expect(postSrc).not.toContain('cameraPosition.y');
    expect(postSrc).toContain('dot(cameraPosition.sub(positionWorld), normalize(normalWorld))');

    const venue = createVenue({ textures: {} });
    venue.applyView({ showLoads: true, showTireForces: true, showCG: false, showAeroCoP: false });
    const dims = createDefaultTrackGeometrySnapshot().dims;
    const frame = makeTestFrame({
      roadUMm: [250, -150, 40, 0],
      contactXZ: [1.7, -0.8, 1.7, 0.8, Number.NaN, Number.NaN, -1.7, 0.755],
    });
    venue.applyFrame(frame.core, frame.extension, dims);

    const discs = venue.root.getObjectByName('venue-shaker-discs') as THREE.InstancedMesh;
    const loads = venue.root.getObjectByName('venue-loads') as THREE.InstancedMesh;
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;

    const dm = discs.instanceMatrix.array as Float32Array;
    const lm = loads.instanceMatrix.array as Float32Array;
    const tm = tires.instanceMatrix.array as Float32Array;

    expect(dm[0 * 16 + 13]).toBeCloseTo(0.002 + RIG_SHAKER_MAX_ROAD_Y, 5);
    expect(lm[0 * 16 + 13]).toBeCloseTo(0.014 + RIG_SHAKER_MAX_ROAD_Y, 5);
    expect(tm[0 * 16 + 13]).toBeCloseTo(0.016 + RIG_SHAKER_MAX_ROAD_Y, 5);

    expect(dm[1 * 16 + 13]).toBeCloseTo(0.002 + RIG_SHAKER_MIN_ROAD_Y, 5);
    expect(lm[1 * 16 + 13]).toBeCloseTo(0.014 + RIG_SHAKER_MIN_ROAD_Y, 5);
    expect(tm[1 * 16 + 13]).toBeCloseTo(0.016 + RIG_SHAKER_MIN_ROAD_Y, 5);

    expect(Number.isFinite(dm[2 * 16 + 12])).toBe(true);
    expect(Number.isFinite(lm[2 * 16 + 12])).toBe(true);
    expect(Number.isFinite(tm[2 * 16 + 12])).toBe(true);
    expect(tm[2 * 16 + 12]).toBeCloseTo(dims.rearAxleX, 5);
    expect(tm[2 * 16 + 14]).toBeCloseTo(-0.5 * dims.trackRear, 5);

    venue.dispose();
  });

  it('RO-P2-5 (torsionBar): reads corner rockerGainRadPerM from TrackGeometrySnapshot instead of hardcoded ratio', () => {
    const snap = createDefaultTrackGeometrySnapshot();
    snap.corners[0].rockerGainRadPerM = 14.5;
    snap.corners[1].rockerGainRadPerM = 14.5;
    snap.corners[2].rockerGainRadPerM = 8.2;
    snap.corners[3].rockerGainRadPerM = 8.2;
    const params = computeBarReferenceParams(snap);
    const totalMass = (snap.inputSnapshot?.vehicle.dryMass ?? 798) + snap.setup.fuelMass;
    const expectedFlLoad = 0.5 * totalMass * 9.80665 * (snap.setup.frontWeightPct / 100);
    const expectedRlLoad = 0.5 * totalMass * 9.80665 * (1 - snap.setup.frontWeightPct / 100);
    expect(params.cornerRefTorqueNm[0]).toBeCloseTo(expectedFlLoad / 14.5, 5);
    expect(params.cornerRefTorqueNm[2]).toBeCloseTo(expectedRlLoad / 8.2, 5);
  });

  it('RO-P2-6 & RO-P2-7: uses cached mechanics anchors in resolveAnchorPose, syncs camera.type on ortho toggle, and computes accurate WebGPU/WebGL ortho pick distances', () => {
    const cam = createCameraController({ width: 1280, height: 720, reducedMotion: true });
    cam.setMechanicsAnchors({
      steeringPoint: [1.62, 0.39, 0.04],
      frontCartridge: [1.41, 0.44, -0.02],
      arbFront: [1.575, 0.44, -0.02],
      rearCartridge: [-1.29, 0.33, 0.03],
      arbRear: [-1.225, 0.32, 0.03],
      diffPoint: [-1.59, 0.35, 0.02],
      frontAxleX: 1.75,
      rearAxleX: -1.65,
    });

    const steerPose = cam.resolveAnchorPose('macroSteeringRack');
    expect(steerPose.target[0]).toBeCloseTo(1.62, 5);
    expect(steerPose.target[1]).toBeCloseTo(0.39, 5);
    expect(steerPose.target[2]).toBeCloseTo(0.04, 5);

    const frontInboardPose = cam.resolveAnchorPose('macroFrontInboard');
    expect(frontInboardPose.target[0]).toBeCloseTo(1.41, 5);
    expect(frontInboardPose.target[1]).toBeCloseTo(0.44, 5);
    expect(frontInboardPose.target[2]).toBeCloseTo(-0.02, 5);

    const rearInboardPose = cam.resolveAnchorPose('macroRearInboard');
    expect(rearInboardPose.target[0]).toBeCloseTo(-1.29, 5);
    expect(rearInboardPose.target[1]).toBeCloseTo(0.33, 5);
    expect(rearInboardPose.target[2]).toBeCloseTo(0.03, 5);

    const rearOutboardPose = cam.resolveAnchorPose('macroRearOutboard');
    expect(rearOutboardPose.target[0]).toBeCloseTo(-1.65 + 0.05, 5);
    expect(rearOutboardPose.target[1]).toBeCloseTo(0.3 + 0.07, 5);
    expect(rearOutboardPose.target[2]).toBeCloseTo(0.45 + 0.02, 5);

    cam.setProjection('orthographic');
    expect(cam.camera.type).toBe('OrthographicCamera');
    expect(cam.camera.isOrthographicCamera).toBe(true);
    cam.setProjection('perspective');
    expect(cam.camera.type).toBe('PerspectiveCamera');
    expect(cam.camera.isPerspectiveCamera).toBe(true);

    const snap = createDefaultTrackGeometrySnapshot();
    const picker = new AnalyticSubsystemPicker(snap);
    const chassisM = new THREE.Matrix4().identity();

    const orthoGl = new THREE.OrthographicCamera(-4, 4, 2.25, -2.25, 0.025, 60) as any;
    orthoGl.coordinateSystem = THREE.WebGLCoordinateSystem;
    orthoGl.position.set(0, 0.55, 12);
    orthoGl.lookAt(0, 0.55, 0);
    orthoGl.updateMatrixWorld();
    orthoGl.updateProjectionMatrix();

    const orthoGpu = new THREE.OrthographicCamera(-4, 4, 2.25, -2.25, 0.025, 60) as any;
    orthoGpu.coordinateSystem = THREE.WebGPUCoordinateSystem;
    orthoGpu.position.set(0, 0.55, 12);
    orthoGpu.lookAt(0, 0.55, 0);
    orthoGpu.updateMatrixWorld();
    orthoGpu.updateProjectionMatrix();

    const orthoGpuRev = new THREE.OrthographicCamera(-4, 4, 2.25, -2.25, 0.025, 60) as any;
    orthoGpuRev.coordinateSystem = THREE.WebGPUCoordinateSystem;
    orthoGpuRev._reversedDepth = true;
    orthoGpuRev.position.set(0, 0.55, 12);
    orthoGpuRev.lookAt(0, 0.55, 0);
    orthoGpuRev.updateMatrixWorld();
    orthoGpuRev.updateProjectionMatrix();

    const hitGl = picker.raycastDetailed(640, 360, 1280, 720, orthoGl, chassisM, false);
    const hitGpu = picker.raycastDetailed(640, 360, 1280, 720, orthoGpu, chassisM, false);
    const hitGpuRev = picker.raycastDetailed(640, 360, 1280, 720, orthoGpuRev, chassisM, false);

    expect(hitGl).not.toBeNull();
    expect(hitGpu).not.toBeNull();
    expect(hitGpuRev).not.toBeNull();
    expect(hitGpu!.subsystemId).toBe(hitGl!.subsystemId);
    expect(hitGpu!.distance).toBeCloseTo(hitGl!.distance, 3);
    expect(hitGpuRev!.distance).toBeCloseTo(hitGl!.distance, 3);
    expect(hitGpu!.distance).toBeLessThan(15);

    cam.dispose();
  });
});

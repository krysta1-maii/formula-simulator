import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  attribute,
  clamp,
  dot,
  float,
  floor,
  fract,
  max,
  min,
  mix,
  mrt,
  normalGeometry,
  normalLocal,
  normalView,
  normalize,
  output,
  pass,
  positionGeometry,
  positionLocal,
  screenUV,
  select,
  sin,
  smoothstep,
  texture,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import {
  CORE_FRAME_OFFSETS,
  FRAME_EXTENSION_OFFSETS,
} from '@fs01/protocol';
import {
  FrameCanonicalizer,
  ZONE,
  createCar,
  loadR2Assets,
  type LoadedR2Assets,
  type SourcePart,
} from '@fs01/renderer';
import {
  buildProceduralAccentBodyParts,
  buildProceduralShadowBodyParts,
  type ProceduralBodyPart,
} from '../../packages/renderer/src/carGeometry';
import type { BakePlateResult, PartRoleCode, PlatePayload } from './types';

const RENDER_W = 2560;
const RENDER_H = 1440;
const OUT_W = 1280;
const OUT_H = 720;
const VIEW_W = 640;
const VIEW_H = 360;

const CJK_FONT_STACK = 'Noto Sans Mono CJK SC, Noto Sans CJK SC, DejaVu Sans, sans-serif';

function srgbHexToVec3(hex: number) {
  const r = ((hex >> 16) & 0xff) / 255;
  const g = ((hex >> 8) & 0xff) / 255;
  const b = (hex & 0xff) / 255;
  return vec3(r, g, b);
}

function step01(x: any) {
  return smoothstep(-0.02, 0.02, x);
}

function createGeometryFromSourcePart(part: SourcePart): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(part.position.slice(), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(part.normal.slice(), 3));
  g.setAttribute('tangent', new THREE.BufferAttribute(part.tangent.slice(), 4));
  g.setAttribute('uv', new THREE.BufferAttribute(part.uv.slice(), 2));
  g.setIndex(new THREE.BufferAttribute(part.index.slice(), 1));
  const count = part.position.length / 3;
  const zones = new Float32Array(count).fill(part.zoneId);
  const weights = part.weight ? part.weight.slice() : new Float32Array(count).fill(0);
  g.setAttribute('aZone', new THREE.BufferAttribute(zones, 1));
  g.setAttribute('aWeight', new THREE.BufferAttribute(weights, 1));
  return g;
}

function createGeometryFromProcedural(pp: ProceduralBodyPart): THREE.BufferGeometry {
  const g = pp.geometry.clone();
  const count = g.getAttribute('position').count;
  g.setAttribute('aZone', new THREE.BufferAttribute(new Float32Array(count).fill(pp.zone), 1));
  g.setAttribute('aWeight', new THREE.BufferAttribute(new Float32Array(count).fill(0), 1));
  return g;
}

type InternalTag =
  | 'frontRocker'
  | 'frontClamp'
  | 'frontDamperBoss'
  | 'frontArbBearing'
  | 'frontSteering'
  | 'rearRocker'
  | 'rearClamp'
  | 'rearDamperBoss'
  | 'rearArbBearing'
  | 'rearDiff';

function classifyInternalKitVertices(geo: THREE.BufferGeometry): {
  tags: InternalTag[];
  partIds: Float32Array;
} {
  const pos = geo.getAttribute('position');
  const zone = geo.getAttribute('aZone');
  const corner = geo.getAttribute('aCorner');
  const rot = geo.getAttribute('aRot');
  const col = geo.getAttribute('color');
  const n = pos.count;
  const tags: InternalTag[] = new Array(n);
  const partIds = new Float32Array(n);

  for (let i = 0; i < n; i += 1) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const zAbs = Math.abs(z);
    const zn = Math.round(zone.getX(i));
    const cn = Math.round(corner.getX(i));
    const rt = Math.round(rot.getX(i));
    const cr = col ? col.getX(i) : 0.5;
    const cg = col ? col.getY(i) : 0.5;
    const colorBucket = cr > 0.5 && cg > 0.25 ? 2 : cr < 0.05 ? 0 : 1;

    if (zn === 0) {
      if (rt === 1 || rt === 2) {
        tags[i] = 'frontRocker';
        partIds[i] = 40 + cn * 3 + colorBucket;
      } else if (zAbs > 0.05 && Math.abs(x - 1.425) < 0.035 && Math.abs(y - 0.425) < 0.035) {
        tags[i] = 'frontRocker';
        partIds[i] = 48 + (z > 0 ? 1 : 0);
      } else if (zAbs <= 0.045 && Math.abs(x - 1.425) < 0.035 && Math.abs(y - 0.425) < 0.035) {
        tags[i] = 'frontClamp';
        partIds[i] = y > 0.441 ? 51 : 50;
      } else if (Math.abs(x - 1.04) < 0.045 && Math.abs(y - 0.305) < 0.045) {
        tags[i] = 'frontDamperBoss';
        partIds[i] = 52 + (z > 0 ? 1 : 0);
      } else if (Math.abs(x - 1.515) < 0.032 && Math.abs(y - 0.409) < 0.032) {
        tags[i] = 'frontArbBearing';
        partIds[i] = 54 + (z > 0 ? 1 : 0);
      } else {
        tags[i] = 'frontSteering';
        partIds[i] = x < 1.35 ? 57 : 56;
      }
    } else {
      if (rt === 1 || rt === 2) {
        tags[i] = 'rearRocker';
        partIds[i] = 60 + cn * 3 + colorBucket;
      } else if (zAbs > 0.04 && Math.abs(x - -1.46) < 0.035 && Math.abs(y - 0.22) < 0.035) {
        tags[i] = 'rearRocker';
        partIds[i] = 72 + (z > 0 ? 1 : 0);
      } else if (zAbs <= 0.04 && Math.abs(x - -1.46) < 0.035 && Math.abs(y - 0.22) < 0.035) {
        tags[i] = 'rearClamp';
        partIds[i] = y > 0.236 ? 75 : 74;
      } else if (Math.abs(x - -1.18) < 0.045 && Math.abs(y - 0.36) < 0.045) {
        tags[i] = 'rearDamperBoss';
        partIds[i] = 76 + (z > 0 ? 1 : 0);
      } else if (Math.abs(x - -1.275) < 0.032 && Math.abs(y - 0.226) < 0.032) {
        tags[i] = 'rearArbBearing';
        partIds[i] = 78 + (z > 0 ? 1 : 0);
      } else {
        tags[i] = 'rearDiff';
        partIds[i] = colorBucket === 2 ? 81 : 80;
      }
    }
  }
  return { tags, partIds };
}

type UprightSubTag = 'caliper' | 'drum' | 'carrier';

function classifyUprightKitVertices(geo: THREE.BufferGeometry): {
  corners: Int32Array;
  subTags: UprightSubTag[];
  partIds: Float32Array;
} {
  const col = geo.getAttribute('color');
  const cor = geo.getAttribute('aCorner');
  const n = col.count;
  const corners = new Int32Array(n);
  const subTags: UprightSubTag[] = new Array(n);
  const partIds = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const cIdx = Math.round(cor.getX(i));
    corners[i] = cIdx;
    const r = col.getX(i);
    const g = col.getY(i);
    if (r > 0.45 && g < 0.16) {
      subTags[i] = 'caliper';
      partIds[i] = 84 + cIdx * 3;
    } else if (r < 0.025 && g < 0.025) {
      subTags[i] = 'drum';
      partIds[i] = 85 + cIdx * 3;
    } else {
      subTags[i] = 'carrier';
      partIds[i] = 86 + cIdx * 3 + (r > 0.2 ? 0.5 : 0);
    }
  }
  return { corners, subTags, partIds };
}

function makeGbufferNodeMaterial(opts: {
  mode: 'solid' | 'ghost';
  roleNode: any;
  partIdNode: any;
  positionNode?: any;
  detailModNode?: any;
  doubleSided?: boolean | undefined;
}) {
  const mat = new THREE.MeshBasicNodeMaterial({
    toneMapped: false,
    transparent: false,
    side: opts.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  });

  const activeCond =
    opts.mode === 'solid'
      ? opts.roleNode.greaterThan(1.5)
      : opts.roleNode.greaterThan(0.5).and(opts.roleNode.lessThan(1.5));

  const basePos = opts.positionNode ?? positionLocal;
  mat.positionNode = select(activeCond, basePos, vec3(0, 0, 1e6));

  const nV = normalize(normalView);
  const key = clamp(dot(nV, normalize(vec3(-0.52, 0.74, 0.43))), 0.0, 1.0);
  const fill = clamp(dot(nV, normalize(vec3(0.60, -0.20, 0.52))), 0.0, 1.0).mul(0.22);
  const rim = clamp(nV.z, 0.0, 1.0).mul(0.14);
  let lit: any = clamp(key.mul(0.76).add(fill).add(rim), 0.0, 1.0);
  if (opts.detailModNode) {
    lit = clamp(lit.mul(opts.detailModNode), 0.0, 1.0);
  }

  const encodedRole = opts.mode === 'solid' ? opts.roleNode.div(4.0) : float(0.5);
  const encodedPart = clamp(opts.partIdNode.div(128.0), 0.008, 0.992);
  mat.colorNode = vec3(lit, encodedRole, encodedPart);
  return mat;
}

class ManuscriptBakerApp {
  private renderer!: THREE.WebGPURenderer;
  private assets!: LoadedR2Assets;
  private canonicalizer = new FrameCanonicalizer();

  async init(): Promise<string> {
    const stage = document.getElementById('stage')!;
    this.renderer = new THREE.WebGPURenderer({
      antialias: false,
      alpha: false,
      powerPreference: 'high-performance',
    });
    await this.renderer.init();
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(RENDER_W, RENDER_H, false);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.NoToneMapping;
    stage.appendChild(this.renderer.domElement);

    this.assets = await loadR2Assets({
      assetBaseUrl: '/assets',
      basisTranscoderPath: '/basis/',
    });

    return (this.renderer as any).backend?.isWebGPUBackend ? 'webgpu' : 'webgl2';
  }

  async bakePlate(payload: PlatePayload): Promise<BakePlateResult> {
    const car = createCar({
      assets: this.assets,
      trackGeometry: payload.trackGeometry,
      materials: null,
    });
    car.setGeometryTier?.('highPoly');
    car.setBodyOpaque(false);

    const rawCore = new Float64Array(payload.core);
    const rawExt = new Float64Array(payload.extension);
    const slot = this.canonicalizer.canonicalize(rawCore, rawExt);
    car.applyFrame(slot.core, slot.extension, { setup: payload.input.setup });
    car.root.updateMatrixWorld(true);

    const solidScene = new THREE.Scene();
    const ghostScene = new THREE.Scene();

    const solidBodyGroup = new THREE.Group();
    const ghostBodyGroup = new THREE.Group();
    solidBodyGroup.position.copy(car.bodyPivot.position);
    solidBodyGroup.quaternion.copy(car.bodyPivot.quaternion);
    solidBodyGroup.updateMatrix();
    ghostBodyGroup.position.copy(car.bodyPivot.position);
    ghostBodyGroup.quaternion.copy(car.bodyPivot.quaternion);
    ghostBodyGroup.updateMatrix();
    solidScene.add(solidBodyGroup);
    ghostScene.add(ghostBodyGroup);

    const solidRoadGroup = new THREE.Group();
    const ghostRoadGroup = new THREE.Group();
    solidScene.add(solidRoadGroup);
    ghostScene.add(ghostRoadGroup);

    const ownedDisposables: Array<{ dispose?: () => void }> = [];
    const trackDisp = <T extends { dispose?: () => void }>(item: T): T => {
      ownedDisposables.push(item);
      return item;
    };

    const dynamicPosNode = () => car.hooks.positionNodeDynamic({});
    let nextBodyPartId = 2;

    for (const sp of car.sourceParts) {
      if (sp.role === 'decalPatch') continue;
      const role = payload.roles.shells[sp.name] ?? 0;
      if (role === 0) continue;
      const geo = trackDisp(createGeometryFromSourcePart(sp));
      const pid = nextBodyPartId++;
      const mat = trackDisp(
        makeGbufferNodeMaterial({
          mode: role === 1 ? 'ghost' : 'solid',
          roleNode: float(role),
          partIdNode: float(pid),
          positionNode: dynamicPosNode(),
          doubleSided: true,
        }),
      );
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      (role === 1 ? ghostBodyGroup : solidBodyGroup).add(m);
    }

    const shadowProc = buildProceduralShadowBodyParts();
    for (const pp of shadowProc) {
      let role: PartRoleCode = 0;
      if (
        pp.zone === ZONE.gearbox
        || pp.zone === ZONE.frontSpan
        || pp.zone === ZONE.frontFlap1
        || pp.zone === ZONE.frontFlap2
      ) {
        role = payload.roles.proceduralFlapsFront;
      } else if (
        pp.zone === ZONE.rearSpan
        || pp.zone === ZONE.rearFlap1
        || pp.zone === ZONE.rearWingFlap2Local
      ) {
        role = payload.roles.proceduralFlapsRear;
      } else {
        role = payload.roles.proceduralCockpit;
      }
      if (role === 0) {
        pp.geometry.dispose();
        continue;
      }
      const geo = trackDisp(createGeometryFromProcedural(pp));
      pp.geometry.dispose();
      const pid = nextBodyPartId++;
      const mat = trackDisp(
        makeGbufferNodeMaterial({
          mode: role === 1 ? 'ghost' : 'solid',
          roleNode: float(role),
          partIdNode: float(pid),
          positionNode: dynamicPosNode(),
          doubleSided: true,
        }),
      );
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      (role === 1 ? ghostBodyGroup : solidBodyGroup).add(m);
    }

    const accentProc = buildProceduralAccentBodyParts();
    for (const pp of accentProc) {
      const role: PartRoleCode =
        pp.zone === ZONE.bridge
          ? payload.roles.proceduralPlank
          : pp.zone === ZONE.rearSpan
            ? payload.roles.proceduralFlapsRear
            : payload.roles.proceduralCockpit;
      if (role === 0) {
        pp.geometry.dispose();
        continue;
      }
      const geo = trackDisp(createGeometryFromProcedural(pp));
      pp.geometry.dispose();
      const pid = nextBodyPartId++;
      const mat = trackDisp(
        makeGbufferNodeMaterial({
          mode: role === 1 ? 'ghost' : 'solid',
          roleNode: float(role),
          partIdNode: float(pid),
          positionNode: dynamicPosNode(),
          doubleSided: true,
        }),
      );
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      (role === 1 ? ghostBodyGroup : solidBodyGroup).add(m);
    }

    if (payload.roles.steeringWheel > 0) {
      const swSrc = car.bodyMeshes.steeringWheel;
      const role = payload.roles.steeringWheel;
      const mat = trackDisp(
        makeGbufferNodeMaterial({
          mode: role === 1 ? 'ghost' : 'solid',
          roleNode: float(role),
          partIdNode: float(nextBodyPartId++),
        }),
      );
      const sw = new THREE.Mesh(trackDisp(swSrc.geometry.clone()), mat);
      sw.position.copy(swSrc.position);
      sw.quaternion.copy(swSrc.quaternion);
      sw.scale.copy(swSrc.scale);
      (role === 1 ? ghostBodyGroup : solidBodyGroup).add(sw);
    }

    if (payload.extraMarkers?.cgMarker) {
      const eCg = FRAME_EXTENSION_OFFSETS.cg_world;
      const cgPos = new THREE.Vector3(
        slot.extension[eCg] ?? 0,
        slot.extension[eCg + 1] ?? 0.3,
        slot.extension[eCg + 2] ?? 0,
      );
      const cgGeo = trackDisp(new THREE.SphereGeometry(0.068, 36, 24));
      const cgMat = trackDisp(
        makeGbufferNodeMaterial({
          mode: 'solid',
          roleNode: float(3),
          partIdNode: float(126),
        }),
      );
      const cgMesh = new THREE.Mesh(cgGeo, cgMat);
      cgMesh.position.copy(cgPos);
      solidRoadGroup.add(cgMesh);

      const fuelGeo = trackDisp(new THREE.BoxGeometry(0.52, 0.32, 0.42));
      const fuelMat = trackDisp(
        makeGbufferNodeMaterial({
          mode: 'solid',
          roleNode: float(3),
          partIdNode: float(127),
        }),
      );
      const fuelMesh = new THREE.Mesh(fuelGeo, fuelMat);
      const frontFrac = Math.max(0.3, Math.min(0.7, payload.input.setup.frontWeightPct / 100));
      const cgLocalX = car.dims.rearAxleX + (car.dims.frontAxleX - car.dims.rearAxleX) * frontFrac;
      fuelMesh.position.set(
        cgLocalX - 0.12,
        payload.input.setup.cgHeight + 0.04,
        payload.input.setup.cgLateral,
      );
      solidBodyGroup.add(fuelMesh);
    }

    const addTaggedInstancedPair = (
      srcMesh: THREE.InstancedMesh,
      parentKind: 'body' | 'road',
      rolesPerInstance: number[],
      partIdsPerInstance: number[],
      extraOpts?: { detailModNode?: any; customBasePositionNode?: any; doubleSided?: boolean },
    ) => {
      const count = srcMesh.count;
      const roleArr = new Float32Array(count);
      const pidArr = new Float32Array(count);
      let hasSolid = false;
      let hasGhost = false;
      for (let i = 0; i < count; i += 1) {
        const r = rolesPerInstance[i] ?? 0;
        roleArr[i] = r;
        pidArr[i] = partIdsPerInstance[i] ?? 20;
        if (r >= 2) hasSolid = true;
        if (r === 1) hasGhost = true;
      }
      if (!hasSolid && !hasGhost) return;

      const geo = trackDisp(srcMesh.geometry.clone());
      geo.setAttribute('aBakeRole', new THREE.InstancedBufferAttribute(roleArr, 1));
      geo.setAttribute('aBakePart', new THREE.InstancedBufferAttribute(pidArr, 1));

      const roleAttr = attribute('aBakeRole', 'float');
      const partAttr = attribute('aBakePart', 'float');

      const copyMatrices = (dst: THREE.InstancedMesh) => {
        const m = new THREE.Matrix4();
        for (let i = 0; i < count; i += 1) {
          srcMesh.getMatrixAt(i, m);
          dst.setMatrixAt(i, m);
        }
        dst.instanceMatrix.needsUpdate = true;
        dst.frustumCulled = false;
      };

      if (hasSolid) {
        const mat = trackDisp(
          makeGbufferNodeMaterial({
            mode: 'solid',
            roleNode: roleAttr,
            partIdNode: partAttr,
            positionNode: extraOpts?.customBasePositionNode,
            detailModNode: extraOpts?.detailModNode,
            doubleSided: extraOpts?.doubleSided,
          }),
        );
        const im = new THREE.InstancedMesh(geo, mat, count);
        copyMatrices(im);
        (parentKind === 'body' ? solidBodyGroup : solidRoadGroup).add(im);
      }
      if (hasGhost) {
        const mat = trackDisp(
          makeGbufferNodeMaterial({
            mode: 'ghost',
            roleNode: roleAttr,
            partIdNode: partAttr,
            positionNode: extraOpts?.customBasePositionNode,
            doubleSided: extraOpts?.doubleSided,
          }),
        );
        const im = new THREE.InstancedMesh(geo, mat, count);
        copyMatrices(im);
        (parentKind === 'body' ? ghostBodyGroup : ghostRoadGroup).add(im);
      }
    };

    const sm = car.suspension.meshes;
    const R = payload.roles;

    addTaggedInstancedPair(sm.tyres, 'road', [...R.tyres], [16, 17, 18, 19]);
    addTaggedInstancedPair(sm.rims, 'road', [...R.rims], [20, 21, 22, 23]);
    addTaggedInstancedPair(sm.rotors, 'road', [...R.rotors], [24, 25, 26, 27]);

    const wishRoles: number[] = [];
    const wishPids: number[] = [];
    for (let c = 0; c < 4; c += 1) {
      for (let leg = 0; leg < 4; leg += 1) {
        wishRoles.push(R.wishbones[c]!);
        wishPids.push(28 + c * 4 + leg);
      }
    }
    addTaggedInstancedPair(sm.wishbones, 'road', wishRoles, wishPids);

    const rodRoles: number[] = [];
    const rodPids: number[] = [];
    for (let c = 0; c < 4; c += 1) {
      rodRoles.push(R.tieRods[c]!);
      rodPids.push(96 + c * 2);
      rodRoles.push(R.pushPullRods[c]!);
      rodPids.push(97 + c * 2);
    }
    rodRoles.push(R.halfShafts[0]!, R.halfShafts[1]!);
    rodPids.push(104, 105);
    addTaggedInstancedPair(sm.rods, 'road', rodRoles, rodPids);

    const jointRoles: number[] = [];
    const jointPids: number[] = [];
    for (let c = 0; c < 4; c += 1) {
      const wr = R.wishbones[c]!;
      const tr = R.tieRods[c]!;
      const pr = R.pushPullRods[c]!;
      for (let k = 0; k < 8; k += 1) {
        jointRoles.push(wr);
        jointPids.push(106);
      }
      jointRoles.push(tr, tr, pr, pr);
      jointPids.push(107, 107, 108, 108);
    }
    jointRoles.push(R.halfShafts[0]!, R.halfShafts[0]!, R.halfShafts[1]!, R.halfShafts[1]!);
    jointPids.push(109, 109, 109, 109);
    addTaggedInstancedPair(sm.joints, 'road', jointRoles, jointPids);

    addTaggedInstancedPair(sm.bushings, 'road', [...R.pushPullRods], [110, 111, 112, 113]);
    addTaggedInstancedPair(
      sm.cvBoots,
      'road',
      [R.halfShafts[0]!, R.halfShafts[0]!, R.halfShafts[1]!, R.halfShafts[1]!],
      [114, 114, 115, 115],
    );

    const stripeTex = this.assets.textures['torsionStripe'];
    const barStripeMod = stripeTex
      ? mix(float(0.84), float(1.04), texture(stripeTex, vec2(uv().x.mul(2.0), uv().y.mul(3.5))).r)
      : undefined;
    addTaggedInstancedPair(
      sm.bars,
      'body',
      [...R.torsionBars, ...R.arbBars],
      [116, 117, 118, 119, 120, 121],
      { detailModNode: barStripeMod },
    );

    const dialTex = this.assets.textures['vernierDial'];
    const dialDetailMod = dialTex
      ? mix(float(1.0), float(0.45), smoothstep(0.35, 0.75, texture(dialTex, uv()).a))
      : undefined;
    addTaggedInstancedPair(
      sm.dials,
      'body',
      [R.dialsFront, R.dialsFront, R.dialsRear, R.dialsRear, R.dialsFront, R.dialsFront, R.dialsRear, R.dialsRear],
      [122, 123, 124, 125, 122, 123, 124, 125],
      { detailModNode: dialDetailMod, doubleSided: true },
    );

    const cylRoles = new Array<number>(40).fill(0);
    const cylPids = new Array<number>(40).fill(30);
    for (let c = 0; c < 4; c += 1) {
      const base = c * 7;
      for (let seg = 0; seg < 7; seg += 1) {
        cylRoles[base + seg] = seg === 5 ? R.bumpStops[c]! : R.dampers[c]!;
        cylPids[base + seg] = 30 + (seg === 5 ? 6 : seg % 3);
      }
    }
    cylRoles[28] = R.internalFrontSteering;
    cylPids[28] = 56;
    for (let k = 0; k < 4; k += 1) {
      cylRoles[29 + k] = R.arbBladesAndLinks[0]!;
      cylPids[29 + k] = 37 + (k % 2);
      cylRoles[33 + k] = R.arbBladesAndLinks[1]!;
      cylPids[33 + k] = 37 + (k % 2);
    }
    addTaggedInstancedPair(sm.cylinders, 'road', cylRoles, cylPids);

    {
      const uprightGeo = sm.kit.geometry;
      const cls = classifyUprightKitVertices(uprightGeo);
      const count = sm.kit.count;
      const vCount = uprightGeo.getAttribute('position').count;

      for (let cornerIdx = 0; cornerIdx < count; cornerIdx += 1) {
        const vRole = new Float32Array(vCount);
        let hasSolid = false;
        let hasGhost = false;
        for (let vi = 0; vi < vCount; vi += 1) {
          if (cls.corners[vi] !== cornerIdx) {
            vRole[vi] = 0;
            continue;
          }
          const st = cls.subTags[vi]!;
          const rc =
            st === 'caliper'
              ? R.caliper[cornerIdx]!
              : st === 'drum'
                ? R.brakeDrum[cornerIdx]!
                : R.uprightCarrier[cornerIdx]!;
          vRole[vi] = rc;
          if (rc >= 2) hasSolid = true;
          if (rc === 1) hasGhost = true;
        }
        if (!hasSolid && !hasGhost) continue;
        const cGeo = trackDisp(uprightGeo.clone());
        cGeo.setAttribute('aBakeRoleV', new THREE.BufferAttribute(vRole, 1));
        cGeo.setAttribute('aBakePartV', new THREE.BufferAttribute(cls.partIds.slice(), 1));
        const m4 = new THREE.Matrix4();
        sm.kit.getMatrixAt(cornerIdx, m4);

        if (hasSolid) {
          const mat = trackDisp(
            makeGbufferNodeMaterial({
              mode: 'solid',
              roleNode: attribute('aBakeRoleV', 'float'),
              partIdNode: attribute('aBakePartV', 'float'),
            }),
          );
          const mesh = new THREE.Mesh(cGeo, mat);
          m4.decompose(mesh.position, mesh.quaternion, mesh.scale);
          mesh.updateMatrix();
          mesh.frustumCulled = false;
          solidRoadGroup.add(mesh);
        }
        if (hasGhost) {
          const mat = trackDisp(
            makeGbufferNodeMaterial({
              mode: 'ghost',
              roleNode: attribute('aBakeRoleV', 'float'),
              partIdNode: attribute('aBakePartV', 'float'),
            }),
          );
          const mesh = new THREE.Mesh(cGeo, mat);
          m4.decompose(mesh.position, mesh.quaternion, mesh.scale);
          mesh.updateMatrix();
          mesh.frustumCulled = false;
          ghostRoadGroup.add(mesh);
        }
      }
    }

    {
      const ikGeo = trackDisp(sm.internalKit.geometry.clone());
      const cls = classifyInternalKitVertices(ikGeo);
      const vCount = ikGeo.getAttribute('position').count;
      const vRole = new Float32Array(vCount);
      let hasSolid = false;
      let hasGhost = false;
      const tagMap: Record<InternalTag, PartRoleCode> = {
        frontRocker: R.internalFrontRocker,
        frontClamp: R.internalFrontClamp,
        frontDamperBoss: R.internalFrontDamperBoss,
        frontArbBearing: R.internalFrontArbBearing,
        frontSteering: R.internalFrontSteering,
        rearRocker: R.internalRearRocker,
        rearClamp: R.internalRearClamp,
        rearDamperBoss: R.internalRearDamperBoss,
        rearArbBearing: R.internalRearArbBearing,
        rearDiff: R.internalRearDiff,
      };
      for (let i = 0; i < vCount; i += 1) {
        const rc = tagMap[cls.tags[i]!];
        vRole[i] = rc;
        if (rc >= 2) hasSolid = true;
        if (rc === 1) hasGhost = true;
      }
      ikGeo.setAttribute('aBakeRoleV', new THREE.BufferAttribute(vRole, 1));
      ikGeo.setAttribute('aBakePartV', new THREE.BufferAttribute(cls.partIds, 1));

      const rockerOff = CORE_FRAME_OFFSETS['rocker_angle'] ?? 70;
      const twistOff = CORE_FRAME_OFFSETS['torsion_twist_deg'] ?? 74;
      const rockerAngles = uniformArray(
        [
          slot.core[rockerOff] ?? 0,
          slot.core[rockerOff + 1] ?? 0,
          slot.core[rockerOff + 2] ?? 0,
          slot.core[rockerOff + 3] ?? 0,
        ],
        'float',
      );
      const twistRad = uniformArray(
        [
          ((slot.core[twistOff] ?? 0) * Math.PI) / 180,
          ((slot.core[twistOff + 1] ?? 0) * Math.PI) / 180,
          ((slot.core[twistOff + 2] ?? 0) * Math.PI) / 180,
          ((slot.core[twistOff + 3] ?? 0) * Math.PI) / 180,
        ],
        'float',
      );
      const dFrontU = uniform(car.uniforms.values.dFront);
      const dRearU = uniform(car.uniforms.values.dRear);

      const buildIkPosNode = () => {
        const zone = attribute('aZone', 'float');
        const cornerId = attribute('aCorner', 'float').toInt();
        const rot = attribute('aRot', 'float');
        const pivot = attribute('aPivot', 'vec3');
        const theta = select(
          rot.equal(1),
          rockerAngles.element(cornerId),
          select(rot.equal(2), twistRad.element(cornerId), float(0)),
        );
        const c = theta.cos();
        const s = theta.sin();
        const shift = select(zone.equal(0), dFrontU, dRearU);
        return Fn(() => {
          const rel = positionGeometry.sub(pivot);
          const rotated = vec3(c.mul(rel.x).sub(s.mul(rel.y)), s.mul(rel.x).add(c.mul(rel.y)), rel.z);
          const n = normalGeometry;
          normalLocal.assign(vec3(c.mul(n.x).sub(s.mul(n.y)), s.mul(n.x).add(c.mul(n.y)), n.z));
          return pivot.add(rotated).add(vec3(shift, 0, 0));
        })();
      };

      if (hasSolid) {
        const mat = trackDisp(
          makeGbufferNodeMaterial({
            mode: 'solid',
            roleNode: attribute('aBakeRoleV', 'float'),
            partIdNode: attribute('aBakePartV', 'float'),
            positionNode: buildIkPosNode(),
          }),
        );
        const m = new THREE.Mesh(ikGeo, mat);
        m.frustumCulled = false;
        solidBodyGroup.add(m);
      }
      if (hasGhost) {
        const mat = trackDisp(
          makeGbufferNodeMaterial({
            mode: 'ghost',
            roleNode: attribute('aBakeRoleV', 'float'),
            partIdNode: attribute('aBakePartV', 'float'),
            positionNode: buildIkPosNode(),
          }),
        );
        const m = new THREE.Mesh(ikGeo, mat);
        m.frustumCulled = false;
        ghostBodyGroup.add(m);
      }
    }

    const aspect = RENDER_W / RENDER_H;
    const halfH = payload.camera.orthoHeight * 0.5;
    const halfW = halfH * aspect;
    const camera = new THREE.OrthographicCamera(
      -halfW,
      halfW,
      halfH,
      -halfH,
      payload.camera.near,
      payload.camera.far,
    );
    camera.position.set(...payload.camera.position);
    camera.up.set(0, 1, 0);
    camera.lookAt(...payload.camera.target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    solidScene.updateMatrixWorld(true);
    ghostScene.updateMatrixWorld(true);

    const post = new THREE.PostProcessing(this.renderer);
    post.outputColorTransform = false;

    const solidPass = pass(solidScene, camera);
    solidPass.setMRT(mrt({ output, normal: normalView }));
    const solidOut = solidPass.getTextureNode('output');
    const solidDepth = solidPass.getTextureNode('depth');
    const solidNormal = solidPass.getTextureNode('normal');

    const aoPass = ao(solidDepth, solidNormal, camera);
    aoPass.resolutionScale = 1.0;
    aoPass.samples.value = 16;
    aoPass.radius.value = 0.18;
    aoPass.thickness.value = 0.6;
    aoPass.scale.value = 1.15;
    const aoTex = aoPass.getTextureNode();

    const ghostPass = pass(ghostScene, camera);
    ghostPass.setMRT(mrt({ output, normal: normalView }));
    const ghostOut = ghostPass.getTextureNode('output');
    const ghostDepth = ghostPass.getTextureNode('depth');
    const ghostNormal = ghostPass.getTextureNode('normal');

    const resVec = vec2(RENDER_W, RENDER_H);
    const invRes = vec2(1.0 / RENDER_W, 1.0 / RENDER_H);
    const depthSpanM = float(payload.camera.far - payload.camera.near);

    const composeNode = Fn(() => {
      const px = floor(screenUV.mul(resVec));
      const uvCenter = px.add(0.5).mul(invRes);

      const paperBase = srgbHexToVec3(0xfaf8f2);
      const gridColor = srgbHexToVec3(0xe6e1d5);
      const inkCharcoal = srgbHexToVec3(0x1e2124);
      const inkCrease = srgbHexToVec3(0x3e4349);
      const hatchGrey = srgbHexToVec3(0x686e75);
      const amberFillBright = srgbHexToVec3(0xfff5cc);
      const amberFillMid = srgbHexToVec3(0xfce9a6);
      const amberHatch = srgbHexToVec3(0xb67900);
      const amberStroke = srgbHexToVec3(0xb57600);
      const ghostInk = srgbHexToVec3(0x9a9181);
      const ghostWash = srgbHexToVec3(0xefeae0);

      const gridPitch = float(96.0);
      const gx = min(fract(px.x.div(gridPitch)), float(1.0).sub(fract(px.x.div(gridPitch)))).mul(gridPitch);
      const gy = min(fract(px.y.div(gridPitch)), float(1.0).sub(fract(px.y.div(gridPitch)))).mul(gridPitch);
      const gridMask = float(1.0).sub(smoothstep(0.6, 1.9, min(gx, gy)));

      const grainHash = fract(sin(dot(floor(px.mul(0.5)), vec2(12.9898, 78.233))).mul(43758.5453));
      const paperWithGrain = paperBase.sub(vec3(grainHash.sub(0.5).mul(0.012)));
      let canvasCol: any = mix(paperWithGrain, gridColor, gridMask.mul(0.72));

      const gCenter = ghostOut.sample(uvCenter);
      const gHas = step01(gCenter.g.sub(0.25));
      canvasCol = mix(canvasCol, ghostWash, gHas.mul(0.32));

      const dirs = [
        vec2(1, 0),
        vec2(-1, 0),
        vec2(0, 1),
        vec2(0, -1),
        vec2(0.7071, 0.7071),
        vec2(-0.7071, 0.7071),
        vec2(0.7071, -0.7071),
        vec2(-0.7071, -0.7071),
      ];

      const gDepth0 = ghostDepth.sample(uvCenter).r;
      const gNorm0 = normalize(ghostNormal.sample(uvCenter).xyz);
      let gEdge: any = float(0.0);
      for (const d of dirs) {
        const uvG = clamp(px.add(0.5).add(d.mul(2.4)).mul(invRes), vec2(0.0005), vec2(0.9995));
        const gs = ghostOut.sample(uvG);
        const gd = ghostDepth.sample(uvG).r;
        const gn = normalize(ghostNormal.sample(uvG).xyz);
        const maskDiff = abs(gs.g.sub(gCenter.g)).mul(4.0);
        const dJump = smoothstep(0.025, 0.065, abs(gd.sub(gDepth0)).mul(depthSpanM)).mul(gHas);
        const nJump = smoothstep(0.38, 0.72, float(1.0).sub(dot(gNorm0, gn))).mul(gHas).mul(0.65);
        gEdge = max(gEdge, max(clamp(maskDiff, 0.0, 1.0), max(dJump, nJump)));
      }
      const dashWave = smoothstep(-0.12, 0.12, sin(px.x.add(px.y).mul(0.15)).sub(0.12));
      canvasCol = mix(canvasCol, ghostInk, clamp(gEdge, 0.0, 1.0).mul(dashWave).mul(0.88));

      const s0 = solidOut.sample(uvCenter);
      const role0 = floor(s0.g.mul(4.0).add(0.5));
      const isSolid0 = smoothstep(1.5, 1.6, role0);
      const isHi0 = smoothstep(2.5, 2.6, role0);
      const ao0 = clamp(aoTex.sample(uvCenter).r, 0.0, 1.0);
      const tone0 = clamp(s0.r.mul(mix(float(0.34), float(1.0), ao0)), 0.0, 1.0);

      const hatchCoord1 = px.x.add(px.y).div(13.5);
      const dist1 = abs(fract(hatchCoord1).sub(0.5));
      const shadowStrength1 = smoothstep(0.64, 0.16, tone0);
      const width1 = shadowStrength1.mul(0.27);
      const hatch1 = float(1.0).sub(smoothstep(width1, width1.add(0.075), dist1)).mul(
        smoothstep(0.64, 0.56, tone0),
      );

      const hatchCoord2 = px.x.mul(0.34).sub(px.y.mul(0.94)).div(15.0);
      const dist2 = abs(fract(hatchCoord2).sub(0.5));
      const shadowStrength2 = smoothstep(0.31, 0.06, tone0);
      const width2 = shadowStrength2.mul(0.20);
      const hatch2 = float(1.0).sub(smoothstep(width2, width2.add(0.075), dist2)).mul(
        smoothstep(0.32, 0.23, tone0),
      );

      const combinedHatch = clamp(max(hatch1, hatch2.mul(0.82)), 0.0, 1.0);

      const refBody = mix(srgbHexToVec3(0xf4f0e6), paperBase, smoothstep(0.35, 0.72, tone0));
      const refShaded = mix(refBody, hatchGrey, combinedHatch.mul(0.76));

      const hiBody = mix(amberFillMid, amberFillBright, smoothstep(0.52, 0.84, tone0));
      const hiShaded = mix(hiBody, amberHatch, combinedHatch.mul(0.68));

      const interiorCol = mix(refShaded, hiShaded, isHi0);
      canvasCol = mix(canvasCol, interiorCol, isSolid0);

      const d0 = solidDepth.sample(uvCenter).r;
      const n0 = normalize(solidNormal.sample(uvCenter).xyz);
      const nzSafe = max(abs(n0.z), float(0.18));

      let hiSilEdge: any = float(0.0);
      for (const d of dirs) {
        const offsetPx = d.mul(4.6);
        const uvN = clamp(px.add(0.5).add(offsetPx).mul(invRes), vec2(0.0005), vec2(0.9995));
        const sn = solidOut.sample(uvN);
        const roleN = floor(sn.g.mul(4.0).add(0.5));
        const isHiN = smoothstep(2.5, 2.6, roleN);
        const involvesHi = max(isHi0, isHiN);

        const roleDiff = smoothstep(0.4, 0.6, abs(roleN.sub(role0)));
        const partDiff = smoothstep(0.0035, 0.006, abs(sn.b.sub(s0.b))).mul(min(isHi0, isHiN));
        const dn = solidDepth.sample(uvN).r;
        const slopeAllowance = float(0.0045).div(nzSafe);
        const depthJumpM = max(float(0.0), abs(dn.sub(d0)).mul(depthSpanM).sub(slopeAllowance));
        const depthSil = smoothstep(0.006, 0.018, depthJumpM).mul(min(isSolid0, smoothstep(1.5, 1.6, roleN)));

        const rawEdge = max(roleDiff, max(partDiff, depthSil)).mul(involvesHi);
        hiSilEdge = max(hiSilEdge, rawEdge);
      }

      let refSilEdge: any = float(0.0);
      for (const d of dirs) {
        const offsetPx = d.mul(2.7);
        const uvN = clamp(px.add(0.5).add(offsetPx).mul(invRes), vec2(0.0005), vec2(0.9995));
        const sn = solidOut.sample(uvN);
        const roleN = floor(sn.g.mul(4.0).add(0.5));
        const isSolidN = smoothstep(1.5, 1.6, roleN);
        const eitherSolid = max(isSolid0, isSolidN);
        const bothSolid = min(isSolid0, isSolidN);

        const bgBoundary = abs(isSolid0.sub(isSolidN));
        const partDiff = smoothstep(0.0035, 0.006, abs(sn.b.sub(s0.b))).mul(bothSolid);
        const dn = solidDepth.sample(uvN).r;
        const slopeAllowance = float(0.004).div(nzSafe);
        const depthJumpM = max(float(0.0), abs(dn.sub(d0)).mul(depthSpanM).sub(slopeAllowance));
        const depthSil = smoothstep(0.006, 0.018, depthJumpM).mul(bothSolid);

        refSilEdge = max(refSilEdge, max(bgBoundary, max(partDiff, depthSil)).mul(eitherSolid));
      }

      let creaseEdge: any = float(0.0);
      for (const d of dirs) {
        const offsetPx = d.mul(1.9);
        const uvN = clamp(px.add(0.5).add(offsetPx).mul(invRes), vec2(0.0005), vec2(0.9995));
        const sn = solidOut.sample(uvN);
        const samePart = float(1.0).sub(smoothstep(0.002, 0.005, abs(sn.b.sub(s0.b))));
        const nn = normalize(solidNormal.sample(uvN).xyz);
        const nBreak = smoothstep(0.24, 0.55, float(1.0).sub(dot(n0, nn)));
        creaseEdge = max(creaseEdge, nBreak.mul(samePart).mul(isSolid0));
      }

      const creaseColor = mix(inkCrease, amberStroke, isHi0);
      canvasCol = mix(canvasCol, creaseColor, clamp(creaseEdge, 0.0, 1.0).mul(0.82));
      canvasCol = mix(canvasCol, inkCharcoal, clamp(refSilEdge, 0.0, 1.0).mul(float(1.0).sub(hiSilEdge)));
      canvasCol = mix(canvasCol, amberStroke, clamp(hiSilEdge, 0.0, 1.0));

      return vec4(canvasCol, float(1.0));
    })();

    post.outputNode = composeNode;
    post.needsUpdate = true;
    await post.renderAsync();

    const downCanvas = document.createElement('canvas');
    downCanvas.width = OUT_W;
    downCanvas.height = OUT_H;
    const dctx = downCanvas.getContext('2d')!;
    dctx.imageSmoothingEnabled = true;
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(this.renderer.domElement, 0, 0, OUT_W, OUT_H);
    const basePngDataUrl = downCanvas.toDataURL('image/png');

    const bodyM = car.bodyPivot.matrixWorld.clone();
    const toWorld = (pt: [number, number, number], space: 'body' | 'road'): THREE.Vector3 => {
      const v = new THREE.Vector3(pt[0], pt[1], pt[2]);
      if (space === 'body') v.applyMatrix4(bodyM);
      return v;
    };
    const projectPt = (worldPos: THREE.Vector3): [number, number] => {
      const ndc = worldPos.clone().project(camera);
      const x = (ndc.x * 0.5 + 0.5) * VIEW_W;
      const y = (-ndc.y * 0.5 + 0.5) * VIEW_H;
      return [Number(x.toFixed(2)), Number(y.toFixed(2))];
    };

    const projectedAnchors: Record<string, unknown> = {};
    const vectorLineParts: string[] = [];
    const badgeOverlayParts: string[] = [];

    if (payload.extraMarkers?.roadDatumY !== undefined) {
      const ry = payload.extraMarkers.roadDatumY;
      const pL = projectPt(new THREE.Vector3(-2.6, ry, 0));
      const pR = projectPt(new THREE.Vector3(2.6, ry, 0));
      vectorLineParts.push(
        `<line x1="${Math.max(24, Math.min(pL[0], pR[0]))}" y1="${pL[1]}" x2="${Math.min(616, Math.max(pL[0], pR[0]))}" y2="${pR[1]}" stroke="#1E2124" stroke-width="1.6" stroke-dasharray="8 4" />`,
      );
    }

    if (payload.streamlines) {
      for (const sl of payload.streamlines) {
        const pts = sl.points.map((p) => projectPt(toWorld(p, sl.space)));
        if (pts.length >= 2) {
          const d = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p[0]} ${p[1]}`).join(' ');
          vectorLineParts.push(
            `<path d="${d}" fill="none" stroke="#1D5FA7" stroke-opacity="0.55" stroke-width="1.35" stroke-dasharray="6 4" stroke-linecap="round" />`,
          );
        }
      }
    }

    if (payload.extraMarkers?.copCross) {
      const eCop = FRAME_EXTENSION_OFFSETS.aero_cop_road;
      const copW = new THREE.Vector3(
        slot.extension[eCop] ?? 0,
        (slot.extension[eCop + 1] ?? 0.25) + 0.12,
        slot.extension[eCop + 2] ?? 0,
      );
      const cp = projectPt(copW);
      projectedAnchors['cop'] = cp;
      vectorLineParts.push(
        `<circle cx="${cp[0]}" cy="${cp[1]}" r="8.5" fill="#FCE9A6" stroke="#C88A00" stroke-width="2" />`,
        `<path d="M${cp[0] - 8.5} ${cp[1]} H${cp[0] + 8.5} M${cp[0]} ${cp[1] - 8.5} V${cp[1] + 8.5}" stroke="#1E2124" stroke-width="1.5" />`,
      );
    }

    if (payload.extraMarkers?.cgMarker) {
      const eCg = FRAME_EXTENSION_OFFSETS.cg_world;
      const cgW = new THREE.Vector3(
        slot.extension[eCg] ?? 0,
        slot.extension[eCg + 1] ?? 0.3,
        slot.extension[eCg + 2] ?? 0,
      );
      const cp = projectPt(cgW);
      projectedAnchors['cg'] = cp;
      vectorLineParts.push(
        `<circle cx="${cp[0]}" cy="${cp[1]}" r="9" fill="#FCE9A6" stroke="#1E2124" stroke-width="1.8" />`,
        `<path d="M${cp[0]} ${cp[1]} L${cp[0] + 9} ${cp[1]} A9 9 0 0 1 ${cp[0]} ${cp[1] + 9} Z M${cp[0]} ${cp[1]} L${cp[0] - 9} ${cp[1]} A9 9 0 0 1 ${cp[0]} ${cp[1] - 9} Z" fill="#1E2124" />`,
      );
    }

    if (payload.extraMarkers?.contactPatchCorner !== undefined) {
      const ci = payload.extraMarkers.contactPatchCorner;
      const cOff = CORE_FRAME_OFFSETS.contact_road + ci * 3;
      const cw = new THREE.Vector3(
        slot.core[cOff] ?? 0,
        slot.core[cOff + 1] ?? 0,
        slot.core[cOff + 2] ?? 0,
      );
      const p0 = projectPt(cw.clone().add(new THREE.Vector3(-0.12, 0.004, -0.13)));
      const p1 = projectPt(cw.clone().add(new THREE.Vector3(0.12, 0.004, -0.13)));
      const p2 = projectPt(cw.clone().add(new THREE.Vector3(0.12, 0.004, 0.13)));
      const p3 = projectPt(cw.clone().add(new THREE.Vector3(-0.12, 0.004, 0.13)));
      vectorLineParts.push(
        `<polygon points="${p0.join(',')} ${p1.join(',')} ${p2.join(',')} ${p3.join(',')}" fill="#FCE9A6" fill-opacity="0.78" stroke="#C88A00" stroke-width="2.1" />`,
      );
    }

    for (const cal of payload.callouts) {
      const anc = projectPt(toWorld(cal.anchor, cal.space));
      projectedAnchors[cal.id] = anc;
      const clamped = clampBadgePos(cal.textPos[0], cal.textPos[1], cal.label, cal.align ?? 'middle');
      const tx = clamped[0];
      const ty = clamped[1];
      const elbowX = tx + (anc[0] > tx ? 14 : -14);
      const leaderPath = `M${anc[0]} ${anc[1]} L${elbowX} ${ty - 3} L${tx} ${ty - 3}`;
      vectorLineParts.push(
        `<path d="${leaderPath}" fill="none" stroke="#FAF8F2" stroke-width="3.4" stroke-linecap="round" />`,
        `<path d="${leaderPath}" fill="none" stroke="#52575C" stroke-width="1.1" stroke-dasharray="3.2 2.2" />`,
        `<circle cx="${anc[0]}" cy="${anc[1]}" r="3.6" fill="#FAF8F2" />`,
        `<circle cx="${anc[0]}" cy="${anc[1]}" r="2.4" fill="#1E2124" />`,
      );
      badgeOverlayParts.push(renderCalloutText(tx, ty, cal.label, cal.align ?? 'middle'));
    }

    for (const arr of payload.linearArrows) {
      const col = arr.role === 'input' ? '#C8372D' : '#1D5FA7';
      const p0 = projectPt(toWorld(arr.from, arr.space));
      const p1 = projectPt(toWorld(arr.to, arr.space));
      const ang = (Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180) / Math.PI;
      projectedAnchors[arr.id] = { from: p0, to: p1, angleDeg: Number(ang.toFixed(1)) };
      vectorLineParts.push(
        `<line x1="${p0[0]}" y1="${p0[1]}" x2="${p1[0]}" y2="${p1[1]}" stroke="#FAF8F2" stroke-width="5.8" stroke-linecap="round" />`,
        `<line x1="${p0[0]}" y1="${p0[1]}" x2="${p1[0]}" y2="${p1[1]}" stroke="${col}" stroke-width="2.6" stroke-linecap="round" />`,
        `<polygon points="-10.5,-5 1.8,0 -10.5,5" fill="#FAF8F2" stroke="#FAF8F2" stroke-width="2.4" transform="translate(${p1[0]}, ${p1[1]}) rotate(${ang.toFixed(1)})" />`,
        `<polygon points="-9.6,-4.5 1.3,0 -9.6,4.5" fill="${col}" transform="translate(${p1[0]}, ${p1[1]}) rotate(${ang.toFixed(1)})" />`,
      );
      if (arr.label) {
        const off = arr.labelOffset ?? [0, -16];
        const midX = (p0[0] + p1[0]) * 0.5;
        const midY = (p0[1] + p1[1]) * 0.5;
        const clamped = clampBadgePos(midX + off[0], midY + off[1], arr.label, 'middle');
        badgeOverlayParts.push(renderLabelBadge(clamped[0], clamped[1], arr.label, col, true));
      }
    }

    for (const arc of payload.arcArrows) {
      const col = arc.role === 'input' ? '#C8372D' : '#1D5FA7';
      const cW = toWorld(arc.center, arc.space);
      const axisLocal = new THREE.Vector3(...arc.axis).normalize();
      const upLocal = new THREE.Vector3(...arc.upHint).normalize();
      if (arc.space === 'body') {
        const q = car.bodyPivot.quaternion;
        axisLocal.applyQuaternion(q);
        upLocal.applyQuaternion(q);
      }
      const basisU = upLocal.clone().sub(axisLocal.clone().multiplyScalar(upLocal.dot(axisLocal))).normalize();
      const basisV = new THREE.Vector3().crossVectors(axisLocal, basisU).normalize();
      const steps = 28;
      const pts2d: [number, number][] = [];
      for (let s = 0; s <= steps; s += 1) {
        const deg = arc.startDeg + ((arc.endDeg - arc.startDeg) * s) / steps;
        const rad = (deg * Math.PI) / 180;
        const wp = cW
          .clone()
          .addScaledVector(basisU, Math.cos(rad) * arc.radius)
          .addScaledVector(basisV, Math.sin(rad) * arc.radius);
        pts2d.push(projectPt(wp));
      }
      const dPath = pts2d.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p[0]} ${p[1]}`).join(' ');
      const tip = pts2d[pts2d.length - 1]!;
      const prev = pts2d[pts2d.length - 3]!;
      const ang = (Math.atan2(tip[1] - prev[1], tip[0] - prev[0]) * 180) / Math.PI;
      const mid = pts2d[Math.floor(pts2d.length * 0.5)]!;
      projectedAnchors[arc.id] = { tip, mid, angleDeg: Number(ang.toFixed(1)) };
      vectorLineParts.push(
        `<path d="${dPath}" fill="none" stroke="#FAF8F2" stroke-width="5.8" stroke-linecap="round" stroke-linejoin="round" />`,
        `<path d="${dPath}" fill="none" stroke="${col}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />`,
        `<polygon points="-10.5,-5 1.8,0 -10.5,5" fill="#FAF8F2" stroke="#FAF8F2" stroke-width="2.4" transform="translate(${tip[0]}, ${tip[1]}) rotate(${ang.toFixed(1)})" />`,
        `<polygon points="-9.6,-4.5 1.3,0 -9.6,4.5" fill="${col}" transform="translate(${tip[0]}, ${tip[1]}) rotate(${ang.toFixed(1)})" />`,
      );
      if (arc.label) {
        const off = arc.labelOffset ?? [0, -16];
        const clamped = clampBadgePos(mid[0] + off[0], mid[1] + off[1], arc.label, 'middle');
        badgeOverlayParts.push(renderLabelBadge(clamped[0], clamped[1], arc.label, col, true));
      }
    }

    const overlaySvgMarkup = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VIEW_W} ${VIEW_H}" width="${OUT_W}" height="${OUT_H}">`,
      ...vectorLineParts,
      ...badgeOverlayParts,
      `</svg>`,
    ].join('\n');

    const standaloneSvgMarkup = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VIEW_W} ${VIEW_H}" width="${OUT_W}" height="${OUT_H}">`,
      `<defs><clipPath id="plateInnerClip"><rect x="10" y="32" width="620" height="296" /></clipPath></defs>`,
      `<path d="M0 0 H640 V360 H0 Z M10 32 V328 H630 V32 Z" fill="#FAF8F2" fill-rule="evenodd" />`,
      `<g clip-path="url(#plateInnerClip)">`,
      ...vectorLineParts,
      ...badgeOverlayParts,
      `</g>`,
      `<rect x="10" y="10" width="620" height="340" fill="none" stroke="#CFC8B8" stroke-width="1.1" />`,
      `<rect x="10" y="10" width="620" height="22" fill="#F4F1E8" stroke="#DCD6C8" stroke-width="1" />`,
      `<text x="18" y="24.5" font-family="${CJK_FONT_STACK}" font-size="10" font-weight="700" fill="#1E2124">${escapeXml(payload.drawingCode)} · ${escapeXml(payload.titleZh)}</text>`,
      `<text x="622" y="24.5" text-anchor="end" font-family="${CJK_FONT_STACK}" font-size="9.2" fill="#6E6A60">${escapeXml(payload.focusHintZh)}</text>`,
      `<rect x="10" y="328" width="620" height="22" fill="#F4F1E8" stroke="#DCD6C8" stroke-width="1" />`,
      `<text x="18" y="342.5" font-family="${CJK_FONT_STACK}" font-size="9.6" fill="#4A463E">${escapeXml(payload.captionZh)}</text>`,
      `<rect x="462" y="337.5" width="10" height="3" fill="#C88A00" />`,
      `<text x="475" y="342.2" font-family="${CJK_FONT_STACK}" font-size="8.8" fill="#57534A">目标件</text>`,
      `<rect x="520" y="337.5" width="10" height="3" fill="#C8372D" />`,
      `<text x="533" y="342.2" font-family="${CJK_FONT_STACK}" font-size="8.8" fill="#57534A">输入载</text>`,
      `<rect x="578" y="337.5" width="10" height="3" fill="#1D5FA7" />`,
      `<text x="591" y="342.2" font-family="${CJK_FONT_STACK}" font-size="8.8" fill="#57534A">反作用</text>`,
      `</svg>`,
    ].join('\n');

    const compCanvas = document.createElement('canvas');
    compCanvas.width = OUT_W;
    compCanvas.height = OUT_H;
    const cctx = compCanvas.getContext('2d')!;
    cctx.drawImage(downCanvas, 0, 0);

    const svgBlob = new Blob([standaloneSvgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const svgUrl = URL.createObjectURL(svgBlob);
    try {
      await new Promise<void>((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          cctx.drawImage(img, 0, 0, OUT_W, OUT_H);
          resolve();
        };
        img.onerror = () => reject(new Error('SVG overlay rasterization failed'));
        img.src = svgUrl;
      });
    } finally {
      URL.revokeObjectURL(svgUrl);
    }

    const annotatedPngDataUrl = compCanvas.toDataURL('image/png');

    ;(aoPass as any).dispose?.();
    ;(solidPass as any).dispose?.();
    ;(ghostPass as any).dispose?.();
    ;(post as any).dispose?.();
    for (const item of ownedDisposables) {
      item.dispose?.();
    }
    car.dispose();

    return {
      basePngDataUrl,
      annotatedPngDataUrl,
      overlaySvgMarkup,
      standaloneSvgMarkup,
      projectedAnchors,
    };
  }
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let measureCtx: CanvasRenderingContext2D | null = null;

function measureBadgeWidth(text: string, fontPx: number): number {
  if (!measureCtx && typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    measureCtx = c.getContext('2d');
  }
  if (measureCtx) {
    measureCtx.font = `700 ${fontPx}px ${CJK_FONT_STACK}`;
    return Math.max(36, Math.ceil(measureCtx.measureText(text).width) + 16);
  }
  let w = 16;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 255 ? fontPx * 1.04 : fontPx * 0.62;
  }
  return Math.max(36, Math.ceil(w));
}

function clampBadgePos(
  x: number,
  y: number,
  text: string,
  align: 'start' | 'middle' | 'end',
): [number, number] {
  const estW = measureBadgeWidth(text, 10);
  let cx = x;
  if (align === 'middle') {
    cx = Math.max(18 + estW * 0.5, Math.min(622 - estW * 0.5, x));
  } else if (align === 'start') {
    cx = Math.max(20, Math.min(620 - estW, x));
  } else {
    cx = Math.max(20 + estW, Math.min(620, x));
  }
  const cy = Math.max(50, Math.min(314, y));
  return [Number(cx.toFixed(1)), Number(cy.toFixed(1))];
}

function renderLabelBadge(x: number, y: number, text: string, color: string, bold: boolean): string {
  const estW = measureBadgeWidth(text, 10);
  return [
    `<rect x="${(x - estW * 0.5).toFixed(1)}" y="${(y - 11.5).toFixed(1)}" width="${estW.toFixed(1)}" height="16" rx="2" fill="#FAF8F2" fill-opacity="0.97" stroke="${color}" stroke-width="1.05" />`,
    `<text x="${x}" y="${y}" text-anchor="middle" font-family="${CJK_FONT_STACK}" font-size="10" font-weight="${bold ? '700' : '600'}" fill="${color}">${escapeXml(text)}</text>`,
  ].join('');
}

function renderCalloutText(
  x: number,
  y: number,
  text: string,
  align: 'start' | 'middle' | 'end',
): string {
  const estW = measureBadgeWidth(text, 9.8);
  const rx = align === 'start' ? x - 7 : align === 'end' ? x - estW + 7 : x - estW * 0.5;
  return [
    `<rect x="${rx.toFixed(1)}" y="${(y - 11.2).toFixed(1)}" width="${estW.toFixed(1)}" height="15.6" rx="1.5" fill="#FAF8F2" fill-opacity="0.97" stroke="#C88A00" stroke-opacity="0.65" stroke-width="0.95" />`,
    `<text x="${x}" y="${y}" text-anchor="${align}" font-family="${CJK_FONT_STACK}" font-size="9.8" font-weight="700" fill="#1E2124">${escapeXml(text)}</text>`,
  ].join('');
}

const app = new ManuscriptBakerApp();
(window as any).__SKETCH_BAKER__ = {
  ready: false,
  backend: null as string | null,
  error: null as string | null,
  bakePlate: (p: PlatePayload) => app.bakePlate(p),
};

app
  .init()
  .then((backend) => {
    (window as any).__SKETCH_BAKER__.backend = backend;
    (window as any).__SKETCH_BAKER__.ready = true;
  })
  .catch((err) => {
    (window as any).__SKETCH_BAKER__.error = String(err?.stack || err);
  });

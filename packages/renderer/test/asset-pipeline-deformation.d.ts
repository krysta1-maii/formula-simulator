// Ambient declaration for asset-pipeline reference deformation module imported by renderer unit tests.
declare module '*asset-pipeline/src/deformation.mjs' {
  export interface RefDims {
    readonly wb: number;
    readonly tf: number;
    readonly tr: number;
    readonly rw: number;
    readonly twf: number;
    readonly twr: number;
    readonly [key: string]: number;
  }

  export interface Vec3Obj {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }

  export interface Vec4Obj extends Vec3Obj {
    readonly w?: number;
  }

  export interface DualZoneAnchorMeta {
    readonly refX: number;
    readonly refY: number;
    readonly refAbsZ: number;
    readonly floorRefAbsZ?: number;
    readonly zInsetM?: number;
    readonly zone: string;
    readonly rule: string;
  }

  export interface DualZoneMeta {
    readonly mode: 'dual-anchor-sweep';
    readonly primaryZone: string;
    readonly primaryZoneId: number;
    readonly secondaryZone: string;
    readonly secondaryZoneId: number;
    readonly weightAttribute: string;
    readonly weightComponentType: number;
    readonly anchors: {
      readonly stayA: DualZoneAnchorMeta;
      readonly stayB: DualZoneAnchorMeta;
    };
    readonly frameRule: string;
    readonly positionFormula: string;
    readonly normalFormula: string;
    readonly tangentFormula: string;
  }

  export const REF_DIMS: RefDims;
  export const ZONE_IDS: Readonly<Record<string, number>>;
  export const SPECIAL_ZONE_IDS: Readonly<Record<string, number>>;
  export const ZONE_NAMES: readonly string[];

  export function rearSpanScaleForDims(input?: Partial<RefDims>): number;
  export function deformPoint(
    zone: string,
    point: readonly [number, number, number],
    dims?: Partial<RefDims>,
  ): Vec3Obj;
  export function deformNormal(
    zone: string,
    normal: readonly [number, number, number],
    point: readonly [number, number, number],
    dims?: Partial<RefDims>,
  ): Vec3Obj;
  export function deformTangent(
    zone: string,
    tangent: readonly [number, number, number, number],
    normal: readonly [number, number, number],
    point: readonly [number, number, number],
    dims?: Partial<RefDims>,
  ): Vec4Obj;
  export function deformRearWingFlapLocalToWorld(
    point: readonly [number, number, number],
    dims?: Partial<RefDims>,
    aeroAngle?: number,
  ): Vec3Obj;
  export function buildRearFloorStaysDualZoneMeta(stayBRefAbsZ: number): DualZoneMeta;
  export function deformRearFloorStayPoint(
    point: readonly [number, number, number],
    weight: number,
    dims?: Partial<RefDims>,
    dualZoneMeta?: DualZoneMeta,
  ): Vec3Obj;
}

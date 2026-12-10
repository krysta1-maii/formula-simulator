import type { PhysicsInputV1, SubsystemId, TrackGeometrySnapshot } from '@fs01/protocol';

export type PartRoleCode = 0 | 1 | 2 | 3;

export interface LinearArrow3D {
  readonly id: string;
  readonly role: 'input' | 'reaction';
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly space: 'body' | 'road';
  readonly label?: string;
  readonly labelOffset?: [number, number];
}

export interface ArcArrow3D {
  readonly id: string;
  readonly role: 'input' | 'reaction';
  readonly center: [number, number, number];
  readonly axis: [number, number, number];
  readonly upHint: [number, number, number];
  readonly radius: number;
  readonly startDeg: number;
  readonly endDeg: number;
  readonly space: 'body' | 'road';
  readonly label?: string;
  readonly labelOffset?: [number, number];
}

export interface Callout3D {
  readonly id: string;
  readonly anchor: [number, number, number];
  readonly space: 'body' | 'road';
  readonly textPos: [number, number];
  readonly label: string;
  readonly align?: 'start' | 'middle' | 'end';
}

export interface Streamline3D {
  readonly id: string;
  readonly points: [number, number, number][];
  readonly space: 'body' | 'road';
}

export interface PlateRoleAssignment {
  readonly shells: Record<string, PartRoleCode>;
  readonly proceduralFlapsFront: PartRoleCode;
  readonly proceduralFlapsRear: PartRoleCode;
  readonly proceduralCockpit: PartRoleCode;
  readonly proceduralPlank: PartRoleCode;
  readonly steeringWheel: PartRoleCode;
  readonly tyres: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly rims: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly rotors: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly caliper: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly uprightCarrier: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly brakeDrum: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly wishbones: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly pushPullRods: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly tieRods: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly halfShafts: [PartRoleCode, PartRoleCode];
  readonly torsionBars: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly arbBars: [PartRoleCode, PartRoleCode];
  readonly arbBladesAndLinks: [PartRoleCode, PartRoleCode];
  readonly dampers: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly bumpStops: [PartRoleCode, PartRoleCode, PartRoleCode, PartRoleCode];
  readonly dialsFront: PartRoleCode;
  readonly dialsRear: PartRoleCode;
  readonly internalFrontRocker: PartRoleCode;
  readonly internalFrontClamp: PartRoleCode;
  readonly internalFrontDamperBoss: PartRoleCode;
  readonly internalFrontArbBearing: PartRoleCode;
  readonly internalFrontSteering: PartRoleCode;
  readonly internalRearRocker: PartRoleCode;
  readonly internalRearClamp: PartRoleCode;
  readonly internalRearDamperBoss: PartRoleCode;
  readonly internalRearArbBearing: PartRoleCode;
  readonly internalRearDiff: PartRoleCode;
}

export interface PlateExtraMarkers {
  readonly copCross?: boolean;
  readonly cgMarker?: boolean;
  readonly roadDatumY?: number;
  readonly contactPatchCorner?: 0 | 1 | 2 | 3;
}

export interface PlatePayload {
  readonly id: string;
  readonly subsystemId: SubsystemId;
  readonly drawingCode: string;
  readonly titleZh: string;
  readonly focusHintZh: string;
  readonly captionZh: string;
  readonly input: PhysicsInputV1;
  readonly trackGeometry: TrackGeometrySnapshot;
  readonly core: number[];
  readonly extension: number[];
  readonly camera: {
    readonly position: [number, number, number];
    readonly target: [number, number, number];
    readonly orthoHeight: number;
    readonly near: number;
    readonly far: number;
  };
  readonly roles: PlateRoleAssignment;
  readonly linearArrows: LinearArrow3D[];
  readonly arcArrows: ArcArrow3D[];
  readonly callouts: Callout3D[];
  readonly streamlines?: Streamline3D[];
  readonly extraMarkers?: PlateExtraMarkers;
}

export interface BakePlateResult {
  readonly basePngDataUrl: string;
  readonly annotatedPngDataUrl: string;
  readonly overlaySvgMarkup: string;
  readonly standaloneSvgMarkup: string;
  readonly projectedAnchors: Record<string, unknown>;
}

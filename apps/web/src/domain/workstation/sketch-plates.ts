import {
  SUBSYSTEM_IDS,
  SUBSYSTEM_REGISTRY,
  type SubsystemId,
} from '@fs01/protocol';

export type SketchPlateMode = 'placeholder' | 'video-loop';

export interface SketchPaletteSpec {
  readonly paper: '#FAF8F2';
  readonly gridLine: '#E6E1D5';
  readonly ink: '#1E2124';
  readonly hatching: '#6B7075';
  readonly highlightStroke: '#C88A00';
  readonly highlightFill: '#FCE9A6';
  readonly forceInput: '#C8372D';
  readonly forceReaction: '#1D5FA7';
}

export const SKETCH_PLATE_PALETTE: Readonly<SketchPaletteSpec> = Object.freeze({
  paper: '#FAF8F2',
  gridLine: '#E6E1D5',
  ink: '#1E2124',
  hatching: '#6B7075',
  highlightStroke: '#C88A00',
  highlightFill: '#FCE9A6',
  forceInput: '#C8372D',
  forceReaction: '#1D5FA7',
});

export interface SketchPathPrimitive {
  readonly id: string;
  readonly d: string;
  readonly strokeWidth: number;
  readonly dashed?: boolean;
  readonly hatched?: boolean;
  readonly filled?: boolean;
  readonly opacity?: number;
}

export interface SketchArrowPrimitive {
  readonly id: string;
  readonly kind: 'linear' | 'arc';
  readonly role: 'input' | 'reaction';
  /** SVG path string describing the arrow shaft/arc in the 640x360 blueprint frame. */
  readonly d: string;
  /** Tip coordinate and tangent angle (degrees) for crisp arrowhead rendering. */
  readonly tip: readonly [number, number];
  readonly tipAngleDeg: number;
  readonly label: string;
  readonly labelPos: readonly [number, number];
  /** Animation hint for M5 placeholder motion (`pulse`, `oscillate`, `flow`). */
  readonly motion: 'pulse' | 'oscillate' | 'flow';
}

export interface SketchCalloutAnnotation {
  readonly id: string;
  readonly anchor: readonly [number, number];
  readonly textPos: readonly [number, number];
  readonly label: string;
}

export interface SketchBlueprintPlaceholderSpec {
  readonly viewBox: '0 0 640 360';
  readonly paperColor: '#FAF8F2';
  readonly gridSpacingPx: number;
  readonly referenceGeometry: readonly SketchPathPrimitive[];
  readonly highlightGeometry: readonly SketchPathPrimitive[];
  readonly forceArrows: readonly SketchArrowPrimitive[];
  readonly callouts: readonly SketchCalloutAnnotation[];
}

export interface SketchPlateDescriptor {
  readonly subsystemId: SubsystemId;
  readonly drawingCode: string;
  readonly mode: SketchPlateMode;
  readonly title: string;
  readonly titleEn: string;
  readonly physicsSummary: string;
  readonly parameterHint: string;
  readonly placeholder: SketchBlueprintPlaceholderSpec;
  readonly videoSrc?: string;
  readonly posterSrc?: string;
}

export interface SketchPlatePlaybackState {
  readonly subsystemId: SubsystemId;
  readonly drawingCode: string;
  readonly requestedMode: SketchPlateMode;
  readonly effectiveMode: SketchPlateMode;
  readonly videoSrc: string | null;
  readonly videoFailed: boolean;
  readonly errorReason: string | null;
}

function freezeBlueprint(spec: Omit<SketchBlueprintPlaceholderSpec, 'viewBox' | 'paperColor' | 'gridSpacingPx'>): SketchBlueprintPlaceholderSpec {
  return Object.freeze({
    viewBox: '0 0 640 360',
    paperColor: '#FAF8F2',
    gridSpacingPx: 24,
    referenceGeometry: Object.freeze(spec.referenceGeometry.map((p) => Object.freeze(p))),
    highlightGeometry: Object.freeze(spec.highlightGeometry.map((p) => Object.freeze(p))),
    forceArrows: Object.freeze(spec.forceArrows.map((a) => Object.freeze(a))),
    callouts: Object.freeze(spec.callouts.map((c) => Object.freeze(c))),
  });
}

function definePlate(input: {
  subsystemId: SubsystemId;
  drawingCode: string;
  physicsSummary: string;
  parameterHint: string;
  placeholder: Omit<SketchBlueprintPlaceholderSpec, 'viewBox' | 'paperColor' | 'gridSpacingPx'>;
  videoSrc?: string;
  posterSrc?: string;
}): SketchPlateDescriptor {
  const meta = SUBSYSTEM_REGISTRY[input.subsystemId];
  const mode: SketchPlateMode = input.videoSrc ? 'video-loop' : 'placeholder';
  return Object.freeze({
    subsystemId: input.subsystemId,
    drawingCode: input.drawingCode,
    mode,
    title: meta.labelZh,
    titleEn: meta.labelEn,
    physicsSummary: input.physicsSummary,
    parameterHint: input.parameterHint,
    placeholder: freezeBlueprint(input.placeholder),
    ...(input.videoSrc ? { videoSrc: input.videoSrc } : {}),
    ...(input.posterSrc ? { posterSrc: input.posterSrc } : {}),
  });
}

export const SKETCH_PLATE_REGISTRY: Readonly<Record<SubsystemId, SketchPlateDescriptor>> = Object.freeze({
  chassisAndDrivetrain: definePlate({
    subsystemId: 'chassisAndDrivetrain',
    drawingCode: 'FS01-SK-01',
    physicsSummary: '轴距、轮距与转动惯量决定俯仰/横摆力臂与驱动扭矩传递响应',
    parameterHint: '轴距 L · 前后轮距 Tf/Tr · 转动惯量比 · 峰值驱动扭矩',
    placeholder: {
      referenceGeometry: [
        { id: 'wheel-fl', d: 'M126 78 h64 v30 h-64 Z', strokeWidth: 1.4, hatched: true },
        { id: 'wheel-fr', d: 'M126 252 h64 v30 h-64 Z', strokeWidth: 1.4, hatched: true },
        { id: 'wheel-rl', d: 'M450 74 h72 v34 h-72 Z', strokeWidth: 1.4, hatched: true },
        { id: 'wheel-rr', d: 'M450 252 h72 v34 h-72 Z', strokeWidth: 1.4, hatched: true },
        { id: 'axle-f', d: 'M158 108 V252', strokeWidth: 1.2, dashed: true },
        { id: 'axle-r', d: 'M486 108 V252', strokeWidth: 1.2, dashed: true },
      ],
      highlightGeometry: [
        { id: 'monocoque', d: 'M116 180 L196 146 L420 138 L508 158 V202 L420 222 L196 214 Z', strokeWidth: 2.6, filled: true },
        { id: 'drivetrain-spine', d: 'M360 166 H488 V194 H360 Z', strokeWidth: 2.2, filled: true },
        { id: 'wheelbase-dim', d: 'M158 308 H486', strokeWidth: 1.8 },
      ],
      forceArrows: [
        { id: 'drive-fx', kind: 'linear', role: 'input', d: 'M486 180 H388', tip: [388, 180], tipAngleDeg: 180, label: 'T_drive', labelPos: [420, 162], motion: 'flow' },
        { id: 'yaw-inertia', kind: 'arc', role: 'reaction', d: 'M278 130 A56 56 0 0 1 350 130', tip: [350, 130], tipAngleDeg: 35, label: 'I_zz', labelPos: [314, 108], motion: 'oscillate' },
      ],
      callouts: [
        { id: 'wb', anchor: [322, 308], textPos: [322, 330], label: 'L (WHEELBASE)' },
        { id: 'tr', anchor: [486, 180], textPos: [544, 180], label: 'T_R / DIFF' },
      ],
    },
  }),

  frontTorsion: definePlate({
    subsystemId: 'frontTorsion',
    drawingCode: 'FS01-SK-02',
    physicsSummary: '前同轴扭杆借摇臂把车轮垂向跳动转为扭转储能，主导前轴轮心率与俯仰支撑',
    parameterHint: '前轮心刚度 wheelRateF (N/mm)',
    placeholder: {
      referenceGeometry: [
        { id: 'bulkhead', d: 'M124 88 H516 V278 H124 Z', strokeWidth: 1.2, dashed: true },
        { id: 'pushrod-l', d: 'M96 254 L208 158', strokeWidth: 1.5 },
        { id: 'pushrod-r', d: 'M544 254 L432 158', strokeWidth: 1.5 },
        { id: 'clamp-body', d: 'M294 134 H346 V224 H294 Z', strokeWidth: 1.4, hatched: true },
      ],
      highlightGeometry: [
        { id: 'torsion-l', d: 'M198 168 H294 V192 H198 Z', strokeWidth: 2.8, filled: true },
        { id: 'torsion-r', d: 'M346 168 H442 V192 H346 Z', strokeWidth: 2.8, filled: true },
        { id: 'rocker-l', d: 'M178 134 L214 152 L202 204 L164 176 Z', strokeWidth: 2.4, filled: true },
        { id: 'rocker-r', d: 'M462 134 L426 152 L438 204 L476 176 Z', strokeWidth: 2.4, filled: true },
      ],
      forceArrows: [
        { id: 'push-in', kind: 'linear', role: 'input', d: 'M116 238 L184 180', tip: [184, 180], tipAngleDeg: -40, label: 'F_push', labelPos: [120, 198], motion: 'pulse' },
        { id: 'torque-react', kind: 'arc', role: 'reaction', d: 'M256 146 A34 34 0 1 1 256 214', tip: [256, 214], tipAngleDeg: 145, label: 'M_tor', labelPos: [252, 130], motion: 'oscillate' },
      ],
      callouts: [
        { id: 'bar', anchor: [246, 180], textPos: [246, 260], label: 'COAXIAL TORSION BAR (F)' },
        { id: 'clamp', anchor: [320, 134], textPos: [320, 74], label: 'SPLINE CLAMP' },
      ],
    },
  }),

  rearTorsion: definePlate({
    subsystemId: 'rearTorsion',
    drawingCode: 'FS01-SK-03',
    physicsSummary: '后同轴扭杆布置于变速箱壳体两侧，平衡加速蹲坐、后轴机械抓地与高速扩散器姿态',
    parameterHint: '后轮心刚度 wheelRateR (N/mm)',
    placeholder: {
      referenceGeometry: [
        { id: 'gearbox', d: 'M246 84 H394 L426 266 H214 Z', strokeWidth: 1.4, hatched: true },
        { id: 'pullrod-l', d: 'M102 126 L224 226', strokeWidth: 1.5 },
        { id: 'pullrod-r', d: 'M538 126 L416 226', strokeWidth: 1.5 },
      ],
      highlightGeometry: [
        { id: 'rear-bar-l', d: 'M218 196 H298 V220 H218 Z', strokeWidth: 2.8, filled: true },
        { id: 'rear-bar-r', d: 'M342 196 H422 V220 H342 Z', strokeWidth: 2.8, filled: true },
        { id: 'bellcrank-l', d: 'M186 184 L232 204 L212 246 L176 224 Z', strokeWidth: 2.4, filled: true },
        { id: 'bellcrank-r', d: 'M454 184 L408 204 L428 246 L464 224 Z', strokeWidth: 2.4, filled: true },
      ],
      forceArrows: [
        { id: 'pull-in', kind: 'linear', role: 'input', d: 'M214 218 L128 148', tip: [128, 148], tipAngleDeg: -140, label: 'F_pull', labelPos: [130, 186], motion: 'pulse' },
        { id: 'rear-torque', kind: 'arc', role: 'reaction', d: 'M382 174 A32 32 0 1 0 382 240', tip: [382, 240], tipAngleDeg: 35, label: 'M_tor(R)', labelPos: [386, 158], motion: 'oscillate' },
      ],
      callouts: [
        { id: 'rbar', anchor: [320, 208], textPos: [320, 298], label: 'REAR TORSION ASSEMBLY' },
      ],
    },
  }),

  frontArb: definePlate({
    subsystemId: 'frontArb',
    drawingCode: 'FS01-SK-04',
    physicsSummary: '前 U 型防倾杆仅在左右轮反相跳动时受扭，决定前轴侧倾刚度占比与入弯指向性',
    parameterHint: '前防倾杆刚度 arbFront (N/mm)',
    placeholder: {
      referenceGeometry: [
        { id: 'front-chassis', d: 'M158 100 H482 V258 H158 Z', strokeWidth: 1.2, dashed: true },
        { id: 'drop-link-l', d: 'M162 244 V178', strokeWidth: 1.5 },
        { id: 'drop-link-r', d: 'M478 244 V178', strokeWidth: 1.5 },
        { id: 'bearing-l', d: 'M232 132 H256 V164 H232 Z', strokeWidth: 1.4, hatched: true },
        { id: 'bearing-r', d: 'M384 132 H408 V164 H384 Z', strokeWidth: 1.4, hatched: true },
      ],
      highlightGeometry: [
        { id: 'u-bar', d: 'M162 182 L182 148 H458 L478 182', strokeWidth: 4.0, filled: false },
        { id: 'blade-l', d: 'M154 176 H178 V194 H154 Z', strokeWidth: 2.2, filled: true },
        { id: 'blade-r', d: 'M462 176 H486 V194 H462 Z', strokeWidth: 2.2, filled: true },
      ],
      forceArrows: [
        { id: 'roll-up', kind: 'linear', role: 'input', d: 'M134 246 V178', tip: [134, 178], tipAngleDeg: -90, label: '+Δz_L', labelPos: [92, 212], motion: 'oscillate' },
        { id: 'roll-down', kind: 'linear', role: 'reaction', d: 'M506 178 V246', tip: [506, 246], tipAngleDeg: 90, label: '-Δz_R', labelPos: [520, 212], motion: 'oscillate' },
      ],
      callouts: [
        { id: 'arb-f', anchor: [320, 148], textPos: [320, 92], label: 'FRONT U-BAR & BLADE' },
      ],
    },
  }),

  rearArb: definePlate({
    subsystemId: 'rearArb',
    drawingCode: 'FS01-SK-05',
    physicsSummary: '后防倾杆调节后轴横向载荷转移比例，直接控制中高速弯转向过度/不足平衡',
    parameterHint: '后防倾杆刚度 arbRear (N/mm)',
    placeholder: {
      referenceGeometry: [
        { id: 'rear-bulkhead', d: 'M180 96 H460 V256 H180 Z', strokeWidth: 1.2, dashed: true },
        { id: 'link-l', d: 'M192 252 V190', strokeWidth: 1.5 },
        { id: 'link-r', d: 'M448 252 V190', strokeWidth: 1.5 },
      ],
      highlightGeometry: [
        { id: 'rear-u-bar', d: 'M192 192 L214 152 H426 L448 192', strokeWidth: 4.0, filled: false },
        { id: 't-bar-center', d: 'M302 140 H338 V164 H302 Z', strokeWidth: 2.2, filled: true },
      ],
      forceArrows: [
        { id: 'rear-roll-l', kind: 'linear', role: 'input', d: 'M162 246 V186', tip: [162, 186], tipAngleDeg: -90, label: 'F_RL', labelPos: [122, 218], motion: 'oscillate' },
        { id: 'rear-roll-r', kind: 'linear', role: 'reaction', d: 'M478 186 V246', tip: [478, 246], tipAngleDeg: 90, label: 'F_RR', labelPos: [494, 218], motion: 'oscillate' },
      ],
      callouts: [
        { id: 'arb-r', anchor: [320, 152], textPos: [320, 92], label: 'REAR ANTI-ROLL BAR' },
      ],
    },
  }),

  frontDamper: definePlate({
    subsystemId: 'frontDamper',
    drawingCode: 'FS01-SK-06',
    physicsSummary: '前液压减振筒按活塞速度耗散冲击能量，抑制压路肩弹跳与重刹点头超调',
    parameterHint: '前阻尼比 dampingF (ζ)',
    placeholder: {
      referenceGeometry: [
        { id: 'mount-l', d: 'M144 162 H178 V198 H144 Z', strokeWidth: 1.4, hatched: true },
        { id: 'mount-r', d: 'M462 162 H496 V198 H462 Z', strokeWidth: 1.4, hatched: true },
        { id: 'rod', d: 'M348 174 H462 V186 H348 Z', strokeWidth: 1.6 },
      ],
      highlightGeometry: [
        { id: 'cylinder', d: 'M178 144 H364 V216 H178 Z', strokeWidth: 2.6, filled: true },
        { id: 'piston', d: 'M298 148 H326 V212 H298 Z', strokeWidth: 2.4, filled: true },
        { id: 'reservoir', d: 'M208 228 H328 V254 H208 Z', strokeWidth: 2.0, filled: true },
      ],
      forceArrows: [
        { id: 'vel-in', kind: 'linear', role: 'input', d: 'M454 134 H362', tip: [362, 134], tipAngleDeg: 180, label: 'v_bump', labelPos: [406, 118], motion: 'oscillate' },
        { id: 'damp-react', kind: 'linear', role: 'reaction', d: 'M228 134 H314', tip: [314, 134], tipAngleDeg: 0, label: 'F_d = c·v', labelPos: [256, 118], motion: 'pulse' },
      ],
      callouts: [
        { id: 'valve', anchor: [312, 180], textPos: [312, 294], label: 'HYDRAULIC VALVE STACK (F)' },
      ],
    },
  }),

  rearDamper: definePlate({
    subsystemId: 'rearDamper',
    drawingCode: 'FS01-SK-07',
    physicsSummary: '后液压减振筒控制出弯牵引载荷建立速率与高速起伏后的车身收敛速度',
    parameterHint: '后阻尼比 dampingR (ζ)',
    placeholder: {
      referenceGeometry: [
        { id: 'rmount-l', d: 'M152 162 H184 V198 H152 Z', strokeWidth: 1.4, hatched: true },
        { id: 'rmount-r', d: 'M456 162 H488 V198 H456 Z', strokeWidth: 1.4, hatched: true },
        { id: 'rrod', d: 'M344 174 H456 V186 H344 Z', strokeWidth: 1.6 },
      ],
      highlightGeometry: [
        { id: 'rcylinder', d: 'M184 146 H358 V214 H184 Z', strokeWidth: 2.6, filled: true },
        { id: 'rpiston', d: 'M278 150 H308 V210 H278 Z', strokeWidth: 2.4, filled: true },
        { id: 'rshim', d: 'M218 228 H338 V252 H218 Z', strokeWidth: 2.0, filled: true },
      ],
      forceArrows: [
        { id: 'rvel-in', kind: 'linear', role: 'input', d: 'M446 134 H358', tip: [358, 134], tipAngleDeg: 180, label: 'v_rebound', labelPos: [398, 118], motion: 'oscillate' },
        { id: 'rdamp-react', kind: 'linear', role: 'reaction', d: 'M222 134 H304', tip: [304, 134], tipAngleDeg: 0, label: 'F_d(R)', labelPos: [256, 118], motion: 'pulse' },
      ],
      callouts: [
        { id: 'rvalve', anchor: [292, 180], textPos: [292, 294], label: 'REAR HYDRAULIC DAMPER' },
      ],
    },
  }),

  rideAndBumpStop: definePlate({
    subsystemId: 'rideAndBumpStop',
    drawingCode: 'FS01-SK-08',
    physicsSummary: '静态车高与限位块间隙共同决定底板俯仰角、地效边界与触底刚度跃变点',
    parameterHint: '前/后静态车高 rideHeightF/R · 前/后限位间隙 bumpStopGapF/R (mm)',
    placeholder: {
      referenceGeometry: [
        { id: 'road-datum', d: 'M72 284 H568', strokeWidth: 2.0 },
        { id: 'road-hatch', d: 'M92 284 L78 302 M132 284 L118 302 M172 284 L158 302 M212 284 L198 302 M252 284 L238 302 M292 284 L278 302 M332 284 L318 302 M372 284 L358 302 M412 284 L398 302 M452 284 L438 302 M492 284 L478 302 M532 284 L518 302', strokeWidth: 1.0 },
        { id: 'car-silhouette', d: 'M126 226 L186 176 H430 L516 206 V218', strokeWidth: 1.4, dashed: true },
      ],
      highlightGeometry: [
        { id: 'plank', d: 'M136 228 L508 210 L510 222 L138 240 Z', strokeWidth: 2.6, filled: true },
        { id: 'bumpstop-f', d: 'M186 156 H222 V192 H186 Z', strokeWidth: 2.2, filled: true },
        { id: 'bumpstop-r', d: 'M436 146 H472 V182 H436 Z', strokeWidth: 2.2, filled: true },
      ],
      forceArrows: [
        { id: 'rh-f-arrow', kind: 'linear', role: 'input', d: 'M152 282 V240', tip: [152, 240], tipAngleDeg: -90, label: 'RH_F', labelPos: [108, 264], motion: 'pulse' },
        { id: 'rh-r-arrow', kind: 'linear', role: 'reaction', d: 'M492 282 V222', tip: [492, 222], tipAngleDeg: -90, label: 'RH_R', labelPos: [510, 256], motion: 'pulse' },
      ],
      callouts: [
        { id: 'gap', anchor: [204, 174], textPos: [204, 114], label: 'BUMP-STOP GAP (mm)' },
        { id: 'rake', anchor: [324, 224], textPos: [324, 114], label: 'FLOOR PLANK & RAKE' },
      ],
    },
  }),

  aeroWings: definePlate({
    subsystemId: 'aeroWings',
    drawingCode: 'FS01-SK-09',
    physicsSummary: '翼片迎角与压力中心 CoP 决定随车速平方增长的垂向下压力及前后轴气动分配',
    parameterHint: '气动下压力等级 aeroLevel · 压力中心前占比 aeroBalance · ClA / CdA',
    placeholder: {
      referenceGeometry: [
        { id: 'body-outline', d: 'M140 218 L244 176 H442 L488 188 V226 H140 Z', strokeWidth: 1.3, dashed: true },
        { id: 'stream-1', d: 'M62 128 C164 128, 214 146, 336 142 C432 140, 494 114, 578 104', strokeWidth: 1.1, dashed: true },
        { id: 'stream-2', d: 'M62 162 C156 164, 218 176, 332 174 C434 172, 496 154, 578 142', strokeWidth: 1.1, dashed: true },
      ],
      highlightGeometry: [
        { id: 'front-wing', d: 'M98 206 C132 204, 162 214, 180 228 L166 236 C144 226, 120 220, 96 220 Z', strokeWidth: 2.6, filled: true },
        { id: 'rear-wing', d: 'M454 112 C494 110, 524 124, 542 146 L526 156 C504 142, 480 132, 452 132 Z', strokeWidth: 2.6, filled: true },
        { id: 'cop-marker', d: 'M298 190 L314 190 M306 182 L306 198', strokeWidth: 2.4 },
      ],
      forceArrows: [
        { id: 'downforce', kind: 'linear', role: 'input', d: 'M306 96 V180', tip: [306, 180], tipAngleDeg: 90, label: 'F_down (½ρv²ClA)', labelPos: [322, 118], motion: 'flow' },
        { id: 'drag', kind: 'linear', role: 'reaction', d: 'M176 152 H262', tip: [262, 152], tipAngleDeg: 0, label: 'F_drag', labelPos: [182, 140], motion: 'flow' },
      ],
      callouts: [
        { id: 'cop', anchor: [306, 198], textPos: [306, 278], label: 'CENTER OF PRESSURE (CoP)' },
      ],
    },
  }),

  massAndCg: definePlate({
    subsystemId: 'massAndCg',
    drawingCode: 'FS01-SK-10',
    physicsSummary: '整备干重、油量与三维质心位置主导静载分配及加减速/过弯的惯性载荷转移幅值',
    parameterHint: '干重 dryMass · 油量 fuelMass · 前轴配重 % · 质心高 cgHeight · 横向偏置',
    placeholder: {
      referenceGeometry: [
        { id: 'side-chassis', d: 'M106 238 H534 L506 172 H178 Z', strokeWidth: 1.3, dashed: true },
        { id: 'front-hub', d: 'M162 238 A38 38 0 1 0 162.1 238 Z', strokeWidth: 1.4, hatched: true },
        { id: 'rear-hub', d: 'M478 238 A38 38 0 1 0 478.1 238 Z', strokeWidth: 1.4, hatched: true },
        { id: 'ground', d: 'M72 276 H568', strokeWidth: 1.8 },
      ],
      highlightGeometry: [
        { id: 'fuel-cell', d: 'M286 172 H374 V234 H286 Z', strokeWidth: 2.4, filled: true },
        { id: 'cg-circle', d: 'M330 184 A18 18 0 1 0 330.1 184 Z', strokeWidth: 2.8, filled: true },
        { id: 'cg-cross', d: 'M304 202 H356 M330 176 V228', strokeWidth: 2.2 },
      ],
      forceArrows: [
        { id: 'mg', kind: 'linear', role: 'input', d: 'M330 202 V270', tip: [330, 270], tipAngleDeg: 90, label: 'm·g', labelPos: [344, 250], motion: 'pulse' },
        { id: 'inertial', kind: 'linear', role: 'reaction', d: 'M330 202 H428', tip: [428, 202], tipAngleDeg: 0, label: 'm·a_x', labelPos: [396, 188], motion: 'oscillate' },
      ],
      callouts: [
        { id: 'hcg', anchor: [330, 202], textPos: [216, 134], label: 'CG HEIGHT & F/R SPLIT' },
      ],
    },
  }),

  brakesAndTires: definePlate({
    subsystemId: 'brakesAndTires',
    drawingCode: 'FS01-SK-11',
    physicsSummary: '轮胎配方与宽度设定摩擦圆附着包络，制动分配决定重刹时前后轴抱死裕度',
    parameterHint: '轮胎配方 C1/C3/C5/Inter · 轮径/胎宽 · 制动偏置 brakeBias · 最大制动力矩',
    placeholder: {
      referenceGeometry: [
        { id: 'tire-outer', d: 'M320 68 A112 112 0 1 0 320.1 68 Z', strokeWidth: 1.8, hatched: true },
        { id: 'rim-inner', d: 'M320 112 A68 68 0 1 0 320.1 112 Z', strokeWidth: 1.4 },
        { id: 'contact-patch', d: 'M228 292 H412', strokeWidth: 2.2 },
      ],
      highlightGeometry: [
        { id: 'brake-rotor', d: 'M320 124 A56 56 0 1 0 320.1 124 Z', strokeWidth: 2.6, filled: true },
        { id: 'caliper', d: 'M354 148 L398 134 L406 218 L358 214 Z', strokeWidth: 2.8, filled: true },
        { id: 'patch-zone', d: 'M274 282 H366 V294 H274 Z', strokeWidth: 2.4, filled: true },
      ],
      forceArrows: [
        { id: 'brake-torque', kind: 'arc', role: 'input', d: 'M286 118 A66 66 0 0 0 264 214', tip: [264, 214], tipAngleDeg: 112, label: 'T_brake', labelPos: [188, 170], motion: 'pulse' },
        { id: 'tire-fx', kind: 'linear', role: 'reaction', d: 'M366 306 H244', tip: [244, 306], tipAngleDeg: 180, label: 'F_x ≤ μ·F_z', labelPos: [252, 330], motion: 'flow' },
      ],
      callouts: [
        { id: 'bias', anchor: [380, 178], textPos: [478, 152], label: 'CALIPER & BIAS' },
        { id: 'patch', anchor: [320, 288], textPos: [478, 288], label: 'CONTACT PATCH' },
      ],
    },
  }),
});

export const SKETCH_PLATE_LIST: readonly SketchPlateDescriptor[] = Object.freeze(
  SUBSYSTEM_IDS.map((id) => SKETCH_PLATE_REGISTRY[id]),
);

export function getSketchPlate(subsystemId: SubsystemId): SketchPlateDescriptor {
  return SKETCH_PLATE_REGISTRY[subsystemId];
}

export function resolveSketchPlateMode(
  descriptor: Pick<SketchPlateDescriptor, 'mode' | 'videoSrc'>,
  videoFailed = false,
): SketchPlateMode {
  if (videoFailed) return 'placeholder';
  if (descriptor.mode === 'video-loop' && typeof descriptor.videoSrc === 'string' && descriptor.videoSrc.trim().length > 0) {
    return 'video-loop';
  }
  return 'placeholder';
}

export function createSketchPlateFallbackState(
  descriptor: Pick<SketchPlateDescriptor, 'subsystemId' | 'drawingCode' | 'mode' | 'videoSrc'>,
): SketchPlatePlaybackState {
  const videoSrc = typeof descriptor.videoSrc === 'string' && descriptor.videoSrc.trim().length > 0
    ? descriptor.videoSrc.trim()
    : null;
  const requestedMode: SketchPlateMode = videoSrc && descriptor.mode === 'video-loop' ? 'video-loop' : 'placeholder';
  return Object.freeze({
    subsystemId: descriptor.subsystemId,
    drawingCode: descriptor.drawingCode,
    requestedMode,
    effectiveMode: resolveSketchPlateMode(descriptor, false),
    videoSrc,
    videoFailed: false,
    errorReason: null,
  });
}

/**
 * Transitions a sketch plate silently from `'video-loop'` to `'placeholder'` when
 * `<video onError>` fires (e.g. missing codec on minimal Linux WebKitGTK).
 */
export function markSketchPlateVideoError(
  state: SketchPlatePlaybackState,
  reason = 'video_decode_error',
): SketchPlatePlaybackState {
  return Object.freeze({
    ...state,
    effectiveMode: 'placeholder',
    videoFailed: true,
    errorReason: reason,
  });
}

export function resetSketchPlateFallback(
  descriptor: Pick<SketchPlateDescriptor, 'subsystemId' | 'drawingCode' | 'mode' | 'videoSrc'>,
): SketchPlatePlaybackState {
  return createSketchPlateFallbackState(descriptor);
}

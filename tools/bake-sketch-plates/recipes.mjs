export function makeBaseConfig() {
  return {
    spec: {
      chassisPreset: 'modern',
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      wheelRadius: 0.355,
      tireWidthF: 0.28,
      tireWidthR: 0.375,
      dryMass: 798,
      inertiaScale: 1,
      maxDriveTorque: 4200,
      maxBrakeTorque: 14000,
      aeroRefClA: 3.6,
      aeroRefCdA: 1.1,
    },
    setup: {
      fuelMass: 20,
      frontWeightPct: 45.5,
      cgHeight: 0.3,
      cgLateral: 0,
      wheelRateF: 140,
      wheelRateR: 160,
      dampingF: 0.35,
      dampingR: 0.38,
      arbFront: 72,
      arbRear: 60,
      rideHeightF: 30,
      rideHeightR: 45,
      bumpStopGapF: 50,
      bumpStopGapR: 55,
      tireCompound: 'C3',
      brakeBias: 56,
      aeroLevel: 75,
      aeroBalance: 44,
    },
    condition: {
      venue: 'rig',
      regime: 'static',
      slope: 0,
      bank: 0,
      surfaceGrip: 1.4,
      speedKph: 0,
      targetLatG: 0,
      turnRadiusM: 0,
      speedHold: false,
    },
    input: {
      steerDeg: 0,
      steerHold: true,
      throttle: 0,
      brake: 0,
      excitationLoop: false,
      excitation: null,
    },
    view: {
      units: 'N',
      xray: true,
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showLabels: false,
      showParts: true,
      showTires: true,
      cameraMode: 'preset',
      playbackRate: 1,
      renderBackend: 'auto',
      qualityPreset: 'ultra',
      showBrakeGlow: false,
      showSparks: false,
      showTireMarks: false,
      showAeroFlow: false,
    },
  };
}

export function emptyRoles() {
  return {
    shells: {},
    proceduralFlapsFront: 0,
    proceduralFlapsRear: 0,
    proceduralCockpit: 0,
    proceduralPlank: 0,
    steeringWheel: 0,
    tyres: [0, 0, 0, 0],
    rims: [0, 0, 0, 0],
    rotors: [0, 0, 0, 0],
    caliper: [0, 0, 0, 0],
    uprightCarrier: [0, 0, 0, 0],
    brakeDrum: [0, 0, 0, 0],
    wishbones: [0, 0, 0, 0],
    pushPullRods: [0, 0, 0, 0],
    tieRods: [0, 0, 0, 0],
    halfShafts: [0, 0],
    torsionBars: [0, 0, 0, 0],
    arbBars: [0, 0],
    arbBladesAndLinks: [0, 0],
    dampers: [0, 0, 0, 0],
    bumpStops: [0, 0, 0, 0],
    dialsFront: 0,
    dialsRear: 0,
    internalFrontRocker: 0,
    internalFrontClamp: 0,
    internalFrontDamperBoss: 0,
    internalFrontArbBearing: 0,
    internalFrontSteering: 0,
    internalRearRocker: 0,
    internalRearClamp: 0,
    internalRearDamperBoss: 0,
    internalRearArbBearing: 0,
    internalRearDiff: 0,
  };
}

export const SKETCH_RECIPE_CATALOG = Object.freeze([
  {
    id: 'fs01-sk-01-chassis-drivetrain',
    subsystemId: 'chassisAndDrivetrain',
    drawingCode: 'FS01-SK-01',
    titleZh: '底盘骨架与后驱传动',
    focusHintZh: '调节：轴距轮距与驱动力上限',
    captionZh: '轴距越长高速越稳、越短转向越灵；轮距越宽过弯越不容易侧倾',
  },
  {
    id: 'fs01-sk-02-front-torsion',
    subsystemId: 'frontTorsion',
    drawingCode: 'FS01-SK-02',
    titleZh: '前扭杆',
    focusHintZh: '调节：车头弹簧软硬',
    captionZh: '调硬更扛重刹点头、响应更直接；调软压过路肩更贴地',
  },
  {
    id: 'fs01-sk-03-rear-torsion',
    subsystemId: 'rearTorsion',
    drawingCode: 'FS01-SK-03',
    titleZh: '后扭杆',
    focusHintZh: '调节：车尾弹簧软硬',
    captionZh: '调硬抑制给油下蹲与高速塌尾；调软出弯给油后轮更抓地',
  },
  {
    id: 'fs01-sk-04-front-arb',
    subsystemId: 'frontArb',
    drawingCode: 'FS01-SK-04',
    titleZh: '前防倾杆',
    focusHintZh: '调节：过弯侧倾抑制',
    captionZh: '只在左右轮高低不同时拧紧抗侧倾；调硬车头更稳，太硬入弯易推头',
  },
  {
    id: 'fs01-sk-05-rear-arb',
    subsystemId: 'rearArb',
    drawingCode: 'FS01-SK-05',
    titleZh: '后防倾杆',
    focusHintZh: '调节：车尾抗侧倾与指向',
    captionZh: '调硬能让车头更好进弯，但调太硬出弯内侧后轮容易打滑甩尾',
  },
  {
    id: 'fs01-sk-06-front-damper',
    subsystemId: 'frontDamper',
    drawingCode: 'FS01-SK-06',
    titleZh: '前减振筒',
    focusHintZh: '调节：车头止晃快慢',
    captionZh: '像液压缓冲器一样拽住跳动：调大止晃快不乱弹，太大遇颠簸会发硬弹开',
  },
  {
    id: 'fs01-sk-07-rear-damper',
    subsystemId: 'rearDamper',
    drawingCode: 'FS01-SK-07',
    titleZh: '后减振筒',
    focusHintZh: '调节：车尾止晃快慢',
    captionZh: '控制车尾起伏后的回稳速度，防止压过路肩后车尾连续弹跳失控',
  },
  {
    id: 'fs01-sk-08-ride-bumpstop',
    subsystemId: 'rideAndBumpStop',
    drawingCode: 'FS01-SK-08',
    titleZh: '车高与触底胶块',
    focusHintZh: '调节：底板离地高度与缓冲余量',
    captionZh: '车越低重心越稳，但留给弹簧压缩的余量越少，高速下压容易撞死触底',
  },
  {
    id: 'fs01-sk-09-aero-wings',
    subsystemId: 'aeroWings',
    drawingCode: 'FS01-SK-09',
    titleZh: '前后气动翼片',
    focusHintZh: '调节：高速下压与前后配比',
    captionZh: '翼片越陡，高速把车按得越牢，但直道风阻也越大',
  },
  {
    id: 'fs01-sk-10-mass-cg',
    subsystemId: 'massAndCg',
    drawingCode: 'FS01-SK-10',
    titleZh: '车重、油量与重心',
    focusHintZh: '调节：重量分布与重心高低',
    captionZh: '车越轻、重心越低加减速与过弯越轻盈；前后配重直接改变四轮负担',
  },
  {
    id: 'fs01-sk-11-brakes-tires',
    subsystemId: 'brakesAndTires',
    drawingCode: 'FS01-SK-11',
    titleZh: '刹车与轮胎',
    focusHintZh: '调节：轮胎软硬与前后制动力',
    captionZh: '软胎抓地更强；刹车越靠前越稳，太靠前重刹容易抱死前轮',
  },
]);

export function buildAllPlatePayloads(solvePose) {
  const byCode = Object.fromEntries(SKETCH_RECIPE_CATALOG.map((item) => [item.drawingCode, item]));
  const payloads = [];

  {
    const meta = byCode['FS01-SK-01'];
    const pose = solvePose(
      { condition: { regime: 'cruise', speedKph: 140, speedHold: true } },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = {
      'envelope-monocoque': 3,
      'envelope-gearbox': 3,
      'envelope-rear-carrier': 3,
      'sidepod-left': 1,
      'sidepod-right': 1,
      'floor-venturi': 1,
      'front-wing-static': 2,
      'rear-wing-static': 2,
    };
    roles.internalRearDiff = 3;
    roles.halfShafts = [3, 3];
    roles.tyres = [2, 2, 2, 2];
    roles.rims = [2, 2, 2, 2];
    roles.wishbones = [2, 2, 2, 2];
    roles.pushPullRods = [2, 2, 2, 2];
    roles.tieRods = [2, 2, 2, 2];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [3.2, 4.9, 3.8],
        target: [-0.05, 0.36, 0.0],
        orthoHeight: 3.05,
        near: 0.2,
        far: 24.0,
      },
      roles,
      linearArrows: [
        {
          id: 'drive-push',
          role: 'input',
          from: [-2.15, 0.35, 0.0],
          to: [-1.15, 0.35, 0.0],
          space: 'body',
          label: '后轮驱动推力',
          labelOffset: [-18, -22],
        },
      ],
      arcArrows: [
        {
          id: 'yaw-turn',
          role: 'reaction',
          center: [0.1, 0.72, 0.0],
          axis: [0, 1, 0],
          upHint: [1, 0, 0],
          radius: 0.62,
          startDeg: -45,
          endDeg: 65,
          space: 'body',
          label: '转向灵活度',
          labelOffset: [42, -16],
        },
      ],
      callouts: [
        {
          id: 'mono',
          anchor: [0.45, 0.56, 0.0],
          space: 'body',
          textPos: [365, 62],
          label: '单体壳主车架',
        },
        {
          id: 'axle-r',
          anchor: [-1.64, 0.30, 0.42],
          space: 'body',
          textPos: [164, 286],
          label: '差速器与驱动半轴',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-02'];
    const pose = solvePose(
      {
        condition: { regime: 'cruise', speedKph: 230, speedHold: true },
        setup: { aeroLevel: 85 },
      },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-monocoque': 1 };
    roles.torsionBars = [3, 3, 0, 0];
    roles.internalFrontRocker = 3;
    roles.internalFrontClamp = 3;
    roles.dialsFront = 3;
    roles.pushPullRods = [2, 2, 0, 0];
    roles.wishbones = [2, 2, 0, 0];
    roles.tieRods = [2, 2, 0, 0];
    roles.dampers = [2, 2, 0, 0];
    roles.bumpStops = [2, 2, 0, 0];
    roles.internalFrontDamperBoss = 2;
    roles.internalFrontArbBearing = 2;
    roles.internalFrontSteering = 2;
    roles.arbBars = [2, 0];
    roles.arbBladesAndLinks = [2, 0];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [2.44, 1.40, 1.50],
        target: [1.38, 0.37, 0.0],
        orthoHeight: 0.49,
        near: 0.05,
        far: 12.0,
      },
      roles,
      linearArrows: [
        {
          id: 'f-push-r',
          role: 'input',
          from: [1.54, 0.30, 0.30],
          to: [1.425, 0.395, 0.135],
          space: 'body',
          label: '车轮上顶',
          labelOffset: [-48, 24],
        },
      ],
      arcArrows: [
        {
          id: 'm-tor-r',
          role: 'reaction',
          center: [1.425, 0.425, 0.068],
          axis: [0, 0, 1],
          upHint: [0, 1, 0],
          radius: 0.046,
          startDeg: -45,
          endDeg: 145,
          space: 'body',
          label: '拧紧回弹',
          labelOffset: [-62, -14],
        },
      ],
      callouts: [
        {
          id: 'tbar',
          anchor: [1.425, 0.425, -0.072],
          space: 'body',
          textPos: [388, 62],
          label: '前扭杆',
        },
        {
          id: 'rocker',
          anchor: [1.425, 0.395, 0.112],
          space: 'body',
          textPos: [446, 286],
          label: '摇臂',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-03'];
    const pose = solvePose(
      {
        condition: { regime: 'cruise', speedKph: 220, speedHold: true },
        setup: { aeroLevel: 80 },
      },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-gearbox': 1, 'envelope-rear-carrier': 1 };
    roles.torsionBars = [0, 0, 3, 3];
    roles.internalRearRocker = 3;
    roles.internalRearClamp = 3;
    roles.dialsRear = 3;
    roles.pushPullRods = [0, 0, 2, 2];
    roles.wishbones = [0, 0, 2, 2];
    roles.tieRods = [0, 0, 2, 2];
    roles.halfShafts = [2, 2];
    roles.dampers = [0, 0, 2, 2];
    roles.bumpStops = [0, 0, 2, 2];
    roles.internalRearDamperBoss = 2;
    roles.internalRearArbBearing = 2;
    roles.internalRearDiff = 2;
    roles.arbBars = [0, 2];
    roles.arbBladesAndLinks = [0, 2];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [-2.38, 1.18, 1.38],
        target: [-1.45, 0.25, 0.0],
        orthoHeight: 0.50,
        near: 0.05,
        far: 12.0,
      },
      roles,
      linearArrows: [
        {
          id: 'f-pull-r',
          role: 'input',
          from: [-1.62, 0.36, 0.28],
          to: [-1.49, 0.22, 0.09],
          space: 'body',
          label: '拉杆斜拽',
          labelOffset: [-52, -16],
        },
      ],
      arcArrows: [
        {
          id: 'm-tor-rear',
          role: 'reaction',
          center: [-1.46, 0.22, 0.048],
          axis: [0, 0, 1],
          upHint: [0, 1, 0],
          radius: 0.042,
          startDeg: -30,
          endDeg: 155,
          space: 'body',
          label: '拧紧撑住车尾',
          labelOffset: [64, -22],
        },
      ],
      callouts: [
        {
          id: 'rtbar',
          anchor: [-1.46, 0.22, -0.045],
          space: 'body',
          textPos: [252, 62],
          label: '后扭杆',
        },
        {
          id: 'rrocker',
          anchor: [-1.48, 0.22, 0.072],
          space: 'body',
          textPos: [446, 286],
          label: '下拉杆摇臂',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-04'];
    const pose = solvePose(
      {
        condition: { regime: 'static', bank: 14 },
        setup: { arbFront: 85 },
      },
      { steerDeg: 4 },
      260,
      false,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-monocoque': 1 };
    roles.arbBars = [3, 0];
    roles.arbBladesAndLinks = [3, 0];
    roles.internalFrontArbBearing = 3;
    roles.torsionBars = [2, 2, 0, 0];
    roles.internalFrontRocker = 2;
    roles.internalFrontClamp = 2;
    roles.dialsFront = 2;
    roles.pushPullRods = [2, 2, 0, 0];
    roles.wishbones = [2, 2, 0, 0];
    roles.tieRods = [2, 2, 0, 0];
    roles.dampers = [2, 2, 0, 0];
    roles.bumpStops = [2, 2, 0, 0];
    roles.internalFrontDamperBoss = 2;
    roles.internalFrontSteering = 2;

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [2.52, 1.34, 1.22],
        target: [1.45, 0.395, 0.0],
        orthoHeight: 0.49,
        near: 0.05,
        far: 12.0,
      },
      roles,
      linearArrows: [
        {
          id: 'roll-l',
          role: 'input',
          from: [1.39, 0.38, -0.118],
          to: [1.39, 0.468, -0.118],
          space: 'body',
          label: '外侧轮上顶',
          labelOffset: [-62, -10],
        },
      ],
      arcArrows: [
        {
          id: 'm-arb',
          role: 'reaction',
          center: [1.515, 0.409, 0.0],
          axis: [0, 0, 1],
          upHint: [0, 1, 0],
          radius: 0.038,
          startDeg: -35,
          endDeg: 155,
          space: 'body',
          label: '拧转拉住内侧',
          labelOffset: [-62, 54],
        },
      ],
      callouts: [
        {
          id: 'ubar',
          anchor: [1.515, 0.409, -0.02],
          space: 'body',
          textPos: [358, 60],
          label: 'U 型防倾杆',
        },
        {
          id: 'blade',
          anchor: [1.44, 0.40, 0.076],
          space: 'body',
          textPos: [494, 278],
          label: '可调刀片',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-05'];
    const pose = solvePose(
      {
        condition: { regime: 'static', bank: -14 },
        setup: { arbRear: 85 },
      },
      null,
      260,
      false,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-gearbox': 1, 'envelope-rear-carrier': 1 };
    roles.arbBars = [0, 3];
    roles.arbBladesAndLinks = [0, 3];
    roles.internalRearArbBearing = 3;
    roles.torsionBars = [0, 0, 2, 2];
    roles.internalRearRocker = 2;
    roles.internalRearClamp = 2;
    roles.dialsRear = 2;
    roles.pushPullRods = [0, 0, 2, 2];
    roles.wishbones = [0, 0, 2, 2];
    roles.halfShafts = [2, 2];
    roles.dampers = [0, 0, 2, 2];
    roles.bumpStops = [0, 0, 2, 2];
    roles.internalRearDamperBoss = 2;
    roles.internalRearDiff = 2;

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [-2.28, 1.24, 1.25],
        target: [-1.36, 0.25, 0.0],
        orthoHeight: 0.50,
        near: 0.05,
        far: 12.0,
      },
      roles,
      linearArrows: [
        {
          id: 'r-roll-in',
          role: 'input',
          from: [-1.42, 0.20, 0.08],
          to: [-1.42, 0.30, 0.08],
          space: 'body',
          label: '单侧后轮压缩',
          labelOffset: [-68, -14],
        },
      ],
      arcArrows: [
        {
          id: 'm-arb-r',
          role: 'reaction',
          center: [-1.275, 0.226, 0.0],
          axis: [0, 0, 1],
          upHint: [0, 1, 0],
          radius: 0.038,
          startDeg: -35,
          endDeg: 155,
          space: 'body',
          label: '拧紧抑制侧倾',
          labelOffset: [64, -22],
        },
      ],
      callouts: [
        {
          id: 'rubar',
          anchor: [-1.275, 0.226, -0.015],
          space: 'body',
          textPos: [388, 60],
          label: '后 U 型防倾杆',
        },
        {
          id: 'rblade',
          anchor: [-1.36, 0.23, 0.05],
          space: 'body',
          textPos: [212, 286],
          label: '防倾摆臂与连杆',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-06'];
    const pose = solvePose(
      {
        condition: { regime: 'cruise', speedKph: 200, speedHold: true },
        setup: { dampingF: 0.48 },
      },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-monocoque': 1 };
    roles.dampers = [3, 3, 0, 0];
    roles.internalFrontDamperBoss = 3;
    roles.bumpStops = [2, 2, 0, 0];
    roles.torsionBars = [2, 2, 0, 0];
    roles.internalFrontRocker = 2;
    roles.internalFrontClamp = 2;
    roles.dialsFront = 2;
    roles.pushPullRods = [2, 2, 0, 0];
    roles.wishbones = [2, 2, 0, 0];
    roles.arbBars = [2, 0];
    roles.arbBladesAndLinks = [2, 0];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [2.05, 1.32, 1.56],
        target: [1.24, 0.34, 0.0],
        orthoHeight: 0.54,
        near: 0.05,
        far: 12.0,
      },
      roles,
      linearArrows: [
        {
          id: 'f-damp-in',
          role: 'input',
          from: [1.41, 0.31, 0.112],
          to: [1.22, 0.31, 0.095],
          space: 'body',
          label: '冲击推入活塞',
          labelOffset: [42, 28],
        },
        {
          id: 'f-damp-out',
          role: 'reaction',
          from: [1.14, 0.33, 0.092],
          to: [1.33, 0.33, 0.105],
          space: 'body',
          label: '油液阻尼拽住',
          labelOffset: [-48, -28],
        },
      ],
      arcArrows: [],
      callouts: [
        {
          id: 'fdamp-cyl',
          anchor: [1.16, 0.305, -0.088],
          space: 'body',
          textPos: [215, 62],
          label: '前液压减振筒',
        },
        {
          id: 'fdamp-rod',
          anchor: [1.31, 0.305, 0.10],
          space: 'body',
          textPos: [472, 286],
          label: '伸缩活塞杆',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-07'];
    const pose = solvePose(
      {
        condition: { regime: 'cruise', speedKph: 200, speedHold: true },
        setup: { dampingR: 0.48 },
      },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-gearbox': 1, 'envelope-engine-cover': 1 };
    roles.dampers = [0, 0, 3, 3];
    roles.internalRearDamperBoss = 3;
    roles.bumpStops = [0, 0, 2, 2];
    roles.torsionBars = [0, 0, 2, 2];
    roles.internalRearRocker = 2;
    roles.internalRearClamp = 2;
    roles.dialsRear = 2;
    roles.pushPullRods = [0, 0, 2, 2];
    roles.wishbones = [0, 0, 2, 2];
    roles.halfShafts = [2, 2];
    roles.internalRearDiff = 2;
    roles.arbBars = [0, 2];
    roles.arbBladesAndLinks = [0, 2];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [-2.18, 1.24, 1.48],
        target: [-1.36, 0.28, 0.0],
        orthoHeight: 0.54,
        near: 0.05,
        far: 12.0,
      },
      roles,
      linearArrows: [
        {
          id: 'r-damp-in',
          role: 'input',
          from: [-1.46, 0.25, 0.068],
          to: [-1.25, 0.33, 0.048],
          space: 'body',
          label: '车尾起伏拉伸',
          labelOffset: [-52, 24],
        },
        {
          id: 'r-damp-out',
          role: 'reaction',
          from: [-1.23, 0.35, 0.046],
          to: [-1.42, 0.28, 0.064],
          space: 'body',
          label: '阻尼消掉余振',
          labelOffset: [56, -24],
        },
      ],
      arcArrows: [],
      callouts: [
        {
          id: 'rdamp-cyl',
          anchor: [-1.28, 0.32, -0.048],
          space: 'body',
          textPos: [392, 62],
          label: '后液压减振筒',
        },
        {
          id: 'rdamp-rod',
          anchor: [-1.42, 0.26, 0.062],
          space: 'body',
          textPos: [212, 288],
          label: '活塞杆',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-08'];
    const pose = solvePose(
      {
        condition: { regime: 'cruise', speedKph: 260, speedHold: true },
        setup: { rideHeightF: 24, rideHeightR: 42 },
      },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = {
      'floor-venturi': 3,
      'envelope-monocoque': 1,
      'envelope-engine-cover': 1,
      'envelope-gearbox': 1,
      'front-wing-static': 2,
      'rear-wing-static': 2,
    };
    roles.proceduralPlank = 3;
    roles.bumpStops = [3, 3, 3, 3];
    roles.dampers = [2, 2, 2, 2];
    roles.tyres = [1, 0, 1, 0];
    roles.rims = [1, 0, 1, 0];
    roles.wishbones = [2, 2, 2, 2];
    roles.pushPullRods = [2, 2, 2, 2];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [0.35, 0.55, 6.2],
        target: [-0.02, 0.36, 0.0],
        orthoHeight: 1.85,
        near: 0.2,
        far: 24.0,
      },
      roles,
      extraMarkers: {
        roadDatumY: 0.0,
      },
      linearArrows: [
        {
          id: 'rh-front',
          role: 'input',
          from: [1.15, 0.28, 0.2],
          to: [1.15, 0.01, 0.2],
          space: 'road',
          label: '前离地间隙',
          labelOffset: [58, -8],
        },
        {
          id: 'rh-rear',
          role: 'reaction',
          from: [-1.18, 0.32, 0.2],
          to: [-1.18, 0.01, 0.2],
          space: 'road',
          label: '后离地间隙',
          labelOffset: [-58, -8],
        },
      ],
      arcArrows: [],
      callouts: [
        {
          id: 'plank',
          anchor: [0.05, 0.05, 0.22],
          space: 'body',
          textPos: [320, 294],
          label: '底板与防磨木板',
        },
        {
          id: 'bumpstop',
          anchor: [1.32, 0.31, 0.095],
          space: 'body',
          textPos: [448, 66],
          label: '触底缓冲胶块',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-09'];
    const pose = solvePose(
      {
        condition: { regime: 'cruise', speedKph: 260, speedHold: true },
        setup: { aeroLevel: 85, aeroBalance: 45.0 },
      },
      null,
      0,
      true,
    );
    const roles = emptyRoles();
    roles.shells = {
      'front-wing-static': 3,
      'rear-wing-static': 3,
      'envelope-monocoque': 2,
      'envelope-engine-cover': 2,
      'envelope-gearbox': 2,
      'envelope-rear-carrier': 2,
      'sidepod-left': 2,
      'sidepod-right': 2,
      'floor-venturi': 2,
      'rear-floor-stays': 2,
      'nose-pitot': 2,
      'sidepod-louvers': 2,
      'engine-cover-louvers': 2,
    };
    roles.proceduralFlapsFront = 3;
    roles.proceduralFlapsRear = 3;
    roles.proceduralCockpit = 2;
    roles.proceduralPlank = 2;
    roles.steeringWheel = 2;
    roles.tyres = [2, 2, 2, 2];
    roles.rims = [2, 2, 2, 2];
    roles.rotors = [2, 2, 2, 2];
    roles.caliper = [2, 2, 2, 2];
    roles.uprightCarrier = [2, 2, 2, 2];
    roles.brakeDrum = [2, 2, 2, 2];
    roles.wishbones = [2, 2, 2, 2];
    roles.pushPullRods = [2, 2, 2, 2];
    roles.tieRods = [2, 2, 2, 2];
    roles.halfShafts = [2, 2];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [4.85, 2.95, 5.15],
        target: [0.02, 0.46, 0.0],
        orthoHeight: 2.92,
        near: 0.2,
        far: 24.0,
      },
      roles,
      extraMarkers: {
        copCross: true,
      },
      streamlines: [
        {
          id: 'sl-low',
          space: 'body',
          points: [
            [2.75, 0.22, 0.42],
            [2.15, 0.28, 0.42],
            [1.25, 0.44, 0.46],
            [0.10, 0.56, 0.48],
            [-1.15, 0.52, 0.42],
            [-2.15, 0.88, 0.36],
            [-2.68, 1.04, 0.34],
          ],
        },
        {
          id: 'sl-high',
          space: 'body',
          points: [
            [2.65, 0.44, -0.05],
            [1.65, 0.62, -0.05],
            [0.35, 0.96, -0.05],
            [-1.05, 0.98, -0.05],
            [-2.18, 1.02, -0.05],
            [-2.72, 1.18, -0.05],
          ],
        },
      ],
      linearArrows: [
        {
          id: 'f-down-cop',
          role: 'input',
          from: [-0.18, 1.56, 0.0],
          to: [-0.18, 0.44, 0.0],
          space: 'body',
          label: '高速下压力',
          labelOffset: [64, -22],
        },
        {
          id: 'f-drag',
          role: 'reaction',
          from: [-1.75, 1.02, 0.0],
          to: [-2.58, 1.02, 0.0],
          space: 'body',
          label: '迎风阻力',
          labelOffset: [-16, -18],
        },
      ],
      arcArrows: [],
      callouts: [
        {
          id: 'fw',
          anchor: [2.25, 0.16, 0.50],
          space: 'body',
          textPos: [516, 298],
          label: '前翼',
        },
        {
          id: 'rw',
          anchor: [-2.14, 0.86, 0.42],
          space: 'body',
          textPos: [204, 58],
          label: '尾翼',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-10'];
    const pose = solvePose(
      {
        condition: { regime: 'static' },
        setup: { fuelMass: 65, frontWeightPct: 45.5, cgHeight: 0.31 },
      },
      null,
      0,
      false,
    );
    const roles = emptyRoles();
    roles.shells = {
      'envelope-monocoque': 1,
      'envelope-engine-cover': 1,
      'sidepod-left': 1,
      'floor-venturi': 2,
      'front-wing-static': 2,
      'rear-wing-static': 2,
    };
    roles.proceduralCockpit = 1;
    roles.tyres = [2, 1, 2, 1];
    roles.rims = [2, 1, 2, 1];
    roles.wishbones = [2, 2, 2, 2];

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [2.4, 1.85, 5.8],
        target: [-0.04, 0.42, 0.0],
        orthoHeight: 2.35,
        near: 0.2,
        far: 24.0,
      },
      roles,
      extraMarkers: {
        cgMarker: true,
        roadDatumY: 0.0,
      },
      linearArrows: [
        {
          id: 'mg-down',
          role: 'input',
          from: [-0.15, 0.34, 0.0],
          to: [-0.15, -0.18, 0.0],
          space: 'road',
          label: '整车重量压地',
          labelOffset: [0, 32],
        },
        {
          id: 'inertia-fwd',
          role: 'reaction',
          from: [-0.15, 0.34, 0.0],
          to: [0.75, 0.34, 0.0],
          space: 'road',
          label: '重刹重心前冲',
          labelOffset: [42, -22],
        },
      ],
      arcArrows: [],
      callouts: [
        {
          id: 'cg-ball',
          anchor: [-0.15, 0.34, 0.0],
          space: 'road',
          textPos: [252, 64],
          label: '整车重心位置',
        },
        {
          id: 'fuel-tank',
          anchor: [-0.27, 0.48, 0.0],
          space: 'body',
          textPos: [168, 118],
          label: '中央油箱',
        },
      ],
    });
  }

  {
    const meta = byCode['FS01-SK-11'];
    const pose = solvePose(
      {
        condition: { regime: 'static', slope: -6 },
        setup: { brakeBias: 57.0 },
      },
      { steerDeg: 6, brake: 0.8 },
      180,
      false,
    );
    const roles = emptyRoles();
    roles.shells = { 'envelope-monocoque': 1 };
    roles.rotors = [0, 3, 0, 0];
    roles.caliper = [0, 3, 0, 0];
    roles.uprightCarrier = [0, 2, 0, 0];
    roles.brakeDrum = [0, 0, 0, 0];
    roles.tyres = [0, 1, 0, 0];
    roles.rims = [0, 1, 0, 0];
    roles.wishbones = [0, 2, 0, 0];
    roles.pushPullRods = [0, 2, 0, 0];
    roles.tieRods = [0, 2, 0, 0];

    const bx0 = pose.core[5];
    const bz0 = pose.core[7];
    const wpOff = 22 + 1 * 3;
    const wx = pose.core[wpOff] - bx0;
    const wy = pose.core[wpOff + 1];
    const wz = pose.core[wpOff + 2] - bz0;

    payloads.push({
      ...meta,
      ...pose,
      camera: {
        position: [wx + 1.25, wy + 0.58, wz + 1.75],
        target: [wx - 0.04, wy - 0.01, wz - 0.04],
        orthoHeight: 0.90,
        near: 0.05,
        far: 12.0,
      },
      roles,
      extraMarkers: {
        contactPatchCorner: 1,
      },
      linearArrows: [
        {
          id: 'fx-brake',
          role: 'reaction',
          from: [wx + 0.24, 0.022, wz + 0.06],
          to: [wx - 0.22, 0.022, wz + 0.06],
          space: 'road',
          label: '地面减速抓地',
          labelOffset: [-16, 22],
        },
      ],
      arcArrows: [
        {
          id: 't-brake',
          role: 'input',
          center: [wx, wy, wz + 0.06],
          axis: [0, 0, 1],
          upHint: [0, 1, 0],
          radius: 0.215,
          startDeg: 30,
          endDeg: 165,
          space: 'road',
          label: '卡钳夹紧',
          labelOffset: [-48, -14],
        },
      ],
      callouts: [
        {
          id: 'caliper',
          anchor: [wx + 0.11, wy - 0.11, wz - 0.06],
          space: 'road',
          textPos: [478, 198],
          label: '刹车盘与卡钳',
        },
        {
          id: 'patch',
          anchor: [wx, 0.01, wz],
          space: 'road',
          textPos: [466, 292],
          label: '轮胎接地块',
        },
      ],
    });
  }

  return payloads;
}

scriptDir = DirectoryName[ExpandFileName[$InputFileName]];
Get[FileNameJoin[{scriptDir, "common_spec.wl"}]];

verifySymbolicJacobianAndFD[] := Module[
  {rig = fsRigSpecs[[3]], cm, bodyPos, bodyR, rack, roadY, sol,
   vars, bl, bu, bt, v1, v2, e1, e3, e2, Ru, cb, ab, eqs, Jsym, Fnum, Jnum,
   nb, ati, jacDiff, eps, sp, sm, fdSTheta, fdMR, fdDThDr, fdDLDr, fdErr},
  cm = fsBuildCornerModel[rig, 1, fsInternalPrecision];
  bodyPos = {0, 12/1000, 0};
  bodyR = fsRotationFromPitchRoll[N[11/10*Pi/180, fsInternalPrecision], N[-18/10*Pi/180, fsInternalPrecision]];
  rack = 14/1000;
  roadY = -7/1000;
  sol = fsSolveCornerExact[cm, bodyPos, bodyR, rack, roadY, None, 0];
  nb = Transpose[bodyR].{0, 1, 0};
  ati = cm["ati0"] + {0, 0, N[rack, fsInternalPrecision]};
  {Fnum, Jnum} = Take[fsEvalEuclideanFJ[cm, sol["x"], ati, N[bodyPos[[2]], fsInternalPrecision], nb, N[roadY, fsInternalPrecision]], 2];
  vars = {sblx, sbly, sblz, sbux, sbuy, sbuz, sbtx, sbty, sbtz};
  bl = {sblx, sbly, sblz}; bu = {sbux, sbuy, sbuz}; bt = {sbtx, sbty, sbtz};
  v1 = bu - bl; v2 = bt - bl;
  e1 = v1/Sqrt[v1.v1];
  e3 = Cross[v1, v2]/Sqrt[Cross[v1, v2].Cross[v1, v2]];
  e2 = Cross[e3, e1];
  Ru = Outer[Times, e1, cm["u1"]] + Outer[Times, e2, cm["u2"]] + Outer[Times, e3, cm["u3"]];
  cb = bl - Ru.cm["bll"];
  ab = Ru.cm["aLoc"];
  eqs = {
    (bl - cm["alf"]).(bl - cm["alf"]) - cm["llf2"],
    (bl - cm["alr"]).(bl - cm["alr"]) - cm["llr2"],
    (bu - cm["auf"]).(bu - cm["auf"]) - cm["luf2"],
    (bu - cm["aur"]).(bu - cm["aur"]) - cm["lur2"],
    (bt - ati).(bt - ati) - cm["lti2"],
    v1.v1 - cm["dUL2"],
    v2.v2 - cm["dTL2"],
    (bt - bu).(bt - bu) - cm["dTU2"],
    N[bodyPos[[2]], fsInternalPrecision] + nb.cb - cm["rw"]*Sqrt[1 - (nb.ab)^2] - N[roadY, fsInternalPrecision]
  };
  Jsym = Table[D[eqs[[r]], vars[[c]]] /. Thread[vars -> sol["x"]], {r, 1, 9}, {c, 1, 9}];
  jacDiff = Max[Abs[Jsym - Jnum]];
  If[jacDiff > 10^-50, Throw["Symbolic Jacobian mismatch: " <> ToString[N[jacDiff, 5]]]];
  eps = 10^-22;
  sp = fsSolveCornerExact[cm, bodyPos, bodyR, rack, roadY + eps, sol["x"], sol["rockerAngle"]];
  sm = fsSolveCornerExact[cm, bodyPos, bodyR, rack, roadY - eps, sol["x"], sol["rockerAngle"]];
  fdSTheta = -(sp["rockerAngle"] - sm["rockerAngle"]) / (2*eps);
  fdMR = -(sp["damperLength"] - sm["damperLength"]) / (2*eps);
  sp = fsSolveCornerExact[cm, bodyPos, bodyR, rack + eps, roadY, sol["x"], sol["rockerAngle"]];
  sm = fsSolveCornerExact[cm, bodyPos, bodyR, rack - eps, roadY, sol["x"], sol["rockerAngle"]];
  fdDThDr = (sp["rockerAngle"] - sm["rockerAngle"]) / (2*eps);
  fdDLDr = (sp["damperLength"] - sm["damperLength"]) / (2*eps);
  fdErr = Max[
    Abs[fdSTheta - sol["sTheta"]],
    Abs[fdMR - sol["motionRatio"]],
    Abs[fdDThDr - sol["dThetaDRack"]],
    Abs[fdDLDr - sol["dLDRack"]]
  ];
  If[fdErr > 10^-30, Throw["Central FD slope mismatch: " <> ToString[N[fdErr, 5]]]];
  <|"jacDiff" -> jacDiff, "fdErr" -> fdErr|>
];

makeRigPoseList[front_] := Module[{cRight, cLeft},
  cRight = If[front, 1, 3];
  cLeft = If[front, 0, 2];
  If[front,
    {
      {cRight, 0, 0, 0, 0, 0},
      {cLeft, 0, 0, 0, 0, 0},
      {cRight, -25/1000, 0, 0, 0, 0},
      {cRight, -12/1000, 0, 0, 0, 0},
      {cRight, 15/1000, 0, 0, 0, 0},
      {cRight, 35/1000, 0, 0, 0, 0},
      {cRight, 0, -35/10, 0, 0, 0},
      {cRight, 0, -175/100, 0, 0, 0},
      {cRight, 0, 175/100, 0, 0, 0},
      {cRight, 0, 35/10, 0, 0, 0},
      {cRight, 0, 0, -2, 0, 0},
      {cRight, 0, 0, -1, 0, 0},
      {cRight, 0, 0, 1, 0, 0},
      {cRight, 0, 0, 2, 0, 0},
      {cRight, 0, 0, 0, -30/1000, 0},
      {cRight, 0, 0, 0, -15/1000, 0},
      {cRight, 0, 0, 0, 15/1000, 0},
      {cRight, 0, 0, 0, 30/1000, 0},
      {cRight, 0, 0, 0, 0, -20/1000},
      {cRight, 0, 0, 0, 0, -10/1000},
      {cRight, 0, 0, 0, 0, 10/1000},
      {cRight, 0, 0, 0, 0, 20/1000},
      {cRight, -20/1000, 2, -8/10, 20/1000, -12/1000},
      {cRight, 25/1000, -2, 8/10, -20/1000, 12/1000},
      {cRight, -15/1000, -25/10, 1, 25/1000, 15/1000},
      {cRight, 20/1000, 25/10, -1, -25/1000, -15/1000},
      {cRight, -10/1000, 15/10, 12/10, 15/1000, -10/1000},
      {cRight, 15/1000, -15/10, -12/10, -15/1000, 10/1000},
      {cRight, -25/1000, 1, 5/10, -30/1000, -10/1000},
      {cRight, 35/1000, -1, -5/10, 30/1000, 10/1000},
      {cLeft, -18/1000, -22/10, 9/10, 22/1000, 14/1000},
      {cLeft, 22/1000, 22/10, -9/10, -22/1000, -14/1000}
    },
    {
      {cRight, 0, 0, 0, 0, 0},
      {cLeft, 0, 0, 0, 0, 0},
      {cRight, -25/1000, 0, 0, 0, 0},
      {cRight, -12/1000, 0, 0, 0, 0},
      {cRight, 15/1000, 0, 0, 0, 0},
      {cRight, 35/1000, 0, 0, 0, 0},
      {cRight, 0, -35/10, 0, 0, 0},
      {cRight, 0, -175/100, 0, 0, 0},
      {cRight, 0, 175/100, 0, 0, 0},
      {cRight, 0, 35/10, 0, 0, 0},
      {cRight, -25/1000, 0, -2, 0, 0},
      {cRight, 0, 0, -1, 0, 0},
      {cRight, 0, 0, 1, 0, 0},
      {cRight, 0, 0, 2, 0, 0},
      {cRight, 0, 0, 0, 0, -20/1000},
      {cRight, 0, 0, 0, 0, -10/1000},
      {cRight, 0, 0, 0, 0, 10/1000},
      {cRight, 0, 0, 0, 0, 20/1000},
      {cRight, -20/1000, 2, 8/10, 0, -12/1000},
      {cRight, 20/1000, -2, 1, 0, 12/1000},
      {cRight, -15/1000, -25/10, 1, 0, 15/1000},
      {cRight, 15/1000, 25/10, 1, 0, -15/1000},
      {cRight, -10/1000, 15/10, -1, 0, -10/1000},
      {cRight, -15/1000, -15/10, -12/10, 0, 10/1000},
      {cRight, -25/1000, 1, -5/10, 0, -10/1000},
      {cRight, 25/1000, 1, 12/10, 0, 10/1000},
      {cLeft, -18/1000, -22/10, 9/10, 0, 14/1000},
      {cLeft, 18/1000, 22/10, 9/10, 0, -14/1000}
    }
  ]
];

makePluckerPoseWrenches[front_] := Module[{cRight, cLeft, basePoses, wrenches},
  cRight = If[front, 1, 3];
  cLeft = If[front, 0, 2];
  basePoses = If[front,
    {
      {cRight, 0, 0, 0, 0, 0},
      {cRight, -20/1000, 2, -1, 18/1000, -10/1000},
      {cRight, 22/1000, -22/10, 12/10, -22/1000, 12/1000},
      {cLeft, -12/1000, 16/10, -8/10, 22/1000, 8/1000},
      {cLeft, 15/1000, -18/10, 9/10, -15/1000, -10/1000}
    },
    {
      {cRight, 0, 0, 0, 0, 0},
      {cRight, -18/1000, 2, 8/10, 0, -10/1000},
      {cRight, 15/1000, -22/10, 12/10, 0, 12/1000},
      {cLeft, -12/1000, 16/10, 8/10, 0, 8/1000},
      {cLeft, 10/1000, -18/10, -8/10, 0, -10/1000}
    }
  ];
  wrenches = {
    {3400, -2200, 0, "brake"},
    {3100, 1800, 0, "drive"},
    {3600, 0, -2800, "zero"},
    {4200, -1650, 2450, "custom"}
  };
  Flatten[Table[
    {basePoses[[pIdx]], wrenches[[wIdx]]},
    {pIdx, 1, Length[basePoses]},
    {wIdx, 1, Length[wrenches]}
  ], 1]
];

formatPoseId[idx_] := "p" <> IntegerString[idx - 1, 10, 2];
formatCaseId[idx_] := "pl" <> IntegerString[idx - 1, 10, 3];

diag = verifySymbolicJacobianAndFD[];
Print["Self-check OK: jacDiff=", N[diag["jacDiff"], 5], " fdErr=", N[diag["fdErr"], 5]];

rigOutputs = {};
pluckerOutputs = {};
ackPairOutputs = {};
pluckerIdx = 1;

Do[
  Module[{rig, front, cRight, cLeft, cmRight, cmLeft, asmRight, asmLeft,
          baseAngRight, baseAngLeft, poseList, poseEntries, pIdx, item,
          cIdx, hv, rl, pt, rk, ry, cm, baseAng, bodyPos, pitchRad, rollRad,
          bodyQ, bodyR, sol, pwList, pwItem, pSpec, wSpec, fInb, fxR, fzR, mode,
          tauUp, plRes, FbTmp, MbTmp, staticCamberDeg, staticToeDeg},
    rig = fsRigSpecs[[rIdx]];
    front = rig["front"];
    cRight = If[front, 1, 3];
    cLeft = If[front, 0, 2];
    cmRight = fsBuildCornerModel[rig, cRight, fsInternalPrecision];
    cmLeft = fsBuildCornerModel[rig, cLeft, fsInternalPrecision];
    asmRight = fsSolveCornerExact[cmRight, {0, 0, 0}, IdentityMatrix[3], 0, 0, None, 0, True];
    asmLeft = fsSolveCornerExact[cmLeft, {0, 0, 0}, IdentityMatrix[3], 0, 0, None, 0, True];
    baseAngRight = asmRight["rockerAngle"];
    baseAngLeft = asmLeft["rockerAngle"];
    staticCamberDeg = -ArcSin[asmRight["ab"][[2]]]*180/Pi;
    staticToeDeg = ArcTan[asmRight["ab"][[3]], asmRight["ab"][[1]]]*180/Pi;
    poseList = makeRigPoseList[front];
    poseEntries = {};
    Do[
      item = poseList[[pIdx]];
      {cIdx, hv, rl, pt, rk, ry} = item;
      cm = If[cIdx == cRight, cmRight, cmLeft];
      baseAng = If[cIdx == cRight, baseAngRight, baseAngLeft];
      bodyPos = {0, hv, 0};
      pitchRad = N[pt*Pi/180, fsInternalPrecision];
      rollRad = N[rl*Pi/180, fsInternalPrecision];
      bodyQ = fsQuatFromEuler[0, pitchRad, rollRad];
      bodyR = fsRotationFromQuat[bodyQ];
      sol = fsSolveCornerExact[cm, bodyPos, bodyR, rk, ry, None, baseAng];
      If[sol["maxConstraintResidual"] > 10^-48,
        Throw["Pose residual too large on " <> rig["id"] <> " " <> formatPoseId[pIdx]]
      ];
      If[Abs[sol["kyCheck"] - 1] > 10^-48 || Abs[sol["kRackYCheck"]] > 10^-48 || sol["skewErr"] > 10^-48,
        Throw["Slope invariant failed on " <> rig["id"] <> " " <> formatPoseId[pIdx]]
      ];
      If[sol["motionRatio"] <= 205/1000 || sol["motionRatio"] >= 24/10 || sol["sinPsi"] <= 25/100,
        Print["Pose outside feasible motionRatio/sinPsi envelope on ", rig["id"], " ", formatPoseId[pIdx], " mr=", N[sol["motionRatio"], 5]];
        Exit[1];
      ];
      AppendTo[poseEntries, <|
        "poseId" -> formatPoseId[pIdx],
        "cornerIndex" -> cIdx,
        "zSign" -> fsToF64[cm["zSign"]],
        "heaveM" -> fsToF64[hv],
        "rollDeg" -> fsToF64[rl],
        "pitchDeg" -> fsToF64[pt],
        "rackShiftM" -> fsToF64[rk],
        "roadYM" -> fsToF64[ry],
        "bodyPos" -> fsVecToF64[bodyPos],
        "bodyQuatWxyz" -> fsVecToF64[bodyQ],
        "lowerBallJointBody" -> fsVecToF64[sol["bl"]],
        "upperBallJointBody" -> fsVecToF64[sol["bu"]],
        "tieRodBallJointBody" -> fsVecToF64[sol["bt"]],
        "rodOuterMountBody" -> fsVecToF64[sol["pm"]],
        "hubCenterBody" -> fsVecToF64[sol["cb"]],
        "wheelAxisBody" -> fsVecToF64[sol["ab"]],
        "contactBody" -> fsVecToF64[sol["pb"]],
        "hubCenterRoad" -> fsVecToF64[sol["cr"]],
        "wheelAxisRoad" -> fsVecToF64[sol["ar"]],
        "contactRoad" -> fsVecToF64[sol["pr"]],
        "rockerAngleRad" -> fsToF64[sol["rockerAngle"]],
        "damperLengthM" -> fsToF64[sol["damperLength"]],
        "wheelSteerRad" -> fsToF64[sol["wheelSteerRad"]],
        "sinGamma" -> fsToF64[sol["sinGamma"]],
        "kx" -> fsToF64[sol["kx"]],
        "kz" -> fsToF64[sol["kz"]],
        "kPhi" -> fsToF64[sol["kPhi"]],
        "sTheta" -> fsToF64[sol["sTheta"]],
        "dThetaDyc" -> fsToF64[sol["dThetaDyc"]],
        "motionRatio" -> fsToF64[sol["motionRatio"]],
        "dLDyc" -> fsToF64[sol["dLDyc"]],
        "kRackX" -> fsToF64[sol["kRackX"]],
        "kRackZ" -> fsToF64[sol["kRackZ"]],
        "kRackPhi" -> fsToF64[sol["kRackPhi"]],
        "dThetaDRack" -> fsToF64[sol["dThetaDRack"]],
        "dLDRack" -> fsToF64[sol["dLDRack"]],
        "maxConstraintResidual" -> fsToF64[sol["maxConstraintResidual"]]
      |>];
    , {pIdx, 1, Length[poseList]}];
    AppendTo[rigOutputs, <|
      "id" -> rig["id"],
      "rigFamily" -> rig["rigFamily"],
      "front" -> front,
      "wheelRadius" -> fsToF64[rig["wheelRadius"]],
      "tieRodDeltaMm" -> fsToF64[rig["tieRodDeltaMm"]],
      "camberShimDeg" -> fsToF64[rig["camberShimDeg"]],
      "rodLengthDeltaMm" -> fsToF64[rig["rodLengthDeltaMm"]],
      "axleSpec" -> fsAxleSpecToJson[rig["axleSpec"]],
      "assemblyPose" -> <|
        "cornerIndex" -> cRight,
        "zSign" -> 1.0,
        "hubCenter" -> fsVecToF64[asmRight["cb"]],
        "wheelAxis" -> fsVecToF64[asmRight["ab"]],
        "lowerBallJoint" -> fsVecToF64[asmRight["bl"]],
        "upperBallJoint" -> fsVecToF64[asmRight["bu"]],
        "tieRodBallJoint" -> fsVecToF64[asmRight["bt"]],
        "rodOuterMount" -> fsVecToF64[asmRight["pm"]],
        "contactBody" -> fsVecToF64[asmRight["pb"]],
        "rockerAngleRad" -> fsToF64[asmRight["rockerAngle"]],
        "damperLengthM" -> fsToF64[asmRight["damperLength"]],
        "staticCamberDeg" -> fsToF64[staticCamberDeg],
        "staticToeDeg" -> fsToF64[staticToeDeg]
      |>,
      "poses" -> poseEntries
    |>];
    If[rig["rigFamily"] === "ackermann_trapezoid_pair",
      Do[
        Module[{solL, solR, steerL, steerR, diffInOut},
          solL = fsSolveCornerExact[cmLeft, {0, 0, 0}, IdentityMatrix[3], rkAck, 0, None, baseAngLeft];
          solR = fsSolveCornerExact[cmRight, {0, 0, 0}, IdentityMatrix[3], rkAck, 0, None, baseAngRight];
          steerL = solL["wheelSteerRad"];
          steerR = solR["wheelSteerRad"];
          diffInOut = If[rkAck > 0, Abs[steerL] - Abs[steerR], Abs[steerR] - Abs[steerL]];
          If[rig["id"] === "ackermann_trapezoid_positive" && diffInOut <= 0,
            Throw["Expected positive Ackermann"]
          ];
          If[rig["id"] === "ackermann_trapezoid_anti" && diffInOut >= 0,
            Throw["Expected anti-Ackermann"]
          ];
          AppendTo[ackPairOutputs, <|
            "variant" -> rig["id"],
            "rackShiftM" -> fsToF64[rkAck],
            "leftSteerRad" -> fsToF64[steerL],
            "rightSteerRad" -> fsToF64[steerR],
            "innerMinusOuterRad" -> fsToF64[diffInOut]
          |>];
        ],
        {rkAck, {-30/1000, -15/1000, 15/1000, 30/1000}}
      ];
    ];
    pwList = makePluckerPoseWrenches[front];
    Do[
      pwItem = pwList[[kIdx]];
      pSpec = pwItem[[1]];
      wSpec = pwItem[[2]];
      {cIdx, hv, rl, pt, rk, ry} = pSpec;
      {fInb, fxR, fzR, mode} = wSpec;
      cm = If[cIdx == cRight, cmRight, cmLeft];
      baseAng = If[cIdx == cRight, baseAngRight, baseAngLeft];
      bodyPos = {0, hv, 0};
      pitchRad = N[pt*Pi/180, fsInternalPrecision];
      rollRad = N[rl*Pi/180, fsInternalPrecision];
      bodyQ = fsQuatFromEuler[0, pitchRad, rollRad];
      bodyR = fsRotationFromQuat[bodyQ];
      sol = fsSolveCornerExact[cm, bodyPos, bodyR, rk, ry, None, baseAng];
      tauUp = Switch[mode,
        "brake",
          FbTmp = Transpose[bodyR].{N[fxR, fsInternalPrecision], 0, N[fzR, fsInternalPrecision]};
          MbTmp = Cross[sol["pb"] - sol["cb"], FbTmp];
          MbTmp.sol["ab"],
        "drive", 0,
        "zero", 0,
        "custom", N[-480 + 35*rIdx, fsInternalPrecision]
      ];
      plRes = fsSolvePluckerExact[cm, sol, bodyR, fInb, fxR, fzR, tauUp];
      If[plRes["dualityResidualN"] > 10^-45 || plRes["pluckerEquilibriumResidual"] > 10^-45 || plRes["normalVirtualWorkN"] <= 100,
        Throw["Plucker check failed on " <> rig["id"] <> " case " <> ToString[pluckerIdx]]
      ];
      AppendTo[pluckerOutputs, <|
        "caseId" -> formatCaseId[pluckerIdx],
        "rigId" -> rig["id"],
        "cornerIndex" -> cIdx,
        "zSign" -> fsToF64[cm["zSign"]],
        "heaveM" -> fsToF64[hv],
        "rollDeg" -> fsToF64[rl],
        "pitchDeg" -> fsToF64[pt],
        "rackShiftM" -> fsToF64[rk],
        "roadYM" -> fsToF64[ry],
        "bodyPos" -> fsVecToF64[bodyPos],
        "bodyQuatWxyz" -> fsVecToF64[bodyQ],
        "fInboardN" -> fsToF64[fInb],
        "fxRoadN" -> fsToF64[fxR],
        "fzRoadN" -> fsToF64[fzR],
        "tauUprightNm" -> fsToF64[tauUp],
        "normalVirtualWorkN" -> fsToF64[plRes["normalVirtualWorkN"]],
        "kx" -> fsToF64[sol["kx"]],
        "kz" -> fsToF64[sol["kz"]],
        "kPhi" -> fsToF64[sol["kPhi"]],
        "sTheta" -> fsToF64[sol["sTheta"]],
        "rodBodyAnchors" -> fsMatToF64[plRes["rodBodyAnchors"]],
        "rodUprightPoints" -> fsMatToF64[plRes["rodUprightPoints"]],
        "hubCenterBody" -> fsVecToF64[sol["cb"]],
        "contactBody" -> fsVecToF64[sol["pb"]],
        "wheelAxisBody" -> fsVecToF64[sol["ab"]],
        "rockerTipBody" -> fsVecToF64[sol["rockerTip"]],
        "dRockerTipDTheta" -> fsVecToF64[sol["dRockerTipDTheta"]],
        "axialForcesN" -> fsVecToF64[plRes["axialForcesN"]],
        "tauRodToRockerNm" -> fsToF64[plRes["tauRodToRockerNm"]],
        "fInboardFromPluckerN" -> fsToF64[plRes["fInboardFromPluckerN"]],
        "dualityResidualN" -> fsToF64[plRes["dualityResidualN"]],
        "pluckerEquilibriumResidual" -> fsToF64[plRes["pluckerEquilibriumResidual"]]
      |>];
      pluckerIdx++;
    , {kIdx, 1, Length[pwList]}];
  ],
  {rIdx, 1, Length[fsRigSpecs]}
];

If[Length[pluckerOutputs] =!= 120,
  Throw["Expected exactly 120 Plucker cases, got " <> ToString[Length[pluckerOutputs]]]
];

outputDoc = <|
  "schemaVersion" -> "fs01.l1_kinematics.v1",
  "generator" -> "tools/physics-oracle/export_kinematics_oracle.wls",
  "workingPrecision" -> fsWorkingPrecision,
  "conventions" -> <|
    "frame" -> "+X forward, +Y up, +Z right",
    "eulerOrder" -> "R_body = Rz(pitch) * Rx(roll) (zero yaw)",
    "sinGamma" -> "-(n_b . a_b)",
    "sTheta" -> "-d_theta / d_y_c (= d_theta / d_y_body = Rust CornerSolution.d_theta_dy)",
    "motionRatio" -> "-dL / d_y_c (= dL / d_y_body = Rust CornerSolution.motion_ratio)",
    "dThetaDyc" -> "d_theta / d_y_c (= -sTheta)",
    "dLDyc" -> "dL / d_y_c (= -motionRatio)",
    "bearingContactDerivative" -> "p'_bearing_road = c'_road + phi'_{u,perp,road} x (P_road - C_road) = [kx, 1, kz]",
    "kPhi" -> "phi'_{u,body} . a_b",
    "virtualWorkNormal" -> "N = F_inboard - Fx * kx - Fz * kz - tau_upright * kPhi",
    "pluckerRodOrder" -> {"lowerFront", "lowerRear", "upperFront", "upperRear", "tieRod", "pushRod"},
    "pluckerTensionPositive" -> True,
    "rockerTorqueFrom6thRod" -> "tau_rod_to_rocker = (-f6 * u6) . d(tip)/d(theta), F_inboard = -tau_rod_to_rocker * sTheta"
  |>,
  "rigs" -> rigOutputs,
  "ackermannPairChecks" -> ackPairOutputs,
  "pluckerCases" -> pluckerOutputs
|>;

outPath = ExpandFileName[FileNameJoin[{scriptDir, "..", "..", "crates", "fs01-parity-cli", "oracle", "l1_kinematics_v1.json"}]];
fsWriteDeterministicJson[outPath, outputDoc];
Print["Exported ", outPath, " (rigs=", Length[rigOutputs], ", totalPoses=", Total[Map[Function[{r}, Length[r["poses"]]], rigOutputs]], ", ackChecks=", Length[ackPairOutputs], ", pluckerCases=", Length[pluckerOutputs], ")"];

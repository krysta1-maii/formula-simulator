fsWorkingPrecision = 50;
fsInternalPrecision = 65;
fsGravity = 980665 / 100000;
fsWheelRadiusDefault = 355 / 1000;
fsInboardCartridgeMass = 65 / 10;
fsDefaultFrontBoxX = 1425 / 1000;
fsDefaultRearBoxX = -146 / 100;
fsDefaultFrontBoxY = 425 / 1000;
fsDefaultRearBoxY = 22 / 100;

fsToF64[x_] := Module[{v},
  If[!FreeQ[x, Complex] || !NumericQ[x],
    Print["Non-real value in fsToF64: ", InputForm[x]];
    Exit[1];
  ];
  v = N[SetPrecision[x, 50]];
  If[!NumberQ[v] || !FreeQ[v, Complex],
    Print["Non-numeric f64 conversion: ", InputForm[v]];
    Exit[1];
  ];
  If[Abs[v] == 0.0, 0.0, v]
];

fsVecToF64[v_List] := Map[fsToF64, v];

fsMatToF64[m_List] := Map[fsVecToF64, m];

fsWrapAngleNear[angle_, ref_] := Module[{d = Mod[angle - ref + Pi, 2 Pi] - Pi},
  ref + d
];

fsWrappedAngleDiff[a_, b_] := Abs[Mod[a - b + Pi, 2 Pi] - Pi];

fsQuatMul[a_, b_] := {
  a[[1]]*b[[1]] - a[[2]]*b[[2]] - a[[3]]*b[[3]] - a[[4]]*b[[4]],
  a[[1]]*b[[2]] + a[[2]]*b[[1]] + a[[3]]*b[[4]] - a[[4]]*b[[3]],
  a[[1]]*b[[3]] - a[[2]]*b[[4]] + a[[3]]*b[[1]] + a[[4]]*b[[2]],
  a[[1]]*b[[4]] + a[[2]]*b[[3]] - a[[3]]*b[[2]] + a[[4]]*b[[1]]
};

fsQuatFromEuler[yaw_, pitch_, roll_] := Module[{sy, cy, sp, cp, sr, cr, q, nrm},
  sy = Sin[yaw/2]; cy = Cos[yaw/2];
  sp = Sin[pitch/2]; cp = Cos[pitch/2];
  sr = Sin[roll/2]; cr = Cos[roll/2];
  q = fsQuatMul[fsQuatMul[{cy, 0, sy, 0}, {cp, 0, 0, sp}], {cr, sr, 0, 0}];
  nrm = Sqrt[q.q];
  q = q / nrm;
  If[q[[1]] < 0, -q, q]
];

fsRotationFromQuat[q_] := Module[{w, x, y, z, inv2},
  inv2 = 1 / (q.q);
  w = q[[1]]; x = q[[2]]; y = q[[3]]; z = q[[4]];
  {
    {1 - 2*(y^2 + z^2)*inv2, 2*(x*y - w*z)*inv2, 2*(x*z + w*y)*inv2},
    {2*(x*y + w*z)*inv2, 1 - 2*(x^2 + z^2)*inv2, 2*(y*z - w*x)*inv2},
    {2*(x*z - w*y)*inv2, 2*(y*z + w*x)*inv2, 1 - 2*(x^2 + y^2)*inv2}
  }
];

fsRotationFromPitchRoll[pitchRad_, rollRad_] :=
  fsRotationFromQuat[fsQuatFromEuler[0, pitchRad, rollRad]];

fsCartridgeTemplate[front_, mode_] := Switch[{front, mode},
  {True, "pushrod"}, <|
    "damperInnerOffset" -> {-385/1000, -12/100, -24/1000},
    "pushArm" -> {-16/1000, -23/1000, 0},
    "damperArm" -> {0, -125/1000, 0},
    "arbArm" -> {-34/1000, 20/1000, 0}
  |>,
  {True, "pullrod"}, <|
    "damperInnerOffset" -> {-36/100, -11/100, -24/1000},
    "pushArm" -> {-25/1000, 13/1000, 0},
    "damperArm" -> {-34/1000, -115/1000, 0},
    "arbArm" -> {-34/1000, -20/1000, 0}
  |>,
  {False, "pullrod"}, <|
    "damperInnerOffset" -> {28/100, 14/100, -30/1000},
    "pushArm" -> {-268/10000, -85/10000, 0},
    "damperArm" -> {-90/1000, 26/1000, 0},
    "arbArm" -> {36/1000, 18/1000, 0}
  |>,
  {False, "pushrod"}, <|
    "damperInnerOffset" -> {28/100, -12/100, -30/1000},
    "pushArm" -> {-29/1000, 21/1000, 0},
    "damperArm" -> {52/1000, 47/1000, 0},
    "arbArm" -> {36/1000, -18/1000, 0}
  |>
];

fsF1FrontAxle = <|
  "lowerFrontInner" -> {194/100, 266/1000, 106/1000},
  "lowerRearInner" -> {140/100, 274/1000, 132/1000},
  "upperFrontInner" -> {180/100, 386/1000, 120/1000},
  "upperRearInner" -> {138/100, 362/1000, 156/1000},
  "tieRodInner" -> {158/100, 318/1000, 92/1000},
  "lowerFrontLen" -> 6473586544933043/10000000000000000,
  "lowerRearLen" -> 6630299921402709/10000000000000000,
  "upperFrontLen" -> 6089947890918287/10000000000000000,
  "upperRearLen" -> 651448065378478/1000000000000000,
  "tieRodLen" -> 6039932203920942/10000000000000000,
  "lowerBallJoint" -> {15/1000, -215/1000, -105/1000},
  "upperBallJoint" -> {-10/1000, 215/1000, -105/1000},
  "tieRodBallJoint" -> {-102/1000, -105/10000, -105/1000},
  "rodOuterMount" -> {20/1000, -175/1000, -97/1000},
  "rodLength" -> 7073368431719602/10000000000000000,
  "cartridge" -> <|
    "boxX" -> 1425/1000,
    "boxY" -> 425/1000,
    "boxZ" -> 112/1000,
    "actuationMode" -> "pushrod"
  |>
|>;

fsF1RearAxle = <|
  "lowerFrontInner" -> {-144/100, 180/1000, 104/1000},
  "lowerRearInner" -> {-1715/1000, 205/1000, 88/1000},
  "upperFrontInner" -> {-150/100, 348/1000, 102/1000},
  "upperRearInner" -> {-188/100, 362/1000, 84/1000},
  "tieRodInner" -> {-164/100, 262/1000, 102/1000},
  "lowerFrontLen" -> 6026250774950054/10000000000000000,
  "lowerRearLen" -> 5696960811922475/10000000000000000,
  "upperFrontLen" -> 6243077033461504/10000000000000000,
  "upperRearLen" -> 623318574451641/1000000000000000,
  "tieRodLen" -> 5502705686955/10000000000000,
  "lowerBallJoint" -> {15/1000, -215/1000, -105/1000},
  "upperBallJoint" -> {-10/1000, 215/1000, -105/1000},
  "tieRodBallJoint" -> {65/1000, -505/10000, -105/1000},
  "rodOuterMount" -> {0, 212/1000, -80/1000},
  "rodLength" -> 7287553114439199/10000000000000000,
  "cartridge" -> <|
    "boxX" -> -146/100,
    "boxY" -> 220/1000,
    "boxZ" -> 72/1000,
    "actuationMode" -> "pullrod"
  |>
|>;

fsHighCasterAxle = Join[fsF1FrontAxle, <|
  "lowerBallJoint" -> {45/1000, -210/1000, -85/1000},
  "upperBallJoint" -> {-40/1000, 210/1000, -155/1000},
  "tieRodBallJoint" -> {-105/1000, -15/1000, -110/1000},
  "rodOuterMount" -> {30/1000, -170/1000, -85/1000},
  "lowerFrontLen" -> 650928/1000000,
  "lowerRearLen" -> 689729/1000000,
  "upperFrontLen" -> 571865/1000000,
  "upperRearLen" -> 598717/1000000,
  "tieRodLen" -> 598569/1000000,
  "rodLength" -> 716957/1000000
|>];

fsInclinedRcAxle = Join[fsF1FrontAxle, <|
  "lowerFrontInner" -> {194/100, 295/1000, 110/1000},
  "lowerRearInner" -> {140/100, 360/1000, 130/1000},
  "upperFrontInner" -> {180/100, 455/1000, 125/1000},
  "upperRearInner" -> {138/100, 375/1000, 155/1000},
  "tieRodInner" -> {158/100, 365/1000, 95/1000},
  "lowerFrontLen" -> 650297/1000000,
  "lowerRearLen" -> 687728/1000000,
  "upperFrontLen" -> 587034/1000000,
  "upperRearLen" -> 648079/1000000,
  "tieRodLen" -> 600944/1000000,
  "rodLength" -> 707517/1000000
|>];

fsAckPosAxle = Join[fsF1FrontAxle, <|
  "tieRodInner" -> {158/100, 318/1000, 115/1000},
  "tieRodBallJoint" -> {-102/1000, -105/10000, -145/1000},
  "lowerFrontLen" -> 647373/1000000,
  "lowerRearLen" -> 663045/1000000,
  "upperFrontLen" -> 608973/1000000,
  "upperRearLen" -> 651425/1000000,
  "tieRodLen" -> 541051/1000000,
  "rodLength" -> 707359/1000000
|>];

fsAckAntiAxle = Join[fsF1FrontAxle, <|
  "tieRodInner" -> {158/100, 318/1000, 70/1000},
  "tieRodBallJoint" -> {-102/1000, -105/10000, -65/1000},
  "lowerFrontLen" -> 647373/1000000,
  "lowerRearLen" -> 663045/1000000,
  "upperFrontLen" -> 608973/1000000,
  "upperRearLen" -> 651425/1000000,
  "tieRodLen" -> 665941/1000000,
  "rodLength" -> 707359/1000000
|>];

fsRigSpecs = {
  <|
    "id" -> "f1_2026_front_pushrod",
    "rigFamily" -> "f1_2026_front_pushrod",
    "front" -> True,
    "wheelRadius" -> fsWheelRadiusDefault,
    "tieRodDeltaMm" -> 0,
    "camberShimDeg" -> 0,
    "rodLengthDeltaMm" -> 0,
    "axleSpec" -> fsF1FrontAxle,
    "hubGuess" -> {170/100, 355/1000, 80/100}
  |>,
  <|
    "id" -> "f1_2026_rear_pullrod",
    "rigFamily" -> "f1_2026_rear_pullrod",
    "front" -> False,
    "wheelRadius" -> fsWheelRadiusDefault,
    "tieRodDeltaMm" -> 0,
    "camberShimDeg" -> 0,
    "rodLengthDeltaMm" -> 0,
    "axleSpec" -> fsF1RearAxle,
    "hubGuess" -> {-170/100, 355/1000, 755/1000}
  |>,
  <|
    "id" -> "high_caster_kpi_shim",
    "rigFamily" -> "high_caster_kpi_shim",
    "front" -> True,
    "wheelRadius" -> fsWheelRadiusDefault,
    "tieRodDeltaMm" -> 0,
    "camberShimDeg" -> -35/10,
    "rodLengthDeltaMm" -> 0,
    "axleSpec" -> fsHighCasterAxle,
    "hubGuess" -> {170/100, 354/1000, 80/100}
  |>,
  <|
    "id" -> "inclined_rc_antidive",
    "rigFamily" -> "inclined_rc_antidive",
    "front" -> True,
    "wheelRadius" -> fsWheelRadiusDefault,
    "tieRodDeltaMm" -> 0,
    "camberShimDeg" -> 0,
    "rodLengthDeltaMm" -> 0,
    "axleSpec" -> fsInclinedRcAxle,
    "hubGuess" -> {170/100, 355/1000, 80/100}
  |>,
  <|
    "id" -> "ackermann_trapezoid_positive",
    "rigFamily" -> "ackermann_trapezoid_pair",
    "front" -> True,
    "wheelRadius" -> fsWheelRadiusDefault,
    "tieRodDeltaMm" -> 0,
    "camberShimDeg" -> 0,
    "rodLengthDeltaMm" -> 0,
    "axleSpec" -> fsAckPosAxle,
    "hubGuess" -> {170/100, 355/1000, 80/100}
  |>,
  <|
    "id" -> "ackermann_trapezoid_anti",
    "rigFamily" -> "ackermann_trapezoid_pair",
    "front" -> True,
    "wheelRadius" -> fsWheelRadiusDefault,
    "tieRodDeltaMm" -> 0,
    "camberShimDeg" -> 0,
    "rodLengthDeltaMm" -> 0,
    "axleSpec" -> fsAckAntiAxle,
    "hubGuess" -> {170/100, 355/1000, 80/100}
  |>
};

fsDefaultVehicleSpec = <|
  "dryMass" -> 798,
  "inertiaScale" -> 1,
  "wheelRadius" -> 355/1000,
  "tireWidthF" -> 28/100,
  "tireWidthR" -> 375/1000,
  "maxDriveTorque" -> 4200,
  "maxBrakeTorque" -> 14000,
  "aeroRefClA" -> 36/10,
  "aeroRefCdA" -> 11/10,
  "frontSuspension" -> fsF1FrontAxle,
  "rearSuspension" -> fsF1RearAxle
|>;

fsDefaultSetupSpec = <|
  "fuelMass" -> 0,
  "frontWeightPct" -> 455/10,
  "cgHeight" -> 3/10,
  "cgLateral" -> 0,
  "torsionRateF" -> 14539448099993863/10000000000000,
  "torsionRateR" -> 1732251503009199/1000000000000,
  "damperRateF" -> 24121709361161275/10000000000000,
  "damperRateR" -> 17963410389863555/1000000000000,
  "arbRateF" -> 4467438641913031/10000000000000,
  "arbRateR" -> 5666439660800547/10000000000000,
  "bumpStopGapF" -> 50,
  "bumpStopGapR" -> 55,
  "rodLengthDeltaMmF" -> 0,
  "rodLengthDeltaMmR" -> 0,
  "tieRodDeltaMmF" -> 0,
  "tieRodDeltaMmR" -> 0,
  "camberShimDegF" -> 0,
  "camberShimDegR" -> 0,
  "tireCompound" -> "C3",
  "brakeBias" -> 56,
  "aeroLevel" -> 65,
  "aeroBalance" -> 44
|>;

fsDefaultBoundarySpec = <|
  "speedKph" -> 0,
  "targetLatG" -> 0,
  "slopeDeg" -> 0,
  "bankDeg" -> 0,
  "surfaceGrip" -> 14/10,
  "speedHold" -> False
|>;

fsAxleSpecToJson[axle_] := <|
  "lowerFrontInner" -> fsVecToF64[axle["lowerFrontInner"]],
  "lowerRearInner" -> fsVecToF64[axle["lowerRearInner"]],
  "upperFrontInner" -> fsVecToF64[axle["upperFrontInner"]],
  "upperRearInner" -> fsVecToF64[axle["upperRearInner"]],
  "tieRodInner" -> fsVecToF64[axle["tieRodInner"]],
  "lowerFrontLen" -> fsToF64[axle["lowerFrontLen"]],
  "lowerRearLen" -> fsToF64[axle["lowerRearLen"]],
  "upperFrontLen" -> fsToF64[axle["upperFrontLen"]],
  "upperRearLen" -> fsToF64[axle["upperRearLen"]],
  "tieRodLen" -> fsToF64[axle["tieRodLen"]],
  "lowerBallJoint" -> fsVecToF64[axle["lowerBallJoint"]],
  "upperBallJoint" -> fsVecToF64[axle["upperBallJoint"]],
  "tieRodBallJoint" -> fsVecToF64[axle["tieRodBallJoint"]],
  "rodOuterMount" -> fsVecToF64[axle["rodOuterMount"]],
  "rodLength" -> fsToF64[axle["rodLength"]],
  "cartridge" -> <|
    "boxX" -> fsToF64[axle["cartridge"]["boxX"]],
    "boxY" -> fsToF64[axle["cartridge"]["boxY"]],
    "boxZ" -> fsToF64[axle["cartridge"]["boxZ"]],
    "actuationMode" -> axle["cartridge"]["actuationMode"]
  |>
|>;

fsPhysicsInputToJson[vehicle_, setup_, boundary_] := <|
  "vehicle" -> <|
    "dryMass" -> fsToF64[vehicle["dryMass"]],
    "inertiaScale" -> fsToF64[vehicle["inertiaScale"]],
    "wheelRadius" -> fsToF64[vehicle["wheelRadius"]],
    "tireWidthF" -> fsToF64[vehicle["tireWidthF"]],
    "tireWidthR" -> fsToF64[vehicle["tireWidthR"]],
    "maxDriveTorque" -> fsToF64[vehicle["maxDriveTorque"]],
    "maxBrakeTorque" -> fsToF64[vehicle["maxBrakeTorque"]],
    "aeroRefClA" -> fsToF64[vehicle["aeroRefClA"]],
    "aeroRefCdA" -> fsToF64[vehicle["aeroRefCdA"]],
    "frontSuspension" -> fsAxleSpecToJson[vehicle["frontSuspension"]],
    "rearSuspension" -> fsAxleSpecToJson[vehicle["rearSuspension"]]
  |>,
  "setup" -> <|
    "fuelMass" -> fsToF64[setup["fuelMass"]],
    "frontWeightPct" -> fsToF64[setup["frontWeightPct"]],
    "cgHeight" -> fsToF64[setup["cgHeight"]],
    "cgLateral" -> fsToF64[setup["cgLateral"]],
    "torsionRateF" -> fsToF64[setup["torsionRateF"]],
    "torsionRateR" -> fsToF64[setup["torsionRateR"]],
    "damperRateF" -> fsToF64[setup["damperRateF"]],
    "damperRateR" -> fsToF64[setup["damperRateR"]],
    "arbRateF" -> fsToF64[setup["arbRateF"]],
    "arbRateR" -> fsToF64[setup["arbRateR"]],
    "bumpStopGapF" -> fsToF64[setup["bumpStopGapF"]],
    "bumpStopGapR" -> fsToF64[setup["bumpStopGapR"]],
    "rodLengthDeltaMmF" -> fsToF64[setup["rodLengthDeltaMmF"]],
    "rodLengthDeltaMmR" -> fsToF64[setup["rodLengthDeltaMmR"]],
    "tieRodDeltaMmF" -> fsToF64[setup["tieRodDeltaMmF"]],
    "tieRodDeltaMmR" -> fsToF64[setup["tieRodDeltaMmR"]],
    "camberShimDegF" -> fsToF64[setup["camberShimDegF"]],
    "camberShimDegR" -> fsToF64[setup["camberShimDegR"]],
    "tireCompound" -> setup["tireCompound"],
    "brakeBias" -> fsToF64[setup["brakeBias"]],
    "aeroLevel" -> fsToF64[setup["aeroLevel"]],
    "aeroBalance" -> fsToF64[setup["aeroBalance"]]
  |>,
  "boundary" -> <|
    "speedKph" -> fsToF64[boundary["speedKph"]],
    "targetLatG" -> fsToF64[boundary["targetLatG"]],
    "slopeDeg" -> fsToF64[boundary["slopeDeg"]],
    "bankDeg" -> fsToF64[boundary["bankDeg"]],
    "surfaceGrip" -> fsToF64[boundary["surfaceGrip"]],
    "speedHold" -> boundary["speedHold"]
  |>,
  "excitation" -> Null
|>;

fsBuildCornerModel[rig_, cornerIndex_, prec_] := Module[
  {axle = rig["axleSpec"], front = rig["front"], zSign, m, tmpl, cart,
   alf, alr, auf, aur, ati0, bll, bul, btl, pml, u1, u2, u3, aLoc,
   dUL2, dTL2, dTU2, llf2, llr2, luf2, lur2, lti2, rw, lrodNom, lrodEff,
   pivot, pushArm, dampArm, dampAnchor, hubGuess, shimRad, x0},
  zSign = If[EvenQ[cornerIndex], -1, 1];
  m = {1, 1, zSign};
  cart = axle["cartridge"];
  tmpl = fsCartridgeTemplate[front, cart["actuationMode"]];
  alf = N[axle["lowerFrontInner"]*m, prec];
  alr = N[axle["lowerRearInner"]*m, prec];
  auf = N[axle["upperFrontInner"]*m, prec];
  aur = N[axle["upperRearInner"]*m, prec];
  ati0 = N[axle["tieRodInner"]*m, prec];
  bll = N[axle["lowerBallJoint"]*m, prec];
  bul = N[axle["upperBallJoint"]*m, prec];
  btl = N[axle["tieRodBallJoint"]*m, prec];
  pml = N[axle["rodOuterMount"]*m, prec];
  u1 = (bul - bll) / Sqrt[(bul - bll).(bul - bll)];
  u3 = Cross[bul - bll, btl - bll];
  u3 = u3 / Sqrt[u3.u3];
  u2 = Cross[u3, u1];
  shimRad = N[rig["camberShimDeg"]*Pi/180, prec];
  aLoc = {0, -zSign*Sin[shimRad], Cos[shimRad]};
  dUL2 = (bul - bll).(bul - bll);
  dTL2 = (btl - bll).(btl - bll);
  dTU2 = (btl - bul).(btl - bul);
  llf2 = N[axle["lowerFrontLen"], prec]^2;
  llr2 = N[axle["lowerRearLen"], prec]^2;
  luf2 = N[axle["upperFrontLen"], prec]^2;
  lur2 = N[axle["upperRearLen"], prec]^2;
  lti2 = N[axle["tieRodLen"] + rig["tieRodDeltaMm"]/1000, prec]^2;
  rw = N[rig["wheelRadius"], prec];
  lrodNom = N[axle["rodLength"], prec];
  lrodEff = N[axle["rodLength"] + rig["rodLengthDeltaMm"]/1000, prec];
  pivot = N[{cart["boxX"], cart["boxY"], zSign*cart["boxZ"]}, prec];
  pushArm = N[tmpl["pushArm"], prec];
  dampArm = N[tmpl["damperArm"], prec];
  dampAnchor = N[{
    cart["boxX"] + tmpl["damperInnerOffset"][[1]],
    cart["boxY"] + tmpl["damperInnerOffset"][[2]],
    zSign*(cart["boxZ"] + tmpl["damperInnerOffset"][[3]])
  }, prec];
  hubGuess = N[rig["hubGuess"]*m, prec];
  x0 = SetPrecision[Join[hubGuess + bll, hubGuess + bul, hubGuess + btl], prec];
  <|
    "front" -> front,
    "cornerIndex" -> cornerIndex,
    "zSign" -> zSign,
    "prec" -> prec,
    "alf" -> alf, "alr" -> alr, "auf" -> auf, "aur" -> aur, "ati0" -> ati0,
    "bll" -> bll, "bul" -> bul, "btl" -> btl, "pml" -> pml,
    "u1" -> u1, "u2" -> u2, "u3" -> u3, "aLoc" -> aLoc,
    "cB1" -> u1.bll, "cB2" -> u2.bll, "cB3" -> u3.bll,
    "cA1" -> u1.aLoc, "cA2" -> u2.aLoc, "cA3" -> u3.aLoc,
    "cP1" -> u1.(pml - bll), "cP2" -> u2.(pml - bll), "cP3" -> u3.(pml - bll),
    "dUL2" -> dUL2, "dTL2" -> dTL2, "dTU2" -> dTU2,
    "llf2" -> llf2, "llr2" -> llr2, "luf2" -> luf2, "lur2" -> lur2, "lti2" -> lti2,
    "rw" -> rw, "lrodNom" -> lrodNom, "lrodEff" -> lrodEff,
    "pivot" -> pivot, "pushArm" -> pushArm, "dampArm" -> dampArm, "dampAnchor" -> dampAnchor,
    "pushRho" -> Sqrt[pushArm[[1]]^2 + pushArm[[2]]^2],
    "pushPhi" -> ArcTan[pushArm[[1]], pushArm[[2]]],
    "x0" -> x0
  |>
];

fsEvalEuclideanFJ[cm_, x_, ati_, yBody_, nb_, roadY_] := Module[
  {bl = x[[1;;3]], bu = x[[4;;6]], bt = x[[7;;9]],
   u1 = cm["u1"], u2 = cm["u2"], u3 = cm["u3"],
   cB1 = cm["cB1"], cB2 = cm["cB2"], cB3 = cm["cB3"],
   cA1 = cm["cA1"], cA2 = cm["cA2"], cA3 = cm["cA3"],
   cP1 = cm["cP1"], cP2 = cm["cP2"], cP3 = cm["cP3"],
   rw = cm["rw"],
   v1, v2, n1, w3, n3, e1, e3, e2, Ru, cb, ab, pmb, nba, cosg, F, J,
   alpha, g1, g2, g3, q1, q3, p1, p3, gradV1, gradV2},
  v1 = bu - bl; v2 = bt - bl;
  n1 = Sqrt[v1.v1]; e1 = v1/n1;
  w3 = Cross[v1, v2]; n3 = Sqrt[w3.w3]; e3 = w3/n3;
  e2 = Cross[e3, e1];
  Ru = Outer[Times, e1, u1] + Outer[Times, e2, u2] + Outer[Times, e3, u3];
  cb = bl - (cB1*e1 + cB2*e2 + cB3*e3);
  ab = cA1*e1 + cA2*e2 + cA3*e3;
  pmb = bl + cP1*e1 + cP2*e2 + cP3*e3;
  nba = nb.ab;
  cosg = Sqrt[1 - nba^2];
  F = {
    (bl - cm["alf"]).(bl - cm["alf"]) - cm["llf2"],
    (bl - cm["alr"]).(bl - cm["alr"]) - cm["llr2"],
    (bu - cm["auf"]).(bu - cm["auf"]) - cm["luf2"],
    (bu - cm["aur"]).(bu - cm["aur"]) - cm["lur2"],
    (bt - ati).(bt - ati) - cm["lti2"],
    v1.v1 - cm["dUL2"],
    v2.v2 - cm["dTL2"],
    (bt - bu).(bt - bu) - cm["dTU2"],
    yBody + nb.cb - rw*cosg - roadY
  };
  alpha = rw*nba/cosg;
  g1 = -cB1 + alpha*cA1; g2 = -cB2 + alpha*cA2; g3 = -cB3 + alpha*cA3;
  q1 = g1*nb + g2*Cross[nb, e3];
  q3 = g3*nb + g2*Cross[e1, nb];
  p1 = (q1 - (q1.e1)*e1)/n1;
  p3 = (q3 - (q3.e3)*e3)/n3;
  gradV1 = p1 + Cross[v2, p3];
  gradV2 = Cross[p3, v1];
  J = ConstantArray[0, {9, 9}];
  J[[1, 1;;3]] = 2*(bl - cm["alf"]);
  J[[2, 1;;3]] = 2*(bl - cm["alr"]);
  J[[3, 4;;6]] = 2*(bu - cm["auf"]);
  J[[4, 4;;6]] = 2*(bu - cm["aur"]);
  J[[5, 7;;9]] = 2*(bt - ati);
  J[[6, 1;;3]] = -2*v1; J[[6, 4;;6]] = 2*v1;
  J[[7, 1;;3]] = -2*v2; J[[7, 7;;9]] = 2*v2;
  J[[8, 4;;6]] = -2*(bt - bu); J[[8, 7;;9]] = 2*(bt - bu);
  J[[9, 1;;3]] = nb - gradV1 - gradV2;
  J[[9, 4;;6]] = gradV1;
  J[[9, 7;;9]] = gradV2;
  {F, J, Ru, cb, ab, pmb, nba, cosg, v1, v2, n1, e1, n3, e3}
];

fsSolveRockerExact[cm_, pmb_, lrod_, seedAngle_] := Module[
  {pivot = cm["pivot"], pushArm = cm["pushArm"], dampArm = cm["dampArm"],
   dampAnchor = cm["dampAnchor"], rho = cm["pushRho"], phi = cm["pushPhi"],
   ux, uy, uz, a, d2, cc, psi, alpha, base, c0, c1, th, sTh, cTh,
   tip, dTip, dmpTip, dmpV, Lval, dDmp, dLdTh, rodRes},
  ux = pmb[[1]] - pivot[[1]];
  uy = pmb[[2]] - pivot[[2]];
  uz = pmb[[3]] - (pivot[[3]] + pushArm[[3]]);
  a = Sqrt[ux^2 + uy^2];
  d2 = lrod^2 - uz^2;
  If[!(d2 > 0),
    Print["Rocker unreachable (d2 <= 0): d2=", N[d2, 6]];
    Exit[1];
  ];
  cc = (rho^2 + a^2 - d2) / (2*rho*a);
  If[!(Abs[cc] < 1),
    Print["Rocker unreachable (|cc| >= 1): cc=", N[cc, 6]];
    Exit[1];
  ];
  psi = ArcCos[cc];
  alpha = ArcTan[ux, uy];
  base = alpha - phi;
  c0 = base + psi;
  c1 = base - psi;
  th = If[fsWrappedAngleDiff[c0, seedAngle] <= fsWrappedAngleDiff[c1, seedAngle],
    fsWrapAngleNear[c0, seedAngle],
    fsWrapAngleNear[c1, seedAngle]
  ];
  sTh = Sin[th]; cTh = Cos[th];
  tip = {
    pivot[[1]] + pushArm[[1]]*cTh - pushArm[[2]]*sTh,
    pivot[[2]] + pushArm[[1]]*sTh + pushArm[[2]]*cTh,
    pivot[[3]] + pushArm[[3]]
  };
  dTip = {
    -pushArm[[1]]*sTh - pushArm[[2]]*cTh,
    pushArm[[1]]*cTh - pushArm[[2]]*sTh,
    0
  };
  dmpTip = {
    pivot[[1]] + dampArm[[1]]*cTh - dampArm[[2]]*sTh,
    pivot[[2]] + dampArm[[1]]*sTh + dampArm[[2]]*cTh,
    pivot[[3]] + dampArm[[3]]
  };
  dmpV = dmpTip - dampAnchor;
  Lval = Sqrt[dmpV.dmpV];
  dDmp = {
    -dampArm[[1]]*sTh - dampArm[[2]]*cTh,
    dampArm[[1]]*cTh - dampArm[[2]]*sTh,
    0
  };
  dLdTh = (dmpV.dDmp) / Lval;
  rodRes = Abs[Sqrt[(tip - pmb).(tip - pmb)] - lrod];
  <|
    "angle" -> th,
    "tip" -> tip,
    "dTip" -> dTip,
    "damperLength" -> Lval,
    "dLdTheta" -> dLdTh,
    "sinPsi" -> Sin[psi],
    "rodResidual" -> rodRes
  |>
];

fsExtractVariationSlopes[cm_, dX_, Ru_, ab_, cb_, pb_, bodyR_, v1_, v2_, n1_, e1_, n3_, e3_, tip_, dTip_, pmb_, dLdTh_] := Module[
  {dbl = dX[[1;;3]], dbu = dX[[4;;6]], dbt = dX[[7;;9]],
   bll = cm["bll"], pml = cm["pml"], u1 = cm["u1"], u2 = cm["u2"], u3 = cm["u3"],
   dv1, dv2, de1, dw3, de3, de2, dRu, dcb, dpm, Om, phiUb, kPhi, cpr, ar, phiUr, phiUperp,
   pBear, wVec, dTh, dL},
  dv1 = dbu - dbl; dv2 = dbt - dbl;
  de1 = (dv1 - (e1.dv1)*e1)/n1;
  dw3 = Cross[dv1, v2] + Cross[v1, dv2];
  de3 = (dw3 - (e3.dw3)*e3)/n3;
  de2 = Cross[de3, e1] + Cross[e3, de1];
  dRu = Outer[Times, de1, u1] + Outer[Times, de2, u2] + Outer[Times, de3, u3];
  dcb = dbl - dRu.bll;
  dpm = dbl + dRu.(pml - bll);
  Om = dRu.Transpose[Ru];
  phiUb = {Om[[3, 2]], Om[[1, 3]], Om[[2, 1]]};
  kPhi = phiUb.ab;
  cpr = bodyR.dcb;
  ar = bodyR.ab;
  phiUr = bodyR.phiUb;
  phiUperp = phiUr - kPhi*ar;
  pBear = cpr + Cross[phiUperp, bodyR.(pb - cb)];
  wVec = tip - pmb;
  dTh = (wVec.dpm) / (wVec.dTip);
  dL = dLdTh*dTh;
  <|
    "pBear" -> pBear,
    "kPhi" -> kPhi,
    "dTheta" -> dTh,
    "dL" -> dL,
    "skewErr" -> Max[Abs[Om + Transpose[Om]]]
  |>
];

fsSolveCornerExact[cm_, bodyPos_, bodyR_, rackShift_, roadY_, seedX_, seedRockerAngle_, useNominalRod_: False] := Module[
  {prec = cm["prec"], nb, ati, yBody, x, F, J, Ru, cb, ab, pmb, nba, cosg,
   v1, v2, n1, e1, n3, e3, dx, tol, lrod, rkSol, pb, pr, cr, ar,
   dFdy, dXdy, dySlopes, dFdr, dXdr, drSlopes, fwdB, steerRad, maxRes},
  nb = SetPrecision[Transpose[bodyR].{0, 1, 0}, prec];
  ati = SetPrecision[cm["ati0"] + {0, 0, If[cm["front"], N[rackShift, prec], 0]}, prec];
  yBody = SetPrecision[N[bodyPos[[2]], prec], prec];
  x = SetPrecision[If[seedX === None, cm["x0"], seedX], prec];
  tol = 10^(-(prec - 10));
  Do[
    {F, J, Ru, cb, ab, pmb, nba, cosg, v1, v2, n1, e1, n3, e3} =
      fsEvalEuclideanFJ[cm, x, ati, yBody, nb, SetPrecision[N[roadY, prec], prec]];
    If[Max[Abs[F]] < tol, Break[]];
    dx = LinearSolve[SetPrecision[J, prec], SetPrecision[-F, prec]];
    x = SetPrecision[x + dx, prec];
  , {25}];
  {F, J, Ru, cb, ab, pmb, nba, cosg, v1, v2, n1, e1, n3, e3} =
    fsEvalEuclideanFJ[cm, x, ati, yBody, nb, SetPrecision[N[roadY, prec], prec]];
  maxRes = Max[Abs[F]];
  If[maxRes > 10^(-(prec - 18)) || ab[[3]] < 1/2,
    Throw["Corner convergence or branch failure: maxRes=" <> ToString[N[maxRes, 5]] <> " az=" <> ToString[N[ab[[3]], 5]]]
  ];
  lrod = If[useNominalRod, cm["lrodNom"], cm["lrodEff"]];
  rkSol = fsSolveRockerExact[cm, pmb, lrod, SetPrecision[N[seedRockerAngle, prec], prec]];
  pb = cb + cm["rw"]*(-nb + nba*ab)/cosg;
  cr = SetPrecision[N[bodyPos, prec], prec] + bodyR.cb;
  pr = SetPrecision[N[bodyPos, prec], prec] + bodyR.pb;
  ar = bodyR.ab;
  dFdy = {0, 0, 0, 0, 0, 0, 0, 0, -1};
  dXdy = -LinearSolve[SetPrecision[J, prec], SetPrecision[dFdy, prec]];
  dySlopes = fsExtractVariationSlopes[
    cm, dXdy, Ru, ab, cb, pb, bodyR, v1, v2, n1, e1, n3, e3,
    rkSol["tip"], rkSol["dTip"], pmb, rkSol["dLdTheta"]
  ];
  If[cm["front"],
    dFdr = {0, 0, 0, 0, -2*(x[[9]] - ati[[3]]), 0, 0, 0, 0};
    dXdr = -LinearSolve[SetPrecision[J, prec], SetPrecision[dFdr, prec]];
    drSlopes = fsExtractVariationSlopes[
      cm, dXdr, Ru, ab, cb, pb, bodyR, v1, v2, n1, e1, n3, e3,
      rkSol["tip"], rkSol["dTip"], pmb, rkSol["dLdTheta"]
    ],
    drSlopes = <|"pBear" -> {0, 0, 0}, "kPhi" -> 0, "dTheta" -> 0, "dL" -> 0, "skewErr" -> 0|>
  ];
  fwdB = Cross[{0, 1, 0}, ab];
  steerRad = ArcTan[fwdB[[1]], -fwdB[[3]]];
  <|
    "x" -> x,
    "bl" -> x[[1;;3]],
    "bu" -> x[[4;;6]],
    "bt" -> x[[7;;9]],
    "pm" -> pmb,
    "cb" -> cb,
    "ab" -> ab,
    "pb" -> pb,
    "cr" -> cr,
    "pr" -> pr,
    "ar" -> ar,
    "ati" -> ati,
    "Ru" -> Ru,
    "rockerAngle" -> rkSol["angle"],
    "rockerTip" -> rkSol["tip"],
    "dRockerTipDTheta" -> rkSol["dTip"],
    "damperLength" -> rkSol["damperLength"],
    "sinPsi" -> rkSol["sinPsi"],
    "wheelSteerRad" -> steerRad,
    "sinGamma" -> -nba,
    "kx" -> dySlopes["pBear"][[1]],
    "kyCheck" -> dySlopes["pBear"][[2]],
    "kz" -> dySlopes["pBear"][[3]],
    "kPhi" -> dySlopes["kPhi"],
    "dThetaDyc" -> dySlopes["dTheta"],
    "sTheta" -> -dySlopes["dTheta"],
    "dLDyc" -> dySlopes["dL"],
    "motionRatio" -> -dySlopes["dL"],
    "kRackX" -> drSlopes["pBear"][[1]],
    "kRackYCheck" -> drSlopes["pBear"][[2]],
    "kRackZ" -> drSlopes["pBear"][[3]],
    "kRackPhi" -> drSlopes["kPhi"],
    "dThetaDRack" -> drSlopes["dTheta"],
    "dLDRack" -> drSlopes["dL"],
    "maxConstraintResidual" -> Max[maxRes, rkSol["rodResidual"]],
    "skewErr" -> Max[dySlopes["skewErr"], drSlopes["skewErr"]]
  |>
];

fsSolvePluckerExact[cm_, sol_, bodyR_, fInboard_, fxRoad_, fzRoad_, tauUpright_] := Module[
  {prec = cm["prec"], fi, fx, fz, tu, nvw, Fb, Mb, ab, cb, pb,
   rodsA, rodsQ, S, uVec, fRods, u6, tauRod, fiPluck, eqRes, dualRes},
  fi = SetPrecision[N[fInboard, prec], prec];
  fx = SetPrecision[N[fxRoad, prec], prec];
  fz = SetPrecision[N[fzRoad, prec], prec];
  tu = SetPrecision[N[tauUpright, prec], prec];
  nvw = fi - fx*sol["kx"] - fz*sol["kz"] - tu*sol["kPhi"];
  Fb = Transpose[bodyR].{fx, nvw, fz};
  ab = sol["ab"]; cb = sol["cb"]; pb = sol["pb"];
  Mb = Cross[pb - cb, Fb];
  Mb = Mb - (Mb.ab)*ab + tu*ab;
  rodsA = {cm["alf"], cm["alr"], cm["auf"], cm["aur"], sol["ati"], sol["rockerTip"]};
  rodsQ = {sol["bl"], sol["bl"], sol["bu"], sol["bu"], sol["bt"], sol["pm"]};
  S = Transpose[Table[
    uVec = rodsA[[k]] - rodsQ[[k]];
    uVec = uVec / Sqrt[uVec.uVec];
    Join[uVec, Cross[rodsQ[[k]] - cb, uVec]],
    {k, 1, 6}
  ]];
  fRods = LinearSolve[SetPrecision[S, prec], SetPrecision[-Join[Fb, Mb], prec]];
  eqRes = Max[Abs[S.fRods + Join[Fb, Mb]]];
  u6 = sol["rockerTip"] - sol["pm"];
  u6 = u6 / Sqrt[u6.u6];
  tauRod = (-fRods[[6]]*u6).sol["dRockerTipDTheta"];
  fiPluck = -tauRod*sol["sTheta"];
  dualRes = Abs[fiPluck - fi];
  <|
    "normalVirtualWorkN" -> nvw,
    "rodBodyAnchors" -> rodsA,
    "rodUprightPoints" -> rodsQ,
    "axialForcesN" -> fRods,
    "tauRodToRockerNm" -> tauRod,
    "fInboardFromPluckerN" -> fiPluck,
    "dualityResidualN" -> dualRes,
    "pluckerEquilibriumResidual" -> eqRes
  |>
];

fsWriteDeterministicJson[path_String, data_] := Module[{dir, text, encoded},
  dir = DirectoryName[path];
  If[dir =!= "" && !DirectoryQ[dir], CreateDirectory[dir, CreateIntermediateDirectories -> True]];
  encoded = ExportString[data, "RawJSON", "Compact" -> True];
  If[!StringQ[encoded],
    Print["JSON export failed for ", path];
    Exit[1];
  ];
  text = encoded <> "\n";
  Export[path, text, "Text", CharacterEncoding -> "UTF-8"];
  path
];

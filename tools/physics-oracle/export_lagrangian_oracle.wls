scriptDir = DirectoryName[ExpandFileName[$InputFileName]];
Get[FileNameJoin[{scriptDir, "common_spec.wl"}]];

buildClosedFormCorner[cm_] := Module[
  {buildCirc, cL, cU, bll = cm["bll"], btl = cm["btl"], u1 = cm["u1"],
   sol0, bl0, bu0, bt0, al0, au0, d1, A, B, rhs, R, phi, ang1, ang2, signU,
   dUL, tProj, tPerp, e10, qT, wA, wProj, wPerp, nW, p10, p20, cPhi, sPhi, btCand, signT,
   tip0, pm0, pv0, ux0, uy0, tx0, ty0, signR},
  buildCirc[af_, ar_, lf2_, lr2_] := Module[{dvec, d, ax, s, r2, cen, ref, e1c, e2c},
    dvec = af - ar; d = Sqrt[dvec.dvec]; ax = dvec/d;
    s = (d^2 + lr2 - lf2)/(2*d); r2 = lr2 - s^2;
    cen = ar + s*ax;
    ref = If[Abs[ax[[3]]] < 9/10, {0, 0, 1}, {0, 1, 0}];
    e1c = ref - (ref.ax)*ax; e1c = e1c/Sqrt[e1c.e1c];
    e2c = Cross[ax, e1c];
    <|"cen" -> cen, "r" -> Sqrt[r2], "e1" -> e1c, "e2" -> e2c|>
  ];
  cL = buildCirc[cm["alf"], cm["alr"], cm["llf2"], cm["llr2"]];
  cU = buildCirc[cm["auf"], cm["aur"], cm["luf2"], cm["lur2"]];
  sol0 = fsSolveCornerExact[cm, {0, 0, 0}, IdentityMatrix[3], 0, 0, None, 0, True];
  bl0 = sol0["bl"]; bu0 = sol0["bu"]; bt0 = sol0["bt"];
  al0 = ArcTan[(bl0 - cL["cen"]).cL["e1"], (bl0 - cL["cen"]).cL["e2"]];
  au0 = ArcTan[(bu0 - cU["cen"]).cU["e1"], (bu0 - cU["cen"]).cU["e2"]];
  d1 = bl0 - cU["cen"];
  A = 2*cU["r"]*(cU["e1"].d1);
  B = 2*cU["r"]*(cU["e2"].d1);
  rhs = cU["r"]^2 + d1.d1 - cm["dUL2"];
  R = Sqrt[A^2 + B^2];
  phi = ArcTan[A, B];
  ang1 = phi + ArcCos[rhs/R];
  ang2 = phi - ArcCos[rhs/R];
  signU = If[fsWrappedAngleDiff[ang1, au0] <= fsWrappedAngleDiff[ang2, au0], 1, -1];
  dUL = Sqrt[cm["dUL2"]];
  tProj = (btl - bll).u1;
  tPerp = Sqrt[(btl - bll).(btl - bll) - tProj^2];
  e10 = (bu0 - bl0)/dUL;
  qT = bl0 + tProj*e10;
  wA = cm["ati0"] - qT;
  wProj = wA.e10;
  wPerp = wA - wProj*e10;
  nW = Sqrt[wPerp.wPerp];
  p10 = wPerp/nW;
  p20 = Cross[e10, p10];
  cPhi = (tPerp^2 + wA.wA - cm["lti2"])/(2*tPerp*nW);
  sPhi = Sqrt[1 - cPhi^2];
  btCand = qT + tPerp*(cPhi*p10 + sPhi*p20);
  signT = If[Norm[btCand - bt0] < Norm[(qT + tPerp*(cPhi*p10 - sPhi*p20)) - bt0], 1, -1];
  tip0 = sol0["rockerTip"]; pm0 = sol0["pm"]; pv0 = cm["pivot"];
  ux0 = pm0[[1]] - pv0[[1]]; uy0 = pm0[[2]] - pv0[[2]];
  tx0 = tip0[[1]] - pv0[[1]]; ty0 = tip0[[2]] - pv0[[2]];
  signR = If[ux0*ty0 - uy0*tx0 >= 0, 1, -1];
  Join[cm, <|
    "cLcen" -> cL["cen"], "cLr" -> cL["r"], "cLe1" -> cL["e1"], "cLe2" -> cL["e2"],
    "cUcen" -> cU["cen"], "cUr" -> cU["r"], "cUe1" -> cU["e1"], "cUe2" -> cU["e2"],
    "al0" -> al0, "signU" -> signU, "signT" -> signT, "signR" -> signR,
    "dUL" -> dUL, "tProj" -> tProj, "tPerp" -> tPerp,
    "designSol" -> sol0
  |>]
];

makeCornerEvaluator[m_, needDamp_, needTan_, needDiag_] := With[
  {cLcen = m["cLcen"], cLr = m["cLr"], cLe1 = m["cLe1"], cLe2 = m["cLe2"],
   cUcen = m["cUcen"], cUr = m["cUr"], cUe1 = m["cUe1"], cUe2 = m["cUe2"],
   dUL = m["dUL"], dUL2 = m["dUL2"], tProj = m["tProj"], tPerp = m["tPerp"],
   ati0 = m["ati0"], lti2 = m["lti2"], rw = m["rw"],
   cB1 = m["cB1"], cB2 = m["cB2"], cB3 = m["cB3"],
   cA1 = m["cA1"], cA2 = m["cA2"], cA3 = m["cA3"],
   cP1 = m["cP1"], cP2 = m["cP2"], cP3 = m["cP3"],
   signU = m["signU"], signT = m["signT"], signR = m["signR"],
   px0 = m["pivot"][[1]], py0 = m["pivot"][[2]], pz0 = m["pivot"][[3]] + m["pushArm"][[3]],
   pax = m["pushArm"][[1]], pay = m["pushArm"][[2]],
   dax = m["dampArm"][[1]], day = m["dampArm"][[2]], dpz = m["pivot"][[3]] + m["dampArm"][[3]],
   dampAnchor = m["dampAnchor"], rho = m["pushRho"], rho2 = m["pushRho"]^2,
   lrod2 = m["lrodEff"]^2, baseAng = m["designSol"]["rockerAngle"],
   cBase = Cos[m["designSol"]["rockerAngle"]], sBase = Sin[m["designSol"]["rockerAngle"]]},
  Function[{bodyPos, bodyR, nb, al},
    Module[
      {cAl = Cos[al], sAl = Sin[al], bl, dbl, d1, A, B, rhs, R, cPsi, sPsi, cAu, sAu, bu, dbu,
       dA, dB, dRhs, dAu, e1, de1, qT, dqT, wA, dwA, wProj, dwProj, wPerp, dwPerp,
       nW, dnW, p1, dp1, p2, dp2, cPhi, dcPhi, sPhi, dsPhi, bt, dbt, v2, dv2,
       w3, n3, e3, e2, dw3, de3, de2, cb, ab, pmb, dcb, dab, dpm, nba, cosg,
       f9, df9, ux, uy, uz, a2, a, d2, cc, sc, tx, ty, tipx, tipy, dTipx, dTipy,
       cThR, sThR, cDel, sDel, th, wx, wy, dThDy, sTh, dLdy,
       dmpV, Lval, dDmp, pb, pr, phiUb, kPhi, cpr, ar, phiUr, phiUperp, relR, pBear, kx, kz},
      bl = cLcen + cLr*(cAl*cLe1 + sAl*cLe2);
      d1 = bl - cUcen;
      A = 2*cUr*(cUe1.d1); B = 2*cUr*(cUe2.d1);
      rhs = cUr^2 + d1.d1 - dUL2;
      R = Sqrt[A^2 + B^2];
      cPsi = rhs/R; sPsi = signU*Sqrt[1 - cPsi^2];
      cAu = (A*cPsi - B*sPsi)/R; sAu = (B*cPsi + A*sPsi)/R;
      bu = cUcen + cUr*(cAu*cUe1 + sAu*cUe2);
      e1 = (bu - bl)/dUL;
      qT = bl + tProj*e1;
      wA = ati0 - qT;
      wProj = wA.e1; wPerp = wA - wProj*e1;
      nW = Sqrt[wPerp.wPerp];
      p1 = wPerp/nW;
      p2 = {e1[[2]]*p1[[3]] - e1[[3]]*p1[[2]], e1[[3]]*p1[[1]] - e1[[1]]*p1[[3]], e1[[1]]*p1[[2]] - e1[[2]]*p1[[1]]};
      cPhi = (tPerp^2 + wA.wA - lti2)/(2*tPerp*nW);
      sPhi = signT*Sqrt[1 - cPhi^2];
      bt = qT + tPerp*(cPhi*p1 + sPhi*p2);
      v2 = bt - bl;
      w3 = {e1[[2]]*v2[[3]] - e1[[3]]*v2[[2]], e1[[3]]*v2[[1]] - e1[[1]]*v2[[3]], e1[[1]]*v2[[2]] - e1[[2]]*v2[[1]]};
      n3 = Sqrt[w3.w3]; e3 = w3/n3;
      e2 = {e3[[2]]*e1[[3]] - e3[[3]]*e1[[2]], e3[[3]]*e1[[1]] - e3[[1]]*e1[[3]], e3[[1]]*e1[[2]] - e3[[2]]*e1[[1]]};
      cb = bl - (cB1*e1 + cB2*e2 + cB3*e3);
      ab = cA1*e1 + cA2*e2 + cA3*e3;
      nba = nb.ab; cosg = Sqrt[1 - nba^2];
      dbl = cLr*(-sAl*cLe1 + cAl*cLe2);
      dA = 2*cUr*(cUe1.dbl); dB = 2*cUr*(cUe2.dbl);
      dRhs = 2*(d1.dbl);
      dAu = (dRhs - dA*cAu - dB*sAu) / (-A*sAu + B*cAu);
      dbu = cUr*(-sAu*cUe1 + cAu*cUe2)*dAu;
      de1 = (dbu - dbl)/dUL;
      dqT = dbl + tProj*de1;
      dwA = -dqT;
      dwProj = dwA.e1 + wA.de1;
      dwPerp = dwA - dwProj*e1 - wProj*de1;
      dnW = p1.dwPerp;
      dp1 = (dwPerp - dnW*p1)/nW;
      dp2 = {de1[[2]]*p1[[3]] - de1[[3]]*p1[[2]] + e1[[2]]*dp1[[3]] - e1[[3]]*dp1[[2]],
             de1[[3]]*p1[[1]] - de1[[1]]*p1[[3]] + e1[[3]]*dp1[[1]] - e1[[1]]*dp1[[3]],
             de1[[1]]*p1[[2]] - de1[[2]]*p1[[1]] + e1[[1]]*dp1[[2]] - e1[[2]]*dp1[[1]]};
      dcPhi = (wA.dwA)/(tPerp*nW) - cPhi*(dnW/nW);
      dsPhi = -cPhi*dcPhi/sPhi;
      dbt = dqT + tPerp*(dcPhi*p1 + cPhi*dp1 + dsPhi*p2 + sPhi*dp2);
      dv2 = dbt - dbl;
      dw3 = {de1[[2]]*v2[[3]] - de1[[3]]*v2[[2]] + e1[[2]]*dv2[[3]] - e1[[3]]*dv2[[2]],
             de1[[3]]*v2[[1]] - de1[[1]]*v2[[3]] + e1[[3]]*dv2[[1]] - e1[[1]]*dv2[[3]],
             de1[[1]]*v2[[2]] - de1[[2]]*v2[[1]] + e1[[1]]*dv2[[2]] - e1[[2]]*dv2[[1]]};
      de3 = (dw3 - (e3.dw3)*e3)/n3;
      de2 = {de3[[2]]*e1[[3]] - de3[[3]]*e1[[2]] + e3[[2]]*de1[[3]] - e3[[3]]*de1[[2]],
             de3[[3]]*e1[[1]] - de3[[1]]*e1[[3]] + e3[[3]]*de1[[1]] - e3[[1]]*de1[[3]],
             de3[[1]]*e1[[2]] - de3[[2]]*e1[[1]] + e3[[1]]*de1[[2]] - e3[[2]]*de1[[1]]};
      dcb = dbl - (cB1*de1 + cB2*de2 + cB3*de3);
      dab = cA1*de1 + cA2*de2 + cA3*de3;
      df9 = nb.dcb + (rw*nba/cosg)*(nb.dab);
      pmb = bl + cP1*e1 + cP2*e2 + cP3*e3;
      dpm = (dbl + cP1*de1 + cP2*de2 + cP3*de3)/df9;
      ux = pmb[[1]] - px0; uy = pmb[[2]] - py0; uz = pmb[[3]] - pz0;
      a2 = ux^2 + uy^2; a = Sqrt[a2]; d2 = lrod2 - uz^2;
      cc = (rho2 + a2 - d2)/(2*rho*a);
      sc = signR*Sqrt[1 - cc^2];
      tx = (ux*cc - uy*sc)/a; ty = (uy*cc + ux*sc)/a;
      tipx = px0 + rho*tx; tipy = py0 + rho*ty;
      dTipx = -rho*ty; dTipy = rho*tx;
      cThR = (pax*tx + pay*ty)/rho;
      sThR = (pax*ty - pay*tx)/rho;
      cDel = cBase*cThR + sBase*sThR;
      sDel = cBase*sThR - sBase*cThR;
      th = baseAng + ArcTan[cDel, sDel];
      wx = tipx - pmb[[1]]; wy = tipy - pmb[[2]];
      dThDy = (wx*dpm[[1]] + wy*dpm[[2]] - uz*dpm[[3]])/(wx*dTipx + wy*dTipy);
      sTh = -dThDy;
      If[needDamp,
        dmpV = {px0 + dax*cThR - day*sThR, py0 + dax*sThR + day*cThR, dpz} - dampAnchor;
        Lval = Sqrt[dmpV.dmpV];
        dDmp = {-dax*sThR - day*cThR, dax*cThR - day*sThR, 0};
        dLdy = ((dmpV.dDmp)/Lval)*dThDy,
        dLdy = 0;
      ];
      pb = cb + rw*(-nb + nba*ab)/cosg;
      pr = bodyPos + bodyR.pb;
      If[needTan,
        phiUb = {
          e1[[2]]*de1[[3]] - e1[[3]]*de1[[2]] + e2[[2]]*de2[[3]] - e2[[3]]*de2[[2]] + e3[[2]]*de3[[3]] - e3[[3]]*de3[[2]],
          e1[[3]]*de1[[1]] - e1[[1]]*de1[[3]] + e2[[3]]*de2[[1]] - e2[[1]]*de2[[3]] + e3[[3]]*de3[[1]] - e3[[1]]*de3[[3]],
          e1[[1]]*de1[[2]] - e1[[2]]*de1[[1]] + e2[[1]]*de2[[2]] - e2[[2]]*de2[[1]] + e3[[1]]*de3[[2]] - e3[[2]]*de3[[1]]
        }/(2*df9);
        kPhi = phiUb.ab;
        cpr = bodyR.(dcb/df9);
        ar = bodyR.ab;
        phiUr = bodyR.phiUb;
        phiUperp = phiUr - kPhi*ar;
        relR = bodyR.(pb - cb);
        pBear = cpr + {
          phiUperp[[2]]*relR[[3]] - phiUperp[[3]]*relR[[2]],
          phiUperp[[3]]*relR[[1]] - phiUperp[[1]]*relR[[3]],
          phiUperp[[1]]*relR[[2]] - phiUperp[[2]]*relR[[1]]
        };
        kx = pBear[[1]]; kz = pBear[[3]],
        kx = 0; kz = 0;
      ];
      If[needDiag,
        f9 = bodyPos[[2]] + nb.cb - rw*cosg;
        {f9, df9, th, sTh, dLdy, pr, kx, kz, cb},
        {df9, th, sTh, dLdy, pr, kx, kz}
      ]
    ]
  ]
];

buildVehicleModel[vehicle_, setup_, boundary_, prec_] := Module[
  {frontRig, rearRig, baseCorners, corners, designSols, asmRightF, asmRightR,
   wheelbase, trackF, trackR, xF, xR, mass, totalWeight, frontFrac, dBoxX, dBoxY,
   xCg, hCg, zCg, cgBody, iScale, len, wid, hgt, ixx, iyy, izz, inertiaDiag,
   frontAxle, rearAxle, rightShareF, rightShareR, baseLoads, torsionRates, arbRates,
   damperRates, refAngles},
  frontRig = <|
    "id" -> "front", "rigFamily" -> "front", "front" -> True,
    "wheelRadius" -> vehicle["wheelRadius"],
    "tieRodDeltaMm" -> setup["tieRodDeltaMmF"],
    "camberShimDeg" -> setup["camberShimDegF"],
    "rodLengthDeltaMm" -> setup["rodLengthDeltaMmF"],
    "axleSpec" -> vehicle["frontSuspension"],
    "hubGuess" -> {170/100, 355/1000, 80/100}
  |>;
  rearRig = <|
    "id" -> "rear", "rigFamily" -> "rear", "front" -> False,
    "wheelRadius" -> vehicle["wheelRadius"],
    "tieRodDeltaMm" -> setup["tieRodDeltaMmR"],
    "camberShimDeg" -> setup["camberShimDegR"],
    "rodLengthDeltaMm" -> setup["rodLengthDeltaMmR"],
    "axleSpec" -> vehicle["rearSuspension"],
    "hubGuess" -> {-170/100, 355/1000, 755/1000}
  |>;
  baseCorners = {
    fsBuildCornerModel[frontRig, 0, prec],
    fsBuildCornerModel[frontRig, 1, prec],
    fsBuildCornerModel[rearRig, 2, prec],
    fsBuildCornerModel[rearRig, 3, prec]
  };
  corners = Map[buildClosedFormCorner, baseCorners];
  designSols = Table[corners[[i]]["designSol"], {i, 1, 4}];
  asmRightF = designSols[[2]];
  asmRightR = designSols[[4]];
  xF = asmRightF["cb"][[1]];
  xR = asmRightR["cb"][[1]];
  wheelbase = xF - xR;
  trackF = 2*asmRightF["cb"][[3]];
  trackR = 2*asmRightR["cb"][[3]];
  mass = N[vehicle["dryMass"] + setup["fuelMass"], prec];
  totalWeight = mass*N[fsGravity, prec];
  frontFrac = N[setup["frontWeightPct"]/100, prec];
  dBoxX = N[(vehicle["frontSuspension"]["cartridge"]["boxX"] - fsDefaultFrontBoxX) +
            (vehicle["rearSuspension"]["cartridge"]["boxX"] - fsDefaultRearBoxX), prec];
  dBoxY = N[(vehicle["frontSuspension"]["cartridge"]["boxY"] - fsDefaultFrontBoxY) +
            (vehicle["rearSuspension"]["cartridge"]["boxY"] - fsDefaultRearBoxY), prec];
  xCg = xR + frontFrac*wheelbase + (N[fsInboardCartridgeMass, prec]/mass)*dBoxX;
  hCg = N[setup["cgHeight"], prec] + (N[fsInboardCartridgeMass, prec]/mass)*dBoxY;
  zCg = N[setup["cgLateral"], prec];
  cgBody = {xCg, hCg, zCg};
  iScale = N[vehicle["inertiaScale"], prec];
  len = wheelbase + N[7/10, prec];
  wid = Max[trackF, trackR] + N[18/100, prec];
  hgt = N[86/100, prec];
  ixx = (mass/12)*(hgt^2 + wid^2)*iScale;
  iyy = (mass/12)*(len^2 + wid^2)*iScale;
  izz = (mass/12)*(len^2 + hgt^2)*iScale;
  inertiaDiag = {ixx, iyy, izz};
  frontAxle = totalWeight*frontFrac;
  rearAxle = totalWeight - frontAxle;
  rightShareF = Min[98/100, Max[2/100, 1/2 + zCg/trackF]];
  rightShareR = Min[98/100, Max[2/100, 1/2 + zCg/trackR]];
  baseLoads = {
    frontAxle*(1 - rightShareF),
    frontAxle*rightShareF,
    rearAxle*(1 - rightShareR),
    rearAxle*rightShareR
  };
  torsionRates = N[{setup["torsionRateF"], setup["torsionRateF"], setup["torsionRateR"], setup["torsionRateR"]}, prec];
  arbRates = N[{setup["arbRateF"], setup["arbRateR"]}, prec];
  damperRates = N[{setup["damperRateF"], setup["damperRateR"]}, prec];
  refAngles = Table[
    designSols[[i]]["rockerAngle"] + baseLoads[[i]]/(torsionRates[[i]]*designSols[[i]]["sTheta"]),
    {i, 1, 4}
  ];
  <|
    "prec" -> prec,
    "corners" -> corners,
    "mass" -> mass,
    "gravity" -> N[fsGravity, prec],
    "cgBody" -> cgBody,
    "inertiaDiag" -> inertiaDiag,
    "torsionRates" -> torsionRates,
    "torsionRefAngles" -> refAngles,
    "arbRates" -> arbRates,
    "damperRates" -> damperRates,
    "frictionMu" -> N[boundary["surfaceGrip"], prec]
  |>
];

runTrajectory[trajId_, vehicle_, setup_, boundary_, forcing_, initSpec_, wp_, pg_, ag_] := Module[
  {intPrec = wp + 11, outPrec = wp + 4, vm, needDamp, needTan, evalsFast, evalsDiag,
   pitch0, roll0, q0, R0, bodyPos0, cg0, vel0, om0, al0, stateDim, y0,
   cgB, mass, grav, ixx, iyy, izz, invMass, invIxx, invIyy, invIzz,
   ktb, refA, karbF, karbR, cDampF, cDampR, mu, hasForcing, fAmp, fFreq, fPhase, twoPi,
   rhsCount = 0, rhsFast, evalDiag, sol, yf, tStart, samples, e0, maxDrift, maxRelDrift,
   maxLedger, maxF9, minNormal, maxTravel, minPatchSpeed, k, tVal, stNow, ev, qUnit,
   wExtVal, dDampVal, dFricVal, ledgerRes, wheelTravel, i},
  tStart = AbsoluteTime[];
  vm = buildVehicleModel[vehicle, setup, boundary, intPrec];
  cDampF = vm["damperRates"][[1]];
  cDampR = vm["damperRates"][[2]];
  mu = vm["frictionMu"];
  needDamp = (cDampF > 0 || cDampR > 0);
  needTan = (mu > 0);
  hasForcing = (forcing["kind"] =!= "none");
  stateDim = If[hasForcing || needDamp || needTan, 20, 17];
  fAmp = SetPrecision[N[forcing["ampN"], intPrec], intPrec];
  fFreq = SetPrecision[N[forcing["freqHz"], intPrec], intPrec];
  fPhase = SetPrecision[N[forcing["phaseRad"], intPrec], intPrec];
  twoPi = N[2*Pi, intPrec];
  evalsFast = Table[makeCornerEvaluator[vm["corners"][[i]], needDamp, needTan, False], {i, 1, 4}];
  evalsDiag = Table[makeCornerEvaluator[vm["corners"][[i]], needDamp, needTan, True], {i, 1, 4}];
  pitch0 = N[initSpec["pitchDeg"]*Pi/180, intPrec];
  roll0 = N[initSpec["rollDeg"]*Pi/180, intPrec];
  q0 = fsQuatFromEuler[0, pitch0, roll0];
  R0 = fsRotationFromQuat[q0];
  bodyPos0 = N[{0, initSpec["heaveM"], 0}, intPrec];
  cg0 = bodyPos0 + R0.vm["cgBody"];
  vel0 = N[initSpec["cgVel"], intPrec];
  om0 = N[initSpec["omegaBody"], intPrec];
  al0 = Table[
    Module[{c = vm["corners"][[i]], s0, bl0},
      s0 = fsSolveCornerExact[c, bodyPos0, R0, 0, 0, None, c["designSol"]["rockerAngle"]];
      bl0 = s0["bl"];
      ArcTan[(bl0 - c["cLcen"]).c["cLe1"], (bl0 - c["cLcen"]).c["cLe2"]]
    ],
    {i, 1, 4}
  ];
  y0 = SetPrecision[
    If[stateDim == 20,
      Join[cg0, vel0, q0, om0, al0, {0, 0, 0}],
      Join[cg0, vel0, q0, om0, al0]
    ],
    outPrec
  ];
  cgB = vm["cgBody"]; mass = vm["mass"]; grav = vm["gravity"];
  ixx = vm["inertiaDiag"][[1]]; iyy = vm["inertiaDiag"][[2]]; izz = vm["inertiaDiag"][[3]];
  invMass = 1/mass; invIxx = 1/ixx; invIyy = 1/iyy; invIzz = 1/izz;
  ktb = vm["torsionRates"]; refA = vm["torsionRefAngles"];
  karbF = vm["arbRates"][[1]]; karbR = vm["arbRates"][[2]];

  rhsFast[tRaw_?NumericQ, stRaw_List /; Length[stRaw] == stateDim && VectorQ[stRaw, NumericQ]] := Module[
    {st = SetPrecision[stRaw, intPrec], tp, cg, vel, q, omB, al,
     Rbody, nb, omR, bodyPos, res, df9, th, sTh, dLdy, pr, kxArr, kzArr,
     fArb, fxExt, fyExt, fzExt, fxTot, fyTot, fzTot, mxTot, myTot, mzTot,
     alDot, dDampDot, dFricDot, j, ax, ay, az, vx, vy, vz, ycDot,
     fTb, cDamp, lDot, fDamp, fInb, vpx, vpz, vpNorm, ux, uz, nf, fx, fz,
     acc, mBody, ox, oy, oz, omDot, qDot, wExtDot},
    rhsCount++;
    cg = st[[1;;3]]; vel = st[[4;;6]]; q = st[[7;;10]]; omB = st[[11;;13]]; al = st[[14;;17]];
    Rbody = fsRotationFromQuat[q];
    nb = Rbody[[2]];
    omR = Rbody.omB;
    bodyPos = cg - Rbody.cgB;
    res = {
      evalsFast[[1]][bodyPos, Rbody, nb, al[[1]]],
      evalsFast[[2]][bodyPos, Rbody, nb, al[[2]]],
      evalsFast[[3]][bodyPos, Rbody, nb, al[[3]]],
      evalsFast[[4]][bodyPos, Rbody, nb, al[[4]]]
    };
    df9 = res[[All, 1]]; th = res[[All, 2]]; sTh = res[[All, 3]];
    dLdy = res[[All, 4]]; pr = res[[All, 5]]; kxArr = res[[All, 6]]; kzArr = res[[All, 7]];
    fArb = {
      -karbF*(th[[1]] - th[[2]])*sTh[[1]],
       karbF*(th[[1]] - th[[2]])*sTh[[2]],
      -karbR*(th[[3]] - th[[4]])*sTh[[3]],
       karbR*(th[[3]] - th[[4]])*sTh[[4]]
    };
    If[hasForcing,
      tp = SetPrecision[tRaw, intPrec];
      fxExt = fAmp[[1]]*Sin[twoPi*fFreq[[1]]*tp + fPhase[[1]]];
      fyExt = fAmp[[2]]*Sin[twoPi*fFreq[[2]]*tp + fPhase[[2]]];
      fzExt = fAmp[[3]]*Sin[twoPi*fFreq[[3]]*tp + fPhase[[3]]],
      fxExt = 0; fyExt = 0; fzExt = 0;
    ];
    fxTot = fxExt; fyTot = -mass*grav + fyExt; fzTot = fzExt;
    mxTot = 0; myTot = 0; mzTot = 0;
    alDot = ConstantArray[0, 4];
    dDampDot = 0; dFricDot = 0;
    Do[
      ax = pr[[j, 1]] - cg[[1]]; ay = pr[[j, 2]] - cg[[2]]; az = pr[[j, 3]] - cg[[3]];
      vx = vel[[1]] + omR[[2]]*az - omR[[3]]*ay;
      vy = vel[[2]] + omR[[3]]*ax - omR[[1]]*az;
      vz = vel[[3]] + omR[[1]]*ay - omR[[2]]*ax;
      ycDot = -vy;
      alDot[[j]] = ycDot / df9[[j]];
      fTb = -ktb[[j]]*(th[[j]] - refA[[j]])*sTh[[j]];
      If[needDamp,
        cDamp = If[j <= 2, cDampF, cDampR];
        lDot = dLdy[[j]]*ycDot;
        fDamp = cDamp*lDot*dLdy[[j]];
        dDampDot = dDampDot + cDamp*lDot^2,
        fDamp = 0;
      ];
      fInb = fTb + fArb[[j]] + fDamp;
      If[needTan,
        vpx = vx + kxArr[[j]]*ycDot;
        vpz = vz + kzArr[[j]]*ycDot;
        vpNorm = Sqrt[vpx^2 + vpz^2];
        ux = vpx / vpNorm; uz = vpz / vpNorm;
        nf = fInb / (1 - mu*(ux*kxArr[[j]] + uz*kzArr[[j]]));
        fx = -mu*nf*ux; fz = -mu*nf*uz;
        dFricDot = dFricDot + mu*nf*vpNorm;
        fxTot = fxTot + fx; fyTot = fyTot + nf; fzTot = fzTot + fz;
        mxTot = mxTot + ay*fz - az*nf;
        myTot = myTot + az*fx - ax*fz;
        mzTot = mzTot + ax*nf - ay*fx,
        nf = fInb;
        fyTot = fyTot + nf;
        mxTot = mxTot - az*nf;
        mzTot = mzTot + ax*nf;
      ];
    , {j, 1, 4}];
    acc = {fxTot*invMass, fyTot*invMass, fzTot*invMass};
    mBody = {
      Rbody[[1, 1]]*mxTot + Rbody[[2, 1]]*myTot + Rbody[[3, 1]]*mzTot,
      Rbody[[1, 2]]*mxTot + Rbody[[2, 2]]*myTot + Rbody[[3, 2]]*mzTot,
      Rbody[[1, 3]]*mxTot + Rbody[[2, 3]]*myTot + Rbody[[3, 3]]*mzTot
    };
    ox = omB[[1]]; oy = omB[[2]]; oz = omB[[3]];
    omDot = {
      (mBody[[1]] - (izz - iyy)*oy*oz)*invIxx,
      (mBody[[2]] - (ixx - izz)*oz*ox)*invIyy,
      (mBody[[3]] - (iyy - ixx)*ox*oy)*invIzz
    };
    qDot = (1/2)*{
      -q[[2]]*ox - q[[3]]*oy - q[[4]]*oz,
       q[[1]]*ox + q[[3]]*oz - q[[4]]*oy,
       q[[1]]*oy - q[[2]]*oz + q[[4]]*ox,
       q[[1]]*oz + q[[2]]*oy - q[[3]]*ox
    };
    If[stateDim == 20,
      wExtDot = fxExt*vel[[1]] + fyExt*vel[[2]] + fzExt*vel[[3]];
      SetPrecision[Join[vel, acc, qDot, omDot, alDot, {wExtDot, dDampDot, dFricDot}], outPrec],
      SetPrecision[Join[vel, acc, qDot, omDot, alDot], outPrec]
    ]
  ];

  evalDiag[tRaw_, stRaw_] := Module[
    {st = SetPrecision[stRaw, intPrec], cg, vel, q, qUnitLoc, omB, al,
     Rbody, nb, omR, bodyPos, res, f9, df9, th, sTh, dLdy, pr, kxArr, kzArr, cbList,
     fArb, nForce, minVp, j, arm, vRigidP, ycDot, fTb, cDamp, lDot, fDamp, fInb,
     vpx, vpz, vpNorm, ux, uz, ke, pe},
    cg = st[[1;;3]]; vel = st[[4;;6]]; q = st[[7;;10]]; omB = st[[11;;13]]; al = st[[14;;17]];
    qUnitLoc = q / Sqrt[q.q];
    Rbody = fsRotationFromQuat[qUnitLoc];
    nb = Rbody[[2]];
    omR = Rbody.omB;
    bodyPos = cg - Rbody.cgB;
    res = {
      evalsDiag[[1]][bodyPos, Rbody, nb, al[[1]]],
      evalsDiag[[2]][bodyPos, Rbody, nb, al[[2]]],
      evalsDiag[[3]][bodyPos, Rbody, nb, al[[3]]],
      evalsDiag[[4]][bodyPos, Rbody, nb, al[[4]]]
    };
    f9 = res[[All, 1]]; df9 = res[[All, 2]]; th = res[[All, 3]]; sTh = res[[All, 4]];
    dLdy = res[[All, 5]]; pr = res[[All, 6]]; kxArr = res[[All, 7]]; kzArr = res[[All, 8]];
    cbList = res[[All, 9]];
    fArb = {
      -karbF*(th[[1]] - th[[2]])*sTh[[1]],
       karbF*(th[[1]] - th[[2]])*sTh[[2]],
      -karbR*(th[[3]] - th[[4]])*sTh[[3]],
       karbR*(th[[3]] - th[[4]])*sTh[[4]]
    };
    nForce = ConstantArray[0, 4];
    minVp = SetPrecision[10^9, intPrec];
    Do[
      arm = pr[[j]] - cg;
      vRigidP = vel + Cross[omR, arm];
      ycDot = -vRigidP[[2]];
      fTb = -ktb[[j]]*(th[[j]] - refA[[j]])*sTh[[j]];
      If[needDamp,
        cDamp = If[j <= 2, cDampF, cDampR];
        lDot = dLdy[[j]]*ycDot;
        fDamp = cDamp*lDot*dLdy[[j]],
        fDamp = 0;
      ];
      fInb = fTb + fArb[[j]] + fDamp;
      If[needTan,
        vpx = vRigidP[[1]] + kxArr[[j]]*ycDot;
        vpz = vRigidP[[3]] + kzArr[[j]]*ycDot;
        vpNorm = Sqrt[vpx^2 + vpz^2];
        minVp = Min[minVp, vpNorm];
        ux = vpx / vpNorm; uz = vpz / vpNorm;
        nForce[[j]] = fInb / (1 - mu*(ux*kxArr[[j]] + uz*kzArr[[j]])),
        nForce[[j]] = fInb;
      ];
    , {j, 1, 4}];
    ke = (1/2)*mass*(vel.vel) + (1/2)*(ixx*omB[[1]]^2 + iyy*omB[[2]]^2 + izz*omB[[3]]^2);
    pe = mass*grav*cg[[2]] +
         (1/2)*Sum[ktb[[j]]*(th[[j]] - refA[[j]])^2, {j, 1, 4}] +
         (1/2)*karbF*(th[[1]] - th[[2]])^2 +
         (1/2)*karbR*(th[[3]] - th[[4]])^2;
    <|
      "qUnit" -> qUnitLoc,
      "th" -> th,
      "nForce" -> nForce,
      "ke" -> ke,
      "pe" -> pe,
      "totE" -> ke + pe,
      "maxF9" -> Max[Abs[f9]],
      "cbList" -> cbList,
      "minVp" -> minVp
    |>
  ];

  sol = NDSolve[
    {yVec'[t] == rhsFast[t, yVec[t]], yVec[0] == y0},
    yVec,
    {t, 0, 1},
    WorkingPrecision -> wp,
    PrecisionGoal -> pg,
    AccuracyGoal -> ag,
    Method -> "Adams",
    InterpolationOrder -> All,
    MaxSteps -> 200000
  ];
  yf = yVec /. sol[[1]];

  samples = {};
  maxDrift = 0; maxRelDrift = 0; maxLedger = 0; maxF9 = 0;
  minNormal = 10^9; maxTravel = 0; minPatchSpeed = 10^9;

  Do[
    tVal = (k - 1)/50;
    stNow = yf[N[tVal, wp]];
    ev = evalDiag[tVal, stNow];
    If[k == 1, e0 = ev["totE"]];
    If[stateDim == 20,
      wExtVal = SetPrecision[stNow[[18]], intPrec];
      dDampVal = SetPrecision[stNow[[19]], intPrec];
      dFricVal = SetPrecision[stNow[[20]], intPrec],
      wExtVal = SetPrecision[0, intPrec];
      dDampVal = SetPrecision[0, intPrec];
      dFricVal = SetPrecision[0, intPrec];
    ];
    ledgerRes = Abs[(ev["totE"] - e0) - (wExtVal - dDampVal - dFricVal)];
    maxDrift = Max[maxDrift, Abs[ev["totE"] - e0]];
    maxRelDrift = Max[maxRelDrift, Abs[ev["totE"] - e0] / Abs[e0]];
    maxLedger = Max[maxLedger, ledgerRes];
    maxF9 = Max[maxF9, ev["maxF9"]];
    minNormal = Min[minNormal, Min[ev["nForce"]]];
    wheelTravel = Max[Table[Abs[ev["cbList"][[i, 2]] - vm["corners"][[i]]["rw"]], {i, 1, 4}]];
    maxTravel = Max[maxTravel, wheelTravel];
    If[needTan, minPatchSpeed = Min[minPatchSpeed, ev["minVp"]]];
    qUnit = If[ev["qUnit"][[1]] < 0, -ev["qUnit"], ev["qUnit"]];
    AppendTo[samples, <|
      "tS" -> fsToF64[tVal],
      "cgPos" -> fsVecToF64[stNow[[1;;3]]],
      "cgVel" -> fsVecToF64[stNow[[4;;6]]],
      "quatWxyz" -> fsVecToF64[qUnit],
      "omegaBody" -> fsVecToF64[stNow[[11;;13]]],
      "rockerAnglesRad" -> fsVecToF64[ev["th"]],
      "normalForcesN" -> fsVecToF64[ev["nForce"]],
      "kineticEnergyJ" -> fsToF64[ev["ke"]],
      "potentialEnergyJ" -> fsToF64[ev["pe"]],
      "totalEnergyJ" -> fsToF64[ev["totE"]],
      "cumulativeExternalWorkJ" -> fsToF64[wExtVal],
      "cumulativeDamperDissipationJ" -> fsToF64[dDampVal],
      "cumulativeFrictionDissipationJ" -> fsToF64[dFricVal],
      "energyLedgerResidualJ" -> fsToF64[ledgerRes]
    |>];
  , {k, 1, 51}];

  Print[trajId, ": elapsed=", N[AbsoluteTime[] - tStart, 4], "s rhsCalls=", rhsCount,
        " minN=", N[minNormal, 6], " maxTravelM=", N[maxTravel, 5],
        " maxF9=", N[maxF9, 4], " maxDriftJ=", N[maxDrift, 4],
        " maxRelDrift=", N[maxRelDrift, 4], " maxLedgerJ=", N[maxLedger, 4],
        If[needTan, " minVp=" <> ToString[N[minPatchSpeed, 5]], ""]];

  If[minNormal <= 100,
    Print["Wheel lift or near-lift in ", trajId, ": minN=", N[minNormal, 6]];
    Exit[1];
  ];
  If[maxTravel >= 45/1000,
    Print["Wheel travel reached bump stop in ", trajId, ": maxTravel=", N[maxTravel, 6]];
    Exit[1];
  ];
  If[needTan && minPatchSpeed <= 5/10,
    Print["Patch slip speed dropped too low in ", trajId, ": minVp=", N[minPatchSpeed, 6]];
    Exit[1];
  ];
  If[maxF9 >= 10^-25,
    Print["Holonomic constraint drift too large in ", trajId, ": maxF9=", N[maxF9, 6]];
    Exit[1];
  ];
  If[!hasForcing && !needTan && !needDamp,
    If[maxDrift >= 10^-24 || maxRelDrift >= 10^-24,
      Print["Trajectory A energy conservation failed: maxDriftJ=", N[maxDrift, 6], " maxRel=", N[maxRelDrift, 6]];
      Exit[1];
    ];
  ];
  If[maxLedger >= 10^-21,
    Print["Trajectory energy ledger residual too large in ", trajId, ": ", N[maxLedger, 6]];
    Exit[1];
  ];

  <|
    "id" -> trajId,
    "durationS" -> 1.0,
    "sampleDtS" -> 0.02,
    "physicsInput" -> fsPhysicsInputToJson[vehicle, setup, boundary],
    "derivedConstants" -> <|
      "massKg" -> fsToF64[vm["mass"]],
      "inertiaDiag" -> fsVecToF64[vm["inertiaDiag"]],
      "cgBody" -> fsVecToF64[vm["cgBody"]],
      "gravity" -> fsToF64[vm["gravity"]],
      "torsionRefAnglesRad" -> fsVecToF64[vm["torsionRefAngles"]],
      "torsionRatesNmPerRad" -> fsVecToF64[vm["torsionRates"]],
      "arbRatesNmPerRad" -> fsVecToF64[vm["arbRates"]],
      "damperRatesNsPerM" -> fsVecToF64[vm["damperRates"]],
      "frictionMu" -> fsToF64[vm["frictionMu"]]
    |>,
    "initialState" -> <|
      "bodyPosInit" -> fsVecToF64[bodyPos0],
      "eulerInitRad" -> fsVecToF64[{0, pitch0, roll0}],
      "cgPosInit" -> fsVecToF64[cg0],
      "cgVelInit" -> fsVecToF64[vel0],
      "quatInitWxyz" -> fsVecToF64[q0],
      "omegaBodyInit" -> fsVecToF64[om0]
    |>,
    "forcing" -> <|
      "kind" -> forcing["kind"],
      "ampN" -> fsVecToF64[forcing["ampN"]],
      "freqHz" -> fsVecToF64[forcing["freqHz"]],
      "phaseRad" -> fsVecToF64[forcing["phaseRad"]]
    |>,
    "wolframDiagnostics" -> <|
      "maxEnergyDriftJ" -> fsToF64[maxDrift],
      "maxRelEnergyDrift" -> fsToF64[maxRelDrift],
      "maxLedgerResidualJ" -> fsToF64[maxLedger],
      "minNormalForceN" -> fsToF64[minNormal],
      "maxWheelTravelM" -> fsToF64[maxTravel]
    |>,
    "samples" -> samples
  |>
];

vehA = Join[fsDefaultVehicleSpec, <|"aeroRefClA" -> 0, "aeroRefCdA" -> 0|>];
setupA = Join[fsDefaultSetupSpec, <|"damperRateF" -> 0, "damperRateR" -> 0, "aeroLevel" -> 0|>];
bndA = Join[fsDefaultBoundarySpec, <|"surfaceGrip" -> 0, "speedKph" -> 0|>];
forcingA = <|"kind" -> "none", "ampN" -> {0, 0, 0}, "freqHz" -> {0, 0, 0}, "phaseRad" -> {0, 0, 0}|>;
initA = <|"heaveM" -> -35/10000, "pitchDeg" -> -14/100, "rollDeg" -> 18/100, "cgVel" -> {0, 0, 0}, "omegaBody" -> {6/100, 35/100, -4/100}|>;

vehB = Join[fsDefaultVehicleSpec, <|"aeroRefClA" -> 0, "aeroRefCdA" -> 0, "frontSuspension" -> fsInclinedRcAxle|>];
setupB = Join[fsDefaultSetupSpec, <|"aeroLevel" -> 0|>];
bndB = Join[fsDefaultBoundarySpec, <|"surfaceGrip" -> 18/100, "speedKph" -> 0|>];
forcingB = <|"kind" -> "sinusoidal_cg", "ampN" -> {1600, 450, 1800}, "freqHz" -> {3/2, 2, 5/4}, "phaseRad" -> {0, 0, Pi/2}|>;
initB = <|"heaveM" -> -4/1000, "pitchDeg" -> -14/100, "rollDeg" -> 18/100, "cgVel" -> {28/10, 0, 12/10}, "omegaBody" -> {6/100, 35/100, -4/100}|>;

trajA = runTrajectory["trajectory_a_dissipation_free", vehA, setupA, bndA, forcingA, initA, 39, 29, 29];
trajB = runTrajectory["trajectory_b_forced_dissipative", vehB, setupB, bndB, forcingB, initB, 39, 26, 26];

outDoc = <|
  "schemaVersion" -> "fs01.l1_lagrangian.v1",
  "generator" -> "tools/physics-oracle/export_lagrangian_oracle.wls",
  "workingPrecision" -> 39,
  "precisionGoal" -> 26,
  "accuracyGoal" -> 26,
  "trajectories" -> {trajA, trajB}
|>;

outPath = ExpandFileName[FileNameJoin[{scriptDir, "..", "..", "crates", "fs01-parity-cli", "oracle", "l1_lagrangian_v1.json"}]];
fsWriteDeterministicJson[outPath, outDoc];
Print["Exported ", outPath, " (trajectories=2, samplesPerTraj=51)"];

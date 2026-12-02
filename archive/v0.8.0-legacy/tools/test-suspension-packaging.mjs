#!/usr/bin/env node
/** Suspension packaging, actuation and dynamic mesh-alignment verification. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { browserGate, launchBrowser, BrowserEnvError } from './browser-runner.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let envFailure = false;
let client = null;
const report = { cases: [], assetChecks: [], pageErrors: [] };
const artifact = join(tmpdir(), 'fs-suspension-packaging-' + process.pid + '.html');

function check(name, ok, detail = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures += 1;
}

try {
  const chromePath = browserGate('suspension packaging');
  await build({ out: artifact });
  client = await launchBrowser({ chromePath, pagePath: artifact, width: 1440, height: 900, timeoutMs: 180000 });
  const { evaluate, evaluateJson, pageErrors, send } = client;
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
  await sleep(150);

  async function sample(name) {
    const bundle = await evaluateJson('({ packaging: window.FSApp.getSuspensionPackaging(), scene: window.FSApp.getSceneProbe(), snapshot: window.FSApp.getSnapshot() })');
    const p = bundle.packaging;
    report.cases.push(bundle);
    check(name + ': four closed body envelopes', p.enclosures.length === 4, p.enclosures.join(', '));
    check(name + ': internal mesh vertices stay inside bodywork', p.outside === 0,
      p.outside + '/' + p.samples + ' outside · ' + p.components.filter((row) => row.outside).map((row) => row.label + ':' + row.outside).join(', '));
    check(name + ': rocker and damper hardpoints stay inside', p.exposedHardpoints.length === 0,
      p.exposedHardpoints.map((row) => row.corner + ':' + row.name).join(', '));
    check(name + ': front pushrod and rear pullrod', p.coilAxes.every((row) =>
      (row.corner[0] === 'F' && row.actuation === 'pushrod') ||
      (row.corner[0] === 'R' && row.actuation === 'pullrod')));
    check(name + ': hydraulic dampers remain horizontal and longitudinal', p.coilAxes.every((row) => row.tiltDeg < 25 && row.longitudinalDominant),
      p.coilAxes.map((row) => row.corner + ' ' + row.tiltDeg.toFixed(2) + '°').join(' · '));
    check(name + ': normal and x-ray visibility are coherent', p.visibility.internalVisible === p.visibility.xray && p.visibility.springVisibility && p.visibility.skinMountVisible === true,
      JSON.stringify(p.visibility));
    check(name + ': links and rocker close', bundle.scene.solverOk && bundle.scene.stretch.susp < 0.01 && bundle.scene.stretch.push < 0.01 && bundle.scene.stretch.arb < 0.05,
      'susp ' + bundle.scene.stretch.susp.toFixed(4) + ' · push ' + bundle.scene.stretch.push.toFixed(4) + ' · ARB ' + bundle.scene.stretch.arb.toFixed(4) + ' mm');
    check(name + ': ARB torsion bars meet the lever roots', (bundle.snapshot.diag.arbStemGapMm || 0) <= 0.001,
      (bundle.snapshot.diag.arbStemGapMm || 0).toFixed(6) + ' mm');
    const visibleStroke = bundle.scene.wireLengths.map((wire, index) => (wire - bundle.scene.springs[index]) * 1000);
    const delta = Math.max(...visibleStroke.map((value, index) => Math.abs(value - bundle.snapshot.springCompressionMm[index])));
    check(name + ': visible damper stroke matches force telemetry', delta < 0.005, 'Δ ' + delta.toExponential(2) + ' mm');
    const bwScale = bundle.snapshot.diag && bundle.snapshot.diag.bodyworkScaling;
    check(name + ': bodywork scaling keeps 0 rear gap, 0 pylon collision, 0 decal/stay misses, 0 floor-wheel penetration',
      Boolean(bwScale) &&
        bwScale.rearBodyGapMm === 0 &&
        bwScale.rearWingPylonOverlapMm === 0 &&
        bwScale.finTrimMisses === 0 &&
        bwScale.finDecalMisses === 0 &&
        bwScale.floorStayMisses === 0 &&
        bwScale.floorWheelPenetrations === 0 &&
        bwScale.bargeboardMaxAbsZ <= bwScale.frontWingMaxAbsZ + 1e-4,
      bwScale ? `gap=${bwScale.rearBodyGapMm.toFixed(1)}mm pylon=${bwScale.rearWingPylonOverlapMm.toFixed(1)}mm finMiss=${bwScale.finDecalMisses}/${bwScale.finTrimMisses} stayMiss=${bwScale.floorStayMisses} flPen=${bwScale.floorWheelPenetrations} bbZ=${bwScale.bargeboardMaxAbsZ.toFixed(3)}/${bwScale.frontWingMaxAbsZ.toFixed(3)}` : 'missing');
    const bushingClear = bundle.snapshot.diag && bundle.snapshot.diag.rodBushingMinClearanceMm;
    check(name + ': pushrod & rear pullrod clear their skin bushings without clipping',
      Number.isFinite(bushingClear) && bushingClear > 0,
      `minClear=${Number.isFinite(bushingClear) ? bushingClear.toFixed(2) : 'NaN'} mm`);
    const tbList = Array.isArray(p.torsionBars) ? p.torsionBars : [];
    const tbCoherent = tbList.length === 4 && tbList.every((tb) =>
      Array.isArray(tb.ringAnglesDeg) && tb.ringAnglesDeg.length === 5 &&
      Math.abs(tb.ringAnglesDeg[0]) < 1e-4 &&
      Math.abs(tb.ringAnglesDeg[4] - 3.0 * tb.rockerDeltaDeg) < 0.02 &&
      Math.abs(tb.vernierNeedleDeg - tb.rockerDeltaDeg) < 0.01 &&
      tb.dialOutboardMm >= 15.0 &&
      tb.vernierOutboardMm >= 1.0 &&
      tb.maxRadiusErrMm < 1e-4
    );
    check(name + ': coaxial torsion bars twist continuously with outboard 1:1 vernier & exact radius', tbCoherent,
      tbList.map((tb) => tb.corner + ' ' + tb.rockerDeltaDeg.toFixed(2) + '°->' + tb.visualEndDeg.toFixed(1) + '° dial=+' + tb.dialOutboardMm.toFixed(1) + 'mm needle=+' + tb.vernierOutboardMm.toFixed(1) + 'mm #' + tb.colorHex).join(' · '));
    const arbList = Array.isArray(p.arbs) ? p.arbs : [];
    const arbGeoOk = arbList.length === 2 && arbList.every((arb) =>
      Array.isArray(arb.ringAnglesDeg) && arb.ringAnglesDeg.length === 5 &&
      Math.abs((arb.ringAnglesDeg[4] - arb.ringAnglesDeg[0]) - 3.0 * arb.kinematicTwistDeg) < 0.03 &&
      Math.abs(Math.abs(arb.signedTwistDeg) - Math.abs(arb.kinematicTwistDeg)) < 1e-4 &&
      arb.maxRadiusErrMm < 1e-4
    );
    check(name + ': continuous single-span ARB shafts deform helically with exact radius', arbGeoOk,
      arbList.map((a) => a.axle + ' Δ' + a.signedTwistDeg.toFixed(2) + '° #' + a.colorHex).join(' · '));
    return bundle;
  }

  await evaluate('window.FSApp.setState({ steer: 0, xray: false, showLoads: true })');
  const normal = await sample('normal');
  check('torque overlay stays hidden in opaque bodywork view', normal.packaging.torqueOverlay.visible === false);

  await evaluate('window.FSApp.setState({ xray: true, showLoads: true })');
  const xrayRest = await sample('xray');
  check('torque overlay is visible in xray with showLoads enabled',
    xrayRest.packaging.torqueOverlay.visible === true &&
      xrayRest.packaging.torqueOverlay.arrows.length === 6);

  await evaluate('window.FSApp.impulse("heave"); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.12);');
  const heaved = await sample('heave');
  const heaveMaxTwist = Math.max(...(heaved.packaging.torsionBars || []).map((tb) => Math.abs(tb.rockerDeltaDeg)));
  const heaveMinTbEmissive = Math.min(...(heaved.packaging.torsionBars || []).map((tb) => tb.emissiveIntensity));
  const restMaxTbEmissive = Math.max(...(xrayRest.packaging.torsionBars || []).map((tb) => tb.emissiveIntensity));
  const heaveArbStraight = (heaved.packaging.arbs || []).every((a) =>
    Math.abs(a.ringAnglesDeg[4] - a.ringAnglesDeg[0]) < 0.05 && a.emissiveIntensity === 0 && a.colorHex === '8896a8'
  );
  const heaveArbArrowsHidden = (heaved.packaging.torqueOverlay.arrows || [])
    .filter((a) => a.kind === 'arb')
    .every((a) => !a.visible && a.sweepDeg === 0);
  const heaveTbSweep = Math.min(...(heaved.packaging.torqueOverlay.arrows || []).filter((a) => a.kind === 'torsion-bar').map((a) => a.sweepDeg));
  const restTbSweep = Math.max(...(xrayRest.packaging.torqueOverlay.arrows || []).filter((a) => a.kind === 'torsion-bar').map((a) => a.sweepDeg));
  check('heave impulse twists torsion bars thermally & scales torque arcs while keeping ARBs straight/neutral',
    heaveMaxTwist > 2.0 &&
      heaveMinTbEmissive > restMaxTbEmissive + 0.08 &&
      heaveTbSweep > restTbSweep + 20 &&
      heaveArbStraight &&
      heaveArbArrowsHidden,
    `maxTwist=${heaveMaxTwist.toFixed(2)}° em=${restMaxTbEmissive.toFixed(2)}->${heaveMinTbEmissive.toFixed(2)} arc=${restTbSweep.toFixed(0)}°->${heaveTbSweep.toFixed(0)}° arbStraight=${heaveArbStraight}`);

  await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
  await evaluate('window.FSApp.setState({ steer: 18 })');
  await evaluate('window.FSApp.impulse("pitch"); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.12);');
  const steered = await sample('steer+pitch');
  check('steering stays healthy through pitch impulse', steered.snapshot.solverState === 'ok' && steered.snapshot.solverOk,
    steered.snapshot.solverState + ' · rack ' + steered.scene.rackShiftMm.toFixed(3) + ' mm');

  await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
  await evaluate('window.FSApp.impulse("roll"); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.12);');
  const rolled = await sample('steer+roll');
  const rollArbsTwisted = (rolled.packaging.arbs || []).every((a) =>
    Math.abs(a.ringAnglesDeg[4] - a.ringAnglesDeg[0]) > 1.0 && a.emissiveIntensity > 0.05
  );
  const rollArbArrowsActive = (rolled.packaging.torqueOverlay.arrows || [])
    .filter((a) => a.kind === 'arb')
    .every((a) => a.visible && a.sweepDeg > 20);
  check('roll impulse twists ARBs helically with thermal glow and visible torque arc arrows',
    rollArbsTwisted && rollArbArrowsActive,
    (rolled.packaging.arbs || []).map((a) => a.axle + ' Δ' + a.signedTwistDeg.toFixed(2) + '° #' + a.colorHex).join(' · '));

  // Dual-polarity roll test (bank +10 deg vs -10 deg) verifying BOTH Front & Rear ARBs
  // share identical roll polarity & restoring arrow sense, plus Zero-ARB neutrality & hubKey datum!
  await evaluate('window.FSApp.setState({ steer: 0, bank: 10, arbFront: 100, arbRear: 100, xray: true, showLoads: true }); window.FSApp.resetDynamics({ settle: 0 });');
  const bankPos = await evaluateJson('({ probe: window.FSApp.getSceneProbe(), snap: window.FSApp.getSnapshot(), dom: { fPos: document.getElementById("elArbFrontBox").classList.contains("is-arb-pos"), rPos: document.getElementById("elArbRearBox").classList.contains("is-arb-pos") } })');
  await evaluate('window.FSApp.setState({ bank: -10 }); window.FSApp.resetDynamics({ settle: 0 });');
  const bankNeg = await evaluateJson('({ probe: window.FSApp.getSceneProbe(), snap: window.FSApp.getSnapshot(), dom: { fNeg: document.getElementById("elArbFrontBox").classList.contains("is-arb-neg"), rNeg: document.getElementById("elArbRearBox").classList.contains("is-arb-neg") } })');
  const rgbOf = (hex) => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  const posF = bankPos.probe.arbs.find((a) => a.axle === 'front');
  const posR = bankPos.probe.arbs.find((a) => a.axle === 'rear');
  const negF = bankNeg.probe.arbs.find((a) => a.axle === 'front');
  const negR = bankNeg.probe.arbs.find((a) => a.axle === 'rear');
  const posArrF = bankPos.probe.torqueOverlay.arrows.find((a) => a.key === 'arb-front');
  const posArrR = bankPos.probe.torqueOverlay.arrows.find((a) => a.key === 'arb-rear');
  const negArrF = bankNeg.probe.torqueOverlay.arrows.find((a) => a.key === 'arb-front');
  const negArrR = bankNeg.probe.torqueOverlay.arrows.find((a) => a.key === 'arb-rear');
  const [pFr, , pFb] = rgbOf(posF.colorHex);
  const [pRr, , pRb] = rgbOf(posR.colorHex);
  const [nFr, , nFb] = rgbOf(negF.colorHex);
  const [nRr, , nRb] = rgbOf(negR.colorHex);
  const unifiedPolarityOk =
    posF.signedTwistDeg > 0 && posR.signedTwistDeg > 0 &&
    negF.signedTwistDeg < 0 && negR.signedTwistDeg < 0 &&
    posF.torqueNm > 0 && posR.torqueNm > 0 &&
    negF.torqueNm < 0 && negR.torqueNm < 0 &&
    pFr > pFb && pRr > pRb &&
    nFb > nFr && nRb > nRr &&
    bankPos.dom.fPos && bankPos.dom.rPos &&
    bankNeg.dom.fNeg && bankNeg.dom.rNeg &&
    Boolean(posArrF && posArrR && negArrF && negArrR &&
      posArrF.visible && posArrR.visible && negArrF.visible && negArrR.visible &&
      posArrF.direction === 1 && posArrR.direction === 1 &&
      negArrF.direction === -1 && negArrR.direction === -1);
  check('BOTH Front & Rear ARBs match warm/cool roll polarity and arrow direction under +10°/-10° bank',
    unifiedPolarityOk,
    `+10°: F(Δ${posF.signedTwistDeg.toFixed(2)}° #${posF.colorHex} dir=${posArrF && posArrF.direction}) R(Δ${posR.signedTwistDeg.toFixed(2)}° #${posR.colorHex} dir=${posArrR && posArrR.direction}) · -10°: F(Δ${negF.signedTwistDeg.toFixed(2)}° #${negF.colorHex} dir=${negArrF && negArrF.direction}) R(Δ${negR.signedTwistDeg.toFixed(2)}° #${negR.colorHex} dir=${negArrR && negArrR.direction})`);

  // Zero-ARB neutrality check: 0% Front & Rear ARB under +10 deg bank must stay neutral steel grey with hidden arrows & unlit DOM boxes.
  await evaluate('window.FSApp.setState({ bank: 10, arbFront: 0, arbRear: 0, xray: true, showLoads: true }); window.FSApp.resetDynamics({ settle: 0 });');
  const zeroArb = await evaluateJson('({ probe: window.FSApp.getSceneProbe(), snap: window.FSApp.getSnapshot(), dom: { fPos: document.getElementById("elArbFrontBox").classList.contains("is-arb-pos"), fNeg: document.getElementById("elArbFrontBox").classList.contains("is-arb-neg"), rPos: document.getElementById("elArbRearBox").classList.contains("is-arb-pos"), rNeg: document.getElementById("elArbRearBox").classList.contains("is-arb-neg") } })');
  const zeroArbOk = zeroArb.probe.arbs.length === 2 &&
    zeroArb.probe.arbs.every((a) => a.colorHex === '8896a8' && a.emissiveIntensity === 0 && Math.abs(a.torqueNm) < 1e-6) &&
    zeroArb.probe.torqueOverlay.arrows.filter((a) => a.kind === 'arb').every((a) => !a.visible && a.sweepDeg === 0 && a.direction === 0) &&
    !zeroArb.dom.fPos && !zeroArb.dom.fNeg && !zeroArb.dom.rPos && !zeroArb.dom.rNeg;
  check('0% Front & Rear ARB stay neutral cool steel grey with hidden torque arrows and unlit DOM badges under +10° bank',
    zeroArbOk,
    JSON.stringify({ arbs: zeroArb.probe.arbs.map((a) => ({ axle: a.axle, hex: a.colorHex, em: a.emissiveIntensity, T: a.torqueNm })), dom: zeroArb.dom }));

  // Torsion-bar hubKey datum alignment at custom rideHeight 60/80 mm (zero +21 deg drift).
  await evaluate('window.FSApp.setState({ bank: 0, arbFront: 100, arbRear: 100, rideHeightF: 60, rideHeightR: 80 }); window.FSApp.resetDynamics({ settle: 0 });');
  const customRhDatum = await evaluateJson('window.FSApp.getSceneProbe()');
  const hubKeyMaxDriftDeg = Math.max(...customRhDatum.torsionBars.map((tb, idx) =>
    Math.abs((customRhDatum.rockerAngles[idx] * 180 / Math.PI) - tb.hubKeyDatumDeg - tb.rockerDeltaDeg)
  ));
  check('torsion-bar hubKey aligns to rockerAngle0 datum at 60/80 mm ride height (zero drift vs vernier)',
    hubKeyMaxDriftDeg < 0.01,
    `maxDrift=${hubKeyMaxDriftDeg.toFixed(4)}°`);
  await evaluate('window.FSApp.setState({ rideHeightF: 30, rideHeightR: 45 }); window.FSApp.resetDynamics({ settle: 0 });');

  await evaluate('window.FSApp.setState({ showLoads: false })');
  const overlayHidden = await evaluateJson('window.FSApp.getSceneProbe().torqueOverlay');
  check('turning off showLoads hides all 3D curved torque arc arrows cleanly',
    overlayHidden.visible === false,
    JSON.stringify({ visible: overlayHidden.visible }));
  await evaluate('window.FSApp.setState({ bank: 0, showLoads: true }); window.FSApp.resetDynamics({ settle: 0 });');

  async function waitGeometrySettled() {
    for (let i = 0; i < 100; i += 1) {
      const settled = await evaluateJson('window.FSApp.getSnapshot().geometry');
      if (!settled.pending && !settled.mismatch) break;
      await sleep(50);
    }
  }

  for (const wheelbase of [3.20, 3.70, 3.90]) {
    await evaluate('window.FSApp.setState({ wheelbase: ' + wheelbase + ' })');
    await waitGeometrySettled();
    await evaluate('window.FSApp.resetDynamics({ settle: 1.0 })');
    await sample('wheelbase-' + wheelbase.toFixed(2));
    if (wheelbase === 3.90) {
      // Verify dynamic inspect* camera targets track L=3.90 (+0.25 front / -0.25 rear vs REF L=3.40).
      const expectedTargets = {
        inspectSteering: 1.83,
        inspectDrivetrain: -1.81,
        inspectArb: 1.69,
        inspectArbRear: -1.59
      };
      const errs = [];
      for (const [presetName, expX] of Object.entries(expectedTargets)) {
        await evaluate('window.FSApp.setCameraPreset(' + JSON.stringify(presetName) + ', true)');
        const cam = await evaluateJson('window.FSApp.getSnapshot().camera');
        errs.push(presetName + ':' + Math.abs(cam.target[0] - expX).toFixed(4));
      }
      const allTracked = errs.every((row) => Number(row.split(':')[1]) < 0.02);
      check('L=3.90 dynamic inspect* cameras track live CAR.mechanics X anchors', allTracked, errs.join(' · '));
      await evaluate('window.FSApp.setCameraPreset("threeQuarter", true)');
    }
  }

  // Extreme track / wheel radius / steer & lightweight preset packaging sweeps.
  const extremeDimCases = [
    {
      name: 'narrow-R0.39-steer18',
      patch: { wheelbase: 3.40, trackFront: 1.45, trackRear: 1.40, wheelRadius: 0.39, steer: 18 },
      impulse: 'heave'
    },
    {
      name: 'wide-R0.31',
      patch: { wheelbase: 3.40, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.31, steer: 0 },
      impulse: null
    }
  ];
  for (const tc of extremeDimCases) {
    await evaluate('window.FSApp.setState(' + JSON.stringify(tc.patch) + ')');
    await waitGeometrySettled();
    await evaluate('window.FSApp.resetDynamics({ settle: 1.0 })');
    if (tc.impulse) {
      await evaluate('window.FSApp.impulse(' + JSON.stringify(tc.impulse) + '); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.12);');
    }
    await sample(tc.name);
  }

  await evaluate('window.FSApp.setState({ steer: 0 }); window.FSApp.applyChassisPreset("lightweight");');
  await waitGeometrySettled();
  await evaluate('window.FSApp.resetDynamics({ settle: 1.0 })');
  await sample('preset-lightweight');

  await evaluate('window.FSApp.applyChassisPreset("modern");');
  await waitGeometrySettled();

  await evaluate('window.FSApp.setState({ xray: true })');
  for (const wheelbase of [3.70, 3.20, 3.40]) {
    await evaluate('window.FSApp.setState({ wheelbase: ' + wheelbase + ' })');
    for (let i = 0; i < 100; i += 1) {
      const settled = await evaluateJson('window.FSApp.getSnapshot().geometry');
      if (!settled.pending && !settled.mismatch) break;
      await sleep(50);
    }
    const stats = await evaluateJson('window.FSApp.getAssetStats()');
    report.assetChecks.push({ wheelbase, stats });
    check('xray wheelbase-' + wheelbase.toFixed(2) + ' releases every rebuilt instance material',
      stats.lastBuild && stats.lastBuild.instanceMaterialCreated > 0 &&
        stats.lastBuild.instanceMaterialCreated === stats.lastBuild.instanceMaterialDisposed,
      JSON.stringify(stats.lastBuild));
    check('xray wheelbase-' + wheelbase.toFixed(2) + ' keeps live instance ownership bounded',
      stats.totals.instanceMaterialCreated - stats.totals.instanceMaterialDisposed === stats.lastBuild.instanceMaterialCreated,
      JSON.stringify(stats.totals));
    check('xray wheelbase-' + wheelbase.toFixed(2) + ' retains shared and cached materials',
      stats.totals.sharedMaterialDisposed === 0 && stats.totals.cachedMaterialDisposed === 0,
      'shared=' + stats.totals.sharedMaterialDisposed + ' cached=' + stats.totals.cachedMaterialDisposed);
  }

  if (process.env.FS_CAPTURE_SUSPENSION === '1') {
    await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
    await evaluate('window.FSApp.setState({ steer: 0, xray: false })');
    await evaluate('window.FSApp.setCameraPreset("threeQuarter")');
    await sleep(700);
    let shot = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(root, 'docs/11-suspension-normal.png'), Buffer.from(shot.data, 'base64'));
    await evaluate('window.FSApp.setState({ xray: true })');
    await sleep(250);
    shot = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(root, 'docs/12-suspension-xray.png'), Buffer.from(shot.data, 'base64'));
  }

  const assetPackCheck = await evaluateJson("(function () { var st = window.FSApp.getAssetStats(); return { pack: st.assetPack, geometries: st.renderer ? st.renderer.geometries : -1 }; })()");
  report.assetPackCheck = assetPackCheck;
  check('offline compressed car asset pack decoded all 9 sculpted parts (>= 20k tris) with batched wheel geometry',
    Boolean(assetPackCheck.pack) && assetPackCheck.pack.parts === 9 && assetPackCheck.pack.tris >= 20000 &&
      assetPackCheck.geometries > 0 && assetPackCheck.geometries <= 360,
    JSON.stringify(assetPackCheck));

  await evaluate('window.FSApp.setState({ xray: true })');
  const finalDisposal = await evaluateJson("(function () { window.FSApp.dispose(); return window.FSApp.getAssetStats(); })()");
  report.finalDisposal = finalDisposal;
  check('final xray teardown releases all remaining instance materials',
    finalDisposal.totals.instanceMaterialCreated === finalDisposal.totals.instanceMaterialDisposed &&
      finalDisposal.lastTeardown && finalDisposal.lastTeardown.instanceMaterialsDisposed > 0,
    JSON.stringify({ totals: finalDisposal.totals, teardown: finalDisposal.lastTeardown }));

  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  report.pageErrors = pageErrors.slice();
} catch (error) {
  failures += 1;
  if (error instanceof BrowserEnvError) envFailure = true;
  console.error('FAIL suspension packaging:', error && error.stack ? error.stack : error);
} finally {
  if (client) await client.close();
  try { await unlink(artifact); } catch (_) { /* noop */ }
  const target = join(tmpdir(), 'fs-suspension-packaging-report.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2));
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' suspension packaging check(s) failed');
  process.exit(envFailure ? 2 : 1);
}
console.log('PASS  suspension packaging checks');

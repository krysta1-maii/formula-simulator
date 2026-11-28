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
    check(name + ': coilovers remain horizontal and longitudinal', p.coilAxes.every((row) => row.tiltDeg < 25 && row.longitudinalDominant),
      p.coilAxes.map((row) => row.corner + ' ' + row.tiltDeg.toFixed(2) + '°').join(' · '));
    check(name + ': normal and x-ray visibility are coherent', p.visibility.internalVisible === p.visibility.xray && p.visibility.springVisibility && p.visibility.skinMountVisible === true,
      JSON.stringify(p.visibility));
    check(name + ': links and rocker close', bundle.scene.solverOk && bundle.scene.stretch.susp < 0.01 && bundle.scene.stretch.push < 0.01 && bundle.scene.stretch.arb < 0.05,
      'susp ' + bundle.scene.stretch.susp.toFixed(4) + ' · push ' + bundle.scene.stretch.push.toFixed(4) + ' · ARB ' + bundle.scene.stretch.arb.toFixed(4) + ' mm');
    check(name + ': ARB torsion bars meet the lever roots', (bundle.snapshot.diag.arbStemGapMm || 0) <= 0.001,
      (bundle.snapshot.diag.arbStemGapMm || 0).toFixed(6) + ' mm');
    const visibleStroke = bundle.scene.wireLengths.map((wire, index) => (wire - bundle.scene.springs[index]) * 1000);
    const delta = Math.max(...visibleStroke.map((value, index) => Math.abs(value - bundle.snapshot.springCompressionMm[index])));
    check(name + ': visible coil stroke matches force telemetry', delta < 0.005, 'Δ ' + delta.toExponential(2) + ' mm');
    const tbList = Array.isArray(p.torsionBars) ? p.torsionBars : [];
    const tbCoherent = tbList.length === 4 && tbList.every((tb) =>
      Array.isArray(tb.ringAnglesDeg) && tb.ringAnglesDeg.length === 5 &&
      Math.abs(tb.ringAnglesDeg[0]) < 1e-4 &&
      Math.abs(tb.ringAnglesDeg[4] - 3.0 * tb.rockerDeltaDeg) < 0.02 &&
      Math.abs(tb.vernierNeedleDeg - tb.rockerDeltaDeg) < 0.01 &&
      tb.maxRadiusErrMm < 1e-4
    );
    check(name + ': coaxial torsion bars twist continuously with 1:1 vernier & exact radius', tbCoherent,
      tbList.map((tb) => tb.corner + ' ' + tb.rockerDeltaDeg.toFixed(2) + '°->' + tb.visualEndDeg.toFixed(1) + '° #' + tb.colorHex).join(' · '));
    const arbList = Array.isArray(p.arbs) ? p.arbs : [];
    const arbGeoOk = arbList.length === 2 && arbList.every((arb) =>
      Array.isArray(arb.ringAnglesDeg) && arb.ringAnglesDeg.length === 5 &&
      Math.abs((arb.ringAnglesDeg[4] - arb.ringAnglesDeg[0]) - 3.0 * arb.signedTwistDeg) < 0.03 &&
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

  // Dual-polarity roll test (bank +12 deg vs -12 deg) + force-overlay-off hide check.
  await evaluate('window.FSApp.setState({ steer: 0, bank: 12, xray: true, showLoads: true }); window.FSApp.resetDynamics({ settle: 0 });');
  const bankPos = await evaluateJson('window.FSApp.getSceneProbe()');
  await evaluate('window.FSApp.setState({ bank: -12 }); window.FSApp.resetDynamics({ settle: 0 });');
  const bankNeg = await evaluateJson('window.FSApp.getSceneProbe()');
  const rgbOf = (hex) => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  const posF = bankPos.arbs[0];
  const negF = bankNeg.arbs[0];
  const posArr = bankPos.torqueOverlay.arrows.find((a) => a.key === 'arb-front');
  const negArr = bankNeg.torqueOverlay.arrows.find((a) => a.key === 'arb-front');
  const [pr, , pb] = rgbOf(posF.colorHex);
  const [nr, , nb] = rgbOf(negF.colorHex);
  const dualPolarityOk =
    posF.signedTwistDeg * negF.signedTwistDeg < 0 &&
    posF.colorHex !== negF.colorHex &&
    ((posF.signedTwistDeg > 0 ? pb > pr && nr > nb : pr > pb && nb > nr)) &&
    Boolean(posArr && negArr && posArr.visible && negArr.visible && posArr.direction === -negArr.direction);
  check('opposite roll polarities produce distinct cool/warm ARB thermal colors and flipped torque arc directions',
    dualPolarityOk,
    `+12°: Δ${posF.signedTwistDeg.toFixed(2)}° #${posF.colorHex} dir=${posArr && posArr.direction} · -12°: Δ${negF.signedTwistDeg.toFixed(2)}° #${negF.colorHex} dir=${negArr && negArr.direction}`);

  await evaluate('window.FSApp.setState({ showLoads: false })');
  const overlayHidden = await evaluateJson('window.FSApp.getSceneProbe().torqueOverlay');
  check('turning off showLoads hides all 3D curved torque arc arrows cleanly',
    overlayHidden.visible === false,
    JSON.stringify({ visible: overlayHidden.visible }));
  await evaluate('window.FSApp.setState({ bank: 0, showLoads: true }); window.FSApp.resetDynamics({ settle: 0 });');

  for (const wheelbase of [3.20, 3.70, 3.90]) {
    await evaluate('window.FSApp.setState({ wheelbase: ' + wheelbase + ' })');
    for (let i = 0; i < 100; i += 1) {
      const settled = await evaluateJson('window.FSApp.getSnapshot().geometry');
      if (!settled.pending && !settled.mismatch) break;
      await sleep(50);
    }
    await evaluate('window.FSApp.resetDynamics({ settle: 1.0 })');
    await sample('wheelbase-' + wheelbase.toFixed(2));
  }
  await evaluate('window.FSApp.setState({ wheelbase: 3.40 })');
  for (let i = 0; i < 100; i += 1) {
    const settled = await evaluateJson('window.FSApp.getSnapshot().geometry');
    if (!settled.pending && !settled.mismatch) break;
    await sleep(50);
  }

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
  const target = join(root, '.tmp-test/suspension-packaging.json');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2));
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' suspension packaging check(s) failed');
  process.exit(envFailure ? 2 : 1);
}
console.log('PASS  suspension packaging checks');

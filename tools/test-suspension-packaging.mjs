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
      Array.isArray(tb.slices) && tb.slices.length === 5 &&
      tb.slices.every((s) => Math.abs(s.twistDeg - s.u * tb.rockerDeltaDeg) < 0.01)
    );
    check(name + ': coaxial torsion-bar 5-slice twist matches rocker delta', tbCoherent,
      tbList.map((tb) => tb.corner + ' ' + tb.rockerDeltaDeg.toFixed(2) + '°').join(' · '));
    return bundle;
  }

  await evaluate('window.FSApp.setState({ steer: 0, xray: false })');
  await sample('normal');
  await evaluate('window.FSApp.setState({ xray: true })');
  await sample('xray');

  await evaluate('window.FSApp.impulse("heave"); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.12);');
  const heaved = await sample('heave');
  const heaveMaxTwist = Math.max(...(heaved.packaging.torsionBars || []).map((tb) => Math.abs(tb.rockerDeltaDeg)));
  check('heave impulse produces visible progressive torsion-bar twist',
    heaveMaxTwist > 2.0 && (heaved.packaging.torsionBars || []).every((tb) =>
      Math.abs(tb.slices[4].twistDeg) > Math.abs(tb.slices[0].twistDeg) + 0.1),
    'maxTwist=' + heaveMaxTwist.toFixed(2) + '°');

  await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
  await evaluate('window.FSApp.setState({ steer: 18 })');
  await evaluate('window.FSApp.impulse("pitch")');
  await evaluate('window.FSApp.advanceSimulation(0.12)');
  const steered = await sample('steer+pitch');
  check('steering stays healthy through pitch impulse', steered.snapshot.solverState === 'ok' && steered.snapshot.solverOk,
    steered.snapshot.solverState + ' · rack ' + steered.scene.rackShiftMm.toFixed(3) + ' mm');

  await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
  await evaluate('window.FSApp.impulse("roll")');
  await evaluate('window.FSApp.advanceSimulation(0.12)');
  await sample('steer+roll');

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

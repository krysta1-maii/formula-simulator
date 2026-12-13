import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = resolve(HERE, '../src');
const UI_COMPONENTS_DIR = resolve(WEB_SRC_DIR, 'ui/components');

function readUiSource(relPath: string): string {
  return readFileSync(resolve(WEB_SRC_DIR, relPath), 'utf8');
}

function walkUiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkUiFiles(abs));
    } else if (/\.(?:tsx?|css)$/.test(entry.name)) {
      out.push(abs);
    }
  }
  return out.sort();
}

function expectAnchorsInFile(relPath: string, anchors: readonly string[]): void {
  const src = readUiSource(relPath);
  for (const anchor of anchors) {
    expect(src, `${relPath} should contain structural anchor ${anchor}`).toContain(anchor);
  }
}

describe('v0.11.0 structural DOM, fixed-target capsules, & component anchor contract', () => {
  it('App shell renders the desktop workstation root, 3-zone workspace, modals, and M4/M5 orthogonal shortcuts', () => {
    expectAnchorsInFile('App.tsx', [
      'id="workstationShell"',
      'id="mainWorkspace"',
      'id="splitterStageBench"',
      'id="splitterLeftOsc"',
      '<TopInstrumentBar',
      '<RigStagePane',
      '<BottomLeftBench',
      '<RightOscilloscopeColumn',
      '<CarpetSweepWorkspace',
      '<GraphicsSettingsModal',
      '<SelfTestModal',
      'store.playback.togglePlay()',
      'store.playback.resetToStart()',
      'store.playback.step(',
      'store.playback.setLoop(',
      "store.overlays.toggleOverlay('opaqueBody')",
      "store.overlays.toggleOverlay('opaqueWheels')",
      'store.camera.driveToAnchor(',
      'STANDARD_CAMERA_ANCHOR_IDS',
      "event.key <= '6'",
      "lower === 'l'",
      "lower === 'x'",
      "lower === 'w'",
    ]);
  });

  it('TopInstrumentBar exposes aligned presets, departure/infeasible lamp, replay I/O, workspace switch, and zero legacy transport buttons', () => {
    expectAnchorsInFile('ui/components/TopInstrumentBar.tsx', [
      'id="topInstrumentBar"',
      'v{APP_VERSION}',
      'id="tuningPresetSelect"',
      'id="excitationPresetSelect"',
      'alignedPresetId()',
      'id="departureLamp"',
      'id="btnReplayIo"',
      'id="exportPop"',
      'id="btnPoster"',
      'id="btnSelfTest"',
      'id="wsMainBtn"',
      'id="wsHeatmapBtn"',
      'id="btnGfxModal"',
      'seekAndPause(',
    ]);
    const topBarSrc = readUiSource('ui/components/TopInstrumentBar.tsx');
    expect(topBarSrc).not.toContain('id="btnInjectPlay"');
    expect(topBarSrc).not.toContain('id="btnPauseFreeze"');
    expect(topBarSrc).not.toContain('id="btnStepBack"');
    expect(topBarSrc).not.toContain('id="btnStepFwd"');
    expect(topBarSrc).not.toContain('id="btnPlaybackRate"');
  });

  it('TimelineTransportBar uses fixed-target capsules ([⏸ 暂停 / ▶ 播放], [⏮ t=0], 0.1x..2x, [🔁 循环]), endogenous status, and removes [↻ 重算]/[⚡ 自动]', () => {
    expectAnchorsInFile('ui/components/TimelineTransportBar.tsx', [
      'id="timelineTransportBar"',
      'id="transportStatusBadge"',
      'id="transportTruncatedBadge"',
      '物理未闭合挂起',
      '求解中 ',
      '失控终止',
      '余振未收敛',
      '稳态配平',
      '动态就绪',
      '预设对比 (',
      '文件回放 (只读)',
      't_settle',
      'id="btnResetStart"',
      'playback.isStartAligned()',
      'id="btnStepBack"',
      'id="playPauseCapsule"',
      'id="btnPause"',
      '⏸ 暂停',
      'id="btnPlay"',
      '▶ 播放',
      'id="btnStepFwd"',
      'id="btnToggleLoop"',
      'id="playbackRateGroup"',
      'PLAYBACK_RATES',
      'data-rate=',
      'id="timelineScrubber"',
      'ttb-active-zone',
      'ttb-tail-zone',
      'ttb-settle-marker',
      'id="transportBufferFill"',
      'id="transportTimeReadout"',
      't = 0.000 s (稳态)',
      'id="transportContextBar"',
      '3D 聚焦:',
      'data-focus-track=',
      'id="btnExitCompare"',
      'id="btnCloneImported"',
      'id="btnExitImported"',
      'cloneImportedToEditable()',
      'exitImportedFile()',
    ]);
    const barSrc = readUiSource('ui/components/TimelineTransportBar.tsx');
    expect(barSrc).not.toContain('id="btnSolveEpisode"');
    expect(barSrc).not.toContain('id="btnAutoSolve"');
    expect(barSrc).not.toContain('id="btnPlayPause"');
    expect(barSrc).not.toContain('id="btnPlaybackRate"');
    expect(barSrc).not.toContain('autoSolve');
    expect(barSrc).not.toContain('isDirty');
  });

  it('workstation.css NEVER hides .ttb-time-readout or #transportTimeReadout at narrow viewports', () => {
    const css = readUiSource('ui/styles/workstation.css');
    expect(css).toContain('.timeline-transport-bar');
    expect(css).toContain('.ttb-time-readout');
    expect(css).toContain('.cam-state-transitioning');
    expect(css).toContain('.suspended-overlay');
    expect(css).not.toMatch(/\.(?:ttb-time-readout)\s*\{[^}]*display\s*:\s*none/i);
    expect(css).not.toMatch(/#transportTimeReadout\s*\{[^}]*display\s*:\s*none/i);
    expect(css).not.toMatch(/\.lamp-detail\s*\{[^}]*display\s*:\s*none/i);
  });

  it('RigStagePane exposes 6 standard + 8 macro 3-state camera controls, [透视 / 正交] capsule, 10 independent overlays, suspended dimmed overlay, and zero frozenAtFlag', () => {
    expectAnchorsInFile('ui/components/RigStagePane.tsx', [
      'id="rigStagePane"',
      'class="rig-stage-canvas-area"',
      '<TimelineTransportBar',
      'id="btnSummaryPop"',
      'id="btnLayersPop"',
      'id="summaryPopover"',
      'id="layersPopover"',
      'id="layerCheckList"',
      'useSceneOverlays()',
      'STANDARD_CAMERA_ANCHOR_IDS',
      'MACRO_CAMERA_ANCHOR_IDS',
      'data-cam-state=',
      'id="btnMacroCamMenu"',
      'id="macroCamPopover"',
      'id="camProjectionCapsule"',
      'id="btnCamPerspective"',
      'id="btnCamOrthographic"',
      'id="rigSuspendedOverlay"',
      'data-violation-jump=',
      'id="viewport"',
    ]);
    const rigSrc = readUiSource('ui/components/RigStagePane.tsx');
    expect(rigSrc).not.toContain('frozenAtFlag');
    expect(rigSrc).not.toContain('rig-frozen-pill');
    expect(rigSrc).not.toContain('id="btnCamProjection"');
  });

  it('BottomLeftBench, NumericScrubber, and FanCurveEditor expose dual-channel discrete commit controls and zero tailDurationS/isDirty/autoSolve', () => {
    expectAnchorsInFile('ui/components/BottomLeftBench.tsx', [
      'id="bottomLeftBench"',
      'id="modeTuningBtn"',
      'id="modeExcitationBtn"',
      'id="dynamicTabStrip"',
      'id="btnAddTab"',
      'id="btnSavePreset"',
      'id="btnOnlyChanged"',
      'id="btnClearExcitation"',
      'id="benchInfeasibleBanner"',
      'id="importedReadonlyBanner"',
      'id="benchPresetSelect"',
      'id="lockedSuspensionGeometryCard"',
      'id="condZeroSpeedNormBadge"',
      'id="condOperatingModeGroup"',
      'id="driverRegulatorBar"',
      'btnDriverOpenLoop',
      'btnDriverF1Benchmark',
      'btnDriverCustom',
      'id="driverCustomParamsPanel"',
      'clearExcitation()',
      '<SketchPlateViewer',
      '<FanCurveEditor',
    ]);
    expectAnchorsInFile('ui/components/NumericScrubber.tsx', [
      'role="slider"',
      'scrubber-feas-ok',
      'scrubber-feas-forbid',
      'data-relief-marker',
      'data-jump-path',
    ]);
    expectAnchorsInFile('ui/components/SketchPlateViewer.tsx', [
      'data-sketch-placeholder',
      'SKETCH_PLATE_PALETTE',
      '<video',
    ]);
    const benchSrc = readUiSource('ui/components/BottomLeftBench.tsx');
    const fanSrc = readUiSource('ui/components/FanCurveEditor.tsx');
    expect(benchSrc).not.toContain('tailDurationS');
    expect(benchSrc).not.toContain('benchDirtyBanner');
    expect(fanSrc).not.toContain('tailDurationS');
    expect(fanSrc).not.toContain('excCurveDirtyBadge');
  });

  it('RightOscilloscopeColumn exposes time-anchor event flags, endogenous settling status, suspended dimmed overlay, and removes sourceMode/frozenAtFlag', () => {
    expectAnchorsInFile('ui/components/RightOscilloscopeColumn.tsx', [
      'id="rightOscilloscopeColumn"',
      'id="oscCompBar"',
      'id="presetCheckGroup"',
      'data-focused-3d=',
      'data-osc-focus-track=',
      'playback.setFocusTrack(',
      'id="btnDeltaMode"',
      'id="btnCaliper"',
      'id="btnAddOscLane"',
      'id="oscEventFlagsBar"',
      'id="oscTerminationStatus"',
      'osc-flag-pill',
      'playback.isFlagAligned(',
      'playback.seekAndPause(',
      'id="oscLanesWrap"',
      'data-lane-canvas',
      'id="oscSuspendedOverlay"',
      'id="oscStateSpacePanel"',
      'id="btnToggleStateSpace"',
      'id="btnViewFriction"',
      'id="btnViewGG"',
      'id="oscFrictionCanvas"',
      'id="oscGgCanvas"',
    ]);
    const oscSrc = readUiSource('ui/components/RightOscilloscopeColumn.tsx');
    expect(oscSrc).not.toContain('sourceMode');
    expect(oscSrc).not.toContain('frozenAtFlag');
  });

  it('GraphicsSettingsModal, CarpetSweepWorkspace, and SelfTestModal expose core anchors', () => {
    expectAnchorsInFile('ui/components/GraphicsSettingsModal.tsx', [
      'id="graphicsSettingsModal"',
      'id="gfxTelemetryStrip"',
      'id="gfxPresetsBar"',
      'id="gfxScaleRange"',
    ]);
    expectAnchorsInFile('ui/components/CarpetSweepWorkspace.tsx', [
      'id="carpetSweepWorkspace"',
      'id="sweepAxisX"',
      'id="sweepAxisY"',
      'id="sweepManeuver"',
      'id="sweepMetric"',
      'id="btnSweepStart"',
      'id="btnSweepCancel"',
      'id="carpetHeatmapCanvas"',
    ]);
    expectAnchorsInFile('ui/components/SelfTestModal.tsx', [
      'id="selfTestModal"',
    ]);
  });

  it('PaneSplitter is an accessible, keyboard-operable separator', () => {
    expectAnchorsInFile('ui/components/PaneSplitter.tsx', [
      'role="separator"',
      'aria-orientation',
      'aria-valuenow',
      'aria-valuemin',
      'aria-valuemax',
      'onPointerDown',
      'onDblClick',
      'onKeyDown',
      "'ArrowLeft'",
      "'ArrowUp'",
      "'Home'",
      "'End'",
    ]);
  });

  it('contains zero legacy decorative overlays, mobile scrim anchors, or forbidden renderer/oscilloscope imports in ui sources', () => {
    const uiFiles = walkUiFiles(resolve(WEB_SRC_DIR, 'ui'));
    expect(uiFiles.length).toBeGreaterThan(5);
    const bannedPatterns = [
      /\.scene-wash\b/,
      /\.grain\b/,
      /\bfeTurbulence\b/,
      /\bmobileScrim\b/,
      /\bmobileDrawer\b/,
      /from\s+['"]@fs01\/renderer['"]/,
      /from\s+['"]@fs01\/oscilloscope['"]/,
    ];
    for (const file of uiFiles) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of bannedPatterns) {
        expect(pattern.test(content), `${file} must not contain banned pattern ${pattern}`).toBe(false);
      }
    }
    expect(readdirSync(UI_COMPONENTS_DIR).some((name) => /MobileScrim|Legacy/i.test(name))).toBe(false);
  });
});

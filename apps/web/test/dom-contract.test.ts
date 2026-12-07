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

describe('v0.10.0 structural DOM, TimelineTransportBar, & component anchor contract', () => {
  it('App shell renders the desktop workstation root, 3-zone workspace, modals, and aligned v0.10.0 shortcuts', () => {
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
      'store.transport.togglePlay()',
      'store.transport.resetToStart()',
      'store.transport.step(',
      'store.transport.setLoop(',
      'store.viewportObserver.setOpaqueBody(',
      'store.viewportObserver.setCameraPreset(',
      "'front'",
      "event.key <= '6'",
      "lower === 'l'",
      "lower === 'x'",
    ]);
  });

  it('TopInstrumentBar is decluttered (no legacy #btnInjectPlay or crowded transport buttons) and keeps global controls', () => {
    expectAnchorsInFile('ui/components/TopInstrumentBar.tsx', [
      'id="topInstrumentBar"',
      'id="tuningPresetSelect"',
      'id="excitationPresetSelect"',
      'id="departureLamp"',
      'id="btnReplayIo"',
      'id="exportPop"',
      'id="btnPoster"',
      'id="btnSelfTest"',
      'id="wsMainBtn"',
      'id="wsHeatmapBtn"',
      'id="btnGfxModal"',
      'jumpToFlag',
    ]);
    const topBarSrc = readUiSource('ui/components/TopInstrumentBar.tsx');
    expect(topBarSrc).not.toContain('id="btnInjectPlay"');
    expect(topBarSrc).not.toContain('id="btnPauseFreeze"');
    expect(topBarSrc).not.toContain('id="btnStepBack"');
    expect(topBarSrc).not.toContain('id="btnStepFwd"');
    expect(topBarSrc).not.toContain('id="btnPlaybackRate"');
  });

  it('TimelineTransportBar exposes all 5 control groups, status badges, amber-only-when-dirty/solving rule, scrubber & context pills', () => {
    expectAnchorsInFile('ui/components/TimelineTransportBar.tsx', [
      'id="timelineTransportBar"',
      // Group 1: Explicit status badges + truncated-by-stop
      'id="transportStatusBadge"',
      'id="transportTruncatedBadge"',
      '稳态配平',
      '求解中 ',
      '动态就绪',
      '预设对比 (',
      '文件回放 (只读)',
      '待重算',
      '发散截断',
      '刹停截断',
      // Group 2: Solve controls
      'id="btnSolveEpisode"',
      'id="btnAutoSolve"',
      '↻ 重算',
      '⚡ 自动',
      'is-amber',
      // Group 3: Standard transport controls
      'id="btnResetStart"',
      'id="btnStepBack"',
      'id="btnPlayPause"',
      'id="btnStepFwd"',
      'id="btnToggleLoop"',
      'id="btnPlaybackRate"',
      'disabled={isSteadyTrim()}',
      // Group 4: Scrubber + active/tail zones + buffer + ticks + always-visible readout
      'id="timelineScrubber"',
      'ttb-active-zone',
      'ttb-tail-zone',
      'id="transportBufferFill"',
      'id="transportTimeReadout"',
      't = 0.000 s (稳态)',
      // Group 5: Mode context pills (compare focus switcher & imported-file clone/exit)
      'id="transportContextBar"',
      '3D 聚焦:',
      'data-focus-track=',
      'id="btnExitCompare"',
      'id="btnCloneImported"',
      'id="btnExitImported"',
      'cloneImportedToEditable()',
      'exitImportedFile()',
    ]);
  });

  it('workstation.css NEVER hides .ttb-time-readout or #transportTimeReadout at narrow viewports', () => {
    const css = readUiSource('ui/styles/workstation.css');
    expect(css).toContain('.timeline-transport-bar');
    expect(css).toContain('.ttb-time-readout');
    expect(css).not.toMatch(/\.(?:ttb-time-readout)\s*\{[^}]*display\s*:\s*none/i);
    expect(css).not.toMatch(/#transportTimeReadout\s*\{[^}]*display\s*:\s*none/i);
    expect(css).not.toMatch(/\.lamp-detail\s*\{[^}]*display\s*:\s*none/i);
  });

  it('RigStagePane docks TimelineTransportBar cleanly below the 3D canvas area and exposes dual popovers & front camera', () => {
    expectAnchorsInFile('ui/components/RigStagePane.tsx', [
      'id="rigStagePane"',
      'class="rig-stage-canvas-area"',
      '<TimelineTransportBar',
      'id="btnSummaryPop"',
      'id="btnLayersPop"',
      'id="summaryPopover"',
      'id="layersPopover"',
      'id="layerCheckList"',
      'data-layer="opaqueBody"',
      'data-layer="elasticLayer"',
      'data-layer="linkageLayer"',
      "id: 'front', label: '前视'",
      'id="btnCamProjection"',
      '切换相机投影方式：透视投影 / 正交投影',
      'id="viewport"',
    ]);
  });

  it('BottomLeftBench and FanCurveEditor expose clear-excitation action, manual dirty banner, imported readonly banner, and pointerup solve flush', () => {
    expectAnchorsInFile('ui/components/BottomLeftBench.tsx', [
      'id="bottomLeftBench"',
      'id="modeTuningBtn"',
      'id="modeExcitationBtn"',
      'id="dynamicTabStrip"',
      'id="btnAddTab"',
      'id="btnSavePreset"',
      'id="btnOnlyChanged"',
      'id="btnClearExcitation"',
      'id="benchDirtyBanner"',
      'id="importedReadonlyBanner"',
      'clearProgram()',
      '<SketchPlateViewer',
      '<FanCurveEditor',
    ]);
    expectAnchorsInFile('ui/components/FanCurveEditor.tsx', [
      'id="excCurveDirtyBadge"',
      'episode.solveNow(',
    ]);
    expectAnchorsInFile('ui/components/SketchPlateViewer.tsx', [
      'data-sketch-placeholder',
      'SKETCH_PLATE_PALETTE',
      '<video',
    ]);
  });

  it('RightOscilloscopeColumn exposes cross-preset comparison bar, 3D focus sync buttons, multi-lane stack, SVG flags, and state-space switcher', () => {
    expectAnchorsInFile('ui/components/RightOscilloscopeColumn.tsx', [
      'id="rightOscilloscopeColumn"',
      'id="oscCompBar"',
      'id="presetCheckGroup"',
      'data-focused-3d=',
      'data-osc-focus-track=',
      'transport.setFocusTrack(',
      'id="btnDeltaMode"',
      'id="btnCaliper"',
      'id="btnAddOscLane"',
      'id="oscLanesWrap"',
      'data-lane-canvas',
      'osc-flag-group',
      'id="oscStateSpacePanel"',
      'id="btnToggleStateSpace"',
      'id="btnViewFriction"',
      'id="btnViewGG"',
      'id="oscFrictionCanvas"',
      'id="oscGgCanvas"',
    ]);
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

  it('contains zero legacy decorative overlays or mobile scrim anchors in ui sources', () => {
    const uiFiles = walkUiFiles(resolve(WEB_SRC_DIR, 'ui'));
    expect(uiFiles.length).toBeGreaterThan(5);
    const bannedPatterns = [
      /\.scene-wash\b/,
      /\.grain\b/,
      /\bfeTurbulence\b/,
      /\bmobileScrim\b/,
      /\bmobileDrawer\b/,
    ];
    for (const file of uiFiles) {
      if (file.endsWith('breakpoints.ts')) continue;
      const content = readFileSync(file, 'utf8');
      for (const pattern of bannedPatterns) {
        expect(pattern.test(content), `${file} must not reintroduce legacy rule ${pattern}`).toBe(false);
      }
    }
    expect(readdirSync(UI_COMPONENTS_DIR).some((name) => /MobileScrim|Legacy/i.test(name))).toBe(false);
  });
});

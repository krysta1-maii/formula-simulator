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

describe('v0.9.0 lightweight structural DOM & component anchor contract', () => {
  it('App shell renders the desktop workstation root, 3-zone workspace, and modals', () => {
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
      "'front'",
      "event.key <= '6'",
    ]);
  });

  it('TopInstrumentBar exposes preset selectors, transport controls, departure lamp, workspace switch & graphics button', () => {
    expectAnchorsInFile('ui/components/TopInstrumentBar.tsx', [
      'id="topInstrumentBar"',
      'id="tuningPresetSelect"',
      'id="excitationPresetSelect"',
      'id="btnInjectPlay"',
      'id="btnPauseFreeze"',
      'id="btnStepBack"',
      'id="btnStepFwd"',
      'id="btnPlaybackRate"',
      'id="departureLamp"',
      'id="btnReplayIo"',
      'id="exportPop"',
      'id="btnPoster"',
      'id="btnSelfTest"',
      'id="wsMainBtn"',
      'id="wsHeatmapBtn"',
      'id="btnGfxModal"',
    ]);
  });

  it('RigStagePane exposes the 3D viewport and dual top-left summary/layers popovers', () => {
    expectAnchorsInFile('ui/components/RigStagePane.tsx', [
      'id="rigStagePane"',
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

  it('BottomLeftBench integrates setup/excitation mode switch, dynamic tabs, SketchPlateViewer, and FanCurveEditor', () => {
    expectAnchorsInFile('ui/components/BottomLeftBench.tsx', [
      'id="bottomLeftBench"',
      'id="modeTuningBtn"',
      'id="modeExcitationBtn"',
      'id="dynamicTabStrip"',
      'id="btnAddTab"',
      'id="btnSavePreset"',
      'id="btnOnlyChanged"',
      '<SketchPlateViewer',
      '<FanCurveEditor',
    ]);
    expectAnchorsInFile('ui/components/SketchPlateViewer.tsx', [
      'data-sketch-placeholder',
      'SKETCH_PLATE_PALETTE',
      '<video',
    ]);
  });

  it('RightOscilloscopeColumn exposes cross-preset comparison bar, multi-lane stack, SVG flags, and state-space switcher', () => {
    expectAnchorsInFile('ui/components/RightOscilloscopeColumn.tsx', [
      'id="rightOscilloscopeColumn"',
      'id="oscCompBar"',
      'id="presetCheckGroup"',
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

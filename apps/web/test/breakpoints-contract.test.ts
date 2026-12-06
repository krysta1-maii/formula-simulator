import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { listStyleFiles } from './support/style-metrics';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const TAURI_CONF_PATH = resolve(REPO_ROOT, 'apps/desktop/src-tauri/tauri.conf.json');

describe('v0.9.0 desktop-first workstation layout invariants', () => {
  const styleFiles = listStyleFiles();
  const workstationCss = styleFiles.find((file) => file.name === 'workstation.css');
  const allCss = styleFiles.map((file) => file.stripped).join('\n');

  it('enforces desktop-first min-width: 1280px and min-height: 800px in workstation.css', () => {
    expect(workstationCss).toBeDefined();
    expect(workstationCss!.stripped).toMatch(/min-width\s*:\s*1280px\s*;/);
    expect(workstationCss!.stripped).toMatch(/min-height\s*:\s*800px\s*;/);
  });

  it('aligns Tauri desktop main window minimum size to >= 1280x800', () => {
    const conf = JSON.parse(readFileSync(TAURI_CONF_PATH, 'utf8')) as {
      app?: { windows?: Array<{ label?: string; minWidth?: number; minHeight?: number }> };
    };
    const mainWin = conf.app?.windows?.find((w) => w.label === 'main') ?? conf.app?.windows?.[0];
    expect(mainWin).toBeDefined();
    expect(mainWin!.minWidth).toBeGreaterThanOrEqual(1280);
    expect(mainWin!.minHeight).toBeGreaterThanOrEqual(800);
  });

  it('removes legacy mobile drawer/scrim media rules (<= 980px / <= 680px)', () => {
    const mediaPreludes = [...allCss.matchAll(/@media\s*([^{]+)\{/g)].map((m) => (m[1] ?? '').trim());
    for (const prelude of mediaPreludes) {
      const maxWidthMatch = /max-width\s*:\s*(\d+)px/i.exec(prelude);
      if (maxWidthMatch) {
        const px = Number(maxWidthMatch[1]);
        expect(px, `legacy mobile breakpoint ${prelude} must not exist in v0.9.0 CSS`).toBeGreaterThan(980);
      }
    }
    expect(allCss).not.toMatch(/mobile-drawer|mobileScrim|mobile-scrim/i);
  });
});

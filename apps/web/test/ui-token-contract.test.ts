import { describe, expect, it } from 'vitest';
import { SKETCH_PLATE_PALETTE } from '../src/domain/workstation';
import { listStyleFiles } from './support/style-metrics';

describe('v0.9.0 Option A matte charcoal & warm-white sketch card tokens', () => {
  const styleFiles = listStyleFiles();
  const workstationCss = styleFiles.find((file) => file.name === 'workstation.css');
  const allCss = styleFiles.map((file) => file.stripped).join('\n');

  it('defines Option A neutral matte charcoal surface, border, and text tokens', () => {
    expect(workstationCss).toBeDefined();
    const css = workstationCss!.stripped;

    const requiredSurfaceTokens = [
      '--bg-void',
      '--bg-base',
      '--bg-panel',
      '--bg-elevated',
      '--border',
      '--text-primary',
      '--text-secondary',
      '--amber',
      '--crimson',
      '--cobalt',
      '--emerald',
    ];
    for (const token of requiredSurfaceTokens) {
      expect(css, `workstation.css should define ${token}`).toMatch(new RegExp(`${token}\\s*:`));
    }
    expect(css).toMatch(/--bg-base\s*:\s*#111214\b/i);
    expect(css).toMatch(/--bg-panel\s*:\s*#17191C\b/i);
  });

  it('locks #FAF8F2 warm-white sketch drafting plate tokens across CSS and domain registry', () => {
    expect(workstationCss).toBeDefined();
    expect(workstationCss!.stripped).toMatch(/--plate-bg\s*:\s*#FAF8F2\b/i);
    expect(workstationCss!.stripped).toMatch(/--plate-ink\s*:/);
    expect(SKETCH_PLATE_PALETTE.paper.toUpperCase()).toBe('#FAF8F2');
  });

  it('enforces tabular-nums for numeric telemetry alignment and avoids backdrop-filter composite storms', () => {
    expect(allCss).toMatch(/font-variant-numeric\s*:\s*tabular-nums\b/);
    expect(allCss).not.toMatch(/(?:^|[;{\s])(?:-webkit-)?backdrop-filter\s*:\s*(?!none\b)/i);
  });
});

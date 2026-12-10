import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  FRICTION_CORNER_KEYS,
  FRICTION_STATE_COLORS,
  FRICTION_STATE_LABELS,
  FrictionCirclesRenderer,
} from '../src/frictionCircles';
import { OSCILLOSCOPE_PALETTE, SUSPENDED_OVERLAY_STYLE } from '../src/palette';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(HERE, '../src');

function findValueImportCycles(dir: string): string[] {
  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith('.ts'))
    .sort();
  const fileSet = new Set(files);
  const adj = new Map<string, string[]>();

  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8');
    const source = ts.createSourceFile(file, raw, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const deps: string[] = [];

    for (const stmt of source.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const clause = stmt.importClause;
        if (!clause || clause.isTypeOnly) continue;
        let hasValue = Boolean(clause.name);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hasValue = true;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            hasValue = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
          }
        }
        if (!hasValue) continue;
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith('./')) continue;
        const target = `${spec.slice(2)}.ts`;
        if (fileSet.has(target)) deps.push(target);
      } else if (
        ts.isExportDeclaration(stmt)
        && !stmt.isTypeOnly
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith('./')) continue;
        const target = `${spec.slice(2)}.ts`;
        if (fileSet.has(target)) deps.push(target);
      }
    }

    adj.set(file, [...new Set(deps)]);
  }

  const cycles: string[] = [];
  for (const start of files) {
    const stack: Array<[string, string[]]> = [[start, [start]]];
    while (stack.length > 0) {
      const [current, trail] = stack.pop()!;
      for (const next of adj.get(current) ?? []) {
        if (next === start) {
          cycles.push([...trail, next].join(' -> '));
        } else if (!trail.includes(next)) {
          stack.push([next, [...trail, next]]);
        }
      }
    }
  }
  return cycles;
}

describe('GA-P2-01 oscilloscope zero circular value imports', () => {
  it('imports frictionCircles.ts before palette.ts without TDZ ReferenceError', () => {
    expect(typeof FrictionCirclesRenderer).toBe('function');
    expect(FRICTION_CORNER_KEYS).toEqual(['FL', 'FR', 'RL', 'RR']);
    expect(FRICTION_STATE_COLORS.SLIDE).toBe('#ffbe5c');
    expect(FRICTION_STATE_LABELS.LOCK).toContain('LOCK');
    expect(OSCILLOSCOPE_PALETTE.semantic.warn).toBe(FRICTION_STATE_COLORS.SLIDE);
    expect(OSCILLOSCOPE_PALETTE.frictionStates).toBe(FRICTION_STATE_COLORS);
    expect(SUSPENDED_OVERLAY_STYLE.scrimCss).toContain('rgba');
  });

  it('loads frictionCircles.ts before palette.ts in a fresh module registry', async () => {
    vi.resetModules();
    const friction = await import('../src/frictionCircles');
    const palette = await import('../src/palette');
    expect(palette.OSCILLOSCOPE_PALETTE.semantic.warn).toBe(friction.FRICTION_STATE_COLORS.SLIDE);
    expect(palette.OSCILLOSCOPE_PALETTE.frictionStates).toBe(friction.FRICTION_STATE_COLORS);
  });

  it('has zero value-level circular imports across packages/oscilloscope/src', () => {
    expect(findValueImportCycles(SRC_DIR)).toEqual([]);
  });
});

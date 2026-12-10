export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze([
  '__proto__',
  'constructor',
  'prototype',
] as const);

const FORBIDDEN_PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set(FORBIDDEN_PROTOTYPE_KEYS);

export function isForbiddenPrototypeKey(key: PropertyKey): boolean {
  return typeof key === 'string' && FORBIDDEN_PROTOTYPE_KEY_SET.has(key);
}

export function findForbiddenOwnKey(value: object): string | null {
  for (const key of FORBIDDEN_PROTOTYPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      return key;
    }
  }
  return null;
}

export function hasOwnSafeKey<T extends object>(record: T, key: PropertyKey): key is keyof T {
  return !isForbiddenPrototypeKey(key) && Object.prototype.hasOwnProperty.call(record, key);
}

export function hasForbiddenKeys(value: unknown, seen?: Set<object>): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (seen?.has(value)) return false;
  const visited = seen ?? new Set<object>();
  visited.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasForbiddenKeys(value[i], visited)) return true;
    }
    return false;
  }
  if (findForbiddenOwnKey(value) !== null) return true;
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PROTOTYPE_KEY_SET.has(key)) return true;
    if (hasForbiddenKeys(rec[key], visited)) return true;
  }
  return false;
}

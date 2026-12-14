import { isAbsolute, parse, relative, resolve, sep } from 'node:path';

const DEFAULT_R4_DIST_REL = 'apps/web/dist';

const PROTECTED_REPO_DIRS = Object.freeze([
  '.git',
  'apps/desktop/src-tauri',
  'apps/web/src',
  'apps/web/test',
  'packages',
  'crates',
  'tools',
  'docs',
  'node_modules',
]);

function isSameOrInside(candidate, baseDir) {
  const rel = relative(baseDir, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function resolveR4DistDir(rootDir, env = process.env) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new Error('resolveR4DistDir requires a non-empty rootDir string');
  }
  const resolvedRoot = resolve(rootDir);
  const rawValue = env?.FS01_R4_DIST_DIR;
  if (rawValue === undefined || rawValue === null) {
    return resolve(resolvedRoot, DEFAULT_R4_DIST_REL);
  }
  if (typeof rawValue !== 'string') {
    throw new Error(`FS01_R4_DIST_DIR must be a string, got ${typeof rawValue}`);
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return resolve(resolvedRoot, DEFAULT_R4_DIST_REL);
  }
  if (trimmed.includes('\0')) {
    throw new Error('FS01_R4_DIST_DIR must not contain NUL bytes');
  }

  const resolved = resolve(resolvedRoot, trimmed);
  if (resolved === parse(resolved).root) {
    throw new Error(`FS01_R4_DIST_DIR refuses filesystem root: ${resolved}`);
  }
  if (isSameOrInside(resolvedRoot, resolved)) {
    throw new Error(`FS01_R4_DIST_DIR refuses repository root or ancestor directory: ${resolved}`);
  }
  for (const relProtected of PROTECTED_REPO_DIRS) {
    const protectedAbs = resolve(resolvedRoot, relProtected);
    if (isSameOrInside(resolved, protectedAbs) || isSameOrInside(protectedAbs, resolved)) {
      throw new Error(
        `FS01_R4_DIST_DIR refuses protected directory "${relProtected}": ${resolved}`,
      );
    }
  }
  return resolved;
}

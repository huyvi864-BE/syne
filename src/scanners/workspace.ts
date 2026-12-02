import path from 'node:path';
import fg from 'fast-glob';
import { parse as parseYaml } from 'yaml';
import { compareAscii, normalizePosixPath } from '../schema/snapshot.js';
import { mapBounded, readTextFileSafe } from './files.js';

export interface WorkspacePackage {
  name: string;
  path: string;
  entryFiles: string[];
  subpathExports: Record<string, string[]>;
}

export interface WorkspaceMap {
  isMonorepo: boolean;
  patterns: string[];
  workspaces: WorkspacePackage[];
  byName: Map<string, WorkspacePackage>;
  byPathDesc: WorkspacePackage[];
}

function cleanWorkspacePattern(raw: string): { negated: boolean; pattern: string } | null {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed) return null;
  const negated = trimmed.startsWith('!');
  const withoutBang = negated ? trimmed.slice(1).trim() : trimmed;
  if (!withoutBang) return null;
  const cleaned = withoutBang.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  return { negated, pattern: cleaned };
}

function extractStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

async function readWorkspacePatterns(rootDir: string): Promise<string[]> {
  const pnpmRaw = await readTextFileSafe(rootDir, 'pnpm-workspace.yaml');
  if (pnpmRaw !== null) {
    try {
      const parsed = parseYaml(pnpmRaw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const list = extractStringList((parsed as Record<string, unknown>).packages);
        if (list.length > 0) return list;
      }
    } catch {
      // Ignore malformed YAML and fall back to package.json workspaces.
    }
  }

  const pkgRaw = await readTextFileSafe(rootDir, 'package.json');
  if (pkgRaw !== null) {
    try {
      const parsed = JSON.parse(pkgRaw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const rawWs = (parsed as Record<string, unknown>).workspaces;
        const list = Array.isArray(rawWs)
          ? extractStringList(rawWs)
          : typeof rawWs === 'object' && rawWs !== null
            ? extractStringList((rawWs as Record<string, unknown>).packages)
            : [];
        if (list.length > 0) return list;
      }
    } catch {
      // Ignore malformed package.json.
    }
  }

  return [];
}

function collectConditionStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectConditionStrings(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    // Prefer development/source conditions over compiled output conditions when available.
    const preferredOrder = [
      'development',
      'source',
      'import',
      'module',
      'default',
      'require',
      'node',
      'browser',
      'types',
    ];
    const visited = new Set<string>();
    for (const key of preferredOrder) {
      if (key in obj) {
        visited.add(key);
        collectConditionStrings(obj[key], out);
      }
    }
    for (const [key, nested] of Object.entries(obj)) {
      if (!visited.has(key) && !key.startsWith('.')) {
        collectConditionStrings(nested, out);
      }
    }
  }
}

function expandWorkspaceTarget(wsPath: string, rawTarget: string): string[] {
  const cleaned = rawTarget.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('#')) return [];

  const results: string[] = [];
  const pushUnique = (cand: string): void => {
    const norm = normalizePosixPath(path.posix.normalize(cand));
    if (!norm.startsWith('..') && !results.includes(norm)) {
      results.push(norm);
    }
  };

  pushUnique(path.posix.join(wsPath, cleaned));
  const buildMatch = /^(?:dist|build|out|lib)\/(?:(?:esm|cjs|mjs)\/)?(.+)$/i.exec(cleaned);
  if (buildMatch?.[1]) {
    pushUnique(path.posix.join(wsPath, 'src', buildMatch[1]));
    pushUnique(path.posix.join(wsPath, buildMatch[1]));
  }
  return results;
}

function parseWorkspacePackageJson(wsPath: string, rawContent: string): WorkspacePackage {
  const fallbackName = path.posix.basename(wsPath) || wsPath;
  let pkg: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(rawContent);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      pkg = parsed as Record<string, unknown>;
    }
  } catch {
    // Use fallback defaults.
  }

  const name =
    typeof pkg.name === 'string' && pkg.name.trim().length > 0
      ? pkg.name.trim()
      : fallbackName;

  const entryFiles: string[] = [];
  const addEntry = (cand: string): void => {
    if (!entryFiles.includes(cand)) entryFiles.push(cand);
  };

  const subpathExports: Record<string, string[]> = {};
  const rawExports = pkg.exports;
  if (typeof rawExports === 'string' || Array.isArray(rawExports)) {
    const strs: string[] = [];
    collectConditionStrings(rawExports, strs);
    for (const s of strs) {
      for (const expanded of expandWorkspaceTarget(wsPath, s)) addEntry(expanded);
    }
  } else if (typeof rawExports === 'object' && rawExports !== null) {
    const expObj = rawExports as Record<string, unknown>;
    const keys = Object.keys(expObj);
    const hasSubpathKeys = keys.some((k) => k === '.' || k.startsWith('./'));
    if (!hasSubpathKeys) {
      const strs: string[] = [];
      collectConditionStrings(expObj, strs);
      for (const s of strs) {
        for (const expanded of expandWorkspaceTarget(wsPath, s)) addEntry(expanded);
      }
    } else {
      for (const [subKey, targetVal] of Object.entries(expObj)) {
        const strs: string[] = [];
        collectConditionStrings(targetVal, strs);
        if (subKey === '.') {
          for (const s of strs) {
            for (const expanded of expandWorkspaceTarget(wsPath, s)) addEntry(expanded);
          }
        } else if (subKey.startsWith('./')) {
          const list: string[] = [];
          for (const s of strs) {
            for (const expanded of expandWorkspaceTarget(wsPath, s)) {
              if (!list.includes(expanded)) list.push(expanded);
            }
          }
          if (list.length > 0) {
            subpathExports[subKey] = list;
          }
        }
      }
    }
  }

  for (const field of ['source', 'module', 'main'] as const) {
    const val = pkg[field];
    if (typeof val === 'string' && val.trim().length > 0) {
      for (const expanded of expandWorkspaceTarget(wsPath, val)) addEntry(expanded);
    }
  }

  addEntry(normalizePosixPath(path.posix.join(wsPath, 'src', 'index')));
  addEntry(normalizePosixPath(path.posix.join(wsPath, 'index')));

  return {
    name,
    path: wsPath,
    entryFiles,
    subpathExports,
  };
}

/** Discovers monorepo packages from pnpm-workspace.yaml or root package.json workspaces. */
export async function discoverWorkspaces(rootDir: string): Promise<WorkspaceMap> {
  const rawPatterns = await readWorkspacePatterns(rootDir);
  if (rawPatterns.length === 0) {
    return {
      isMonorepo: false,
      patterns: [],
      workspaces: [],
      byName: new Map(),
      byPathDesc: [],
    };
  }

  const positivePatterns: string[] = [];
  const negativeIgnores: string[] = [];
  const normalizedPatterns: string[] = [];

  for (const raw of rawPatterns) {
    const parsed = cleanWorkspacePattern(raw);
    if (!parsed) continue;
    normalizedPatterns.push(parsed.negated ? `!${parsed.pattern}` : parsed.pattern);
    if (parsed.negated) {
      negativeIgnores.push(`${parsed.pattern}/**`, `${parsed.pattern}/package.json`);
    } else if (parsed.pattern !== '.') {
      positivePatterns.push(`${parsed.pattern}/package.json`);
    }
  }

  if (positivePatterns.length === 0) {
    return {
      isMonorepo: false,
      patterns: normalizedPatterns,
      workspaces: [],
      byName: new Map(),
      byPathDesc: [],
    };
  }

  const pkgJsonPaths = await fg(positivePatterns, {
    cwd: rootDir,
    onlyFiles: true,
    dot: false,
    ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**', ...negativeIgnores],
  });

  const wsDirs = [...new Set(
    pkgJsonPaths
      .map((p) => normalizePosixPath(path.posix.dirname(normalizePosixPath(p))))
      .filter((dir) => dir !== '.' && dir !== ''),
  )].sort(compareAscii);

  if (wsDirs.length === 0) {
    return {
      isMonorepo: false,
      patterns: normalizedPatterns,
      workspaces: [],
      byName: new Map(),
      byPathDesc: [],
    };
  }

  const loaded = await mapBounded(wsDirs, 24, async (wsDir) => {
    const content = await readTextFileSafe(rootDir, `${wsDir}/package.json`);
    return content !== null ? parseWorkspacePackageJson(wsDir, content) : null;
  });

  const workspaces = loaded
    .filter((item): item is WorkspacePackage => item !== null)
    .sort((a, b) => {
      const nameCmp = compareAscii(a.name, b.name);
      return nameCmp !== 0 ? nameCmp : compareAscii(a.path, b.path);
    });

  const byName = new Map<string, WorkspacePackage>();
  for (const ws of workspaces) {
    if (!byName.has(ws.name)) {
      byName.set(ws.name, ws);
    }
  }

  const byPathDesc = [...workspaces].sort(
    (a, b) => b.path.length - a.path.length || compareAscii(a.path, b.path),
  );

  return {
    isMonorepo: workspaces.length > 0,
    patterns: normalizedPatterns,
    workspaces,
    byName,
    byPathDesc,
  };
}

/** Returns the owning workspace package for a repository-relative POSIX file path, or null. */
export function findWorkspaceForFile(
  filePath: string,
  workspaceMap: WorkspaceMap,
): WorkspacePackage | null {
  if (!workspaceMap.isMonorepo) return null;
  const norm = normalizePosixPath(filePath);
  for (const ws of workspaceMap.byPathDesc) {
    if (norm === ws.path || norm.startsWith(`${ws.path}/`)) {
      return ws;
    }
  }
  return null;
}

/** Resolves an internal cross-workspace import specifier (package root or subpath) to a repo file. */
export function resolveWorkspaceSpecifier(
  specifier: string,
  fileSet: ReadonlySet<string>,
  workspaceMap: WorkspaceMap,
  resolveCandidate: (candidate: string, files: ReadonlySet<string>) => string | null,
): string | null {
  if (!workspaceMap.isMonorepo) return null;

  let matchedWs = workspaceMap.byName.get(specifier);
  let subpath = '';

  if (!matchedWs) {
    let longestNameLen = -1;
    for (const ws of workspaceMap.workspaces) {
      const prefix = `${ws.name}/`;
      if (specifier.startsWith(prefix) && ws.name.length > longestNameLen) {
        matchedWs = ws;
        longestNameLen = ws.name.length;
        subpath = specifier.slice(prefix.length);
      }
    }
  }

  if (!matchedWs) return null;

  if (!subpath) {
    for (const candidate of matchedWs.entryFiles) {
      const resolved = resolveCandidate(candidate, fileSet);
      if (resolved) return resolved;
    }
    return null;
  }

  const cleanSubpath = subpath.replace(/^\.\//, '');
  const exportKey = `./${cleanSubpath}`;
  const exactTargets = matchedWs.subpathExports[exportKey];
  if (exactTargets) {
    for (const target of exactTargets) {
      const resolved = resolveCandidate(target, fileSet);
      if (resolved) return resolved;
    }
  }

  const wildcardEntries = Object.entries(matchedWs.subpathExports)
    .filter(([key]) => key.includes('*'))
    .sort((a, b) => b[0].length - a[0].length || compareAscii(a[0], b[0]));

  for (const [patternKey, targets] of wildcardEntries) {
    const starIdx = patternKey.indexOf('*');
    const prefix = patternKey.slice(0, starIdx);
    const suffix = patternKey.slice(starIdx + 1);
    if (
      exportKey.length >= prefix.length + suffix.length &&
      exportKey.startsWith(prefix) &&
      exportKey.endsWith(suffix)
    ) {
      const wildcardValue = exportKey.slice(prefix.length, exportKey.length - suffix.length);
      for (const target of targets) {
        const substituted = target.replaceAll('*', wildcardValue);
        const resolved = resolveCandidate(substituted, fileSet);
        if (resolved) return resolved;
      }
    }
  }

  for (const directCandidate of [
    path.posix.join(matchedWs.path, cleanSubpath),
    path.posix.join(matchedWs.path, 'src', cleanSubpath),
  ]) {
    const resolved = resolveCandidate(directCandidate, fileSet);
    if (resolved) return resolved;
  }

  return null;
}

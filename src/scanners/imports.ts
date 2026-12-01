import path from 'node:path';
import {
  compareAscii,
  normalizePosixPath,
  type EdgeKind,
} from '../schema/snapshot.js';
import {
  mapBounded,
  readTextFileSafe,
  stripJsComments,
  stripPythonComments,
} from './files.js';

export interface RawImportEdge {
  /** Source file path (POSIX relative to rootDir). */
  fromFile: string;
  /** Raw module specifier as written in source code. */
  specifier: string;
  /** Resolved target file path (POSIX relative to rootDir), or null if external/unresolved. */
  resolvedFile: string | null;
  kind: EdgeKind;
}

export interface FileImportInfo {
  file: string;
  imports: RawImportEdge[];
  externalPackages: string[];
}

export interface ImportScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate source file paths (POSIX relative to rootDir). */
  files: readonly string[];
}

export interface ImportScanResult {
  files: FileImportInfo[];
  unresolvedSpecifiers: string[];
}

export interface ImportScanner {
  scan(options: ImportScanOptions): Promise<ImportScanResult>;
}

interface TsPathConfig {
  baseUrl?: string;
  paths: Array<{ prefix: string; suffix: string; targets: string[] }>;
}

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const JS_RESOLUTION_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const JS_TO_TS_EXT_MAP: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx', '.ts', '.js'],
  '.mjs': ['.mts', '.mjs', '.ts', '.js'],
  '.cjs': ['.cts', '.cjs', '.ts', '.js'],
};

const NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

const PYTHON_STDLIB = new Set([
  'abc',
  'argparse',
  'asyncio',
  'base64',
  'collections',
  'concurrent',
  'contextlib',
  'copy',
  'csv',
  'dataclasses',
  'datetime',
  'decimal',
  'enum',
  'functools',
  'glob',
  'hashlib',
  'hmac',
  'http',
  'importlib',
  'inspect',
  'io',
  'itertools',
  'json',
  'logging',
  'math',
  'multiprocessing',
  'os',
  'pathlib',
  'pickle',
  'platform',
  'queue',
  'random',
  're',
  'secrets',
  'shutil',
  'signal',
  'socket',
  'sqlite3',
  'ssl',
  'statistics',
  'string',
  'subprocess',
  'sys',
  'tempfile',
  'threading',
  'time',
  'traceback',
  'types',
  'typing',
  'unittest',
  'urllib',
  'uuid',
  'warnings',
  'weakref',
  'xml',
  'zipfile',
]);

async function loadTsConfigPaths(rootDir: string): Promise<TsPathConfig> {
  const raw = await readTextFileSafe(rootDir, 'tsconfig.json');
  if (!raw) return { paths: [] };
  const withoutComments = stripJsComments(raw);
  const withoutTrailingCommas = withoutComments.replace(/,\s*([}\]])/g, '$1');

  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutTrailingCommas);
  } catch {
    return { paths: [] };
  }
  if (typeof parsed !== 'object' || parsed === null) return { paths: [] };
  const compilerOptions = (parsed as Record<string, unknown>).compilerOptions;
  if (typeof compilerOptions !== 'object' || compilerOptions === null) {
    return { paths: [] };
  }

  const co = compilerOptions as Record<string, unknown>;
  const baseUrl =
    typeof co.baseUrl === 'string' && co.baseUrl.trim().length > 0
      ? normalizePosixPath(co.baseUrl.trim())
      : undefined;

  const paths: TsPathConfig['paths'] = [];
  if (typeof co.paths === 'object' && co.paths !== null) {
    for (const [pattern, rawTargets] of Object.entries(co.paths)) {
      if (!Array.isArray(rawTargets)) continue;
      const targets = rawTargets.filter((t): t is string => typeof t === 'string' && t.length > 0);
      if (targets.length === 0) continue;
      const starIdx = pattern.indexOf('*');
      if (starIdx >= 0) {
        paths.push({
          prefix: pattern.slice(0, starIdx),
          suffix: pattern.slice(starIdx + 1),
          targets,
        });
      } else {
        paths.push({ prefix: pattern, suffix: '', targets });
      }
    }
  }

  return { baseUrl, paths };
}

function tryResolveJsCandidate(candidate: string, fileSet: ReadonlySet<string>): string | null {
  const norm = normalizePosixPath(candidate);
  if (fileSet.has(norm)) return norm;

  const ext = path.posix.extname(norm).toLowerCase();
  if (ext && JS_TO_TS_EXT_MAP[ext]) {
    const stem = norm.slice(0, -ext.length);
    for (const mappedExt of JS_TO_TS_EXT_MAP[ext]) {
      const attempt = `${stem}${mappedExt}`;
      if (fileSet.has(attempt)) return attempt;
    }
  }

  for (const tryExt of JS_RESOLUTION_EXTS) {
    const attempt = `${norm}${tryExt}`;
    if (fileSet.has(attempt)) return attempt;
  }

  for (const tryExt of JS_RESOLUTION_EXTS) {
    const attempt = `${norm}/index${tryExt}`;
    if (fileSet.has(attempt)) return attempt;
  }

  return null;
}

function resolveJsSpecifier(
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  tsConfig: TsPathConfig,
): { resolvedFile: string | null; isLocalAttempt: boolean; externalPackage: string | null } {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const fromDir = path.posix.dirname(fromFile);
    const joined = fromDir === '.' ? specifier : path.posix.join(fromDir, specifier);
    return {
      resolvedFile: tryResolveJsCandidate(joined, fileSet),
      isLocalAttempt: true,
      externalPackage: null,
    };
  }

  for (const rule of tsConfig.paths) {
    if (!specifier.startsWith(rule.prefix) || !specifier.endsWith(rule.suffix)) continue;
    const wildcardValue = specifier.slice(
      rule.prefix.length,
      specifier.length - rule.suffix.length,
    );
    for (const targetPattern of rule.targets) {
      const substituted = targetPattern.includes('*')
        ? targetPattern.replace('*', wildcardValue)
        : targetPattern;
      const basePrefix = tsConfig.baseUrl && tsConfig.baseUrl !== '.' ? `${tsConfig.baseUrl}/` : '';
      const resolved = tryResolveJsCandidate(`${basePrefix}${substituted}`, fileSet);
      if (resolved) {
        return { resolvedFile: resolved, isLocalAttempt: true, externalPackage: null };
      }
    }
    return { resolvedFile: null, isLocalAttempt: true, externalPackage: null };
  }

  if (tsConfig.baseUrl && !specifier.startsWith('@') && !specifier.startsWith('node:')) {
    const basePrefix = tsConfig.baseUrl === '.' ? '' : `${tsConfig.baseUrl}/`;
    const resolved = tryResolveJsCandidate(`${basePrefix}${specifier}`, fileSet);
    if (resolved) {
      return { resolvedFile: resolved, isLocalAttempt: true, externalPackage: null };
    }
  }

  if (specifier.startsWith('node:') || NODE_BUILTINS.has(specifier.split('/')[0] ?? '')) {
    return { resolvedFile: null, isLocalAttempt: false, externalPackage: null };
  }

  const pkgName = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : (specifier.split('/')[0] ?? specifier);

  return {
    resolvedFile: null,
    isLocalAttempt: false,
    externalPackage: pkgName || null,
  };
}

function extractJsImports(
  fromFile: string,
  content: string,
  fileSet: ReadonlySet<string>,
  tsConfig: TsPathConfig,
): { imports: RawImportEdge[]; externalPackages: string[]; unresolved: string[] } {
  const stripped = stripJsComments(content);
  const edgeMap = new Map<string, RawImportEdge>();
  const externalPackages = new Set<string>();
  const unresolved = new Set<string>();

  const addSpec = (specifier: string, kind: EdgeKind): void => {
    const cleanSpec = specifier.trim();
    if (!cleanSpec) return;
    const { resolvedFile, isLocalAttempt, externalPackage } = resolveJsSpecifier(
      fromFile,
      cleanSpec,
      fileSet,
      tsConfig,
    );
    if (externalPackage) externalPackages.add(externalPackage);
    if (isLocalAttempt && resolvedFile === null) {
      unresolved.add(`${fromFile}:${cleanSpec}`);
    }
    const key = `${cleanSpec}\0${kind}\0${resolvedFile ?? ''}`;
    edgeMap.set(key, {
      fromFile,
      specifier: cleanSpec,
      resolvedFile,
      kind,
    });
  };

  const importTypeRe = /\bimport\s+type\b[\s\S]*?\bfrom\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(importTypeRe)) {
    if (m[2]) addSpec(m[2], 'type');
  }

  const exportTypeRe = /\bexport\s+type\b[\s\S]*?\bfrom\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(exportTypeRe)) {
    if (m[2]) addSpec(m[2], 'type');
  }

  const importFromRe = /\bimport\s+(?!type\b)[\s\S]*?\bfrom\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(importFromRe)) {
    if (m[2]) addSpec(m[2], 'import');
  }

  const sideEffectImportRe = /(?:^|[;\n])\s*import\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(sideEffectImportRe)) {
    if (m[2]) addSpec(m[2], 'import');
  }

  const exportFromRe =
    /\bexport\s+(?!type\b)(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s*from\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(exportFromRe)) {
    if (m[2]) addSpec(m[2], 'import');
  }

  const requireRe = /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
  for (const m of stripped.matchAll(requireRe)) {
    if (m[2]) addSpec(m[2], 'import');
  }

  const dynamicImportRe = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
  for (const m of stripped.matchAll(dynamicImportRe)) {
    if (m[2]) addSpec(m[2], 'dynamic');
  }

  return {
    imports: [...edgeMap.values()],
    externalPackages: [...externalPackages].sort(compareAscii),
    unresolved: [...unresolved].sort(compareAscii),
  };
}

function tryResolvePythonPath(
  baseDir: string,
  dottedModule: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const segments = dottedModule.split('.').filter(Boolean);
  if (segments.length === 0) return null;
  const rel = segments.join('/');
  const prefix = baseDir === '.' || baseDir === '' ? '' : `${baseDir}/`;

  const directFile = normalizePosixPath(`${prefix}${rel}.py`);
  if (fileSet.has(directFile)) return directFile;

  const initFile = normalizePosixPath(`${prefix}${rel}/__init__.py`);
  if (fileSet.has(initFile)) return initFile;

  return null;
}

function resolvePythonSpecifier(
  fromFile: string,
  moduleSpec: string,
  fileSet: ReadonlySet<string>,
): { resolvedFile: string | null; isLocalAttempt: boolean; externalPackage: string | null } {
  const leadingDotsMatch = /^(\.+)(.*)$/.exec(moduleSpec);
  if (leadingDotsMatch) {
    const dots = leadingDotsMatch[1]?.length ?? 1;
    const remainder = leadingDotsMatch[2] ?? '';
    let baseDir = path.posix.dirname(fromFile);
    for (let i = 1; i < dots; i++) {
      baseDir = path.posix.dirname(baseDir);
    }

    if (!remainder) {
      const pkgInit = normalizePosixPath(
        baseDir === '.' ? '__init__.py' : `${baseDir}/__init__.py`,
      );
      return {
        resolvedFile: fileSet.has(pkgInit) ? pkgInit : null,
        isLocalAttempt: true,
        externalPackage: null,
      };
    }

    const resolved = tryResolvePythonPath(baseDir, remainder, fileSet);
    return {
      resolvedFile: resolved,
      isLocalAttempt: true,
      externalPackage: null,
    };
  }

  const direct = tryResolvePythonPath('.', moduleSpec, fileSet);
  if (direct) return { resolvedFile: direct, isLocalAttempt: true, externalPackage: null };

  const underSrc = tryResolvePythonPath('src', moduleSpec, fileSet);
  if (underSrc) return { resolvedFile: underSrc, isLocalAttempt: true, externalPackage: null };

  const segments = moduleSpec.split('.').filter(Boolean);
  if (segments.length > 1) {
    const parentSpec = segments.slice(0, -1).join('.');
    const parentResolved =
      tryResolvePythonPath('.', parentSpec, fileSet) ??
      tryResolvePythonPath('src', parentSpec, fileSet);
    if (parentResolved) {
      return { resolvedFile: parentResolved, isLocalAttempt: true, externalPackage: null };
    }
  }

  const rootPkg = segments[0] ?? moduleSpec;
  if (PYTHON_STDLIB.has(rootPkg)) {
    return { resolvedFile: null, isLocalAttempt: false, externalPackage: null };
  }

  return {
    resolvedFile: null,
    isLocalAttempt: false,
    externalPackage: rootPkg || null,
  };
}

function extractPythonImports(
  fromFile: string,
  content: string,
  fileSet: ReadonlySet<string>,
): { imports: RawImportEdge[]; externalPackages: string[]; unresolved: string[] } {
  const stripped = stripPythonComments(content);
  const edgeMap = new Map<string, RawImportEdge>();
  const externalPackages = new Set<string>();
  const unresolved = new Set<string>();

  const recordEdge = (specifier: string): void => {
    const { resolvedFile, isLocalAttempt, externalPackage } = resolvePythonSpecifier(
      fromFile,
      specifier,
      fileSet,
    );
    if (externalPackage) externalPackages.add(externalPackage);
    if (isLocalAttempt && resolvedFile === null) {
      unresolved.add(`${fromFile}:${specifier}`);
    }
    const key = `${specifier}\0import\0${resolvedFile ?? ''}`;
    edgeMap.set(key, {
      fromFile,
      specifier,
      resolvedFile,
      kind: 'import',
    });
  };

  // Join explicit line continuations and parenthesized `from ... import (...)` blocks.
  const logicalSource = stripped
    .replace(/\\\r?\n/g, ' ')
    .replace(/\(\s*([\s\S]*?)\s*\)/g, (full, inner: string) =>
      inner.includes('\n') ? ` ${inner.replace(/\r?\n/g, ' ')} ` : full,
    );

  const fromImportRe = /^[ \t]*from[ \t]+(\.+[\w.]*|[\w.]+)[ \t]+import[ \t]+([^\r\n]+)/gm;
  for (const m of logicalSource.matchAll(fromImportRe)) {
    const mod = (m[1] ?? '').trim();
    const importedNames = (m[2] ?? '').trim();
    if (!mod) continue;

    // For `from . import foo, bar` or `from pkg import submod`, check submodule files first.
    if (/^\.+$/.test(mod)) {
      for (const part of importedNames.split(',')) {
        const cleanName = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (cleanName && cleanName !== '*') {
          recordEdge(`${mod}${cleanName}`);
        }
      }
      continue;
    }

    let resolvedSubmodule = false;
    let hasNonSubmodule = false;
    for (const part of importedNames.split(',')) {
      const cleanName = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (!cleanName || cleanName === '*') {
        hasNonSubmodule = true;
        continue;
      }
      const candidateSpec = `${mod}.${cleanName}`;
      const attempt = resolvePythonSpecifier(fromFile, candidateSpec, fileSet);
      if (attempt.resolvedFile) {
        resolvedSubmodule = true;
        const key = `${candidateSpec}\0import\0${attempt.resolvedFile}`;
        edgeMap.set(key, {
          fromFile,
          specifier: candidateSpec,
          resolvedFile: attempt.resolvedFile,
          kind: 'import',
        });
      } else {
        hasNonSubmodule = true;
      }
    }

    if (!resolvedSubmodule || hasNonSubmodule) {
      recordEdge(mod);
    }
  }

  const importStmtRe = /^[ \t]*import[ \t]+([^\r\n]+)/gm;
  for (const m of logicalSource.matchAll(importStmtRe)) {
    const list = m[1] ?? '';
    for (const part of list.split(',')) {
      const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (mod) recordEdge(mod);
    }
  }

  return {
    imports: [...edgeMap.values()],
    externalPackages: [...externalPackages].sort(compareAscii),
    unresolved: [...unresolved].sort(compareAscii),
  };
}

/** Extracts static, dynamic, and type-only import relationships across TS/JS and Python files. */
export async function scanImports(options: ImportScanOptions): Promise<ImportScanResult> {
  const allNormalized = options.files.map(normalizePosixPath).sort(compareAscii);
  const fileSet = new Set(allNormalized);
  const candidates = allNormalized.filter((file) => {
    const ext = path.posix.extname(file).toLowerCase();
    return JS_TS_EXTS.has(ext) || ext === '.py';
  });

  const tsConfig = await loadTsConfigPaths(options.rootDir);
  const fileContents = await mapBounded(candidates, 24, async (file) => ({
    file,
    content: await readTextFileSafe(options.rootDir, file),
  }));

  const files: FileImportInfo[] = [];
  const unresolvedSet = new Set<string>();

  for (const { file, content } of fileContents) {
    if (content === null) continue;
    const ext = path.posix.extname(file).toLowerCase();
    const extracted =
      ext === '.py'
        ? extractPythonImports(file, content, fileSet)
        : extractJsImports(file, content, fileSet, tsConfig);

    for (const u of extracted.unresolved) {
      unresolvedSet.add(u);
    }

    const sortedImports = [...extracted.imports].sort((a, b) => {
      const specCmp = compareAscii(a.specifier, b.specifier);
      if (specCmp !== 0) return specCmp;
      const kindCmp = compareAscii(a.kind, b.kind);
      return kindCmp !== 0 ? kindCmp : compareAscii(a.resolvedFile ?? '', b.resolvedFile ?? '');
    });

    files.push({
      file,
      imports: sortedImports,
      externalPackages: extracted.externalPackages,
    });
  }

  files.sort((a, b) => compareAscii(a.file, b.file));

  return {
    files,
    unresolvedSpecifiers: [...unresolvedSet].sort(compareAscii),
  };
}

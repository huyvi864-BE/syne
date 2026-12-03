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
  type ScanFileCache,
} from './files.js';
import {
  loadTsConfig,
  loadTsConfigForDir,
  resolveTsJsSpecifier,
  type ResolvedTsConfig,
} from './tsconfig.js';
import {
  discoverWorkspaces,
  findWorkspaceForFile,
  type WorkspaceMap,
} from './workspace.js';

export interface RawImportEdge {
  /** Source file path (POSIX relative to rootDir). */
  fromFile: string;
  /** Raw module specifier as written in source code. */
  specifier: string;
  /** Resolved target file path (POSIX relative to rootDir), or null if external/unresolved. */
  resolvedFile: string | null;
  kind: EdgeKind;
  /** 1-based source line number where this import appears (in-memory diagnostic only). */
  line?: number;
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
  /** Optional pre-discovered monorepo workspace map. */
  workspaceMap?: WorkspaceMap;
  /** Optional shared per-scan file cache. */
  cache?: ScanFileCache;
}

export interface ImportScanResult {
  files: FileImportInfo[];
  unresolvedSpecifiers: string[];
}

export interface ImportScanner {
  scan(options: ImportScanOptions): Promise<ImportScanResult>;
}

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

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

const IMPORT_CLAUSE_PATTERN =
  '(?:[A-Za-z_$][\\w$]*(?:\\s*,\\s*(?:\\*\\s+as\\s+[A-Za-z_$][\\w$]*|\\{[^}]*\\}))?|\\*\\s+as\\s+[A-Za-z_$][\\w$]*|\\{[^}]*\\})';

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const val = lineStarts[mid] ?? 0;
    if (val <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(1, high + 1);
}

function isInlineTypeOnlyClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return false;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return false;
  const parts = inner
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => /^type\s+[A-Za-z_$]/.test(part));
}

function extractJsImports(
  fromFile: string,
  content: string,
  fileSet: ReadonlySet<string>,
  tsConfig: ResolvedTsConfig,
  workspaceMap?: WorkspaceMap,
  strippedOverride?: string,
): { imports: RawImportEdge[]; externalPackages: string[]; unresolved: string[] } {
  const stripped = strippedOverride ?? stripJsComments(content);
  const lineStarts = buildLineStarts(stripped);
  const edgeMap = new Map<string, RawImportEdge>();
  const externalPackages = new Set<string>();
  const unresolved = new Set<string>();

  const addSpec = (specifier: string, kind: EdgeKind, offset?: number): void => {
    const cleanSpec = specifier.trim();
    if (!cleanSpec) return;
    const { resolvedFile, isLocalAttempt, externalPackage } = resolveTsJsSpecifier(
      fromFile,
      cleanSpec,
      fileSet,
      tsConfig,
      workspaceMap,
    );
    if (externalPackage) externalPackages.add(externalPackage);
    if (isLocalAttempt && resolvedFile === null) {
      unresolved.add(`${fromFile}:${cleanSpec}`);
    }
    const line = offset !== undefined ? offsetToLine(lineStarts, offset) : undefined;
    const key = `${cleanSpec}\0${kind}\0${resolvedFile ?? ''}`;
    const existing = edgeMap.get(key);
    if (existing) {
      if (line !== undefined && (existing.line === undefined || line < existing.line)) {
        existing.line = line;
      }
      return;
    }
    edgeMap.set(key, {
      fromFile,
      specifier: cleanSpec,
      resolvedFile,
      kind,
      ...(line !== undefined ? { line } : {}),
    });
  };

  const importTypeRe = new RegExp(
    `\\bimport\\s+type\\s+${IMPORT_CLAUSE_PATTERN}\\s*from\\s*(['"])([^'"\\r\\n]+)\\1`,
    'g',
  );
  for (const m of stripped.matchAll(importTypeRe)) {
    if (m[2]) addSpec(m[2], 'type', m.index);
  }

  const exportTypeRe =
    /\bexport\s+type\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s*from\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(exportTypeRe)) {
    if (m[2]) addSpec(m[2], 'type', m.index);
  }

  const importFromRe = new RegExp(
    `\\bimport\\s+(?!type\\b)(${IMPORT_CLAUSE_PATTERN})\\s*from\\s*(['"])([^'"\\r\\n]+)\\2`,
    'g',
  );
  for (const m of stripped.matchAll(importFromRe)) {
    const clause = m[1] ?? '';
    const spec = m[3];
    if (spec) {
      addSpec(spec, isInlineTypeOnlyClause(clause) ? 'type' : 'import', m.index);
    }
  }

  const sideEffectImportRe = /(?:^|[;\n])\s*import\s*(['"])([^'"\r\n]+)\1/g;
  for (const m of stripped.matchAll(sideEffectImportRe)) {
    if (m[2]) addSpec(m[2], 'import', m.index);
  }

  const exportFromRe =
    /\bexport\s+(?!type\b)(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s*from\s*(['"])([^'"\r\n]+)\2/g;
  for (const m of stripped.matchAll(exportFromRe)) {
    const clause = m[1] ?? '';
    const spec = m[3];
    if (spec) {
      addSpec(spec, isInlineTypeOnlyClause(clause) ? 'type' : 'import', m.index);
    }
  }

  const requireRe = /\brequire\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
  for (const m of stripped.matchAll(requireRe)) {
    if (m[2]) addSpec(m[2], 'import', m.index);
  }

  const dynamicImportRe = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
  for (const m of stripped.matchAll(dynamicImportRe)) {
    if (m[2]) addSpec(m[2], 'dynamic', m.index);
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
  strippedOverride?: string,
): { imports: RawImportEdge[]; externalPackages: string[]; unresolved: string[] } {
  const stripped = strippedOverride ?? stripPythonComments(content);
  const edgeMap = new Map<string, RawImportEdge>();
  const externalPackages = new Set<string>();
  const unresolved = new Set<string>();

  // Preserve line counts across multiline parenthesized `from ... import (...)` blocks.
  const logicalSource = stripped
    .replace(/\\\r?\n/g, ' ')
    .replace(/\(\s*([\s\S]*?)\s*\)/g, (full, inner: string) => {
      if (!inner.includes('\n')) return full;
      const newlineCount = inner.split('\n').length - 1;
      return ` ${inner.replace(/\r?\n/g, ' ')} ${'\n'.repeat(newlineCount)}`;
    });
  const lineStarts = buildLineStarts(logicalSource);

  const upsertPyEdge = (
    specifier: string,
    resolvedFile: string | null,
    offset?: number,
  ): void => {
    const line = offset !== undefined ? offsetToLine(lineStarts, offset) : undefined;
    const key = `${specifier}\0import\0${resolvedFile ?? ''}`;
    const existing = edgeMap.get(key);
    if (existing) {
      if (line !== undefined && (existing.line === undefined || line < existing.line)) {
        existing.line = line;
      }
      return;
    }
    edgeMap.set(key, {
      fromFile,
      specifier,
      resolvedFile,
      kind: 'import',
      ...(line !== undefined ? { line } : {}),
    });
  };

  const recordEdge = (specifier: string, offset?: number): void => {
    const { resolvedFile, isLocalAttempt, externalPackage } = resolvePythonSpecifier(
      fromFile,
      specifier,
      fileSet,
    );
    if (externalPackage) externalPackages.add(externalPackage);
    if (isLocalAttempt && resolvedFile === null) {
      unresolved.add(`${fromFile}:${specifier}`);
    }
    upsertPyEdge(specifier, resolvedFile, offset);
  };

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
          recordEdge(`${mod}${cleanName}`, m.index);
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
        upsertPyEdge(candidateSpec, attempt.resolvedFile, m.index);
      } else {
        hasNonSubmodule = true;
      }
    }

    if (!resolvedSubmodule || hasNonSubmodule) {
      recordEdge(mod, m.index);
    }
  }

  const importStmtRe = /^[ \t]*import[ \t]+([^\r\n]+)/gm;
  for (const m of logicalSource.matchAll(importStmtRe)) {
    const list = m[1] ?? '';
    for (const part of list.split(',')) {
      const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (mod) recordEdge(mod, m.index);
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

  const workspaceMap = options.workspaceMap ?? (await discoverWorkspaces(options.rootDir));
  const rootTsConfig = await loadTsConfig(options.rootDir);
  const tsConfigByWorkspace = new Map<string, ResolvedTsConfig>();
  if (workspaceMap.isMonorepo) {
    const loadedConfigs = await mapBounded(workspaceMap.workspaces, 16, async (ws) => ({
      path: ws.path,
      config: await loadTsConfigForDir(options.rootDir, ws.path),
    }));
    for (const item of loadedConfigs) {
      tsConfigByWorkspace.set(item.path, item.config);
    }
  }

  const fileContents = await mapBounded(candidates, 24, async (file) => {
    const ext = path.posix.extname(file).toLowerCase();
    if (options.cache) {
      const stripped =
        ext === '.py'
          ? await options.cache.readPyStripped(file)
          : await options.cache.readJsStripped(file);
      return { file, content: stripped, isStripped: true };
    }
    return {
      file,
      content: await readTextFileSafe(options.rootDir, file),
      isStripped: false,
    };
  });

  const files: FileImportInfo[] = [];
  const unresolvedSet = new Set<string>();

  for (const { file, content, isStripped } of fileContents) {
    if (content === null) continue;
    const ext = path.posix.extname(file).toLowerCase();
    const ws = workspaceMap.isMonorepo ? findWorkspaceForFile(file, workspaceMap) : null;
    const tsConfig = ws ? (tsConfigByWorkspace.get(ws.path) ?? rootTsConfig) : rootTsConfig;
    const extracted =
      ext === '.py'
        ? extractPythonImports(file, content, fileSet, isStripped ? content : undefined)
        : extractJsImports(file, content, fileSet, tsConfig, workspaceMap, isStripped ? content : undefined);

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

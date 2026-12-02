import path from 'node:path';
import { compareAscii, normalizePosixPath } from '../schema/snapshot.js';
import { readTextFileSafe } from './files.js';
import { resolveWorkspaceSpecifier, type WorkspaceMap } from './workspace.js';

export interface TsPathMapping {
  pattern: string;
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  targets: string[];
  configDir: string;
}

export interface ResolvedTsConfig {
  configPath: string | null;
  baseUrl?: string;
  paths: TsPathMapping[];
  fallbackBaseUrls?: string[];
  declaredPackages?: string[];
}

export interface JsResolveResult {
  resolvedFile: string | null;
  isLocalAttempt: boolean;
  externalPackage: string | null;
}

interface RawPathEntry {
  targets: string[];
  configDir: string;
}

interface MergedRawConfig {
  baseUrl?: string;
  paths: Record<string, RawPathEntry>;
}

const JS_RESOLUTION_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'] as const;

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

const MAX_EXTENDS_DEPTH = 8;

function consumeJsonString(source: string, startIndex: number, out: string[]): number {
  const len = source.length;
  out.push(source[startIndex] ?? '"');
  let i = startIndex + 1;

  while (i < len) {
    const ch = source[i] ?? '';
    out.push(ch);
    if (ch === '\\' && i + 1 < len) {
      out.push(source[i + 1] ?? '');
      i += 2;
      continue;
    }
    i++;
    if (ch === '"') break;
  }

  return i;
}

/** Strips JSONC line/block comments and trailing commas without corrupting string literals. */
export function stripJsonc(input: string): string {
  const source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  // Pass 1: Remove // and /* */ comments outside double-quoted JSON strings.
  const withoutComments: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';

    if (ch === '"') {
      i = consumeJsonString(source, i, withoutComments);
      continue;
    }

    if (ch === '/' && next === '/') {
      withoutComments.push(' ', ' ');
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        withoutComments.push(source[i] === '\r' ? '\r' : ' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      withoutComments.push(' ', ' ');
      i += 2;
      while (i < source.length) {
        const cur = source[i] ?? '';
        if (cur === '*' && source[i + 1] === '/') {
          withoutComments.push(' ', ' ');
          i += 2;
          break;
        }
        withoutComments.push(cur === '\n' || cur === '\r' ? cur : ' ');
        i++;
      }
      continue;
    }

    withoutComments.push(ch);
    i++;
  }

  // Pass 2: Remove trailing commas before } or ] outside double-quoted JSON strings.
  const cleanText = withoutComments.join('');
  const out: string[] = [];
  i = 0;
  while (i < cleanText.length) {
    const ch = cleanText[i] ?? '';
    if (ch === '"') {
      i = consumeJsonString(cleanText, i, out);
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < cleanText.length && /\s/.test(cleanText[j] ?? '')) {
        j++;
      }
      const nextToken = cleanText[j];
      if (nextToken === '}' || nextToken === ']') {
        i++;
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/** Parses JSONC (comments and trailing commas allowed) safely. */
export function parseJsonc<T = unknown>(input: string): T {
  return JSON.parse(stripJsonc(input)) as T;
}

function isLocalExtendsSpecifier(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith('@') || trimmed.startsWith('node_modules/')) {
    return false;
  }
  return (
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('.json')
  );
}

async function resolveLocalExtendsFile(
  rootDir: string,
  fromConfigDir: string,
  spec: string,
): Promise<{ relPath: string; content: string } | null> {
  if (!isLocalExtendsSpecifier(spec)) return null;
  const normalizedSpec = spec.trim().replace(/\\/g, '/');
  const joined =
    fromConfigDir === '.'
      ? path.posix.normalize(normalizedSpec)
      : path.posix.join(fromConfigDir, normalizedSpec);

  if (joined.startsWith('..') || joined.includes('/node_modules/')) {
    return null;
  }

  const candidates = [joined];
  if (!joined.endsWith('.json')) {
    candidates.push(`${joined}.json`, path.posix.join(joined, 'tsconfig.json'));
  }

  for (const candidate of candidates) {
    const relPath = normalizePosixPath(path.posix.normalize(candidate));
    if (relPath.startsWith('..')) continue;
    const content = await readTextFileSafe(rootDir, relPath);
    if (content !== null) {
      return { relPath, content };
    }
  }

  return null;
}

async function loadAndMergeConfig(
  rootDir: string,
  relPath: string,
  rawContent: string,
  visited: Set<string>,
  depth: number,
): Promise<MergedRawConfig> {
  const normPath = normalizePosixPath(relPath);
  if (depth > MAX_EXTENDS_DEPTH || visited.has(normPath)) {
    return { paths: {} };
  }
  visited.add(normPath);

  let parsed: unknown;
  try {
    parsed = parseJsonc(rawContent);
  } catch {
    visited.delete(normPath);
    return { paths: {} };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    visited.delete(normPath);
    return { paths: {} };
  }

  const record = parsed as Record<string, unknown>;
  const configDir = normalizePosixPath(path.posix.dirname(normPath));
  const merged: MergedRawConfig = { paths: {} };

  const extendsSpecs: string[] = [];
  if (typeof record.extends === 'string') {
    extendsSpecs.push(record.extends);
  } else if (Array.isArray(record.extends)) {
    for (const item of record.extends) {
      if (typeof item === 'string') extendsSpecs.push(item);
    }
  }

  for (const spec of extendsSpecs) {
    const parentFile = await resolveLocalExtendsFile(rootDir, configDir, spec);
    if (!parentFile) continue;
    const parentConfig = await loadAndMergeConfig(
      rootDir,
      parentFile.relPath,
      parentFile.content,
      visited,
      depth + 1,
    );
    if (parentConfig.baseUrl !== undefined) {
      merged.baseUrl = parentConfig.baseUrl;
    }
    for (const [pattern, entry] of Object.entries(parentConfig.paths)) {
      merged.paths[pattern] = entry;
    }
  }

  const compilerOptions = record.compilerOptions;
  if (typeof compilerOptions === 'object' && compilerOptions !== null && !Array.isArray(compilerOptions)) {
    const co = compilerOptions as Record<string, unknown>;
    if (typeof co.baseUrl === 'string' && co.baseUrl.trim().length > 0) {
      const rawBase = co.baseUrl.trim().replace(/\\/g, '/');
      const joinedBase =
        configDir === '.'
          ? path.posix.normalize(rawBase)
          : path.posix.join(configDir, rawBase);
      if (!joinedBase.startsWith('..')) {
        merged.baseUrl = normalizePosixPath(joinedBase);
      }
    }

    if (typeof co.paths === 'object' && co.paths !== null && !Array.isArray(co.paths)) {
      for (const [pattern, rawTargets] of Object.entries(co.paths)) {
        if (!Array.isArray(rawTargets)) continue;
        const targets = rawTargets.filter(
          (t): t is string => typeof t === 'string' && t.trim().length > 0,
        );
        if (targets.length === 0) continue;
        merged.paths[pattern] = {
          targets: targets.map((t) => t.trim().replace(/\\/g, '/')),
          configDir,
        };
      }
    }
  }

  visited.delete(normPath);
  return merged;
}

interface PackageFallbackInfo {
  fallbackBaseUrls: string[];
  declaredPackages: string[];
}

const NODE_PATH_ASSIGN_RE =
  /(?:^|[\s;&|])NODE_PATH=(?:"([^"]+)"|'([^']+)'|([^\s"'&|;]+))/g;

function normalizeNodePathSegment(rawSegment: string): string | null {
  const trimmed = rawSegment.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.startsWith('/') || /^[A-Za-z]:\//.test(trimmed)) {
    return null;
  }
  const normalizedPosix = path.posix.normalize(trimmed);
  if (
    normalizedPosix.startsWith('..') ||
    normalizedPosix === 'node_modules' ||
    normalizedPosix.startsWith('node_modules/') ||
    normalizedPosix.includes('/node_modules/')
  ) {
    return null;
  }
  return normalizePosixPath(normalizedPosix);
}

function splitNodePathValue(rawValue: string): string[] {
  const out: string[] = [];
  for (const semiPiece of rawValue.split(';')) {
    const trimmed = semiPiece.trim();
    if (!trimmed) continue;
    if (/^[A-Za-z]:[/\\]/.test(trimmed)) {
      out.push(trimmed);
    } else {
      out.push(...trimmed.split(':'));
    }
  }
  return out;
}

async function loadPackageFallbackInfo(
  rootDir: string,
  packageRelPath = 'package.json',
): Promise<PackageFallbackInfo> {
  const raw = await readTextFileSafe(rootDir, packageRelPath);
  if (raw === null) {
    return { fallbackBaseUrls: [], declaredPackages: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { fallbackBaseUrls: [], declaredPackages: [] };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { fallbackBaseUrls: [], declaredPackages: [] };
  }

  const pkg = parsed as Record<string, unknown>;
  const declaredSet = new Set<string>();
  for (const section of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const) {
    const deps = pkg[section];
    if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) continue;
    for (const depName of Object.keys(deps)) {
      const clean = depName.trim();
      if (clean) declaredSet.add(clean);
    }
  }

  const fallbackSet = new Set<string>();
  if (typeof pkg.scripts === 'object' && pkg.scripts !== null && !Array.isArray(pkg.scripts)) {
    for (const scriptVal of Object.values(pkg.scripts)) {
      if (typeof scriptVal !== 'string') continue;
      NODE_PATH_ASSIGN_RE.lastIndex = 0;
      for (const match of scriptVal.matchAll(NODE_PATH_ASSIGN_RE)) {
        const captured = match[1] ?? match[2] ?? match[3] ?? '';
        for (const segment of splitNodePathValue(captured)) {
          const normalized = normalizeNodePathSegment(segment);
          if (normalized) fallbackSet.add(normalized);
        }
      }
    }
  }

  return {
    fallbackBaseUrls: [...fallbackSet].sort(compareAscii),
    declaredPackages: [...declaredSet].sort(compareAscii),
  };
}

function mergePackageFallbackInfos(
  ...infos: readonly PackageFallbackInfo[]
): PackageFallbackInfo {
  const baseUrls = new Set<string>();
  const packages = new Set<string>();
  for (const info of infos) {
    for (const b of info.fallbackBaseUrls) baseUrls.add(b);
    for (const p of info.declaredPackages) packages.add(p);
  }
  return {
    fallbackBaseUrls: [...baseUrls].sort(compareAscii),
    declaredPackages: [...packages].sort(compareAscii),
  };
}

async function buildResolvedTsConfig(
  rootDir: string,
  configPath: string,
  raw: string,
  pkgInfo: PackageFallbackInfo,
): Promise<ResolvedTsConfig> {
  const pkgExtras: Pick<ResolvedTsConfig, 'fallbackBaseUrls' | 'declaredPackages'> = {
    ...(pkgInfo.fallbackBaseUrls.length > 0
      ? { fallbackBaseUrls: pkgInfo.fallbackBaseUrls }
      : {}),
    ...(pkgInfo.declaredPackages.length > 0
      ? { declaredPackages: pkgInfo.declaredPackages }
      : {}),
  };

  const merged = await loadAndMergeConfig(rootDir, configPath, raw, new Set(), 0);
  const paths: TsPathMapping[] = Object.entries(merged.paths).map(([pattern, entry]) => {
    const starIdx = pattern.indexOf('*');
    const hasWildcard = starIdx >= 0;
    return {
      pattern,
      prefix: hasWildcard ? pattern.slice(0, starIdx) : pattern,
      suffix: hasWildcard ? pattern.slice(starIdx + 1) : '',
      hasWildcard,
      targets: entry.targets,
      configDir: entry.configDir,
    };
  });

  paths.sort((a, b) => {
    if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
    if (b.prefix.length !== a.prefix.length) return b.prefix.length - a.prefix.length;
    if (b.suffix.length !== a.suffix.length) return b.suffix.length - a.suffix.length;
    return compareAscii(a.pattern, b.pattern);
  });

  return {
    configPath,
    ...(merged.baseUrl !== undefined ? { baseUrl: merged.baseUrl } : {}),
    paths,
    ...pkgExtras,
  };
}

/** Loads tsconfig.json (falling back to jsconfig.json), resolving local extends, baseUrl, and paths. */
export async function loadTsConfig(rootDir: string): Promise<ResolvedTsConfig> {
  const pkgInfo = await loadPackageFallbackInfo(rootDir);
  let configPath: string | null = 'tsconfig.json';
  let raw = await readTextFileSafe(rootDir, configPath);

  if (raw === null) {
    configPath = 'jsconfig.json';
    raw = await readTextFileSafe(rootDir, configPath);
  }

  if (raw === null) {
    return {
      configPath: null,
      paths: [],
      ...(pkgInfo.fallbackBaseUrls.length > 0
        ? { fallbackBaseUrls: pkgInfo.fallbackBaseUrls }
        : {}),
      ...(pkgInfo.declaredPackages.length > 0
        ? { declaredPackages: pkgInfo.declaredPackages }
        : {}),
    };
  }

  return buildResolvedTsConfig(rootDir, configPath, raw, pkgInfo);
}

/** Loads tsconfig/jsconfig for a workspace directory, falling back to root tsconfig when absent. */
export async function loadTsConfigForDir(
  rootDir: string,
  workspaceDir?: string,
): Promise<ResolvedTsConfig> {
  const normDir = workspaceDir ? normalizePosixPath(workspaceDir) : '.';
  if (!normDir || normDir === '.') {
    return loadTsConfig(rootDir);
  }

  let configPath = path.posix.join(normDir, 'tsconfig.json');
  let raw = await readTextFileSafe(rootDir, configPath);
  if (raw === null) {
    configPath = path.posix.join(normDir, 'jsconfig.json');
    raw = await readTextFileSafe(rootDir, configPath);
  }

  if (raw === null) {
    return loadTsConfig(rootDir);
  }

  const [rootPkgInfo, wsPkgInfo] = await Promise.all([
    loadPackageFallbackInfo(rootDir, 'package.json'),
    loadPackageFallbackInfo(rootDir, path.posix.join(normDir, 'package.json')),
  ]);

  return buildResolvedTsConfig(
    rootDir,
    configPath,
    raw,
    mergePackageFallbackInfos(rootPkgInfo, wsPkgInfo),
  );
}

/** Resolves a normalized candidate path against known repository files, probing extensions and barrels. */
export function tryResolveJsCandidate(
  candidate: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const posixNormalized = path.posix.normalize(candidate.replace(/\\/g, '/'));
  if (posixNormalized.startsWith('..')) {
    return null;
  }

  const norm = normalizePosixPath(posixNormalized);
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

  const barrelPrefix = norm === '.' ? '' : `${norm}/`;
  for (const tryExt of JS_RESOLUTION_EXTS) {
    const attempt = `${barrelPrefix}index${tryExt}`;
    if (fileSet.has(attempt)) return attempt;
  }

  return null;
}

/** Resolves TS/JS import specifiers: relative -> paths -> workspace -> baseUrl -> external. */
export function resolveTsJsSpecifier(
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  tsConfig: ResolvedTsConfig,
  workspaceMap?: WorkspaceMap,
): JsResolveResult {
  if (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  ) {
    const fromDir = path.posix.dirname(fromFile);
    const joined = fromDir === '.' ? specifier : path.posix.join(fromDir, specifier);
    return {
      resolvedFile: tryResolveJsCandidate(joined, fileSet),
      isLocalAttempt: true,
      externalPackage: null,
    };
  }

  let matchedAlias = false;
  for (const rule of tsConfig.paths) {
    const matches = rule.hasWildcard
      ? specifier.length >= rule.prefix.length + rule.suffix.length &&
        specifier.startsWith(rule.prefix) &&
        specifier.endsWith(rule.suffix)
      : specifier === rule.prefix;

    if (!matches) continue;
    if (rule.prefix.length > 0 || rule.suffix.length > 0) {
      matchedAlias = true;
    }

    const wildcardValue = rule.hasWildcard
      ? specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length)
      : '';

    const primaryBaseDir = tsConfig.baseUrl ?? rule.configDir;
    const baseDirs =
      rule.configDir !== primaryBaseDir ? [primaryBaseDir, rule.configDir] : [primaryBaseDir];

    for (const targetBaseDir of baseDirs) {
      for (const targetPattern of rule.targets) {
        const substituted = rule.hasWildcard
          ? targetPattern.replaceAll('*', wildcardValue)
          : targetPattern;
        const candidate =
          targetBaseDir === '.'
            ? path.posix.normalize(substituted)
            : path.posix.join(targetBaseDir, substituted);
        const resolved = tryResolveJsCandidate(candidate, fileSet);
        if (resolved) {
          return { resolvedFile: resolved, isLocalAttempt: true, externalPackage: null };
        }
      }
    }
  }

  if (workspaceMap?.isMonorepo) {
    const resolvedWs = resolveWorkspaceSpecifier(
      specifier,
      fileSet,
      workspaceMap,
      tryResolveJsCandidate,
    );
    if (resolvedWs) {
      return { resolvedFile: resolvedWs, isLocalAttempt: true, externalPackage: null };
    }
  }

  if (tsConfig.baseUrl !== undefined && !specifier.startsWith('node:')) {
    const candidate =
      tsConfig.baseUrl === '.'
        ? path.posix.normalize(specifier)
        : path.posix.join(tsConfig.baseUrl, specifier);
    const resolved = tryResolveJsCandidate(candidate, fileSet);
    if (resolved) {
      return { resolvedFile: resolved, isLocalAttempt: true, externalPackage: null };
    }
  }

  if (matchedAlias) {
    return { resolvedFile: null, isLocalAttempt: true, externalPackage: null };
  }

  if (specifier.startsWith('node:') || NODE_BUILTINS.has(specifier.split('/')[0] ?? '')) {
    return { resolvedFile: null, isLocalAttempt: false, externalPackage: null };
  }

  const pkgName = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : (specifier.split('/')[0] ?? specifier);

  const isDeclaredExternal = Boolean(tsConfig.declaredPackages?.includes(pkgName));
  if (!isDeclaredExternal) {
    for (const baseUrl of tsConfig.fallbackBaseUrls ?? []) {
      const candidate =
        baseUrl === '.'
          ? path.posix.normalize(specifier)
          : path.posix.join(baseUrl, specifier);
      const resolved = tryResolveJsCandidate(candidate, fileSet);
      if (resolved) {
        return { resolvedFile: resolved, isLocalAttempt: true, externalPackage: null };
      }
    }

    if (tsConfig.baseUrl === undefined && specifier.startsWith('src/')) {
      const resolved = tryResolveJsCandidate(path.posix.normalize(specifier), fileSet);
      if (resolved) {
        return { resolvedFile: resolved, isLocalAttempt: true, externalPackage: null };
      }
    }
  }

  return {
    resolvedFile: null,
    isLocalAttempt: false,
    externalPackage: pkgName || null,
  };
}

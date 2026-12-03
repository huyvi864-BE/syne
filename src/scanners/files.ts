import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import { compareAscii, normalizePosixPath } from '../schema/snapshot.js';

export const MAX_SCAN_FILE_BYTES = 512 * 1024;

export const DEFAULT_IGNORE_GLOBS: readonly string[] = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.svelte-kit/**',
  '**/.turbo/**',
  '**/.cache/**',
  '**/.syne/**',
  '**/.venv/**',
  '**/venv/**',
  '**/__pycache__/**',
  '**/*.min.js',
  '**/*.map',
  'tests/**',
  '__tests__/**',
  '**/*.test.{ts,tsx,js,jsx}',
  '**/*.spec.{ts,tsx,js,jsx}',
  '**/*.d.ts',
  '**/*.md',
  'LICENSE*',
];

/** Returns true only for safe env template files (never real .env secret files). */
export function isSafeEnvTemplate(filePath: string): boolean {
  const base = path.posix.basename(normalizePosixPath(filePath));
  return /^\.env\.(example|template|sample)$/i.test(base);
}

/** Returns true for any .env / .env.* file that could contain real secrets. */
export function isForbiddenSecretFile(filePath: string): boolean {
  const base = path.posix.basename(normalizePosixPath(filePath));
  return /^\.env($|\.)/i.test(base) && !isSafeEnvTemplate(filePath);
}

async function readSyneIgnore(rootDir: string): Promise<string[]> {
  try {
    const raw = await readFile(path.join(rootDir, '.syneignore'), 'utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
      .map((line) => line.replace(/^\/+/, ''));
  } catch {
    return [];
  }
}

function parseGitIgnoreLine(rawLine: string): string[] {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
    return [];
  }

  const normalized = trimmed.replace(/\\/g, '/');
  // Never let .gitignore suppress .env* discovery; isForbiddenSecretFile enforces secret safety
  // while keeping .env.example / .env.template / .env.sample visible for infra analysis.
  if (normalized.toLowerCase().includes('.env')) {
    return [];
  }

  const anchored = normalized.startsWith('/');
  const withoutLeading = normalized.replace(/^\/+/, '').replace(/^\.\//, '');
  const dirOnly = withoutLeading.endsWith('/');
  const clean = withoutLeading.replace(/\/+$/, '');
  if (!clean || clean === '.' || clean === '..' || clean === '*' || clean === '**') {
    return [];
  }

  if (anchored || clean.includes('/')) {
    return dirOnly ? [`${clean}/**`] : [clean, `${clean}/**`];
  }

  if (dirOnly) {
    return [`**/${clean}/**`];
  }

  if (/[*?[\]{}]/.test(clean)) {
    return [clean, `**/${clean}`];
  }

  return [clean, `**/${clean}`, `**/${clean}/**`];
}

async function readGitIgnore(rootDir: string): Promise<string[]> {
  try {
    const raw = await readFile(path.join(rootDir, '.gitignore'), 'utf8');
    const patterns = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      for (const pattern of parseGitIgnoreLine(line)) {
        patterns.add(pattern);
      }
    }
    return [...patterns];
  } catch {
    return [];
  }
}

/** Discovers repository files deterministically while strictly excluding secret .env files. */
export async function discoverRepoFiles(
  rootDir: string,
  extraIgnore: readonly string[] = [],
): Promise<string[]> {
  const [gitIgnore, syneIgnore] = await Promise.all([
    readGitIgnore(rootDir),
    readSyneIgnore(rootDir),
  ]);
  const ignorePatterns = [
    ...new Set([...DEFAULT_IGNORE_GLOBS, ...gitIgnore, ...syneIgnore, ...extraIgnore]),
  ];
  const entries = await fg(['**/*'], {
    cwd: rootDir,
    onlyFiles: true,
    dot: true,
    ignore: ignorePatterns,
  });

  return entries
    .map((entry) => normalizePosixPath(entry))
    .filter((entry) => !isForbiddenSecretFile(entry))
    .sort(compareAscii);
}

/** Safely reads a UTF-8 file under rootDir, refusing forbidden secret files and >512KB files. */
export async function readTextFileSafe(
  rootDir: string,
  relPath: string,
): Promise<string | null> {
  const normalized = normalizePosixPath(relPath);
  if (isForbiddenSecretFile(normalized)) {
    return null;
  }

  const resolvedRoot = path.resolve(rootDir);
  const absPath = path.resolve(resolvedRoot, normalized);
  const relativeCheck = path.relative(resolvedRoot, absPath);
  if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    return null;
  }

  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > MAX_SCAN_FILE_BYTES) {
      return null;
    }
    return await readFile(absPath, 'utf8');
  } catch {
    return null;
  }
}

/** Per-scan memoized file content & comment-stripped text cache to avoid duplicate disk I/O. */
export interface ScanFileCache {
  readonly rootDir: string;
  readonly diskReads: number;
  readText(relPath: string): Promise<string | null>;
  readJsStripped(relPath: string): Promise<string | null>;
  readPyStripped(relPath: string): Promise<string | null>;
}

/** Creates an isolated per-scan file cache that reads each file from disk at most once. */
export function createScanFileCache(rootDir: string): ScanFileCache {
  const resolvedRoot = path.resolve(rootDir);
  const textPromises = new Map<string, Promise<string | null>>();
  const jsStrippedPromises = new Map<string, Promise<string | null>>();
  const pyStrippedPromises = new Map<string, Promise<string | null>>();
  let diskReads = 0;

  const readText = (relPath: string): Promise<string | null> => {
    const normalized = normalizePosixPath(relPath);
    const existing = textPromises.get(normalized);
    if (existing) return existing;

    if (isForbiddenSecretFile(normalized)) {
      const blocked = Promise.resolve(null);
      textPromises.set(normalized, blocked);
      return blocked;
    }

    const absPath = path.resolve(resolvedRoot, normalized);
    const relativeCheck = path.relative(resolvedRoot, absPath);
    if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      const blocked = Promise.resolve(null);
      textPromises.set(normalized, blocked);
      return blocked;
    }

    diskReads++;
    const promise = readTextFileSafe(resolvedRoot, normalized);
    textPromises.set(normalized, promise);
    return promise;
  };

  const readJsStripped = (relPath: string): Promise<string | null> => {
    const normalized = normalizePosixPath(relPath);
    const existing = jsStrippedPromises.get(normalized);
    if (existing) return existing;

    const promise = readText(normalized).then((raw) =>
      raw === null ? null : stripJsComments(raw),
    );
    jsStrippedPromises.set(normalized, promise);
    return promise;
  };

  const readPyStripped = (relPath: string): Promise<string | null> => {
    const normalized = normalizePosixPath(relPath);
    const existing = pyStrippedPromises.get(normalized);
    if (existing) return existing;

    const promise = readText(normalized).then((raw) =>
      raw === null ? null : stripPythonComments(raw),
    );
    pyStrippedPromises.set(normalized, promise);
    return promise;
  };

  return {
    rootDir: resolvedRoot,
    get diskReads(): number {
      return diskReads;
    },
    readText,
    readJsStripped,
    readPyStripped,
  };
}

/** Runs async work across items with bounded concurrency while preserving input order. */
export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const workers = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await fn(item);
      }
    }
  });

  await Promise.all(workers);
  return results;
}

/** Derives a logical directory-level module ID and normalized path for a relative file path. */
export function deriveModuleInfo(
  relPath: string,
  maxDepth = 2,
): { id: string; path: string } {
  const normalized = normalizePosixPath(relPath);
  const dir = path.posix.dirname(normalized);
  if (dir === '.' || dir === '') {
    return { id: 'root', path: '.' };
  }

  const segments = dir.split('/').filter(Boolean);
  const boundedDepth = Math.max(1, maxDepth);
  const isTopSrc = segments[0] === 'src' && segments.length > 1;
  const isMonorepoSrc =
    boundedDepth >= 3 &&
    segments.length > 3 &&
    /^(?:apps|packages|services)$/.test(segments[0] ?? '') &&
    segments[2] === 'src';
  const effectiveDepth = isTopSrc || isMonorepoSrc ? boundedDepth + 1 : boundedDepth;
  const collapsed = segments.slice(0, effectiveDepth).join('/');
  return { id: collapsed, path: collapsed };
}

/** Convenience helper returning the collapsed module ID for a source file path. */
export function deriveModuleId(relPath: string, maxDepth = 2): string {
  return deriveModuleInfo(relPath, maxDepth).id;
}

/** Strips JS/TS line and block comments while preserving strings, templates, and regexes. */
export function stripJsComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let canStartRegex = true;

  while (i < len) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const inner = source[i] ?? '';
        out.push(inner);
        if (inner === '\\' && i + 1 < len) {
          out.push(source[i + 1] ?? '');
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      canStartRegex = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(source[i] === '\r' ? '\r' : ' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < len) {
        const cur = source[i] ?? '';
        if (cur === '*' && source[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(cur === '\n' || cur === '\r' ? cur : ' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && canStartRegex) {
      out.push(ch);
      i++;
      let inClass = false;
      while (i < len) {
        const inner = source[i] ?? '';
        out.push(inner);
        if (inner === '\\' && i + 1 < len) {
          out.push(source[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (inner === '[') inClass = true;
        else if (inner === ']') inClass = false;
        else if (inner === '/' && !inClass) {
          i++;
          break;
        } else if (inner === '\n') {
          i++;
          break;
        }
        i++;
      }
      canStartRegex = false;
      continue;
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      canStartRegex = /[=(:,;![?&|{}\n]/.test(ch);
    } else if (ch === '\n') {
      canStartRegex = true;
    }
    i++;
  }

  return out.join('');
}

/** Strips Python `#` comments and blanks out triple-quoted docstrings while preserving strings. */
export function stripPythonComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i] ?? '';
    const next3 = source.slice(i, i + 3);

    if (next3 === '"""' || next3 === "'''") {
      const delim = next3;
      out.push('   ');
      i += 3;
      while (i < len) {
        if (source.slice(i, i + 3) === delim) {
          out.push('   ');
          i += 3;
          break;
        }
        const inner = source[i] ?? '';
        if (inner === '\\' && i + 1 < len) {
          const esc = source[i + 1] ?? '';
          out.push(' ', esc === '\n' || esc === '\r' ? esc : ' ');
          i += 2;
          continue;
        }
        out.push(inner === '\n' || inner === '\r' ? inner : ' ');
        i++;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const inner = source[i] ?? '';
        out.push(inner);
        if (inner === '\\' && i + 1 < len) {
          out.push(source[i + 1] ?? '');
          i += 2;
          continue;
        }
        i++;
        if (inner === quote || inner === '\n') break;
      }
      continue;
    }

    if (ch === '#') {
      out.push(' ');
      i++;
      while (i < len && source[i] !== '\n') {
        out.push(source[i] === '\r' ? '\r' : ' ');
        i++;
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/** Strips SQL line and block comments while preserving quoted identifiers and string literals. */
export function stripSqlComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const inner = source[i] ?? '';
        out.push(inner);
        if (inner === quote && source[i + 1] === quote) {
          out.push(quote);
          i += 2;
          continue;
        }
        if (inner === '\\' && i + 1 < len) {
          out.push(source[i + 1] ?? '');
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(source[i] === '\r' ? '\r' : ' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < len) {
        const cur = source[i] ?? '';
        if (cur === '*' && source[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(cur === '\n' || cur === '\r' ? cur : ' ');
        i++;
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

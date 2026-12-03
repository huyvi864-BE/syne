import path from 'node:path';
import {
  compareAscii,
  normalizePosixPath,
  type HttpMethod,
  type RouteEntry,
} from '../schema/snapshot.js';
import {
  deriveModuleId,
  mapBounded,
  readTextFileSafe,
  stripJsComments,
  stripPythonComments,
  type ScanFileCache,
} from './files.js';
import { tryResolveJsCandidate } from './tsconfig.js';

export interface RouteScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate source file paths (POSIX relative to rootDir). */
  files: readonly string[];
  /** Optional shared per-scan file cache. */
  cache?: ScanFileCache;
}

export interface RouteScanResult {
  routes: RouteEntry[];
  detectedFrameworks: string[];
}

export interface RouteScanner {
  scan(options: RouteScanOptions): Promise<RouteScanResult>;
}

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const NEXT_ROUTE_FILE_RE = /(?:^|\/)app\/(.+\/)?route\.(?:[cm]?[jt]sx?)$/;
const HTTP_METHOD_SET = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'ALL',
  'WS',
]);

function toHttpMethod(raw: string): HttpMethod | null {
  const upper = raw.trim().toUpperCase();
  return HTTP_METHOD_SET.has(upper as HttpMethod) ? (upper as HttpMethod) : null;
}

function joinRoutePaths(prefix: string, subPath: string): string {
  const cleanPrefix = prefix.trim().replace(/\/+$/, '');
  const cleanSub = subPath.trim();
  if (!cleanPrefix || cleanPrefix === '/') {
    if (!cleanSub || cleanSub === '/') return '/';
    return cleanSub.startsWith('/') ? cleanSub : `/${cleanSub}`;
  }
  const normalizedPrefix = cleanPrefix.startsWith('/') ? cleanPrefix : `/${cleanPrefix}`;
  if (!cleanSub || cleanSub === '/') return normalizedPrefix;
  const normalizedSub = cleanSub.startsWith('/') ? cleanSub : `/${cleanSub}`;
  return `${normalizedPrefix}${normalizedSub}`.replace(/\/+/g, '/');
}

function extractHandlerName(argsSlice: string): string | undefined {
  const parts = argsSlice.split(',');
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = (parts[i] ?? '').trim();
    if (!candidate) continue;
    if (/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(candidate)) {
      if (candidate === 'async' || candidate === 'function') continue;
      return candidate;
    }
  }
  return undefined;
}

function extractNextAppRouterRoutes(
  file: string,
  content: string,
  strippedOverride?: string,
): RouteEntry[] {
  if (!NEXT_ROUTE_FILE_RE.test(file)) return [];
  const stripped = strippedOverride ?? stripJsComments(content);

  const markerIdx = file.startsWith('app/') ? 0 : file.indexOf('/app/') + 1;
  const afterApp = file.slice(markerIdx + 'app/'.length);
  const withoutRouteFile = afterApp.replace(/(?:^|\/)route\.[cm]?[jt]sx?$/, '');
  const segments = withoutRouteFile
    .split('/')
    .filter((seg) => seg.length > 0 && !(seg.startsWith('(') && seg.endsWith(')')));
  const routePath = segments.length === 0 ? '/' : `/${segments.join('/')}`;

  const methods = new Set<HttpMethod>();
  const fnRe =
    /\bexport\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
  const varRe =
    /\bexport\s+(?:const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
  const namedRe = /\bexport\s*\{([^}]+)\}/g;

  for (const m of stripped.matchAll(fnRe)) {
    const method = toHttpMethod(m[1] ?? '');
    if (method) methods.add(method);
  }
  for (const m of stripped.matchAll(varRe)) {
    const method = toHttpMethod(m[1] ?? '');
    if (method) methods.add(method);
  }
  for (const m of stripped.matchAll(namedRe)) {
    const body = m[1] ?? '';
    for (const part of body.split(',')) {
      const aliasMatch = /\b(?:as\s+)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*$/.exec(
        part.trim(),
      );
      const method = toHttpMethod(aliasMatch?.[1] ?? '');
      if (method) methods.add(method);
    }
  }

  const moduleId = deriveModuleId(file);
  return [...methods].sort(compareAscii).map((method) => ({
    method,
    path: routePath,
    module: moduleId,
    file,
    handler: method,
    framework: 'nextjs',
  }));
}

function findMatchingDelimiter(
  source: string,
  openIndex: number,
  openChar: '(' | '{' | '[',
  closeChar: ')' | '}' | ']',
): number {
  if (source[openIndex] !== openChar) return -1;
  let depth = 0;
  let i = openIndex;

  while (i < source.length) {
    const ch = source[i] ?? '';
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < source.length) {
        const inner = source[i] ?? '';
        if (inner === '\\' && i + 1 < source.length) {
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      continue;
    }

    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }

  return -1;
}

function splitTopLevelArgs(argsText: string): string[] {
  const args: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let i = 0;

  while (i < argsText.length) {
    const ch = argsText[i] ?? '';
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < argsText.length) {
        const inner = argsText[i] ?? '';
        if (inner === '\\' && i + 1 < argsText.length) {
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      continue;
    }

    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const part = argsText.slice(start, i).trim();
      if (part) args.push(part);
      start = i + 1;
    }
    i++;
  }

  const tail = argsText.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

function extractStringLiteralValue(expr: string): string | null {
  const trimmed = expr.trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((quote !== "'" && quote !== '"' && quote !== '`') || last !== quote) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  if (quote === '`' && inner.includes('${')) {
    return null;
  }
  return inner;
}

function extractStringOrArrayValues(expr: string): string[] {
  const single = extractStringLiteralValue(expr);
  if (single !== null) return [single];

  const trimmed = expr.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    return splitTopLevelArgs(inner)
      .map((item) => extractStringLiteralValue(item))
      .filter((item): item is string => item !== null);
  }
  return [];
}

function extractHandlerFromArgs(args: readonly string[], fromIndex = 0): string | undefined {
  for (let i = args.length - 1; i >= fromIndex; i--) {
    const candidate = (args[i] ?? '').trim();
    if (!candidate) continue;
    if (/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(candidate)) {
      if (
        candidate === 'async' ||
        candidate === 'function' ||
        candidate === 'true' ||
        candidate === 'false' ||
        candidate === 'null' ||
        candidate === 'undefined'
      ) {
        continue;
      }
      return candidate;
    }
  }
  return undefined;
}

function detectJsRouteFramework(stripped: string): string {
  if (/\bfrom\s+['"]fastify['"]|\brequire\s*\(\s*['"]fastify['"]\s*\)/.test(stripped)) {
    return 'fastify';
  }
  if (/\bfrom\s+['"]hono(?:\/[^'"]*)?['"]|\brequire\s*\(\s*['"]hono(?:\/[^'"]*)?['"]\s*\)/.test(stripped)) {
    return 'hono';
  }
  return 'express';
}

function isHonoFile(stripped: string): boolean {
  return (
    /\bfrom\s+['"]hono(?:\/[^'"]*)?['"]/.test(stripped) ||
    /\brequire\s*\(\s*['"]hono(?:\/[^'"]*)?['"]\s*\)/.test(stripped) ||
    /\bnew\s+Hono\b/.test(stripped)
  );
}

function isNestJsFile(stripped: string): boolean {
  return (
    /@Controller\s*\(/.test(stripped) &&
    (/\bfrom\s+['"]@nestjs\//.test(stripped) ||
      /\brequire\s*\(\s*['"]@nestjs\//.test(stripped) ||
      /@(?:Get|Post|Put|Patch|Delete|Options|Head|All)\s*\(/.test(stripped))
  );
}

function skipWs(source: string, index: number): number {
  let i = index;
  while (i < source.length && /\s/.test(source[i] ?? '')) i++;
  return i;
}

function skipOptionalTypeArgs(source: string, index: number): number {
  const start = skipWs(source, index);
  if (source[start] !== '<') return start;
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const ch = source[i] ?? '';
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < source.length) {
        const inner = source[i] ?? '';
        if (inner === '\\' && i + 1 < source.length) {
          i += 2;
          continue;
        }
        i++;
        if (inner === q) break;
      }
      continue;
    }
    if (ch === '<') depth++;
    else if (ch === '>') {
      depth--;
      if (depth === 0) return skipWs(source, i + 1);
    } else if (ch === ';' || ch === '\n' && depth === 0) {
      return start;
    }
    i++;
  }
  return start;
}

interface ChainCall {
  name: string;
  argsText: string;
  dotOffset: number;
  endPos: number;
}

function readMethodChain(stripped: string, startPos: number): { calls: ChainCall[]; endPos: number } {
  const calls: ChainCall[] = [];
  let pos = startPos;

  while (pos < stripped.length) {
    const wsEnd = skipWs(stripped, pos);
    if (stripped[wsEnd] !== '.') break;
    let cursor = skipWs(stripped, wsEnd + 1);
    const identMatch = /^([A-Za-z_$][\w$]*)/.exec(stripped.slice(cursor));
    if (!identMatch?.[1]) break;

    const name = identMatch[1];
    cursor += name.length;
    const afterTypeArgs = skipOptionalTypeArgs(stripped, cursor);
    const openParen = skipWs(stripped, afterTypeArgs);
    if (stripped[openParen] !== '(') break;

    const closeParen = findMatchingDelimiter(stripped, openParen, '(', ')');
    if (closeParen < 0) break;

    calls.push({
      name,
      argsText: stripped.slice(openParen + 1, closeParen),
      dotOffset: wsEnd,
      endPos: closeParen + 1,
    });
    pos = closeParen + 1;
  }

  return { calls, endPos: pos };
}

interface HonoImportRef {
  sourceSpec: string;
  importedName: string;
}

interface HonoMount {
  hostInstanceId: string;
  prefix: string;
  targetLocalInstanceId?: string;
  targetImport?: HonoImportRef;
}

interface HonoParsedFile {
  file: string;
  instanceRoutes: Map<string, RouteEntry[]>;
  instanceOrder: string[];
  mounts: HonoMount[];
  exports: Map<string, string>;
}

const HTTP_VERB_CALLS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);

function collectRelativeJsImports(stripped: string): Map<string, HonoImportRef> {
  const imports = new Map<string, HonoImportRef>();

  const defaultNamedRe =
    /\bimport\s+([A-Za-z_$][\w$]*)(?:\s*,\s*\{([^}]*)\})?\s*from\s*(['"])([^'"\r\n]+)\3/g;
  for (const m of stripped.matchAll(defaultNamedRe)) {
    const defLocal = m[1];
    const namedClause = m[2];
    const spec = m[4] ?? '';
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    if (defLocal) {
      imports.set(defLocal, { sourceSpec: spec, importedName: 'default' });
    }
    if (namedClause) {
      for (const part of namedClause.split(',')) {
        const asMatch = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part.trim());
        if (!asMatch?.[1]) continue;
        imports.set(asMatch[2] ?? asMatch[1], {
          sourceSpec: spec,
          importedName: asMatch[1],
        });
      }
    }
  }

  const namedOnlyRe = /\bimport\s*\{([^}]*)\}\s*from\s*(['"])([^'"\r\n]+)\2/g;
  for (const m of stripped.matchAll(namedOnlyRe)) {
    const namedClause = m[1] ?? '';
    const spec = m[3] ?? '';
    if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
    for (const part of namedClause.split(',')) {
      const asMatch = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part.trim());
      if (!asMatch?.[1]) continue;
      imports.set(asMatch[2] ?? asMatch[1], {
        sourceSpec: spec,
        importedName: asMatch[1],
      });
    }
  }

  return imports;
}

function parseHonoFile(
  file: string,
  content: string,
  strippedOverride?: string,
): HonoParsedFile {
  const stripped = strippedOverride ?? stripJsComments(content);
  const moduleId = deriveModuleId(file);
  const imports = collectRelativeJsImports(stripped);
  const instanceRoutes = new Map<string, RouteEntry[]>();
  const instanceOrder: string[] = [];
  const varToInstance = new Map<string, string>();
  const instanceBasePaths = new Map<string, string>();
  const exportsMap = new Map<string, string>();
  const mounts: HonoMount[] = [];
  const consumedDotOffsets = new Set<number>();

  const ensureInstance = (varName: string, basePath = ''): string => {
    const existing = varToInstance.get(varName);
    if (existing) {
      if (basePath && !instanceBasePaths.has(existing)) {
        instanceBasePaths.set(existing, basePath);
      }
      return existing;
    }
    const instId = `${file}\0${varName}`;
    varToInstance.set(varName, instId);
    instanceOrder.push(instId);
    instanceRoutes.set(instId, []);
    instanceBasePaths.set(instId, basePath);
    return instId;
  };

  const addRouteToInstance = (
    instId: string,
    method: HttpMethod,
    routePath: string,
    handler?: string,
  ): void => {
    const list = instanceRoutes.get(instId);
    if (!list) return;
    list.push({
      method,
      path: routePath,
      module: moduleId,
      file,
      ...(handler !== undefined ? { handler } : {}),
      framework: 'hono',
    });
  };

  const processChainCalls = (
    instId: string,
    initialBasePath: string,
    calls: readonly ChainCall[],
  ): string => {
    let activeBase = initialBasePath;

    for (let idx = 0; idx < calls.length; idx++) {
      const call = calls[idx]!;
      consumedDotOffsets.add(call.dotOffset);
      const args = splitTopLevelArgs(call.argsText);

      if (call.name === 'basePath') {
        const subPrefix = args[0] ? extractStringLiteralValue(args[0]) : null;
        if (subPrefix !== null) {
          activeBase = joinRoutePaths(activeBase, subPrefix);
        }
        continue;
      }

      if (HTTP_VERB_CALLS.has(call.name)) {
        const rawPath = args[0] ? extractStringLiteralValue(args[0]) : null;
        if (rawPath !== null && (rawPath.startsWith('/') || rawPath === '*')) {
          const method = toHttpMethod(call.name);
          if (method) {
            const fullPath = rawPath === '*' && !activeBase ? '*' : joinRoutePaths(activeBase, rawPath);
            addRouteToInstance(instId, method, fullPath, extractHandlerFromArgs(args, 1));
          }
        }
        continue;
      }

      if (call.name === 'on') {
        const rawMethods = args[0] ? extractStringOrArrayValues(args[0]) : [];
        const rawPath = args[1] ? extractStringLiteralValue(args[1]) : null;
        if (rawPath !== null && (rawPath.startsWith('/') || rawPath === '*')) {
          const fullPath = rawPath === '*' && !activeBase ? '*' : joinRoutePaths(activeBase, rawPath);
          const handler = extractHandlerFromArgs(args, 2);
          for (const rm of rawMethods) {
            const method = toHttpMethod(rm);
            if (method) addRouteToInstance(instId, method, fullPath, handler);
          }
        }
        continue;
      }

      if (call.name === 'route') {
        const rawPrefix = args[0] ? extractStringLiteralValue(args[0]) : null;
        if (rawPrefix === null) continue;
        const mountPrefix = joinRoutePaths(activeBase, rawPrefix);

        if (args.length >= 2) {
          const targetExpr = (args[1] ?? '').trim();
          const targetIdent = /^[A-Za-z_$][\w$]*$/.exec(targetExpr)?.[0];
          if (targetIdent) {
            const localInst = varToInstance.get(targetIdent);
            const impRef = imports.get(targetIdent);
            if (localInst) {
              mounts.push({
                hostInstanceId: instId,
                prefix: mountPrefix,
                targetLocalInstanceId: localInst,
              });
            } else if (impRef) {
              mounts.push({
                hostInstanceId: instId,
                prefix: mountPrefix,
                targetImport: impRef,
              });
            }
          }
          continue;
        }

        // Support 1-argument chained `.route('/path').get(...).post(...)` if present.
        while (idx + 1 < calls.length && HTTP_VERB_CALLS.has(calls[idx + 1]!.name)) {
          idx++;
          const verbCall = calls[idx]!;
          consumedDotOffsets.add(verbCall.dotOffset);
          const method = toHttpMethod(verbCall.name);
          if (!method) continue;
          const verbArgs = splitTopLevelArgs(verbCall.argsText);
          addRouteToInstance(
            instId,
            method,
            mountPrefix,
            extractHandlerFromArgs(verbArgs, 0),
          );
        }
      }
    }

    return activeBase;
  };

  // Pass 1: Variable initializations (`new Hono()` and `.basePath(...)` derived apps).
  const newHonoDeclRe =
    /(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+?)?\s*=\s*new\s+Hono\b/g;
  for (const m of stripped.matchAll(newHonoDeclRe)) {
    const isExported = Boolean(m[1]);
    const varName = m[2] ?? '';
    if (!varName) continue;
    const afterNew = skipOptionalTypeArgs(stripped, (m.index ?? 0) + m[0].length);
    if (stripped[afterNew] !== '(') continue;
    const closeParen = findMatchingDelimiter(stripped, afterNew, '(', ')');
    if (closeParen < 0) continue;

    const instId = ensureInstance(varName, '');
    if (isExported) exportsMap.set(varName, instId);
    const { calls } = readMethodChain(stripped, closeParen + 1);
    const finalBase = processChainCalls(instId, '', calls);
    instanceBasePaths.set(instId, finalBase);
  }

  const defaultNewHonoRe = /\bexport\s+default\s+new\s+Hono\b/g;
  for (const m of stripped.matchAll(defaultNewHonoRe)) {
    const afterNew = skipOptionalTypeArgs(stripped, (m.index ?? 0) + m[0].length);
    if (stripped[afterNew] !== '(') continue;
    const closeParen = findMatchingDelimiter(stripped, afterNew, '(', ')');
    if (closeParen < 0) continue;

    const instId = ensureInstance('__default__', '');
    exportsMap.set('default', instId);
    const { calls } = readMethodChain(stripped, closeParen + 1);
    const finalBase = processChainCalls(instId, '', calls);
    instanceBasePaths.set(instId, finalBase);
  }

  const derivedBaseDeclRe =
    /(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+?)?\s*=\s*([A-Za-z_$][\w$]*)\s*\.\s*basePath\s*\(/g;
  for (const m of stripped.matchAll(derivedBaseDeclRe)) {
    const isExported = Boolean(m[1]);
    const varName = m[2] ?? '';
    const parentVar = m[3] ?? '';
    const openParen = (m.index ?? 0) + m[0].length - 1;
    const closeParen = findMatchingDelimiter(stripped, openParen, '(', ')');
    if (!varName || closeParen < 0) continue;

    const parentInst = varToInstance.get(parentVar);
    if (!parentInst) continue;
    consumedDotOffsets.add((m.index ?? 0) + m[0].lastIndexOf('.'));
    const parentBase = instanceBasePaths.get(parentInst) ?? '';
    const prefixArg = splitTopLevelArgs(stripped.slice(openParen + 1, closeParen))[0];
    const subPrefix = prefixArg ? extractStringLiteralValue(prefixArg) : null;
    const derivedBase = subPrefix !== null ? joinRoutePaths(parentBase, subPrefix) : parentBase;

    const instId = ensureInstance(varName, derivedBase);
    if (isExported) exportsMap.set(varName, instId);
    const { calls } = readMethodChain(stripped, closeParen + 1);
    const finalBase = processChainCalls(instId, derivedBase, calls);
    instanceBasePaths.set(instId, finalBase);
  }

  // Pass 2: Export bindings (`export default app`, `export { app as api }`).
  for (const m of stripped.matchAll(/\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*(?:;|\r?\n|$)/g)) {
    const varName = m[1] ?? '';
    const inst = varToInstance.get(varName);
    if (inst) exportsMap.set('default', inst);
  }
  for (const m of stripped.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of (m[1] ?? '').split(',')) {
      const asMatch = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part.trim());
      if (!asMatch?.[1]) continue;
      const inst = varToInstance.get(asMatch[1]);
      if (inst) exportsMap.set(asMatch[2] ?? asMatch[1], inst);
    }
  }

  // Pass 3: Standalone calls/chains on declared Hono instances (`app.get(...)`, `app.route(...)`).
  const instanceVars = [...varToInstance.keys()].sort((a, b) => b.length - a.length);
  if (instanceVars.length > 0) {
    const escapedVars = instanceVars.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const callStartRe = new RegExp(
      `\\b(${escapedVars.join('|')})\\s*\\.\\s*(basePath|get|post|put|patch|delete|options|head|all|on|route)(?:\\s*<[^>]*>)?\\s*\\(`,
      'g',
    );
    for (const m of stripped.matchAll(callStartRe)) {
      const varName = m[1] ?? '';
      const dotOffset = (m.index ?? 0) + m[0].indexOf('.');
      if (consumedDotOffsets.has(dotOffset)) continue;

      const instId = varToInstance.get(varName);
      if (!instId) continue;
      const { calls } = readMethodChain(stripped, dotOffset);
      if (calls.length > 0) {
        processChainCalls(instId, instanceBasePaths.get(instId) ?? '', calls);
      }
    }
  }

  return {
    file,
    instanceRoutes,
    instanceOrder,
    mounts,
    exports: exportsMap,
  };
}

function resolveHonoRoutesAcrossFiles(
  parsedFiles: ReadonlyMap<string, HonoParsedFile>,
  fileSet: ReadonlySet<string>,
): RouteEntry[] {
  const fileMountedInstances = new Map<string, Set<string>>();
  const resolvedMountEdges = new Map<string, Array<{ prefix: string; targetInstanceIds: string[] }>>();

  const addMounted = (instanceId: string): void => {
    const ownerFile = instanceId.split('\0')[0] ?? '';
    let set = fileMountedInstances.get(ownerFile);
    if (!set) {
      set = new Set<string>();
      fileMountedInstances.set(ownerFile, set);
    }
    set.add(instanceId);
  };

  for (const parsed of parsedFiles.values()) {
    for (const mount of parsed.mounts) {
      let targetInstanceIds: string[] = [];
      if (mount.targetLocalInstanceId) {
        targetInstanceIds = [mount.targetLocalInstanceId];
      } else if (mount.targetImport) {
        const fromDir = path.posix.dirname(parsed.file);
        const joined =
          fromDir === '.'
            ? mount.targetImport.sourceSpec
            : path.posix.join(fromDir, mount.targetImport.sourceSpec);
        const targetFile = tryResolveJsCandidate(joined, fileSet);
        const targetParsed = targetFile ? parsedFiles.get(targetFile) : undefined;
        if (targetParsed) {
          const exportedInst = targetParsed.exports.get(mount.targetImport.importedName);
          targetInstanceIds = exportedInst ? [exportedInst] : [...targetParsed.instanceOrder];
        }
      }

      if (targetInstanceIds.length === 0) continue;
      for (const tid of targetInstanceIds) {
        addMounted(tid);
      }
      let list = resolvedMountEdges.get(mount.hostInstanceId);
      if (!list) {
        list = [];
        resolvedMountEdges.set(mount.hostInstanceId, list);
      }
      list.push({ prefix: mount.prefix, targetInstanceIds });
    }
  }

  const emitted: RouteEntry[] = [];
  const collectFromInstance = (
    instanceId: string,
    accumPrefix: string,
    ownerFile: string,
    visited: Set<string>,
  ): void => {
    if (visited.has(instanceId)) return;
    visited.add(instanceId);

    const parsed = parsedFiles.get(ownerFile);
    if (!parsed) {
      visited.delete(instanceId);
      return;
    }

    for (const route of parsed.instanceRoutes.get(instanceId) ?? []) {
      const mountedPath =
        route.path === '*' && !accumPrefix
          ? '*'
          : joinRoutePaths(accumPrefix, route.path);
      emitted.push({ ...route, path: mountedPath });
    }

    for (const edge of resolvedMountEdges.get(instanceId) ?? []) {
      const nextPrefix = joinRoutePaths(accumPrefix, edge.prefix);
      for (const targetInst of edge.targetInstanceIds) {
        const targetFile = targetInst.split('\0')[0] ?? ownerFile;
        collectFromInstance(targetInst, nextPrefix, targetFile, visited);
      }
    }

    visited.delete(instanceId);
  };

  for (const parsed of parsedFiles.values()) {
    const mountedInFile = fileMountedInstances.get(parsed.file) ?? new Set<string>();
    for (const instId of parsed.instanceOrder) {
      if (mountedInFile.has(instId)) continue;
      collectFromInstance(instId, '', parsed.file, new Set());
    }
  }

  return emitted;
}

function parseControllerPaths(argsText: string): string[] {
  const trimmed = argsText.trim();
  if (!trimmed) return [''];

  const direct = extractStringOrArrayValues(trimmed);
  if (direct.length > 0) return direct;

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    for (const prop of splitTopLevelArgs(trimmed.slice(1, -1))) {
      const colonIdx = prop.indexOf(':');
      if (colonIdx <= 0) continue;
      const keyRaw = prop.slice(0, colonIdx).trim();
      const key = extractStringLiteralValue(keyRaw) ?? keyRaw;
      if (key === 'path') {
        const propPaths = extractStringOrArrayValues(prop.slice(colonIdx + 1).trim());
        if (propPaths.length > 0) return propPaths;
      }
    }
  }

  return [''];
}

function extractNestMethodHandler(classBody: string, afterDecoratorEnd: number): string | undefined {
  let cursor = skipWs(classBody, afterDecoratorEnd);

  // Skip stacked method decorators like @UseGuards(...), @HttpCode(...), or stacked route decorators.
  while (cursor < classBody.length && classBody[cursor] === '@') {
    cursor++;
    const decMatch = /^([A-Za-z_$][\w$.]*)/.exec(classBody.slice(cursor));
    if (!decMatch?.[1]) break;
    cursor = skipWs(classBody, cursor + decMatch[1].length);
    if (classBody[cursor] === '(') {
      const closeParen = findMatchingDelimiter(classBody, cursor, '(', ')');
      if (closeParen < 0) break;
      cursor = skipWs(classBody, closeParen + 1);
    }
  }

  while (cursor < classBody.length) {
    const modMatch = /^(?:public|private|protected|async|static|override|readonly)\b/.exec(
      classBody.slice(cursor),
    );
    if (!modMatch?.[0]) break;
    cursor = skipWs(classBody, cursor + modMatch[0].length);
  }

  const methodMatch = /^([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(classBody.slice(cursor));
  return methodMatch?.[1];
}

function findClassBodyStart(stripped: string, fromIndex: number): number {
  let cursor = skipWs(stripped, fromIndex);

  while (cursor < stripped.length && stripped[cursor] === '@') {
    cursor++;
    const decMatch = /^([A-Za-z_$][\w$.]*)/.exec(stripped.slice(cursor));
    if (!decMatch?.[1]) break;
    cursor = skipWs(stripped, cursor + decMatch[1].length);
    if (stripped[cursor] === '(') {
      const closeParen = findMatchingDelimiter(stripped, cursor, '(', ')');
      if (closeParen < 0) break;
      cursor = skipWs(stripped, closeParen + 1);
    }
  }

  const classMatch = /\bclass\b[\s\S]*?\{/.exec(stripped.slice(cursor));
  if (!classMatch) return -1;
  return cursor + classMatch.index + classMatch[0].length - 1;
}

function extractNestJsRoutes(
  file: string,
  content: string,
  strippedOverride?: string,
): RouteEntry[] {
  const stripped = strippedOverride ?? stripJsComments(content);
  const moduleId = deriveModuleId(file);
  const routes: RouteEntry[] = [];

  const controllerRe = /@Controller\s*\(/g;
  const methodDecoratorRe = /@(Get|Post|Put|Patch|Delete|Options|Head|All)\s*\(/g;

  for (const cm of stripped.matchAll(controllerRe)) {
    const openParen = (cm.index ?? 0) + cm[0].length - 1;
    const closeParen = findMatchingDelimiter(stripped, openParen, '(', ')');
    if (closeParen < 0) continue;

    const controllerArgs = stripped.slice(openParen + 1, closeParen);
    const basePaths = parseControllerPaths(controllerArgs);

    const openBrace = findClassBodyStart(stripped, closeParen + 1);
    if (openBrace < 0) continue;
    const closeBrace = findMatchingDelimiter(stripped, openBrace, '{', '}');
    if (closeBrace <= openBrace) continue;

    const classBody = stripped.slice(openBrace + 1, closeBrace);
    methodDecoratorRe.lastIndex = 0;

    for (const mm of classBody.matchAll(methodDecoratorRe)) {
      const rawVerb = mm[1] ?? '';
      const method = toHttpMethod(rawVerb);
      if (!method) continue;

      const decOpenParen = (mm.index ?? 0) + mm[0].length - 1;
      const decCloseParen = findMatchingDelimiter(classBody, decOpenParen, '(', ')');
      if (decCloseParen < 0) continue;

      const methodArgs = classBody.slice(decOpenParen + 1, decCloseParen).trim();
      const methodPaths = methodArgs ? extractStringOrArrayValues(methodArgs) : [''];
      const effectiveMethodPaths = methodPaths.length > 0 ? methodPaths : [''];
      const handler = extractNestMethodHandler(classBody, decCloseParen + 1);

      for (const basePath of basePaths) {
        for (const subPath of effectiveMethodPaths) {
          routes.push({
            method,
            path: joinRoutePaths(basePath, subPath),
            module: moduleId,
            file,
            ...(handler !== undefined ? { handler } : {}),
            framework: 'nestjs',
          });
        }
      }
    }
  }

  return routes;
}

function extractExpressRoutes(
  file: string,
  content: string,
  strippedOverride?: string,
): RouteEntry[] {
  const stripped = strippedOverride ?? stripJsComments(content);
  const framework = detectJsRouteFramework(stripped);
  const moduleId = deriveModuleId(file);
  const routes: RouteEntry[] = [];

  const directRe =
    /\b(?:app|router|server|api|[A-Za-z_$][\w$]*(?:Router|App))\s*\.\s*(get|post|put|patch|delete|options|head|all)\s*\(\s*(['"`])([^'"`\r\n]+)\2([^;\n)]*)/g;

  for (const m of stripped.matchAll(directRe)) {
    const rawMethod = m[1] ?? '';
    const routePath = (m[3] ?? '').trim();
    if (!routePath.startsWith('/') && routePath !== '*') continue;
    const method = toHttpMethod(rawMethod);
    if (!method) continue;

    const handler = extractHandlerName(m[4] ?? '');
    routes.push({
      method,
      path: routePath,
      module: moduleId,
      file,
      ...(handler !== undefined ? { handler } : {}),
      framework,
    });
  }

  const chainStartRe = /\.route\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/g;
  for (const m of stripped.matchAll(chainStartRe)) {
    const routePath = (m[2] ?? '').trim();
    if (!routePath.startsWith('/')) continue;

    const startOffset = (m.index ?? 0) + m[0].length;
    const rest = stripped.slice(startOffset);
    const chainBlockMatch = /^((?:\s*\.\s*(?:get|post|put|patch|delete|options|head|all)\s*\([^)]*\))+)/.exec(
      rest,
    );
    if (!chainBlockMatch?.[1]) continue;

    const verbRe = /\.\s*(get|post|put|patch|delete|options|head|all)\s*\(([^)]*)\)/g;
    for (const vm of chainBlockMatch[1].matchAll(verbRe)) {
      const method = toHttpMethod(vm[1] ?? '');
      if (!method) continue;
      const handler = extractHandlerName(vm[2] ?? '');
      routes.push({
        method,
        path: routePath,
        module: moduleId,
        file,
        ...(handler !== undefined ? { handler } : {}),
        framework,
      });
    }
  }

  return routes;
}

function extractFastApiRoutes(
  file: string,
  content: string,
  strippedOverride?: string,
): RouteEntry[] {
  const stripped = strippedOverride ?? stripPythonComments(content);
  const moduleId = deriveModuleId(file);
  const routerPrefixes = new Map<string, string>();

  const routerPrefixRe =
    /\b([A-Za-z_]\w*)\s*=\s*APIRouter\s*\([^)]*?\bprefix\s*=\s*(['"])([^'"]+)\2/g;
  for (const m of stripped.matchAll(routerPrefixRe)) {
    if (m[1] && m[3]) {
      routerPrefixes.set(m[1], m[3]);
    }
  }

  const routes: RouteEntry[] = [];
  const decoratorRe =
    /@([A-Za-z_]\w*)\.(get|post|put|patch|delete|options|head|websocket|api_route)\s*\(([\s\S]*?)\)(?:\s*@[A-Za-z_][\w.]*(?:\([^)]*\))?)*\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/g;

  for (const m of stripped.matchAll(decoratorRe)) {
    const varName = m[1] ?? '';
    const verb = (m[2] ?? '').toLowerCase();
    const args = m[3] ?? '';
    const handler = m[4];

    const pathMatch =
      /(?:^|,|\s)(?:path\s*=\s*)?(['"])([^'"]*)\1/.exec(args);
    if (!pathMatch) continue;
    const rawPath = pathMatch[2] ?? '';
    const prefix = routerPrefixes.get(varName) ?? '';
    const fullPath = joinRoutePaths(prefix, rawPath);

    let methods: HttpMethod[] = [];
    if (verb === 'websocket') {
      methods = ['WS'];
    } else if (verb === 'api_route') {
      const methodsListMatch = /\bmethods\s*=\s*\[([^\]]+)\]/.exec(args);
      if (methodsListMatch?.[1]) {
        for (const item of methodsListMatch[1].matchAll(/(['"])([A-Za-z]+)\1/g)) {
          const parsed = toHttpMethod(item[2] ?? '');
          if (parsed) methods.push(parsed);
        }
      }
      if (methods.length === 0) methods = ['GET'];
    } else {
      const parsed = toHttpMethod(verb);
      if (parsed) methods = [parsed];
    }

    for (const method of methods) {
      routes.push({
        method,
        path: fullPath,
        module: moduleId,
        file,
        ...(handler !== undefined ? { handler } : {}),
        framework: 'fastapi',
      });
    }
  }

  return routes;
}

/** Extracts HTTP and WebSocket route definitions across JS/TS (Next.js, Express, Fastify, Hono, NestJS) and Python (FastAPI). */
export async function scanRoutes(options: RouteScanOptions): Promise<RouteScanResult> {
  const candidates = options.files
    .map(normalizePosixPath)
    .filter((file) => {
      const ext = path.posix.extname(file).toLowerCase();
      return JS_TS_EXTS.has(ext) || ext === '.py';
    })
    .sort(compareAscii);

  const fileSet = new Set(candidates);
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

  const routeMap = new Map<string, RouteEntry>();
  const frameworks = new Set<string>();
  const honoParsedFiles = new Map<string, HonoParsedFile>();

  const recordRoute = (route: RouteEntry): void => {
    if (route.framework) frameworks.add(route.framework);
    const key = `${route.method}\0${route.path}\0${route.module}\0${route.file}`;
    const existing = routeMap.get(key);
    if (!existing || (!existing.handler && route.handler)) {
      routeMap.set(key, route);
    }
  };

  for (const { file, content, isStripped } of fileContents) {
    if (content === null) continue;
    const ext = path.posix.extname(file).toLowerCase();

    if (ext === '.py') {
      const strippedPy = isStripped ? content : stripPythonComments(content);
      for (const route of extractFastApiRoutes(file, content, strippedPy)) {
        recordRoute(route);
      }
      continue;
    }

    const stripped = isStripped ? content : stripJsComments(content);

    if (NEXT_ROUTE_FILE_RE.test(file)) {
      for (const route of extractNextAppRouterRoutes(file, content, stripped)) {
        recordRoute(route);
      }
      continue;
    }

    if (isHonoFile(stripped)) {
      const parsedHono = parseHonoFile(file, content, stripped);
      if (parsedHono.instanceOrder.length > 0 || parsedHono.mounts.length > 0) {
        honoParsedFiles.set(file, parsedHono);
        continue;
      }
    }

    const extracted = isNestJsFile(stripped)
      ? extractNestJsRoutes(file, content, stripped)
      : extractExpressRoutes(file, content, stripped);

    for (const route of extracted) {
      recordRoute(route);
    }
  }

  if (honoParsedFiles.size > 0) {
    for (const route of resolveHonoRoutesAcrossFiles(honoParsedFiles, fileSet)) {
      recordRoute(route);
    }
  }

  const routes = [...routeMap.values()].sort((a, b) => {
    const pathCmp = compareAscii(a.path, b.path);
    if (pathCmp !== 0) return pathCmp;
    const methodCmp = compareAscii(a.method, b.method);
    if (methodCmp !== 0) return methodCmp;
    const modCmp = compareAscii(a.module, b.module);
    return modCmp !== 0 ? modCmp : compareAscii(a.file, b.file);
  });

  return {
    routes,
    detectedFrameworks: [...frameworks].sort(compareAscii),
  };
}

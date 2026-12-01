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
} from './files.js';

export interface RouteScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate source file paths (POSIX relative to rootDir). */
  files: readonly string[];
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

function extractNextAppRouterRoutes(file: string, content: string): RouteEntry[] {
  if (!NEXT_ROUTE_FILE_RE.test(file)) return [];
  const stripped = stripJsComments(content);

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

function detectJsRouteFramework(stripped: string): string {
  if (/\bfrom\s+['"]fastify['"]|\brequire\s*\(\s*['"]fastify['"]\s*\)/.test(stripped)) {
    return 'fastify';
  }
  if (/\bfrom\s+['"]hono['"]|\brequire\s*\(\s*['"]hono['"]\s*\)/.test(stripped)) {
    return 'hono';
  }
  return 'express';
}

function extractExpressRoutes(file: string, content: string): RouteEntry[] {
  const stripped = stripJsComments(content);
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

function extractFastApiRoutes(file: string, content: string): RouteEntry[] {
  const stripped = stripPythonComments(content);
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

/** Extracts HTTP and WebSocket route definitions from Next.js App Router, Express, and FastAPI. */
export async function scanRoutes(options: RouteScanOptions): Promise<RouteScanResult> {
  const candidates = options.files
    .map(normalizePosixPath)
    .filter((file) => {
      const ext = path.posix.extname(file).toLowerCase();
      return JS_TS_EXTS.has(ext) || ext === '.py';
    })
    .sort(compareAscii);

  const fileContents = await mapBounded(candidates, 24, async (file) => ({
    file,
    content: await readTextFileSafe(options.rootDir, file),
  }));

  const routeMap = new Map<string, RouteEntry>();
  const frameworks = new Set<string>();

  for (const { file, content } of fileContents) {
    if (content === null) continue;
    const ext = path.posix.extname(file).toLowerCase();

    const extracted =
      ext === '.py'
        ? extractFastApiRoutes(file, content)
        : NEXT_ROUTE_FILE_RE.test(file)
          ? extractNextAppRouterRoutes(file, content)
          : extractExpressRoutes(file, content);

    for (const route of extracted) {
      if (route.framework) frameworks.add(route.framework);
      const key = `${route.method}\0${route.path}\0${route.module}\0${route.file}`;
      const existing = routeMap.get(key);
      if (!existing || (!existing.handler && route.handler)) {
        routeMap.set(key, route);
      }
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

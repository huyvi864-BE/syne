import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  compareAscii,
  normalizePosixPath,
  type DependencyCategory,
  type ExternalDep,
  type InfraInfo,
  type InfraService,
  type ServiceKind,
  type SnapshotMeta,
} from '../schema/snapshot.js';
import {
  discoverRepoFiles,
  isSafeEnvTemplate,
  mapBounded,
  readTextFileSafe,
  type ScanFileCache,
} from './files.js';

export interface InfraScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Optional relative paths already discovered to avoid redundant globbing. */
  files?: readonly string[];
  /** Optional shared per-scan file cache. */
  cache?: ScanFileCache;
}

export interface InfraScanResult {
  meta: SnapshotMeta;
  infra: InfraInfo;
  entryPoints?: string[];
}

export interface InfraScanner {
  scan(options: InfraScanOptions): Promise<InfraScanResult>;
}

const COMPOSE_FILE_RE = /^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i;
const DOCKERFILE_RE = /^dockerfile(?:\.[^/]+)?$/i;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const KNOWN_NODE_DEPS: Record<string, { category: DependencyCategory; framework?: string }> = {
  next: { category: 'framework', framework: 'nextjs' },
  express: { category: 'framework', framework: 'express' },
  fastify: { category: 'framework', framework: 'fastify' },
  hono: { category: 'framework', framework: 'hono' },
  '@nestjs/core': { category: 'framework', framework: 'nestjs' },
  react: { category: 'framework', framework: 'react' },
  vue: { category: 'framework', framework: 'vue' },
  svelte: { category: 'framework', framework: 'svelte' },
  prisma: { category: 'db', framework: 'prisma' },
  '@prisma/client': { category: 'db', framework: 'prisma' },
  'drizzle-orm': { category: 'db', framework: 'drizzle' },
  pg: { category: 'db' },
  postgres: { category: 'db' },
  mysql2: { category: 'db' },
  mongodb: { category: 'db' },
  mongoose: { category: 'db' },
  typeorm: { category: 'db' },
  'better-sqlite3': { category: 'db' },
  '@supabase/supabase-js': { category: 'db' },
  redis: { category: 'cache' },
  ioredis: { category: 'cache' },
  '@upstash/redis': { category: 'cache' },
  memcached: { category: 'cache' },
  bullmq: { category: 'queue' },
  bull: { category: 'queue' },
  amqplib: { category: 'queue' },
  kafkajs: { category: 'queue' },
  nats: { category: 'queue' },
  axios: { category: 'http' },
  stripe: { category: 'http' },
  '@sendgrid/mail': { category: 'http' },
  resend: { category: 'http' },
  twilio: { category: 'http' },
  jsonwebtoken: { category: 'auth' },
  jose: { category: 'auth' },
  'next-auth': { category: 'auth' },
  '@auth/core': { category: 'auth' },
  '@clerk/nextjs': { category: 'auth' },
  passport: { category: 'auth' },
  openai: { category: 'ai' },
  '@anthropic-ai/sdk': { category: 'ai' },
  '@google/genai': { category: 'ai' },
  '@google/generative-ai': { category: 'ai' },
  ai: { category: 'ai' },
};

const KNOWN_PY_DEPS: Record<string, { category: DependencyCategory; framework?: string }> = {
  fastapi: { category: 'framework', framework: 'fastapi' },
  django: { category: 'framework', framework: 'django' },
  flask: { category: 'framework', framework: 'flask' },
  starlette: { category: 'framework', framework: 'starlette' },
  sqlalchemy: { category: 'db' },
  sqlmodel: { category: 'db' },
  psycopg: { category: 'db' },
  psycopg2: { category: 'db' },
  'psycopg2-binary': { category: 'db' },
  asyncpg: { category: 'db' },
  pymongo: { category: 'db' },
  motor: { category: 'db' },
  redis: { category: 'cache' },
  aioredis: { category: 'cache' },
  celery: { category: 'queue' },
  pika: { category: 'queue' },
  'aio-pika': { category: 'queue' },
  'kafka-python': { category: 'queue' },
  aiokafka: { category: 'queue' },
  httpx: { category: 'http' },
  requests: { category: 'http' },
  aiohttp: { category: 'http' },
  stripe: { category: 'http' },
  openai: { category: 'ai' },
  anthropic: { category: 'ai' },
  'google-genai': { category: 'ai' },
  pyjwt: { category: 'auth' },
  'python-jose': { category: 'auth' },
  passlib: { category: 'auth' },
};

const ENV_EXTERNAL_PREFIXES: ReadonlyArray<{
  prefix: RegExp;
  name: string;
  category: DependencyCategory;
}> = [
  { prefix: /^OPENAI_/i, name: 'openai', category: 'ai' },
  { prefix: /^ANTHROPIC_/i, name: 'anthropic', category: 'ai' },
  { prefix: /^(?:GEMINI|GOOGLE_AI)_/i, name: 'gemini', category: 'ai' },
  { prefix: /^STRIPE_/i, name: 'stripe', category: 'http' },
  { prefix: /^SENDGRID_/i, name: 'sendgrid', category: 'http' },
  { prefix: /^RESEND_/i, name: 'resend', category: 'http' },
  { prefix: /^TWILIO_/i, name: 'twilio', category: 'http' },
  { prefix: /^AUTH0_/i, name: 'auth0', category: 'auth' },
  { prefix: /^CLERK_/i, name: 'clerk', category: 'auth' },
  { prefix: /^SUPABASE_/i, name: 'supabase', category: 'db' },
  { prefix: /^UPSTASH_REDIS_/i, name: 'upstash-redis', category: 'cache' },
];

function classifyServiceKind(
  id: string,
  image: string | undefined,
  hasBuild: boolean,
): ServiceKind {
  const haystack = `${id} ${image ?? ''}`.toLowerCase();
  if (
    /(postgres|postgis|mysql|mariadb|mongo|cockroach|clickhouse|mssql|sqlserver|sqlite|timescale|neo4j|surrealdb)/.test(
      haystack,
    )
  ) {
    return 'database';
  }
  if (/(redis|valkey|memcached|dragonfly|keydb|garnet)/.test(haystack)) {
    return 'cache';
  }
  if (/(rabbit|rabbitmq|kafka|redpanda|nats|activemq|pulsar|sqs|localstack)/.test(haystack)) {
    return 'queue';
  }
  if (/(minio|azurite|seaweedfs|s3rver|garage)/.test(haystack)) {
    return 'storage';
  }
  if (/(nginx|traefik|caddy|haproxy|envoy|kong)/.test(haystack)) {
    return 'proxy';
  }
  if (hasBuild || /(node|python|api|web|app|backend|frontend|worker|server)/.test(haystack)) {
    return 'app';
  }
  return 'other';
}

function parsePortValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535) {
    return raw;
  }
  if (typeof raw === 'string') {
    const withoutProto = raw.trim().replace(/\/(tcp|udp|sctp)$/i, '');
    const segments = withoutProto.split(':').filter(Boolean);
    if (segments.length === 0) return null;
    const candidate =
      segments.length >= 2 ? segments[segments.length - 2] : segments[segments.length - 1];
    const parsed = Number.parseInt(candidate ?? '', 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
    return null;
  }
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as Record<string, unknown>;
    return parsePortValue(obj.published ?? obj.target);
  }
  return null;
}

function parseComposePorts(rawPorts: unknown): number[] {
  if (!Array.isArray(rawPorts)) return [];
  const ports = new Set<number>();
  for (const item of rawPorts) {
    const parsed = parsePortValue(item);
    if (parsed !== null) ports.add(parsed);
  }
  return [...ports].sort((a, b) => a - b);
}

function parseComposeDependsOn(rawDeps: unknown): string[] {
  if (Array.isArray(rawDeps)) {
    return [...new Set(rawDeps.filter((d): d is string => typeof d === 'string' && d.length > 0))].sort(
      compareAscii,
    );
  }
  if (typeof rawDeps === 'object' && rawDeps !== null) {
    return Object.keys(rawDeps).filter((k) => k.length > 0).sort(compareAscii);
  }
  return [];
}

function extractComposeEnvKeys(rawEnv: unknown, target: Set<string>): void {
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (typeof item !== 'string') continue;
      const eqIdx = item.indexOf('=');
      const key = (eqIdx >= 0 ? item.slice(0, eqIdx) : item).trim();
      if (ENV_KEY_RE.test(key)) target.add(key);
    }
    return;
  }
  if (typeof rawEnv === 'object' && rawEnv !== null) {
    for (const key of Object.keys(rawEnv)) {
      const trimmed = key.trim();
      if (ENV_KEY_RE.test(trimmed)) target.add(trimmed);
    }
  }
}

function parseComposeFile(
  content: string,
  source: string,
  envKeys: Set<string>,
): InfraService[] {
  let doc: unknown;
  try {
    doc = parseYaml(content);
  } catch {
    return [];
  }
  if (typeof doc !== 'object' || doc === null) return [];
  const servicesObj = (doc as Record<string, unknown>).services;
  if (typeof servicesObj !== 'object' || servicesObj === null) return [];

  const result: InfraService[] = [];
  for (const [serviceKey, rawSvc] of Object.entries(servicesObj)) {
    if (typeof rawSvc !== 'object' || rawSvc === null) continue;
    const svc = rawSvc as Record<string, unknown>;
    const containerName =
      typeof svc.container_name === 'string' && svc.container_name.trim().length > 0
        ? svc.container_name.trim()
        : serviceKey;
    const image =
      typeof svc.image === 'string' && svc.image.trim().length > 0
        ? svc.image.trim()
        : undefined;
    const ports = parseComposePorts(svc.ports);
    const dependsOn = parseComposeDependsOn(svc.depends_on);
    extractComposeEnvKeys(svc.environment, envKeys);

    result.push({
      id: serviceKey,
      name: containerName,
      kind: classifyServiceKind(serviceKey, image, svc.build !== undefined),
      source,
      ...(image !== undefined ? { image } : {}),
      ...(ports.length > 0 ? { ports } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
    });
  }
  return result;
}

function joinContinuedLines(content: string): string[] {
  const rawLines = content.split(/\r?\n/);
  const joined: string[] = [];
  let buffer = '';

  for (const line of rawLines) {
    const trimmedRight = line.replace(/\s+$/, '');
    if (trimmedRight.endsWith('\\')) {
      buffer += `${trimmedRight.slice(0, -1)} `;
      continue;
    }
    joined.push(`${buffer}${line}`);
    buffer = '';
  }
  if (buffer.trim().length > 0) joined.push(buffer);
  return joined;
}

function parseDockerfile(
  content: string,
  source: string,
  envKeys: Set<string>,
  usedIds: Set<string>,
): InfraService | null {
  const lines = joinContinuedLines(content);
  let lastImage: string | undefined;
  const ports = new Set<number>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const fromMatch = /^FROM\s+(.+)$/i.exec(line);
    if (fromMatch) {
      const tokens = (fromMatch[1] ?? '').trim().split(/\s+/);
      for (const token of tokens) {
        if (token.startsWith('--')) continue;
        if (token.toUpperCase() === 'AS') break;
        if (token.toLowerCase() !== 'scratch') lastImage = token;
        break;
      }
      continue;
    }

    const exposeMatch = /^EXPOSE\s+(.+)$/i.exec(line);
    if (exposeMatch) {
      const tokens = (exposeMatch[1] ?? '').trim().split(/\s+/);
      for (const token of tokens) {
        const port = parsePortValue(token);
        if (port !== null) ports.add(port);
      }
      continue;
    }

    const envOrArgMatch = /^(?:ENV|ARG)\s+(.+)$/i.exec(line);
    if (envOrArgMatch) {
      const rest = (envOrArgMatch[1] ?? '').trim();
      const eqMatches = [...rest.matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g)];
      if (eqMatches.length > 0) {
        for (const m of eqMatches) {
          if (m[1] && ENV_KEY_RE.test(m[1])) envKeys.add(m[1]);
        }
      } else {
        const firstToken = rest.split(/\s+/)[0] ?? '';
        if (ENV_KEY_RE.test(firstToken)) envKeys.add(firstToken);
      }
    }
  }

  if (lastImage === undefined && ports.size === 0) {
    return null;
  }

  const dir = path.posix.dirname(source);
  const baseSlug =
    dir === '.' || dir === ''
      ? path.posix.basename(source).toLowerCase()
      : path.posix.basename(dir).toLowerCase();
  const id = usedIds.has(baseSlug) ? `${baseSlug}-dockerfile` : baseSlug;
  usedIds.add(id);

  const sortedPorts = [...ports].sort((a, b) => a - b);
  return {
    id,
    name: id,
    kind: classifyServiceKind(id, lastImage, true),
    source,
    ...(lastImage !== undefined ? { image: lastImage } : {}),
    ...(sortedPorts.length > 0 ? { ports: sortedPorts } : {}),
  };
}

function parseEnvExample(content: string, envKeys: Set<string>): void {
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
    const key = match?.[1];
    if (key && ENV_KEY_RE.test(key)) {
      envKeys.add(key);
    }
  }
}

function addExternalDep(
  depMap: Map<string, ExternalDep>,
  name: string,
  category: DependencyCategory,
  version?: string,
): void {
  const existing = depMap.get(name);
  if (!existing) {
    depMap.set(name, {
      name,
      category,
      ...(version !== undefined && version.length > 0 ? { version } : {}),
    });
    return;
  }
  if (!existing.version && version) {
    depMap.set(name, { ...existing, version });
  }
}

function collectPackageExportTargets(rawExports: unknown, targets: Set<string>): void {
  if (typeof rawExports === 'string') {
    const trimmed = rawExports.trim();
    if (
      !trimmed ||
      trimmed === '.' ||
      trimmed.startsWith('#') ||
      trimmed.includes('*') ||
      trimmed.startsWith('node_modules/') ||
      trimmed.includes('/node_modules/')
    ) {
      return;
    }
    const norm = normalizePosixPath(trimmed);
    if (norm && norm !== '.' && !norm.startsWith('..')) {
      targets.add(norm);
    }
    return;
  }
  if (Array.isArray(rawExports)) {
    for (const item of rawExports) {
      collectPackageExportTargets(item, targets);
    }
    return;
  }
  if (typeof rawExports === 'object' && rawExports !== null) {
    for (const value of Object.values(rawExports)) {
      collectPackageExportTargets(value, targets);
    }
  }
}

/** Extracts normalized local entry paths declared via package.json bin, main, module, and exports. */
export function extractPackageJsonEntryFiles(pkgJson: unknown): string[] {
  if (typeof pkgJson !== 'object' || pkgJson === null || Array.isArray(pkgJson)) {
    return [];
  }
  const pkg = pkgJson as Record<string, unknown>;
  const targets = new Set<string>();

  collectPackageExportTargets(pkg.main, targets);
  collectPackageExportTargets(pkg.module, targets);
  collectPackageExportTargets(pkg.bin, targets);
  collectPackageExportTargets(pkg.exports, targets);

  return [...targets].sort(compareAscii);
}

function parsePackageJson(
  content: string,
  isRoot: boolean,
  depMap: Map<string, ExternalDep>,
  frameworks: Set<string>,
  relPath = 'package.json',
): { name?: string; packageManager?: string; entryPoints?: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const pkg = parsed as Record<string, unknown>;

  for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const deps = pkg[section];
    if (typeof deps !== 'object' || deps === null) continue;
    for (const [depName, rawVer] of Object.entries(deps)) {
      const known = KNOWN_NODE_DEPS[depName];
      if (!known) continue;
      const version = typeof rawVer === 'string' ? rawVer : undefined;
      addExternalDep(depMap, depName, known.category, version);
      if (known.framework) frameworks.add(known.framework);
    }
  }

  const pkgDir = path.posix.dirname(normalizePosixPath(relPath));
  const rawEntryPoints = extractPackageJsonEntryFiles(pkg);
  const entryPoints =
    pkgDir === '.' || pkgDir === ''
      ? rawEntryPoints
      : rawEntryPoints.map((ep) => normalizePosixPath(path.posix.join(pkgDir, ep)));

  if (!isRoot) {
    return entryPoints.length > 0 ? { entryPoints } : {};
  }

  const name = typeof pkg.name === 'string' && pkg.name.trim().length > 0 ? pkg.name.trim() : undefined;
  let packageManager: string | undefined;
  if (typeof pkg.packageManager === 'string' && pkg.packageManager.trim().length > 0) {
    packageManager = pkg.packageManager.split('@')[0]?.trim();
  }
  return {
    name,
    packageManager,
    ...(entryPoints.length > 0 ? { entryPoints } : {}),
  };
}

function parseRequirementsTxt(
  content: string,
  depMap: Map<string, ExternalDep>,
  frameworks: Set<string>,
): void {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (!line || line.startsWith('-')) continue;
    const match = /^([A-Za-z0-9._-]+)(?:\[[^\]]+\])?\s*([=<>!~].*)?$/.exec(line);
    if (!match?.[1]) continue;
    const normalized = match[1].toLowerCase().replace(/_/g, '-');
    const known = KNOWN_PY_DEPS[normalized];
    if (!known) continue;
    const version = match[2]?.trim();
    addExternalDep(depMap, normalized, known.category, version);
    if (known.framework) frameworks.add(known.framework);
  }
}

function parsePyprojectToml(
  content: string,
  depMap: Map<string, ExternalDep>,
  frameworks: Set<string>,
): string | undefined {
  let projectName: string | undefined;
  const projectBlock = /\[project\]([\s\S]*?)(?:\n\[|$)/.exec(content)?.[1];
  if (projectBlock) {
    const nameMatch = /^\s*name\s*=\s*(['"])([^'"]+)\1/m.exec(projectBlock);
    if (nameMatch?.[2]) projectName = nameMatch[2].trim();
  }

  for (const [pkgName, info] of Object.entries(KNOWN_PY_DEPS)) {
    const pkgPattern = new RegExp(`["']${pkgName}(?:\\[[^\\]]+\\])?(?:[=<>!~\\s"']|$)`, 'i');
    if (pkgPattern.test(content)) {
      addExternalDep(depMap, pkgName, info.category);
      if (info.framework) frameworks.add(info.framework);
    }
  }

  return projectName;
}

function inferLanguages(files: readonly string[]): string[] {
  const langs = new Set<string>();
  for (const file of files) {
    const ext = path.posix.extname(file).toLowerCase();
    if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') {
      langs.add('typescript');
    } else if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
      langs.add('javascript');
    } else if (ext === '.py') {
      langs.add('python');
    } else if (ext === '.sql') {
      langs.add('sql');
    }
  }
  return [...langs].sort(compareAscii);
}

function detectPackageManagerFromFiles(files: readonly string[]): string | undefined {
  const basenames = new Set(files.map((f) => path.posix.basename(f)));
  if (basenames.has('pnpm-lock.yaml')) return 'pnpm';
  if (basenames.has('yarn.lock')) return 'yarn';
  if (basenames.has('bun.lock') || basenames.has('bun.lockb')) return 'bun';
  if (basenames.has('package-lock.json')) return 'npm';
  return undefined;
}

/**
 * Extracts project metadata, container services, external dependencies, and env key names.
 *
 * Security rule: NEVER read secret values from `.env` or `.env.*` files —
 * only parse key names from template files such as `.env.example`.
 */
export async function scanInfra(options: InfraScanOptions): Promise<InfraScanResult> {
  const discovered = options.files
    ? options.files.map(normalizePosixPath).sort(compareAscii)
    : await discoverRepoFiles(options.rootDir);

  const composeFiles: string[] = [];
  const dockerfiles: string[] = [];
  const envTemplateFiles: string[] = [];
  const packageJsonFiles: string[] = [];
  const pythonManifestFiles: string[] = [];

  for (const file of discovered) {
    const base = path.posix.basename(file);
    if (COMPOSE_FILE_RE.test(base)) {
      composeFiles.push(file);
    } else if (DOCKERFILE_RE.test(base)) {
      dockerfiles.push(file);
    } else if (isSafeEnvTemplate(file)) {
      envTemplateFiles.push(file);
    } else if (base === 'package.json') {
      packageJsonFiles.push(file);
    } else if (base === 'requirements.txt' || base === 'pyproject.toml') {
      pythonManifestFiles.push(file);
    }
  }

  const targetFiles = [
    ...composeFiles,
    ...dockerfiles,
    ...envTemplateFiles,
    ...packageJsonFiles,
    ...pythonManifestFiles,
  ];

  const contents = await mapBounded(targetFiles, 24, async (relPath) => ({
    relPath,
    content: options.cache
      ? await options.cache.readText(relPath)
      : await readTextFileSafe(options.rootDir, relPath),
  }));

  const envKeys = new Set<string>();
  const services: InfraService[] = [];
  const usedServiceIds = new Set<string>();
  const depMap = new Map<string, ExternalDep>();
  const frameworks = new Set<string>();

  let projectName: string | undefined;
  let packageManager: string | undefined;
  const entryPointSet = new Set<string>();

  for (const { relPath, content } of contents) {
    if (content === null) continue;
    const base = path.posix.basename(relPath);

    if (COMPOSE_FILE_RE.test(base)) {
      const composeServices = parseComposeFile(content, relPath, envKeys);
      for (const svc of composeServices) {
        usedServiceIds.add(svc.id);
        services.push(svc);
      }
    } else if (base === 'package.json') {
      const isRoot = relPath === 'package.json';
      const info = parsePackageJson(content, isRoot, depMap, frameworks, relPath);
      if (isRoot) {
        if (info.name) projectName = info.name;
        if (info.packageManager) packageManager = info.packageManager;
      }
      if (info.entryPoints) {
        for (const ep of info.entryPoints) {
          entryPointSet.add(ep);
        }
      }
    } else if (base === 'requirements.txt') {
      parseRequirementsTxt(content, depMap, frameworks);
    } else if (base === 'pyproject.toml') {
      const pyName = parsePyprojectToml(content, depMap, frameworks);
      if (!projectName && pyName) projectName = pyName;
    }
  }

  // Parse Dockerfiles after compose files so service ID collisions are cleanly avoided.
  for (const { relPath, content } of contents) {
    if (content === null) continue;
    const base = path.posix.basename(relPath);
    if (DOCKERFILE_RE.test(base)) {
      const svc = parseDockerfile(content, relPath, envKeys, usedServiceIds);
      if (svc) services.push(svc);
    } else if (isSafeEnvTemplate(relPath)) {
      parseEnvExample(content, envKeys);
    }
  }

  for (const key of envKeys) {
    for (const rule of ENV_EXTERNAL_PREFIXES) {
      if (rule.prefix.test(key)) {
        addExternalDep(depMap, rule.name, rule.category);
      }
    }
  }

  if (!packageManager) {
    packageManager = detectPackageManagerFromFiles(discovered);
  }

  const fallbackName =
    path.posix.basename(normalizePosixPath(path.resolve(options.rootDir))) || 'app';

  const sortedServices = [...services].sort((a, b) => {
    const idCmp = compareAscii(a.id, b.id);
    if (idCmp !== 0) return idCmp;
    const nameCmp = compareAscii(a.name, b.name);
    return nameCmp !== 0 ? nameCmp : compareAscii(a.source, b.source);
  });

  const sortedExternalDeps = [...depMap.values()].sort((a, b) => {
    const nameCmp = compareAscii(a.name, b.name);
    return nameCmp !== 0 ? nameCmp : compareAscii(a.category, b.category);
  });

  const meta: SnapshotMeta = {
    name: projectName ?? fallbackName,
    languages: inferLanguages(discovered),
    frameworks: [...frameworks].sort(compareAscii),
    ...(packageManager !== undefined ? { packageManager } : {}),
  };

  const infra: InfraInfo = {
    services: sortedServices,
    envKeys: [...envKeys].sort(compareAscii),
    externalDeps: sortedExternalDeps,
  };

  const entryPoints =
    entryPointSet.size > 0 ? [...entryPointSet].sort(compareAscii) : undefined;

  return {
    meta,
    infra,
    ...(entryPoints !== undefined ? { entryPoints } : {}),
  };
}

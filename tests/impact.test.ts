import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SNAPSHOT_SCHEMA_VERSION,
  analyzeImpact,
  createProgram,
  formatImpactReport,
  scanRepository,
  type Snapshot,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-impact-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeLayeredSnapshot(): Snapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    meta: {
      name: 'impact-demo',
      languages: ['typescript'],
      frameworks: ['hono', 'prisma'],
    },
    workspaces: [
      { name: '@acme/db', path: 'packages/db' },
      { name: '@acme/ui', path: 'packages/ui' },
      { name: '@acme/web', path: 'apps/web' },
    ],
    infra: { services: [], envKeys: [], externalDeps: [] },
    routes: [
      {
        method: 'GET',
        path: '/api/orders',
        module: 'apps/web',
        file: 'apps/web/src/routes/orders.ts',
        handler: 'listOrders',
        framework: 'hono',
      },
      {
        method: 'POST',
        path: '/api/orders',
        module: 'apps/web',
        file: 'apps/web/src/routes/orders.ts',
        handler: 'createOrder',
        framework: 'hono',
      },
      {
        method: 'GET',
        path: '/api/health',
        module: 'apps/health',
        file: 'apps/health/src/index.ts',
        handler: 'health',
        framework: 'hono',
      },
    ],
    dataModels: [
      {
        name: 'Order',
        kind: 'model',
        fields: [{ name: 'id', type: 'String', key: 'pk' }],
        relations: [{ target: 'User', kind: 'N:1', field: 'userId' }],
        source: 'prisma/schema.prisma',
      },
      {
        name: 'User',
        kind: 'model',
        fields: [{ name: 'id', type: 'String', key: 'pk' }],
        relations: [],
        source: 'prisma/schema.prisma',
      },
      {
        name: 'AuditLog',
        kind: 'table',
        fields: [{ name: 'id', type: 'serial', key: 'pk' }],
        relations: [],
        source: 'packages/audit/src/schema.ts',
      },
    ],
    moduleGraph: {
      granularity: 'module',
      collapsedDepth: 2,
      nodes: [
        { id: 'packages/db', path: 'packages/db', layer: 'data', files: 2, fanIn: 1, fanOut: 0 },
        { id: 'packages/domain', path: 'packages/domain', layer: 'domain', files: 2, fanIn: 1, fanOut: 1 },
        { id: 'packages/ui', path: 'packages/ui', layer: 'ui', files: 1, fanIn: 1, fanOut: 1 },
        { id: 'apps/web', path: 'apps/web', layer: 'api', files: 2, fanIn: 0, fanOut: 2, entryPoint: true },
        { id: 'apps/worker', path: 'apps/worker', layer: 'app', files: 1, fanIn: 0, fanOut: 1, entryPoint: true },
        { id: 'apps/health', path: 'apps/health', layer: 'api', files: 1, fanIn: 0, fanOut: 0, entryPoint: true },
        { id: 'packages/audit', path: 'packages/audit', layer: 'data', files: 1, fanIn: 0, fanOut: 0 },
      ],
      edges: [
        { from: 'packages/domain', to: 'packages/db', kind: 'import', weight: 2 },
        { from: 'packages/ui', to: 'packages/domain', kind: 'import', weight: 1 },
        { from: 'apps/web', to: 'packages/ui', kind: 'import', weight: 1 },
        { from: 'apps/web', to: 'packages/domain', kind: 'import', weight: 1 },
        { from: 'apps/worker', to: 'packages/domain', kind: 'import', weight: 1 },
      ],
    },
    metrics: {
      filesScanned: 10,
      modules: 7,
      routes: 3,
      models: 3,
      services: 0,
      edges: 5,
      circularDeps: 0,
      orphanModules: 0,
      maxFanIn: 1,
      maxFanOut: 2,
    },
  };
}

describe('blast radius analysis (analyzeImpact)', () => {
  it('computes multi-hop reverse BFS, depth truncation, affected routes, and entry points', () => {
    const snap = makeLayeredSnapshot();

    // Depth 1 from packages/db -> reaches packages/domain only, sets truncated=true because hop 2 exists.
    const shallow = analyzeImpact(snap, { target: 'packages/db', depth: 1 });
    expect(shallow.resolvedKind).toBe('module');
    expect(shallow.truncated).toBe(true);
    expect(shallow.directDependents.map((d) => d.moduleId)).toEqual(['packages/domain']);
    expect(shallow.transitiveDependents).toEqual([]);
    expect(shallow.affectedRoutes).toEqual([]);

    // Depth 3 reaches packages/ui, apps/web, apps/worker and finds routes + entry points.
    const full = analyzeImpact(snap, { target: 'packages/db', depth: 3 });
    expect(full.truncated).toBe(false);
    expect(full.directDependents.map((d) => d.moduleId)).toEqual(['packages/domain']);
    expect(full.transitiveDependents.map((d) => ({ id: d.moduleId, hop: d.hop, path: d.path }))).toEqual([
      { id: 'apps/web', hop: 2, path: ['apps/web', 'packages/domain', 'packages/db'] },
      { id: 'apps/worker', hop: 2, path: ['apps/worker', 'packages/domain', 'packages/db'] },
      { id: 'packages/ui', hop: 2, path: ['packages/ui', 'packages/domain', 'packages/db'] },
    ]);
    expect(full.affectedRoutes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/orders',
      'POST /api/orders',
    ]);
    expect(full.affectedEntryPoints).toEqual(['apps/web', 'apps/worker']);
    expect(full.riskLevel).toBe('CRITICAL');
    expect(full.summary.affectedModulePercent).toBe(71.4);
  });

  it('handles circular dependencies safely without infinite recursion', () => {
    const cyclicSnap: Snapshot = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      meta: { name: 'cycle-app', languages: ['typescript'], frameworks: [] },
      infra: { services: [], envKeys: [], externalDeps: [] },
      routes: [],
      dataModels: [],
      moduleGraph: {
        granularity: 'module',
        collapsedDepth: 2,
        nodes: [
          { id: 'mod/a', path: 'mod/a', layer: 'domain', files: 1, fanIn: 2, fanOut: 1 },
          { id: 'mod/b', path: 'mod/b', layer: 'domain', files: 1, fanIn: 1, fanOut: 1 },
          { id: 'mod/c', path: 'mod/c', layer: 'domain', files: 1, fanIn: 1, fanOut: 1 },
          { id: 'mod/d', path: 'mod/d', layer: 'api', files: 1, fanIn: 0, fanOut: 1 },
        ],
        edges: [
          { from: 'mod/b', to: 'mod/a', kind: 'import', weight: 1 },
          { from: 'mod/c', to: 'mod/b', kind: 'import', weight: 1 },
          { from: 'mod/a', to: 'mod/c', kind: 'import', weight: 1 },
          { from: 'mod/d', to: 'mod/c', kind: 'import', weight: 1 },
        ],
      },
      metrics: {
        filesScanned: 4,
        modules: 4,
        routes: 0,
        models: 0,
        services: 0,
        edges: 4,
        circularDeps: 1,
        orphanModules: 0,
        maxFanIn: 2,
        maxFanOut: 1,
      },
    };

    const report = analyzeImpact(cyclicSnap, { target: 'mod/a', depth: 10 });
    expect(report.truncated).toBe(false);
    expect(report.directDependents.map((d) => d.moduleId)).toEqual(['mod/b']);
    expect(report.transitiveDependents.map((d) => ({ id: d.moduleId, hop: d.hop }))).toEqual([
      { id: 'mod/c', hop: 2 },
      { id: 'mod/d', hop: 3 },
    ]);
  });

  it('resolves workspace, file path, route, and both Prisma & Drizzle data model targets', () => {
    const snap = makeLayeredSnapshot();

    // Workspace target
    const wsReport = analyzeImpact(snap, { target: '@acme/db' });
    expect(wsReport.resolvedKind).toBe('workspace');
    expect(wsReport.seedModules).toEqual(['packages/db']);
    expect(wsReport.directDependents.map((d) => d.moduleId)).toEqual(['packages/domain']);

    // Route target
    const routeReport = analyzeImpact(snap, { target: 'GET /api/health' });
    expect(routeReport.resolvedKind).toBe('route');
    expect(routeReport.seedModules).toEqual(['apps/health']);
    expect(routeReport.affectedRoutes.map((r) => r.path)).toEqual(['/api/health']);
    expect(routeReport.riskLevel).toBe('MEDIUM');

    // Data model (Prisma -> fallback to data layer + related models)
    const orderReport = analyzeImpact(snap, { target: 'Order' });
    expect(orderReport.resolvedKind).toBe('model');
    expect(orderReport.seedModules).toEqual(['packages/audit', 'packages/db']);
    expect(orderReport.affectedModels).toEqual(['Order', 'User']);
    expect(orderReport.affectedRoutes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/orders',
      'POST /api/orders',
    ]);

    // Data model with direct TS source file (`packages/audit/src/schema.ts` -> `packages/audit` only, isolated -> LOW)
    const auditReport = analyzeImpact(snap, { target: 'AuditLog' });
    expect(auditReport.resolvedKind).toBe('model');
    expect(auditReport.seedModules).toEqual(['packages/audit']);
    expect(auditReport.directDependents).toEqual([]);
    expect(auditReport.riskLevel).toBe('LOW');

    // Unknown target throws clearly
    expect(() => analyzeImpact(snap, { target: 'non-existent-module' })).toThrow(
      /Impact target not found/,
    );
  });

  it('keeps --markdown output strictly within the <800 token budget even on large graphs', () => {
    const nodes = Array.from({ length: 40 }, (_, i) => ({
      id: `src/feature-${String(i).padStart(2, '0')}`,
      path: `src/feature-${String(i).padStart(2, '0')}`,
      layer: (i === 0 ? 'data' : 'domain') as Snapshot['moduleGraph']['nodes'][number]['layer'],
      files: 2,
      fanIn: i === 0 ? 39 : 0,
      fanOut: i === 0 ? 0 : 1,
      ...(i > 30 ? { entryPoint: true } : {}),
    }));
    const edges = nodes.slice(1).map((n) => ({
      from: n.id,
      to: 'src/feature-00',
      kind: 'import' as const,
      weight: 1,
    }));

    const bigSnap: Snapshot = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      meta: { name: 'big-app', languages: ['typescript'], frameworks: [] },
      infra: { services: [], envKeys: [], externalDeps: [] },
      routes: [],
      dataModels: [],
      moduleGraph: { granularity: 'module', collapsedDepth: 2, nodes, edges },
      metrics: {
        filesScanned: 80,
        modules: 40,
        routes: 0,
        models: 0,
        services: 0,
        edges: 39,
        circularDeps: 0,
        orphanModules: 0,
        maxFanIn: 39,
        maxFanOut: 1,
      },
    };

    const report = analyzeImpact(bigSnap, { target: 'src/feature-00' });
    expect(report.riskLevel).toBe('CRITICAL');

    const md = formatImpactReport(report, { markdown: true, maxTokens: 800 });
    expect(md.length).toBeLessThanOrEqual(800 * 3.8);
    expect(md).toContain('# Blast Radius');
    expect(md).toContain('CRITICAL');

    const jsonStr = formatImpactReport(report, { json: true });
    expect(JSON.parse(jsonStr).riskLevel).toBe('CRITICAL');

    const termStr = formatImpactReport(report, { color: false });
    expect(termStr).toContain('syne impact');
    expect(termStr).toContain('Direct Dependents (hop 1)');
  });

  it('runs end-to-end via CLI `syne impact` with --json and --markdown', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/db'), { recursive: true });
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'impact-cli-demo', dependencies: { hono: '^4.6.0' } }),
    );
    await writeFile(path.join(root, 'src/db/client.ts'), 'export const query = () => [];\n');
    await writeFile(
      path.join(root, 'src/api/users.ts'),
      [
        "import { Hono } from 'hono';",
        "import { query } from '../db/client.js';",
        'const app = new Hono();',
        "app.get('/users', (c) => c.json(query()));",
        'export default app;',
      ].join('\n'),
    );

    const snap = await scanRepository(root);
    expect(snap.routes.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /users']);

    const runCli = async (args: string[]): Promise<{ stdout: string; exitCode: number }> => {
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
        logs.push(parts.map(String).join(' '));
      });
      process.exitCode = undefined;
      try {
        await createProgram().parseAsync(['node', 'syne', ...args]);
        return { stdout: logs.join('\n'), exitCode: Number(process.exitCode ?? 0) };
      } finally {
        spy.mockRestore();
        process.exitCode = undefined;
      }
    };

    const jsonRes = await runCli(['impact', 'src/db', root, '--live', '--json']);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.directDependents.map((d: { moduleId: string }) => d.moduleId)).toEqual(['src/api']);
    expect(parsed.affectedRoutes).toHaveLength(1);

    const mdRes = await runCli(['impact', 'client', root, '--live', '--markdown']);
    expect(mdRes.exitCode).toBe(0);
    expect(mdRes.stdout.length).toBeLessThanOrEqual(800 * 3.8);
    expect(mdRes.stdout).toContain('GET /users');
  });
});

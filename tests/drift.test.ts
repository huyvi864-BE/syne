import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SNAPSHOT_SCHEMA_VERSION,
  diffSnapshots,
  loadSnapshotFromGitRef,
  serializeSnapshot,
  type Snapshot,
} from '../src/index.js';

const execFileAsync = promisify(execFile);
const tempGitDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempGitDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function makeSnapshot(): Snapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    meta: {
      name: 'acme',
      languages: ['typescript'],
      frameworks: ['express', 'prisma'],
    },
    infra: {
      services: [
        {
          id: 'postgres',
          name: 'postgres',
          kind: 'database',
          source: 'docker-compose.yml',
          ports: [5432],
        },
      ],
      envKeys: ['DATABASE_URL', 'JWT_SECRET'],
      externalDeps: [{ name: 'express', category: 'framework', version: '^4.21.0' }],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/orders',
        module: 'src/api',
        file: 'src/api/orders.ts',
        handler: 'listOrders',
        framework: 'express',
      },
      {
        method: 'POST',
        path: '/api/orders',
        module: 'src/api',
        file: 'src/api/orders.ts',
        handler: 'createOrder',
        framework: 'express',
      },
    ],
    dataModels: [
      {
        name: 'Order',
        kind: 'model',
        fields: [
          { name: 'id', type: 'String', key: 'pk' },
          { name: 'total', type: 'Int' },
        ],
        relations: [],
        source: 'prisma/schema.prisma',
      },
    ],
    moduleGraph: {
      granularity: 'module',
      collapsedDepth: 2,
      nodes: [
        { id: 'src/api', path: 'src/api', layer: 'api', files: 1, fanIn: 0, fanOut: 1 },
        { id: 'src/domain', path: 'src/domain', layer: 'domain', files: 1, fanIn: 1, fanOut: 0 },
      ],
      edges: [{ from: 'src/api', to: 'src/domain', kind: 'import', weight: 1 }],
    },
    metrics: {
      filesScanned: 2,
      modules: 2,
      routes: 2,
      models: 1,
      services: 1,
      edges: 1,
      circularDeps: 0,
      orphanModules: 0,
      maxFanIn: 1,
      maxFanOut: 1,
    },
  };
}

describe('diffSnapshots (drift detection)', () => {
  it('reports clean status when snapshots are equivalent regardless of order', () => {
    const baseline = makeSnapshot();
    const reordered = makeSnapshot();
    reordered.routes.reverse();
    reordered.infra.envKeys.reverse();
    reordered.moduleGraph.nodes.reverse();

    const report = diffSnapshots(baseline, reordered);
    expect(report.status).toBe('clean');
    expect(report.items).toEqual([]);
    expect(report.metricDeltas).toEqual([]);
    expect(report.summary).toEqual({
      added: 0,
      removed: 0,
      modified: 0,
      breaking: 0,
      structural: 0,
      minor: 0,
    });
  });

  it('classifies breaking, structural, and minor drift items deterministically', () => {
    const baseline = makeSnapshot();
    const current = makeSnapshot();

    // Breaking: remove POST /api/orders, remove Order.total field, remove JWT_SECRET
    current.routes = [
      {
        // Minor: handler rename on GET /api/orders
        method: 'GET',
        path: '/api/orders',
        module: 'src/api',
        file: 'src/api/orders.ts',
        handler: 'getAllOrders',
        framework: 'express',
      },
      // Structural: new route added
      {
        method: 'GET',
        path: '/api/health',
        module: 'src/api',
        file: 'src/api/health.ts',
        handler: 'health',
        framework: 'express',
      },
    ];

    current.dataModels = [
      {
        name: 'Order',
        kind: 'model',
        fields: [{ name: 'id', type: 'String', key: 'pk' }],
        relations: [],
        source: 'prisma/schema.prisma',
      },
      // Structural: new model added
      {
        name: 'Invoice',
        kind: 'model',
        fields: [{ name: 'id', type: 'String', key: 'pk' }],
        relations: [],
        source: 'prisma/schema.prisma',
      },
    ];

    current.infra.envKeys = ['DATABASE_URL'];
    current.infra.externalDeps = [
      // Minor: dependency version bump
      { name: 'express', category: 'framework', version: '^5.0.0' },
    ];
    // Minor: edge weight change
    current.moduleGraph.edges = [
      { from: 'src/api', to: 'src/domain', kind: 'import', weight: 3 },
    ];
    // Structural: circular dependency count increased
    current.metrics.models = 2;
    current.metrics.circularDeps = 1;

    const report = diffSnapshots(baseline, current);

    expect(report.status).toBe('drift');
    expect(report.summary).toEqual({
      added: 2,
      removed: 2,
      modified: 5,
      breaking: 3,
      structural: 3,
      minor: 3,
    });

    // Verify deterministic risk ordering: breaking -> structural -> minor
    expect(report.items.map((i) => `${i.risk}:${i.id}`)).toEqual([
      'breaking:env:JWT_SECRET',
      'breaking:Order',
      'breaking:POST /api/orders',
      'structural:metric:circularDeps',
      'structural:Invoice',
      'structural:GET /api/health',
      'minor:src/api -> src/domain (import)',
      'minor:dep:express',
      'minor:GET /api/orders',
    ]);

    expect(report.metricDeltas).toEqual([
      { key: 'circularDeps', before: 0, after: 1, delta: 1 },
      { key: 'models', before: 1, after: 2, delta: 1 },
    ]);
  });

  it('detects added, moved, and removed monorepo workspaces in drift diffs', () => {
    const baseline = makeSnapshot();
    baseline.workspaces = [
      { name: '@acme/db', path: 'packages/db' },
      { name: '@acme/legacy', path: 'packages/legacy' },
    ];

    const current = makeSnapshot();
    current.workspaces = [
      { name: '@acme/db', path: 'libs/db' },
      { name: '@acme/web', path: 'apps/web' },
    ];

    const report = diffSnapshots(baseline, current);
    expect(report.status).toBe('drift');
    expect(report.items.filter((i) => i.category === 'workspace')).toEqual([
      {
        category: 'workspace',
        change: 'removed',
        risk: 'breaking',
        id: 'workspace:@acme/legacy',
        summary: 'Removed workspace "@acme/legacy" (packages/legacy)',
      },
      {
        category: 'workspace',
        change: 'added',
        risk: 'structural',
        id: 'workspace:@acme/web',
        summary: 'Added workspace "@acme/web" (apps/web)',
      },
      {
        category: 'workspace',
        change: 'modified',
        risk: 'structural',
        id: 'workspace:@acme/db',
        summary: 'Moved workspace "@acme/db" (packages/db -> libs/db)',
      },
    ]);
  });

  it('loads historical baseline snapshots from a git ref via loadSnapshotFromGitRef', async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), 'syne-git-diff-'));
    tempGitDirs.push(repo);

    await execFileAsync('git', ['init'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Syne Test'], { cwd: repo });

    const baseline = makeSnapshot();
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(repo, '.syne'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, '.syne/snapshot.json'), serializeSnapshot(baseline), 'utf8');
    await execFileAsync('git', ['add', '.syne/snapshot.json'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'chore: baseline snapshot'], { cwd: repo });

    // Overwrite working tree file without committing
    const modified = makeSnapshot();
    modified.meta.name = 'changed-in-working-tree';
    await writeFile(path.join(repo, '.syne/snapshot.json'), serializeSnapshot(modified), 'utf8');

    const loaded = await loadSnapshotFromGitRef(repo, 'HEAD', '.syne/snapshot.json');
    expect(loaded.meta.name).toBe('acme');

    const loadedFromNestedDir = await loadSnapshotFromGitRef(
      path.join(repo, 'src'),
      'HEAD',
      path.join(repo, '.syne/snapshot.json'),
    );
    expect(loadedFromNestedDir.meta.name).toBe('acme');
  });
});

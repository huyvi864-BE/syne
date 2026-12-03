import { describe, expect, it } from 'vitest';
import {
  SNAPSHOT_SCHEMA_VERSION,
  SYNE_VERSION,
  extractContext,
  type DriftReport,
  type Snapshot,
} from '../src/index.js';
import {
  renderArchitectureDoc,
  renderContainerMermaid,
  renderMermaid,
} from '../src/renderers/mermaid.js';
import {
  computeHealthScore,
  formatCheckResult,
  formatContextBundle,
  formatDriftReport,
  formatScanSummary,
} from '../src/renderers/terminal.js';

function makeRenderSnapshot(withCycle = true): Snapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    meta: {
      name: 'demo-platform',
      languages: ['typescript'],
      frameworks: ['nextjs', 'prisma'],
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
        {
          id: 'redis',
          name: 'redis',
          kind: 'cache',
          source: 'docker-compose.yml',
          ports: [6379],
        },
      ],
      envKeys: ['DATABASE_URL', 'STRIPE_SECRET_KEY'],
      externalDeps: [{ name: 'stripe', category: 'http', version: '^17.0.0' }],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/orders',
        module: 'app/api/orders',
        file: 'app/api/orders/route.ts',
        handler: 'GET',
        framework: 'nextjs',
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
        { id: 'app/api/orders', path: 'app/api/orders', layer: 'api', files: 1, fanIn: 0, fanOut: 1 },
        { id: 'src/domain/orders', path: 'src/domain/orders', layer: 'domain', files: 1, fanIn: 2, fanOut: 2 },
        { id: 'src/domain/users', path: 'src/domain/users', layer: 'domain', files: 1, fanIn: 1, fanOut: 1 },
        { id: 'src/db', path: 'src/db', layer: 'data', files: 1, fanIn: 1, fanOut: 0 },
      ],
      edges: [
        { from: 'app/api/orders', to: 'src/domain/orders', kind: 'import', weight: 1 },
        { from: 'src/domain/orders', to: 'src/db', kind: 'import', weight: 1 },
        { from: 'src/domain/orders', to: 'src/domain/users', kind: 'import', weight: 1 },
        ...(withCycle
          ? [{ from: 'src/domain/users', to: 'src/domain/orders', kind: 'import' as const, weight: 1 }]
          : []),
      ],
    },
    metrics: {
      filesScanned: 5,
      modules: 4,
      routes: 1,
      models: 1,
      services: 2,
      edges: withCycle ? 4 : 3,
      circularDeps: withCycle ? 1 : 0,
      orphanModules: 0,
      maxFanIn: 2,
      maxFanOut: 2,
    },
  };
}

describe('mermaid renderers', () => {
  it('renders System Container Diagram with Client, API, Core, DB, Cache, and External APIs', () => {
    const diagram = renderContainerMermaid(makeRenderSnapshot());
    expect(diagram).toContain('flowchart LR');
    expect(diagram).toContain('Client / Browser');
    expect(diagram).toContain('API Endpoints (1 routes)');
    expect(diagram).toContain('postgres (database)');
    expect(diagram).toContain('redis (cache)');
    expect(diagram).toContain('stripe (http)');
  });

  it('renders layer subgraphs and highlights circular dependencies in red', () => {
    const result = renderMermaid(makeRenderSnapshot(true));
    expect(result.diagram).toContain('subgraph sg_api["API Layer"]');
    expect(result.diagram).toContain('subgraph sg_domain["Domain & Core"]');
    expect(result.diagram).toContain('subgraph sg_data["Data & Schema"]');
    expect(result.diagram).toContain('==>|"cycle"|');
    expect(result.diagram).toContain('classDef cycleNode stroke:#ef4444');
    expect(result.diagram).toContain('stroke:#ef4444,stroke-width:2.5px,color:#ef4444');
    expect(result.renderedNodes).toBe(4);
  });

  it('folds excess nodes and suppresses ubiquitous shared utilities on large graphs', () => {
    const snap = makeRenderSnapshot(false);
    snap.moduleGraph.nodes = [
      { id: 'src/shared/logger', path: 'src/shared/logger', layer: 'shared', files: 1, fanIn: 6, fanOut: 0 },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `src/mod${i}`,
        path: `src/mod${i}`,
        layer: 'domain' as const,
        files: 1,
        fanIn: 0,
        fanOut: 1,
      })),
    ];
    snap.moduleGraph.edges = Array.from({ length: 7 }, (_, i) => ({
      from: `src/mod${i}`,
      to: 'src/shared/logger',
      kind: 'import' as const,
      weight: 1,
    }));

    const rendered = renderMermaid(snap, { maxNodes: 5 });
    expect(rendered.suppressedUtilities).toEqual(['src/shared/logger']);
    expect(rendered.foldedNodes).toBeGreaterThan(0);
    expect(rendered.diagram).toContain('other modules');
    expect(rendered.diagram).toContain('Shared utilities omitted');
  });

  it('generates deterministic ARCHITECTURE.md with two Mermaid blocks', () => {
    const snap = makeRenderSnapshot(true);
    const docA = renderArchitectureDoc(snap);
    const docB = renderArchitectureDoc(snap);

    expect(docA).toBe(docB);
    expect(docA).toContain('## 1. System Container Diagram');
    expect(docA).toContain('## 2. Module Dependency Graph');
    expect(docA.match(/```mermaid/g)).toHaveLength(2);
  });
});

describe('terminal & context renderers', () => {
  it('formats scan summary, check result, and drift report cleanly without ANSI when color=false', () => {
    const snap = makeRenderSnapshot(true);
    const health = computeHealthScore(snap);
    expect(health.score).toBe(80);
    expect(health.grade).toBe('B');

    const scanText = formatScanSummary(
      {
        snapshot: snap,
        snapshotBytes: 1200,
        durationMs: 42,
        outDir: '.syne',
        snapshotPath: '.syne/snapshot.json',
        docPath: 'ARCHITECTURE.md',
      },
      { color: false },
    );
    expect(scanText).toContain('syne scan');
    expect(scanText).toContain('42ms');
    expect(scanText).toContain('80/100 (Grade B)');
    expect(scanText).toContain('no-circular-deps');

    const checkText = formatCheckResult(
      {
        passed: false,
        issues: [
          {
            ruleId: 'no-circular-deps',
            severity: 'error',
            message: 'Cycle found',
            targets: ['a', 'b'],
          },
        ],
        counts: { errors: 1, warnings: 0 },
      },
      { color: false },
      { snapshot: snap, durationMs: 12 },
    );
    expect(checkText).toContain('FAILED');
    expect(checkText).toContain('Cycle found');

    const drift: DriftReport = {
      status: 'drift',
      items: [
        {
          category: 'route',
          change: 'removed',
          risk: 'breaking',
          id: 'GET /api/orders',
          summary: 'Removed route GET /api/orders',
        },
      ],
      metricDeltas: [{ key: 'routes', before: 1, after: 0, delta: -1 }],
      summary: { added: 0, removed: 1, modified: 0, breaking: 1, structural: 0, minor: 0 },
    };
    const driftText = formatDriftReport(drift, { color: false });
    expect(driftText).toContain('BREAKING');
    expect(driftText).toContain('Removed route GET /api/orders');
  });

  it('formats context slice in compact Markdown within the <800 token budget', () => {
    const snap = makeRenderSnapshot(false);
    const slice = extractContext(snap, { target: 'src/domain/orders', depth: 1, maxTokens: 800 });
    const md = formatContextBundle(slice, { format: 'markdown', maxTokens: 800 });

    expect(md).toContain('# Context: `src/domain/orders`');
    expect(md).toContain('**Upstream (callers):** `app/api/orders` (import x1)');
    expect(md).toContain('**Downstream (imports):** `src/db` (import x1), `src/domain/users` (import x1)');
    expect(md).toContain('GET /api/orders');
    expect(md.length).toBeLessThanOrEqual(800 * 4);
  });

  it('renders workspace subgraphs, uses SYNE_VERSION in ARCHITECTURE.md, and displays indented violation locations', () => {
    const snap = makeRenderSnapshot(false);
    snap.workspaces = [
      { name: '@demo/api', path: 'app/api' },
      { name: '@demo/db', path: 'src/db' },
    ];

    const doc = renderArchitectureDoc(snap, { groupBy: 'workspace' });
    expect(doc).toContain(`**syne** v${SYNE_VERSION}`);
    expect(doc).toContain('@demo/api (app/api)');
    expect(doc).toContain('@demo/db (src/db)');

    const checkText = formatCheckResult(
      {
        passed: false,
        issues: [
          {
            ruleId: 'forbidden-imports',
            severity: 'error',
            message: 'Forbidden import',
            targets: ['src/ui', 'src/db'],
            locations: ['src/ui/card.ts:1 -> ../db/client (src/db/client.ts)'],
          },
        ],
        counts: { errors: 1, warnings: 0 },
      },
      { color: false },
      { snapshot: snap, durationMs: 8 },
    );
    expect(checkText).toContain('↳ src/ui/card.ts:1 -> ../db/client (src/db/client.ts)');
  });
});

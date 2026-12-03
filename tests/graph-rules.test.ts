import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SNAPSHOT_SCHEMA_VERSION,
  detectCycles,
  evaluateRules,
  extractContext,
  parseSnapshot,
  scanRepository,
  scanRepositoryWithDetails,
  serializeSnapshot,
  type ModuleGraph,
  type Snapshot,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-graph-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeGraph(
  nodeDefs: Array<{ id: string; layer?: Snapshot['moduleGraph']['nodes'][number]['layer']; fanIn?: number; fanOut?: number }>,
  edges: Array<{ from: string; to: string }>,
): ModuleGraph {
  return {
    granularity: 'module',
    collapsedDepth: 2,
    nodes: nodeDefs.map((n) => ({
      id: n.id,
      path: n.id,
      layer: n.layer ?? 'domain',
      files: 1,
      fanIn: n.fanIn ?? 0,
      fanOut: n.fanOut ?? 0,
    })),
    edges: edges.map((e) => ({ from: e.from, to: e.to, kind: 'import', weight: 1 })),
  };
}

describe('scanRepository determinism', () => {
  it('produces byte-identical serialized snapshot JSON across consecutive runs', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await mkdir(path.join(root, 'src/domain'), { recursive: true });
    await mkdir(path.join(root, 'src/db'), { recursive: true });
    await mkdir(path.join(root, 'prisma'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'det-app', dependencies: { express: '^4.21.0' } }),
    );
    await writeFile(
      path.join(root, 'docker-compose.yml'),
      'services:\n  db:\n    image: postgres:16\n    ports: ["5432:5432"]\n',
    );
    await writeFile(path.join(root, '.env.example'), 'DATABASE_URL=postgres://localhost/db\n');
    await writeFile(
      path.join(root, 'prisma/schema.prisma'),
      'model User {\n  id String @id\n}\n',
    );
    await writeFile(
      path.join(root, 'src/db/repo.ts'),
      'export const findUsers = () => [];\n',
    );
    await writeFile(
      path.join(root, 'src/domain/users.ts'),
      "import { findUsers } from '../db/repo.js';\nexport const getUsers = () => findUsers();\n",
    );
    await writeFile(
      path.join(root, 'src/api/users.ts'),
      [
        "import { Router } from 'express';",
        "import { getUsers } from '../domain/users.js';",
        'const router = Router();',
        'router.get("/users", getUsers);',
      ].join('\n'),
    );

    const snapA = await scanRepository(root);
    const snapB = await scanRepository(root);

    const jsonA = serializeSnapshot(snapA);
    const jsonB = serializeSnapshot(snapB);

    expect(jsonA).toBe(jsonB);
    expect(parseSnapshot(JSON.parse(jsonA))).toEqual(snapA);
    expect(snapA.meta.name).toBe('det-app');
    expect(snapA.infra.services).toHaveLength(1);
    expect(snapA.routes).toHaveLength(1);
    expect(snapA.dataModels).toHaveLength(1);
    expect(snapA.metrics.circularDeps).toBe(0);
  });
});

describe('detectCycles (Tarjan SCC)', () => {
  it('returns empty array for an acyclic graph', () => {
    const graph = makeGraph(
      [{ id: 'api' }, { id: 'domain' }, { id: 'data' }],
      [
        { from: 'api', to: 'domain' },
        { from: 'domain', to: 'data' },
      ],
    );
    expect(detectCycles(graph)).toEqual([]);
  });

  it('detects 2-node and 3-node strongly connected cycles cleanly', () => {
    const graph = makeGraph(
      [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }, { id: 'leaf' }],
      [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'c', to: 'a' },
        { from: 'd', to: 'e' },
        { from: 'e', to: 'd' },
        { from: 'e', to: 'leaf' },
      ],
    );

    expect(detectCycles(graph)).toEqual([
      { nodes: ['a', 'b', 'c'] },
      { nodes: ['d', 'e'] },
    ]);
  });
});

describe('evaluateRules', () => {
  function wrapGraph(graph: ModuleGraph): Snapshot {
    return {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      meta: { name: 'rules-test', languages: ['typescript'], frameworks: [] },
      infra: { services: [], envKeys: [], externalDeps: [] },
      routes: [],
      dataModels: [],
      moduleGraph: graph,
      metrics: {
        filesScanned: graph.nodes.length,
        modules: graph.nodes.length,
        routes: 0,
        models: 0,
        services: 0,
        edges: graph.edges.length,
        circularDeps: 0,
        orphanModules: 0,
        maxFanIn: 0,
        maxFanOut: 0,
      },
    };
  }

  it('passes cleanly when no cycles, god modules, or boundary violations exist', () => {
    const snapshot = wrapGraph(
      makeGraph(
        [
          { id: 'src/ui', layer: 'ui', fanOut: 1 },
          { id: 'src/api', layer: 'api', fanIn: 1, fanOut: 1 },
          { id: 'src/domain', layer: 'domain', fanIn: 1, fanOut: 1 },
          { id: 'src/db', layer: 'data', fanIn: 1 },
        ],
        [
          { from: 'src/ui', to: 'src/api' },
          { from: 'src/api', to: 'src/domain' },
          { from: 'src/domain', to: 'src/db' },
        ],
      ),
    );

    const result = evaluateRules(snapshot);
    expect(result.passed).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.counts).toEqual({ errors: 0, warnings: 0 });
  });

  it('detects circular dependencies, God modules, and UI -> data boundary violations', () => {
    const snapshot = wrapGraph(
      makeGraph(
        [
          { id: 'src/ui', layer: 'ui' },
          { id: 'src/db', layer: 'data' },
          { id: 'src/a', layer: 'domain' },
          { id: 'src/b', layer: 'domain' },
          { id: 'src/c', layer: 'domain' },
        ],
        [
          { from: 'src/ui', to: 'src/db' },
          { from: 'src/a', to: 'src/db' },
          { from: 'src/b', to: 'src/db' },
          { from: 'src/c', to: 'src/db' },
          { from: 'src/a', to: 'src/b' },
          { from: 'src/b', to: 'src/a' },
        ],
      ),
    );

    const result = evaluateRules(snapshot, { maxFanIn: 3 });

    expect(result.passed).toBe(false);
    expect(result.counts).toEqual({ errors: 2, warnings: 1 });
    expect(result.issues.map((i) => i.ruleId)).toEqual([
      'layer-boundaries',
      'no-circular-deps',
      'no-god-modules',
    ]);
    expect(result.issues[0]?.targets).toEqual(['src/ui', 'src/db']);
    expect(result.issues[1]?.targets).toEqual(['src/a', 'src/b']);
    expect(result.issues[2]?.targets).toEqual(['src/db']);
  });

  it('exempts entry points, framework conventions, configs/types/tests, and routes from no-orphan-modules while flagging true orphans', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'app/dashboard'), { recursive: true });
    await mkdir(path.join(root, 'pages/about'), { recursive: true });
    await mkdir(path.join(root, 'backend'), { recursive: true });
    await mkdir(path.join(root, 'configs'), { recursive: true });
    await mkdir(path.join(root, 'types'), { recursive: true });
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'src/feat/__tests__'), { recursive: true });
    await mkdir(path.join(root, 'src/abandoned-feature'), { recursive: true });
    await mkdir(path.join(root, 'src/dead-barrel'), { recursive: true });
    await mkdir(path.join(root, 'src/mixed-orphan'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'orphan-test-app',
        bin: { worker: './dist/scripts/worker.js' },
        exports: { '.': './dist/index.js' },
      }),
    );

    await writeFile(path.join(root, '.eslintrc.js'), 'module.exports = {};\n');
    await writeFile(path.join(root, 'src/index.ts'), 'export const boot = () => true;\n');
    await writeFile(path.join(root, 'app/layout.tsx'), 'export default function Layout() { return null; }\n');
    await writeFile(path.join(root, 'app/dashboard/page.tsx'), 'export default function Page() { return null; }\n');
    await writeFile(path.join(root, 'pages/_app.tsx'), 'export default function App() { return null; }\n');
    await writeFile(path.join(root, 'pages/about/index.tsx'), 'export default function About() { return null; }\n');
    await writeFile(path.join(root, 'backend/wsgi.py'), 'application = object()\n');
    await writeFile(path.join(root, 'configs/vitest.config.ts'), 'export default {};\n');
    await writeFile(path.join(root, 'types/env.d.ts'), 'export interface Env { NODE_ENV: string; }\n');
    await writeFile(path.join(root, 'scripts/worker.ts'), 'export const runWorker = () => 1;\n');
    await writeFile(path.join(root, 'src/feat/__tests__/feat.spec.ts'), 'export const spec = true;\n');
    await writeFile(path.join(root, 'src/abandoned-feature/calc.ts'), 'export const unused = () => 42;\n');
    await writeFile(path.join(root, 'src/dead-barrel/helper.ts'), 'export const helper = () => 1;\n');
    await writeFile(path.join(root, 'src/dead-barrel/index.ts'), "export { helper } from './helper';\n");
    await writeFile(path.join(root, 'src/mixed-orphan/dead.ts'), 'export const dead = () => 0;\n');
    await writeFile(path.join(root, 'src/mixed-orphan/local.config.ts'), 'export const cfg = {};\n');

    const snapshot = await scanRepository(root);
    const result = evaluateRules(snapshot);

    const orphanTargets = result.issues
      .filter((i) => i.ruleId === 'no-orphan-modules')
      .flatMap((i) => i.targets);

    expect(orphanTargets).toEqual(['src/abandoned-feature', 'src/dead-barrel', 'src/mixed-orphan']);
    expect(snapshot.metrics.orphanModules).toBe(3);

    // Also verify config/type/test-only modules and route modules when evaluated directly without discoverRepoFiles filtering.
    const synthetic = wrapGraph(
      makeGraph(
        [
          { id: 'src/webhooks', layer: 'api' },
          { id: 'types/env.d.ts', layer: 'shared' },
          { id: 'src/feat/__tests__', layer: 'domain' },
          { id: 'src/config-only', layer: 'infra' },
          { id: 'src/mixed-config-and-dead', layer: 'domain' },
          { id: 'src/unused-domain', layer: 'domain' },
        ],
        [],
      ),
    );
    synthetic.routes = [
      {
        method: 'POST',
        path: '/webhooks/stripe',
        module: 'src/webhooks',
        file: 'src/webhooks/stripe.ts',
        framework: 'express',
      },
    ];
    const syntheticCheck = evaluateRules(synthetic, {
      moduleFiles: {
        'src/config-only': ['src/config-only/vitest.config.ts'],
        'src/mixed-config-and-dead': [
          'src/mixed-config-and-dead/local.config.ts',
          'src/mixed-config-and-dead/dead.ts',
        ],
      },
    });
    expect(
      syntheticCheck.issues
        .filter((i) => i.ruleId === 'no-orphan-modules')
        .flatMap((i) => i.targets),
    ).toEqual(['src/mixed-config-and-dead', 'src/unused-domain']);
  });

  it('ignores type-only cycles in detectCycles while catching runtime cycles with file:line locations', async () => {
    const typeOnlyGraph: ModuleGraph = {
      granularity: 'module',
      collapsedDepth: 2,
      nodes: [
        { id: 'src/a', path: 'src/a', layer: 'domain', files: 1, fanIn: 1, fanOut: 1 },
        { id: 'src/b', path: 'src/b', layer: 'domain', files: 1, fanIn: 1, fanOut: 1 },
      ],
      edges: [
        { from: 'src/a', to: 'src/b', kind: 'type', weight: 1 },
        { from: 'src/b', to: 'src/a', kind: 'type', weight: 1 },
      ],
    };
    expect(detectCycles(typeOnlyGraph)).toEqual([]);

    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/ui'), { recursive: true });
    await mkdir(path.join(root, 'src/data'), { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'loc-app' }));
    await writeFile(
      path.join(root, 'src/ui/page.ts'),
      [
        '// comment line',
        "import { fetchRow } from '../data/repo.js';",
        'export const renderPage = () => fetchRow();',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'src/data/repo.ts'),
      [
        "import { renderPage } from '../ui/page.js';",
        'export const fetchRow = () => renderPage();',
      ].join('\n'),
    );

    const { snapshot, edgeSamples } = await scanRepositoryWithDetails(root);
    const result = evaluateRules(snapshot, { edgeSamples });
    const cycleIssue = result.issues.find((i) => i.ruleId === 'no-circular-deps');
    const boundaryIssues = result.issues.filter((i) => i.ruleId === 'layer-boundaries');

    expect(cycleIssue?.locations).toBeDefined();
    expect(cycleIssue?.locations?.some((loc) => loc.includes('src/data/repo.ts:1'))).toBe(true);
    expect(boundaryIssues.length).toBeGreaterThanOrEqual(1);
    expect(
      boundaryIssues.some((b) =>
        b.locations?.some((loc) => loc.includes('src/ui/page.ts:2')),
      ),
    ).toBe(true);
  });

  it('resolves exact context targets ahead of partial module substring matches', () => {
    const snap = wrapGraph(
      makeGraph(
        [
          { id: 'src/orders', layer: 'domain', fanIn: 1, fanOut: 1 },
          { id: 'src/db', layer: 'data', fanIn: 1, fanOut: 0 },
          { id: 'packages/db', layer: 'data', fanIn: 1, fanOut: 0 },
        ],
        [{ from: 'src/orders', to: 'src/db' }],
      ),
    );
    snap.workspaces = [{ name: '@acme/db', path: 'packages/db' }];
    snap.dataModels = [
      {
        name: 'Order',
        kind: 'model',
        fields: [{ name: 'id', type: 'String', key: 'pk' }],
        relations: [],
        source: 'src/db/schema.ts',
      },
    ];

    const modelSlice = extractContext(snap, { target: 'Order', depth: 1, maxTokens: 800 });
    expect(modelSlice.resolvedKind).toBe('model');
    expect(modelSlice.matchedIds).toEqual(['Order']);
    expect(modelSlice.seedModules).toEqual(['src/db']);

    const wsSlice = extractContext(snap, { target: '@acme/db', depth: 1, maxTokens: 800 });
    expect(wsSlice.resolvedKind).toBe('workspace');
    expect(wsSlice.matchedIds).toEqual(['@acme/db']);
    expect(wsSlice.seedModules).toEqual(['packages/db']);
  });
});

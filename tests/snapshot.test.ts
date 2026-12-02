import { describe, expect, it } from 'vitest';
import {
  SNAPSHOT_SCHEMA_VERSION,
  createProgram,
  parseSnapshot,
  serializeSnapshot,
  type Snapshot,
} from '../src/index.js';

function makeBaseSnapshot(): Snapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    meta: {
      name: 'acme-api',
      languages: ['typescript', 'sql'],
      frameworks: ['fastify', 'prisma'],
      packageManager: 'pnpm',
    },
    infra: {
      services: [
        {
          id: 'postgres',
          name: 'postgres',
          kind: 'database',
          source: 'docker-compose.yml',
          image: 'postgres:16-alpine',
          ports: [5432],
          dependsOn: [],
        },
        {
          id: 'redis',
          name: 'redis',
          kind: 'cache',
          source: 'docker-compose.yml',
          image: 'redis:7-alpine',
          ports: [6379],
        },
      ],
      envKeys: ['DATABASE_URL', 'REDIS_URL'],
      externalDeps: [
        { name: 'fastify', category: 'framework', version: '^5.0.0' },
        { name: 'prisma', category: 'db', version: '^6.0.0' },
      ],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/orders',
        module: 'orders/routes',
        file: 'src/orders/routes.ts',
        handler: 'listOrders',
        framework: 'fastify',
      },
      {
        method: 'POST',
        path: '/api/orders',
        module: 'orders/routes',
        file: 'src/orders/routes.ts',
        handler: 'createOrder',
        framework: 'fastify',
      },
    ],
    dataModels: [
      {
        name: 'Order',
        kind: 'model',
        fields: [
          { name: 'id', type: 'String', key: 'pk' },
          { name: 'totalCents', type: 'Int' },
          { name: 'userId', type: 'String', key: 'fk' },
        ],
        relations: [{ target: 'User', kind: 'N:1', field: 'userId' }],
        source: 'prisma/schema.prisma',
      },
    ],
    moduleGraph: {
      granularity: 'module',
      collapsedDepth: 2,
      nodes: [
        {
          id: 'orders/routes',
          path: 'src/orders',
          layer: 'api',
          files: 1,
          fanIn: 0,
          fanOut: 1,
          domain: 'orders',
        },
        {
          id: 'orders/service',
          path: 'src/orders',
          layer: 'domain',
          files: 2,
          fanIn: 1,
          fanOut: 0,
          domain: 'orders',
        },
      ],
      edges: [
        {
          from: 'orders/routes',
          to: 'orders/service',
          kind: 'import',
          weight: 2,
        },
      ],
    },
    metrics: {
      filesScanned: 12,
      modules: 2,
      routes: 2,
      models: 1,
      services: 2,
      edges: 1,
      circularDeps: 0,
      orphanModules: 0,
      maxFanIn: 1,
      maxFanOut: 1,
    },
  };
}

describe('snapshot schema & determinism', () => {
  it('accepts a valid v0.1 snapshot with all 5 core blocks', () => {
    const base = makeBaseSnapshot();
    const parsed = parseSnapshot(base);
    expect(parsed.schemaVersion).toBe('0.1');
    expect(parsed.meta.name).toBe('acme-api');
    expect(parsed.infra.services).toHaveLength(2);
    expect(parsed.routes).toHaveLength(2);
    expect(parsed.dataModels[0]?.name).toBe('Order');
    expect(parsed.moduleGraph.nodes).toHaveLength(2);
  });

  it('rejects invalid schemaVersion, HTTP method, and negative metrics', () => {
    const wrongVersion = { ...makeBaseSnapshot(), schemaVersion: '0.2' };
    expect(() => parseSnapshot(wrongVersion)).toThrow();

    const invalidMethodSnapshot = makeBaseSnapshot();
    const invalidMethod = {
      ...invalidMethodSnapshot,
      routes: [
        {
          ...invalidMethodSnapshot.routes[0]!,
          method: 'BREW',
        },
      ],
    };
    expect(() => parseSnapshot(invalidMethod)).toThrow();

    const negativeMetricSnapshot = makeBaseSnapshot();
    const negativeMetric = {
      ...negativeMetricSnapshot,
      metrics: {
        ...negativeMetricSnapshot.metrics,
        circularDeps: -1,
      },
    };
    expect(() => parseSnapshot(negativeMetric)).toThrow();
  });

  it('produces byte-identical canonical JSON regardless of input order or Windows separators', () => {
    const first = makeBaseSnapshot();

    const reorderedWithWindowsPaths: Snapshot = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      meta: {
        name: 'acme-api',
        languages: ['sql', 'typescript', 'sql'],
        frameworks: ['prisma', 'fastify', 'fastify'],
        packageManager: 'pnpm',
      },
      infra: {
        services: [
          { ...first.infra.services[1]!, source: '.\\docker-compose.yml' },
          { ...first.infra.services[0]!, source: 'docker-compose.yml' },
        ],
        envKeys: ['REDIS_URL', 'DATABASE_URL', 'REDIS_URL'],
        externalDeps: [first.infra.externalDeps[1]!, first.infra.externalDeps[0]!],
      },
      routes: [
        {
          ...first.routes[1]!,
          module: '.\\orders\\routes',
          file: 'src\\orders\\routes.ts',
        },
        {
          ...first.routes[0]!,
          module: 'orders\\routes',
          file: '.\\src\\orders\\routes.ts',
        },
      ],
      dataModels: [
        {
          ...first.dataModels[0]!,
          source: 'prisma\\schema.prisma',
          fields: [
            first.dataModels[0]!.fields[2]!,
            first.dataModels[0]!.fields[0]!,
            first.dataModels[0]!.fields[1]!,
          ],
        },
      ],
      moduleGraph: {
        granularity: 'module',
        collapsedDepth: 2,
        nodes: [
          {
            ...first.moduleGraph.nodes[1]!,
            id: 'orders\\service',
            path: '.\\src\\orders',
          },
          {
            ...first.moduleGraph.nodes[0]!,
            id: 'orders\\routes',
            path: 'src\\orders\\',
          },
        ],
        edges: [
          {
            ...first.moduleGraph.edges[0]!,
            from: 'orders\\routes',
            to: 'orders\\service',
          },
        ],
      },
      metrics: { ...first.metrics },
    };

    const outputA = serializeSnapshot(first);
    const outputB = serializeSnapshot(reorderedWithWindowsPaths);

    expect(outputA).toBe(outputB);
    expect(outputA.endsWith('\n')).toBe(true);
    expect(outputA).not.toContain('\\\\');
    expect(JSON.parse(outputA).infra.envKeys).toEqual(['DATABASE_URL', 'REDIS_URL']);
  });
});

describe('CLI command wiring', () => {
  it('registers scan, diff, check, context, impact, init, and mcp subcommands', () => {
    const program = createProgram();
    const commandNames = program.commands.map((cmd) => cmd.name());
    expect(commandNames).toEqual(['scan', 'diff', 'check', 'context', 'impact', 'init', 'mcp']);
  });
});

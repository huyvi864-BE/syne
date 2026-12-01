import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildModuleGraph } from '../src/core/graph.js';
import { scanImports } from '../src/scanners/imports.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-imports-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('scanImports & module grouping', () => {
  it('resolves TS/JS relative, alias, dynamic, type, and require imports and groups by module', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await mkdir(path.join(root, 'src/domain'), { recursive: true });
    await mkdir(path.join(root, 'src/db'), { recursive: true });

    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@/*': ['src/*'],
          },
        },
      }),
    );

    await writeFile(
      path.join(root, 'src/api/orders.ts'),
      [
        "import { readFile } from 'node:fs/promises';",
        "import { z } from 'zod';",
        "import type { OrderEntity } from '../domain/order.js';",
        "import { createOrder } from '@/domain/service';",
        '// import { fake } from "../db/fake.js";',
        "const lazy = () => import('../db/client.js');",
        'export { z, readFile, lazy };',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/api/health.ts'),
      ["const express = require('express');", 'export const ping = () => express;'].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/domain/order.ts'),
      'export interface OrderEntity { id: string; }\n',
    );

    await writeFile(
      path.join(root, 'src/domain/service.ts'),
      [
        "import { db } from '../db/client.js';",
        "export * from './order.js';",
        'export const createOrder = () => db;',
      ].join('\n'),
    );

    await writeFile(path.join(root, 'src/db/client.ts'), 'export const db = {};\n');

    const files = [
      'src/api/orders.ts',
      'src/api/health.ts',
      'src/domain/order.ts',
      'src/domain/service.ts',
      'src/db/client.ts',
    ];

    const result = await scanImports({ rootDir: root, files });
    const ordersInfo = result.files.find((f) => f.file === 'src/api/orders.ts')!;

    expect(ordersInfo.externalPackages).toEqual(['zod']);
    expect(ordersInfo.imports).toEqual([
      {
        fromFile: 'src/api/orders.ts',
        specifier: '../db/client.js',
        resolvedFile: 'src/db/client.ts',
        kind: 'dynamic',
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: '../domain/order.js',
        resolvedFile: 'src/domain/order.ts',
        kind: 'type',
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: '@/domain/service',
        resolvedFile: 'src/domain/service.ts',
        kind: 'import',
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: 'node:fs/promises',
        resolvedFile: null,
        kind: 'import',
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: 'zod',
        resolvedFile: null,
        kind: 'import',
      },
    ]);

    const grouped = buildModuleGraph(result.files);
    expect(grouped.graph.nodes.map((n) => ({ id: n.id, files: n.files, layer: n.layer }))).toEqual([
      { id: 'src/api', files: 2, layer: 'api' },
      { id: 'src/db', files: 1, layer: 'data' },
      { id: 'src/domain', files: 2, layer: 'domain' },
    ]);
    expect(grouped.graph.edges).toEqual([
      { from: 'src/api', to: 'src/db', kind: 'dynamic', weight: 1 },
      { from: 'src/api', to: 'src/domain', kind: 'import', weight: 1 },
      { from: 'src/api', to: 'src/domain', kind: 'type', weight: 1 },
      { from: 'src/domain', to: 'src/db', kind: 'import', weight: 1 },
    ]);
  });

  it('extracts Python relative and absolute imports while filtering stdlib', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'app/api'), { recursive: true });
    await mkdir(path.join(root, 'app/services'), { recursive: true });
    await mkdir(path.join(root, 'app/db'), { recursive: true });

    await writeFile(path.join(root, 'app/__init__.py'), '');
    await writeFile(path.join(root, 'app/db/__init__.py'), '');
    await writeFile(path.join(root, 'app/db/models.py'), 'class Order:\n    pass\n');
    await writeFile(
      path.join(root, 'app/services/orders.py'),
      ['from ..db.models import Order', 'import json'].join('\n'),
    );
    await writeFile(
      path.join(root, 'app/api/routes.py'),
      [
        'import os',
        'from fastapi import APIRouter',
        'from app.services import orders',
        '# from app.db import models',
      ].join('\n'),
    );

    const files = [
      'app/__init__.py',
      'app/db/__init__.py',
      'app/db/models.py',
      'app/services/orders.py',
      'app/api/routes.py',
    ];

    const result = await scanImports({ rootDir: root, files });
    const apiRoutes = result.files.find((f) => f.file === 'app/api/routes.py')!;
    expect(apiRoutes.externalPackages).toEqual(['fastapi']);
    expect(apiRoutes.imports.find((i) => i.specifier === 'app.services.orders')?.resolvedFile).toBe(
      'app/services/orders.py',
    );

    const svcOrders = result.files.find((f) => f.file === 'app/services/orders.py')!;
    expect(svcOrders.imports.find((i) => i.specifier === '..db.models')?.resolvedFile).toBe(
      'app/db/models.py',
    );
  });
});

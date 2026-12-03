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
        line: 6,
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: '../domain/order.js',
        resolvedFile: 'src/domain/order.ts',
        kind: 'type',
        line: 3,
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: '@/domain/service',
        resolvedFile: 'src/domain/service.ts',
        kind: 'import',
        line: 4,
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: 'node:fs/promises',
        resolvedFile: null,
        kind: 'import',
        line: 1,
      },
      {
        fromFile: 'src/api/orders.ts',
        specifier: 'zod',
        resolvedFile: null,
        kind: 'import',
        line: 2,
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

  it('resolves extends, baseUrl, multi-target wildcard/exact paths, barrels, re-exports, and require', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/app'), { recursive: true });
    await mkdir(path.join(root, 'src/config'), { recursive: true });
    await mkdir(path.join(root, 'src/firebase'), { recursive: true });
    await mkdir(path.join(root, 'src/ui/button'), { recursive: true });
    await mkdir(path.join(root, 'src/shared/utils'), { recursive: true });
    await mkdir(path.join(root, 'src/legacy'), { recursive: true });
    await mkdir(path.join(root, 'src/types'), { recursive: true });

    await writeFile(
      path.join(root, 'tsconfig.base.json'),
      `{
        // Shared base config with JSONC comment
        "compilerOptions": {
          "baseUrl": "src",
          "paths": {
            "@/*": ["./*"],
            "@ui/*": ["ui/*", "shared/*"],
            "@config": ["config/env.ts"],
          },
        },
      }`,
    );

    await writeFile(
      path.join(root, 'tsconfig.json'),
      `{
        "extends": "./tsconfig.base.json",
        "compilerOptions": {
          /* Inherits baseUrl and paths while adding exact alias */
          "paths": {
            "@/*": ["./*", "shared/*"],
            "@ui/*": ["ui/*", "shared/*"],
            "@config": ["config/env.ts"],
            "@legacy": ["legacy/helper"],
          },
        },
      }`,
    );

    await writeFile(
      path.join(root, 'src/app/entry.ts'),
      [
        "import { env } from '@config';",
        "import { initFirebase } from 'firebase/config';",
        "import { Button } from '@ui/button';",
        "import { formatDate } from '@ui/utils';",
        "import type { UserDTO } from '@/types/user';",
        "const legacy = require('@legacy');",
        "export * from '@/reexport';",
        "export { Button as PrimaryButton } from '@ui/button';",
        'export { env, initFirebase, formatDate, legacy };',
        'export type { UserDTO };',
      ].join('\n'),
    );

    await writeFile(path.join(root, 'src/config/env.ts'), 'export const env = {};\n');
    await writeFile(path.join(root, 'src/firebase/config.ts'), 'export const initFirebase = () => {};\n');
    await writeFile(path.join(root, 'src/reexport.ts'), 'export const reexported = 1;\n');
    await writeFile(path.join(root, 'src/ui/button/index.tsx'), 'export const Button = () => null;\n');
    await writeFile(path.join(root, 'src/shared/utils/index.js'), 'export const formatDate = () => "";\n');
    await writeFile(path.join(root, 'src/legacy/helper.jsx'), 'export const legacy = true;\n');
    await writeFile(path.join(root, 'src/types/user.ts'), 'export interface UserDTO { id: string; }\n');

    const files = [
      'src/app/entry.ts',
      'src/config/env.ts',
      'src/firebase/config.ts',
      'src/reexport.ts',
      'src/ui/button/index.tsx',
      'src/shared/utils/index.js',
      'src/legacy/helper.jsx',
      'src/types/user.ts',
    ];

    const result = await scanImports({ rootDir: root, files });
    const entryInfo = result.files.find((f) => f.file === 'src/app/entry.ts')!;

    expect(entryInfo.externalPackages).toEqual([]);
    expect(result.unresolvedSpecifiers).toEqual([]);
    expect(entryInfo.imports).toEqual([
      {
        fromFile: 'src/app/entry.ts',
        specifier: '@/reexport',
        resolvedFile: 'src/reexport.ts',
        kind: 'import',
        line: 7,
      },
      {
        fromFile: 'src/app/entry.ts',
        specifier: '@/types/user',
        resolvedFile: 'src/types/user.ts',
        kind: 'type',
        line: 5,
      },
      {
        fromFile: 'src/app/entry.ts',
        specifier: '@config',
        resolvedFile: 'src/config/env.ts',
        kind: 'import',
        line: 1,
      },
      {
        fromFile: 'src/app/entry.ts',
        specifier: '@legacy',
        resolvedFile: 'src/legacy/helper.jsx',
        kind: 'import',
        line: 6,
      },
      {
        fromFile: 'src/app/entry.ts',
        specifier: '@ui/button',
        resolvedFile: 'src/ui/button/index.tsx',
        kind: 'import',
        line: 3,
      },
      {
        fromFile: 'src/app/entry.ts',
        specifier: '@ui/utils',
        resolvedFile: 'src/shared/utils/index.js',
        kind: 'import',
        line: 4,
      },
      {
        fromFile: 'src/app/entry.ts',
        specifier: 'firebase/config',
        resolvedFile: 'src/firebase/config.ts',
        kind: 'import',
        line: 2,
      },
    ]);
  });

  it('resolves NODE_PATH=. and implicit src/... imports while preserving declared external npm packages', async () => {
    const nodePathRoot = await makeTempRepo();
    await mkdir(path.join(nodePathRoot, 'src/firebase'), { recursive: true });
    await mkdir(path.join(nodePathRoot, 'src/auth'), { recursive: true });
    await mkdir(path.join(nodePathRoot, 'src/tasks'), { recursive: true });

    await writeFile(
      path.join(nodePathRoot, 'package.json'),
      JSON.stringify({
        name: 'node-path-app',
        dependencies: {
          firebase: '^4.1.3',
        },
        scripts: {
          build: 'cross-env NODE_PATH=. react-scripts build',
        },
      }),
    );
    await writeFile(
      path.join(nodePathRoot, 'src/firebase/index.js'),
      "import 'firebase/app';\nexport const firebaseAuth = {};\n",
    );
    await writeFile(
      path.join(nodePathRoot, 'src/auth/action-types.js'),
      "export const SIGN_OUT = 'SIGN_OUT';\n",
    );
    await writeFile(
      path.join(nodePathRoot, 'src/auth/actions.js'),
      [
        "import firebase from 'firebase';",
        "import { firebaseAuth } from 'src/firebase';",
        'export { firebase, firebaseAuth };',
      ].join('\n'),
    );
    await writeFile(
      path.join(nodePathRoot, 'src/tasks/reducer.js'),
      "import { SIGN_OUT } from 'src/auth/action-types';\nexport const tasksReducer = () => SIGN_OUT;\n",
    );

    const files = [
      'src/firebase/index.js',
      'src/auth/action-types.js',
      'src/auth/actions.js',
      'src/tasks/reducer.js',
    ];
    const result = await scanImports({ rootDir: nodePathRoot, files });
    const actionsInfo = result.files.find((f) => f.file === 'src/auth/actions.js')!;
    const firebaseInfo = result.files.find((f) => f.file === 'src/firebase/index.js')!;
    const tasksInfo = result.files.find((f) => f.file === 'src/tasks/reducer.js')!;

    expect(actionsInfo.externalPackages).toEqual(['firebase']);
    expect(actionsInfo.imports).toEqual([
      {
        fromFile: 'src/auth/actions.js',
        specifier: 'firebase',
        resolvedFile: null,
        kind: 'import',
        line: 1,
      },
      {
        fromFile: 'src/auth/actions.js',
        specifier: 'src/firebase',
        resolvedFile: 'src/firebase/index.js',
        kind: 'import',
        line: 2,
      },
    ]);
    expect(firebaseInfo.externalPackages).toEqual(['firebase']);
    expect(tasksInfo.imports).toEqual([
      {
        fromFile: 'src/tasks/reducer.js',
        specifier: 'src/auth/action-types',
        resolvedFile: 'src/auth/action-types.js',
        kind: 'import',
        line: 1,
      },
    ]);

    const implicitSrcRoot = await makeTempRepo();
    await mkdir(path.join(implicitSrcRoot, 'src/firebase'), { recursive: true });
    await mkdir(path.join(implicitSrcRoot, 'src/auth'), { recursive: true });
    await writeFile(
      path.join(implicitSrcRoot, 'package.json'),
      JSON.stringify({ name: 'implicit-src-app', dependencies: { firebase: '^4.1.3' } }),
    );
    await writeFile(path.join(implicitSrcRoot, 'src/firebase/index.js'), 'export const fb = 1;\n');
    await writeFile(
      path.join(implicitSrcRoot, 'src/auth/actions.js'),
      "import firebase from 'firebase';\nimport { fb } from 'src/firebase';\nexport { firebase, fb };\n",
    );

    const implicitResult = await scanImports({
      rootDir: implicitSrcRoot,
      files: ['src/firebase/index.js', 'src/auth/actions.js'],
    });
    const implicitActions = implicitResult.files.find((f) => f.file === 'src/auth/actions.js')!;
    expect(implicitActions.externalPackages).toEqual(['firebase']);
    expect(implicitActions.imports.find((i) => i.specifier === 'src/firebase')?.resolvedFile).toBe(
      'src/firebase/index.js',
    );
  });

  it('classifies inline { type Foo } and export { type Foo } without runtime bindings as type edges', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/a'), { recursive: true });
    await mkdir(path.join(root, 'src/b'), { recursive: true });

    await writeFile(
      path.join(root, 'src/b/types.ts'),
      'export interface User { id: string; }\nexport interface Role { name: string; }\nexport const helper = 1;\n',
    );
    await writeFile(
      path.join(root, 'src/b/mixed.ts'),
      'export interface MixType { ok: boolean; }\nexport const mixVal = 42;\n',
    );
    await writeFile(
      path.join(root, 'src/b/reexport.ts'),
      'export interface ReType { flag: boolean; }\n',
    );
    await writeFile(
      path.join(root, 'src/a/consumer.ts'),
      [
        "import { type User, type Role as UserRole } from '../b/types.js';",
        "import { type MixType, mixVal } from '../b/mixed.js';",
        "export { type ReType } from '../b/reexport.js';",
        'export type Local = User | UserRole | MixType | ReType;',
        'export const out = mixVal;',
      ].join('\n'),
    );

    const res = await scanImports({
      rootDir: root,
      files: ['src/a/consumer.ts', 'src/b/types.ts', 'src/b/mixed.ts', 'src/b/reexport.ts'],
    });
    const consumer = res.files.find((f) => f.file === 'src/a/consumer.ts')!;
    expect(consumer.imports).toEqual([
      {
        fromFile: 'src/a/consumer.ts',
        specifier: '../b/mixed.js',
        resolvedFile: 'src/b/mixed.ts',
        kind: 'import',
        line: 2,
      },
      {
        fromFile: 'src/a/consumer.ts',
        specifier: '../b/reexport.js',
        resolvedFile: 'src/b/reexport.ts',
        kind: 'type',
        line: 3,
      },
      {
        fromFile: 'src/a/consumer.ts',
        specifier: '../b/types.js',
        resolvedFile: 'src/b/types.ts',
        kind: 'type',
        line: 1,
      },
    ]);
  });
});

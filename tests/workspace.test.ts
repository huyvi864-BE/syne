import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveModuleInfo,
  discoverWorkspaces,
  scanImports,
  scanInfra,
  scanRepository,
  serializeSnapshot,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-ws-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('monorepo workspace discovery & cross-package imports', () => {
  it('discovers workspaces from pnpm-workspace.yaml (including negations) and package.json formats', async () => {
    const pnpmRoot = await makeTempRepo();
    await mkdir(path.join(pnpmRoot, 'apps/web'), { recursive: true });
    await mkdir(path.join(pnpmRoot, 'apps/ignored-app'), { recursive: true });
    await mkdir(path.join(pnpmRoot, 'packages/ui'), { recursive: true });

    await writeFile(
      path.join(pnpmRoot, 'pnpm-workspace.yaml'),
      ['packages:', '  - "apps/*"', '  - "!apps/ignored-app"', '  - "packages/*"'].join('\n'),
    );
    await writeFile(path.join(pnpmRoot, 'apps/web/package.json'), JSON.stringify({ name: '@acme/web' }));
    await writeFile(
      path.join(pnpmRoot, 'apps/ignored-app/package.json'),
      JSON.stringify({ name: '@acme/ignored' }),
    );
    await writeFile(path.join(pnpmRoot, 'packages/ui/package.json'), JSON.stringify({ name: '@acme/ui' }));

    const pnpmWs = await discoverWorkspaces(pnpmRoot);
    expect(pnpmWs.isMonorepo).toBe(true);
    expect(pnpmWs.workspaces.map((w) => ({ name: w.name, path: w.path }))).toEqual([
      { name: '@acme/ui', path: 'packages/ui' },
      { name: '@acme/web', path: 'apps/web' },
    ]);

    const yarnRoot = await makeTempRepo();
    await mkdir(path.join(yarnRoot, 'packages/core'), { recursive: true });
    await writeFile(
      path.join(yarnRoot, 'package.json'),
      JSON.stringify({
        name: 'yarn-mono',
        workspaces: { packages: ['packages/*'] },
      }),
    );
    await writeFile(
      path.join(yarnRoot, 'packages/core/package.json'),
      JSON.stringify({ name: '@yarn/core' }),
    );

    const yarnWs = await discoverWorkspaces(yarnRoot);
    expect(yarnWs.isMonorepo).toBe(true);
    expect(yarnWs.workspaces.map((w) => ({ name: w.name, path: w.path }))).toEqual([
      { name: '@yarn/core', path: 'packages/core' },
    ]);
  });

  it('resolves cross-package imports, subpath exports, per-workspace tsconfig aliases, and root fallback', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'apps/web/src/lib'), { recursive: true });
    await mkdir(path.join(root, 'packages/ui/src/components'), { recursive: true });
    await mkdir(path.join(root, 'packages/shared/src'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'acme-mono',
        private: true,
        workspaces: ['apps/*', 'packages/*'],
      }),
    );

    // Root tsconfig used as fallback by packages/shared (which has no local tsconfig.json)
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@root-helper/*': ['packages/shared/src/*'],
          },
        },
      }),
    );

    await writeFile(
      path.join(root, 'apps/web/package.json'),
      JSON.stringify({
        name: '@acme/web',
        dependencies: { '@acme/ui': 'workspace:*', '@acme/shared': 'workspace:*', react: '^19.0.0' },
      }),
    );
    await writeFile(
      path.join(root, 'apps/web/tsconfig.json'),
      `{
        // App-local @/* points to apps/web/src/*
        "compilerOptions": {
          "paths": {
            "@/*": ["./src/*"],
          },
        },
      }`,
    );

    await writeFile(
      path.join(root, 'packages/ui/package.json'),
      JSON.stringify({
        name: '@acme/ui',
        main: './dist/index.js',
        exports: {
          '.': { import: './dist/index.js' },
          './button': './dist/components/button.js',
        },
      }),
    );
    await writeFile(
      path.join(root, 'packages/ui/tsconfig.json'),
      `{
        // Package-local @/* points to packages/ui/src/* (not apps/web/src/*)
        "compilerOptions": {
          "paths": {
            "@/*": ["./src/*"],
          },
        },
      }`,
    );

    await writeFile(
      path.join(root, 'packages/shared/package.json'),
      JSON.stringify({
        name: '@acme/shared',
        main: './src/index.ts',
      }),
    );

    await writeFile(path.join(root, 'apps/web/src/lib/date.ts'), 'export const fmt = () => "now";\n');
    await writeFile(
      path.join(root, 'apps/web/src/index.ts'),
      [
        "import React from 'react';",
        "import { fmt } from '@/lib/date';",
        "import { Card } from '@acme/ui';",
        "import { Button } from '@acme/ui/button';",
        "import { logger } from '@acme/shared';",
        'export { React, fmt, Card, Button, logger };',
      ].join('\n'),
    );

    await writeFile(path.join(root, 'packages/ui/src/tokens.ts'), 'export const spacing = 8;\n');
    await writeFile(
      path.join(root, 'packages/ui/src/components/button.tsx'),
      "import { spacing } from '@/tokens';\nexport const Button = () => spacing;\n",
    );
    await writeFile(
      path.join(root, 'packages/ui/src/index.ts'),
      "export { Button as Card } from '@/components/button';\n",
    );

    await writeFile(path.join(root, 'packages/shared/src/logger.ts'), 'export const logger = console;\n');
    await writeFile(
      path.join(root, 'packages/shared/src/index.ts'),
      "export { logger } from '@root-helper/logger';\n",
    );

    const files = [
      'apps/web/src/lib/date.ts',
      'apps/web/src/index.ts',
      'packages/ui/src/tokens.ts',
      'packages/ui/src/components/button.tsx',
      'packages/ui/src/index.ts',
      'packages/shared/src/logger.ts',
      'packages/shared/src/index.ts',
    ];

    const importRes = await scanImports({ rootDir: root, files });
    const webEntry = importRes.files.find((f) => f.file === 'apps/web/src/index.ts')!;
    expect(webEntry.externalPackages).toEqual(['react']);
    expect(webEntry.imports).toEqual([
      {
        fromFile: 'apps/web/src/index.ts',
        specifier: '@/lib/date',
        resolvedFile: 'apps/web/src/lib/date.ts',
        kind: 'import',
        line: 2,
      },
      {
        fromFile: 'apps/web/src/index.ts',
        specifier: '@acme/shared',
        resolvedFile: 'packages/shared/src/index.ts',
        kind: 'import',
        line: 5,
      },
      {
        fromFile: 'apps/web/src/index.ts',
        specifier: '@acme/ui',
        resolvedFile: 'packages/ui/src/index.ts',
        kind: 'import',
        line: 3,
      },
      {
        fromFile: 'apps/web/src/index.ts',
        specifier: '@acme/ui/button',
        resolvedFile: 'packages/ui/src/components/button.tsx',
        kind: 'import',
        line: 4,
      },
      {
        fromFile: 'apps/web/src/index.ts',
        specifier: 'react',
        resolvedFile: null,
        kind: 'import',
        line: 1,
      },
    ]);

    const uiButton = importRes.files.find((f) => f.file === 'packages/ui/src/components/button.tsx')!;
    expect(uiButton.imports[0]?.resolvedFile).toBe('packages/ui/src/tokens.ts');

    const sharedIdx = importRes.files.find((f) => f.file === 'packages/shared/src/index.ts')!;
    expect(sharedIdx.imports[0]?.resolvedFile).toBe('packages/shared/src/logger.ts');

    const snapshot = await scanRepository(root);
    expect(snapshot.workspaces).toEqual([
      { name: '@acme/shared', path: 'packages/shared' },
      { name: '@acme/ui', path: 'packages/ui' },
      { name: '@acme/web', path: 'apps/web' },
    ]);
    expect(snapshot.moduleGraph.edges).toEqual([
      { from: 'apps/web', to: 'packages/shared', kind: 'import', weight: 1 },
      { from: 'apps/web', to: 'packages/ui', kind: 'import', weight: 2 },
    ]);

    const serializedA = serializeSnapshot(snapshot);
    const serializedB = serializeSnapshot(await scanRepository(root));
    expect(serializedA).toBe(serializedB);
  });

  it('omits workspaces from snapshot on single-repository projects', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'single-app' }));
    await writeFile(path.join(root, 'src/index.ts'), 'export const ok = true;\n');

    const snapshot = await scanRepository(root);
    expect(snapshot.workspaces).toBeUndefined();
    expect(JSON.parse(serializeSnapshot(snapshot)).workspaces).toBeUndefined();
  });

  it('preserves monorepo submodule granularity at maxDepth >= 3 and collects sub-package entryPoints', async () => {
    expect(deriveModuleInfo('apps/web/src/app/orders/page.tsx', 2)).toEqual({
      id: 'apps/web',
      path: 'apps/web',
    });
    expect(deriveModuleInfo('apps/web/src/app/orders/page.tsx', 3)).toEqual({
      id: 'apps/web/src/app',
      path: 'apps/web/src/app',
    });
    expect(deriveModuleInfo('packages/ui/src/components/button.tsx', 3)).toEqual({
      id: 'packages/ui/src/components',
      path: 'packages/ui/src/components',
    });

    const root = await makeTempRepo();
    await mkdir(path.join(root, 'packages/db/src'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'root-mono', private: true, workspaces: ['packages/*'] }),
    );
    await writeFile(
      path.join(root, 'packages/db/package.json'),
      JSON.stringify({ name: '@mono/db', main: './src/index.ts' }),
    );
    await writeFile(path.join(root, 'packages/db/src/index.ts'), 'export const db = 1;\n');

    const infra = await scanInfra({
      rootDir: root,
      files: ['package.json', 'packages/db/package.json', 'packages/db/src/index.ts'],
    });
    expect(infra.entryPoints).toEqual(['packages/db/src/index.ts']);
  });
});

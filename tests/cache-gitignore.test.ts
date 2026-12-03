import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createScanFileCache,
  discoverRepoFiles,
  scanRepositoryWithDetails,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-cache-gitignore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ScanFileCache & .gitignore safety', () => {
  it('reads each discovered file from disk at most once across all 4 scanners', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await mkdir(path.join(root, 'src/db'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'cache-app', dependencies: { express: '^4.21.0' } }),
    );
    await writeFile(path.join(root, '.env.example'), 'DATABASE_URL=postgres://\n');
    await writeFile(
      path.join(root, 'src/db/models.ts'),
      'export const queryUsers = () => [];\n',
    );
    await writeFile(
      path.join(root, 'src/api/users.ts'),
      [
        "import { Router } from 'express';",
        "import { queryUsers } from '../db/models.js';",
        'const app = Router();',
        "app.get('/users', queryUsers);",
      ].join('\n'),
    );

    const cache = createScanFileCache(root);
    expect(await cache.readJsStripped('src/api/users.ts')).toContain("app.get('/users'");
    expect(await cache.readText('src/api/users.ts')).toContain("app.get('/users'");
    expect(cache.diskReads).toBe(1);

    const files = await discoverRepoFiles(root);
    const { diskReads, snapshot } = await scanRepositoryWithDetails(root);
    expect(snapshot.metrics.routes).toBe(1);
    expect(diskReads).toBeLessThanOrEqual(files.length);
  });

  it('honors .gitignore patterns while still scanning .env.example and blocking real .env secrets', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/core'), { recursive: true });
    await mkdir(path.join(root, 'generated-out'), { recursive: true });

    await writeFile(
      path.join(root, '.gitignore'),
      ['# generated output', 'generated-out/', '*.bak.ts', '.env*'].join('\n'),
    );
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'gitignore-app' }));
    await writeFile(path.join(root, '.env'), 'TOP_SECRET=do_not_read\n');
    await writeFile(path.join(root, '.env.local'), 'LOCAL_SECRET=do_not_read\n');
    await writeFile(path.join(root, '.env.example'), 'PUBLIC_API_KEY=placeholder\n');
    await writeFile(path.join(root, 'src/core/app.ts'), 'export const ok = true;\n');
    await writeFile(path.join(root, 'src/core/temp.bak.ts'), 'export const bak = true;\n');
    await writeFile(path.join(root, 'generated-out/gen.ts'), 'export const gen = 1;\n');

    const files = await discoverRepoFiles(root);
    expect(files).toContain('.env.example');
    expect(files).toContain('src/core/app.ts');
    expect(files).not.toContain('.env');
    expect(files).not.toContain('.env.local');
    expect(files).not.toContain('src/core/temp.bak.ts');
    expect(files).not.toContain('generated-out/gen.ts');

    const { snapshot } = await scanRepositoryWithDetails(root);
    expect(snapshot.infra.envKeys).toEqual(['PUBLIC_API_KEY']);
  });
});

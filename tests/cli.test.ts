import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../src/cli.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-cli-'));
  tempDirs.push(dir);
  return dir;
}

async function runCliCommand(args: string[]): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    logs.push(parts.map(String).join(' '));
  });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    errs.push(parts.map(String).join(' '));
  });

  process.exitCode = undefined;
  try {
    const program = createProgram();
    await program.parseAsync(['node', 'syne', ...args]);
    const exitCode = Number(process.exitCode ?? 0);
    return {
      stdout: logs.join('\n'),
      stderr: errs.join('\n'),
      exitCode,
    };
  } finally {
    process.exitCode = undefined;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

afterEach(async () => {
  process.exitCode = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('CLI commands end-to-end', () => {
  it('scan writes byte-identical .syne/snapshot.json and ARCHITECTURE.md', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await mkdir(path.join(root, 'src/domain'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'cli-test-app', dependencies: { express: '^4.21.0' } }),
    );
    await writeFile(
      path.join(root, 'src/domain/orders.ts'),
      'export const listOrders = () => [];\n',
    );
    await writeFile(
      path.join(root, 'src/api/orders.ts'),
      [
        "import { Router } from 'express';",
        "import { listOrders } from '../domain/orders.js';",
        'const router = Router();',
        'router.get("/orders", listOrders);',
      ].join('\n'),
    );

    const run1 = await runCliCommand(['scan', root]);
    expect(run1.exitCode).toBe(0);
    const snap1 = await readFile(path.join(root, '.syne/snapshot.json'), 'utf8');
    const doc1 = await readFile(path.join(root, 'ARCHITECTURE.md'), 'utf8');
    expect(doc1).toContain('## 1. System Container Diagram');
    expect(doc1).toContain('## 2. Module Dependency Graph');

    const run2 = await runCliCommand(['scan', root]);
    expect(run2.exitCode).toBe(0);
    const snap2 = await readFile(path.join(root, '.syne/snapshot.json'), 'utf8');
    expect(snap1).toBe(snap2);
  });

  it('diff returns exitCode 0 when clean and exitCode 1 on breaking drift', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'drift-cli', dependencies: { express: '^4.21.0' } }),
    );
    await writeFile(
      path.join(root, 'src/api/routes.ts'),
      [
        "import { Router } from 'express';",
        'const router = Router();',
        'router.get("/health", () => {});',
        'router.post("/orders", () => {});',
      ].join('\n'),
    );

    await runCliCommand(['scan', root]);
    const cleanDiff = await runCliCommand(['diff', root]);
    expect(cleanDiff.exitCode).toBe(0);
    expect(cleanDiff.stdout).toContain('CLEAN');

    // Remove POST /orders -> Breaking Drift
    await writeFile(
      path.join(root, 'src/api/routes.ts'),
      [
        "import { Router } from 'express';",
        'const router = Router();',
        'router.get("/health", () => {});',
      ].join('\n'),
    );

    const breakingDiff = await runCliCommand(['diff', root]);
    expect(breakingDiff.exitCode).toBe(1);
    expect(breakingDiff.stdout).toContain('BREAKING');
  });

  it('check fails with exitCode 1 on circular dependencies and context extracts compact slice', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/alpha'), { recursive: true });
    await mkdir(path.join(root, 'src/beta'), { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'cycle-cli' }));
    await writeFile(
      path.join(root, 'src/alpha/index.ts'),
      "import { b } from '../beta/index.js'; export const a = () => b;\n",
    );
    await writeFile(
      path.join(root, 'src/beta/index.ts'),
      "import { a } from '../alpha/index.js'; export const b = () => a;\n",
    );

    await runCliCommand(['scan', root]);
    const checkRes = await runCliCommand(['check', root]);
    expect(checkRes.exitCode).toBe(1);
    expect(checkRes.stdout).toContain('no-circular-deps');

    const ctxRes = await runCliCommand(['context', 'alpha', root]);
    expect(ctxRes.exitCode).toBe(0);
    expect(ctxRes.stdout).toContain('src/alpha');
    expect(ctxRes.stdout).toContain('src/beta');
    expect(ctxRes.stdout.length).toBeLessThanOrEqual(800 * 4);
  });

  it('init auto-scans repository by default (and skips scan with --no-scan), and scan supports --group-by workspace & context --live', async () => {
    const repoA = await makeTempRepo();
    await mkdir(path.join(repoA, 'src/domain'), { recursive: true });
    await writeFile(path.join(repoA, 'package.json'), JSON.stringify({ name: 'init-autoscan' }));
    await writeFile(path.join(repoA, 'src/domain/order.ts'), 'export const order = 1;\n');

    const initAuto = await runCliCommand(['init', repoA, '--agent', 'codex', '--yes', '--json']);
    expect(initAuto.exitCode).toBe(0);
    const parsedAuto = JSON.parse(initAuto.stdout);
    expect(parsedAuto.initialScan.modules).toBe(1);
    const autoSnap = await readFile(path.join(repoA, '.syne/snapshot.json'), 'utf8');
    const autoDoc = await readFile(path.join(repoA, 'ARCHITECTURE.md'), 'utf8');
    expect(autoSnap).toContain('src/domain');
    expect(autoDoc).toContain('## 1. System Container Diagram');

    const repoB = await makeTempRepo();
    await mkdir(path.join(repoB, 'src/domain'), { recursive: true });
    await writeFile(path.join(repoB, 'package.json'), JSON.stringify({ name: 'init-noscan' }));
    await writeFile(path.join(repoB, 'src/domain/order.ts'), 'export const order = 1;\n');

    const initNoScan = await runCliCommand([
      'init',
      repoB,
      '--agent',
      'codex',
      '--yes',
      '--no-scan',
    ]);
    expect(initNoScan.exitCode).toBe(0);
    await expect(readFile(path.join(repoB, '.syne/snapshot.json'), 'utf8')).rejects.toThrow();

    // Verify scan --group-by workspace + context --live pick up newly created module without rescanning to disk.
    await mkdir(path.join(repoA, 'packages/core/src'), { recursive: true });
    await writeFile(
      path.join(repoA, 'package.json'),
      JSON.stringify({ name: 'ws-cli', private: true, workspaces: ['packages/*'] }),
    );
    await writeFile(
      path.join(repoA, 'packages/core/package.json'),
      JSON.stringify({ name: '@ws/core', main: './src/index.ts' }),
    );
    await writeFile(path.join(repoA, 'packages/core/src/index.ts'), 'export const core = 1;\n');

    const wsScan = await runCliCommand(['scan', repoA, '--group-by', 'workspace']);
    expect(wsScan.exitCode).toBe(0);
    const wsDoc = await readFile(path.join(repoA, 'ARCHITECTURE.md'), 'utf8');
    expect(wsDoc).toContain('@ws/core (packages/core)');

    await mkdir(path.join(repoA, 'packages/billing/src'), { recursive: true });
    await writeFile(
      path.join(repoA, 'packages/billing/src/invoice.ts'),
      'export const invoice = 2;\n',
    );
    const liveCtx = await runCliCommand(['context', 'packages/billing', repoA, '--live']);
    expect(liveCtx.exitCode).toBe(0);
    expect(liveCtx.stdout).toContain('packages/billing');
  });
});

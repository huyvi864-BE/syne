import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProgram,
  formatInitResult,
  inferInitialSyneConfig,
  runInit,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-init-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('syne init 1-touch onboarding', () => {
  it('generates syne.config.json, copies skills/rules for all agents, respects --force, and emits MCP config', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/components'), { recursive: true });
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await mkdir(path.join(root, 'src/db'), { recursive: true });

    const first = await runInit({ rootDir: root, agent: 'all', yes: true });
    expect(first.agents).toEqual(['antigravity', 'claude', 'cursor', 'codex']);
    expect(first.suggestedConfig.layers).toEqual({
      ui: ['src/components/**'],
      api: ['src/api/**'],
      db: ['src/db/**'],
    });

    const paths = first.files.map((f) => `${f.path}:${f.status}`);
    expect(paths).toEqual([
      '.agents/skills/syne/SKILL.md:created',
      '.agents/skills/syne/references/adr-template.md:created',
      '.claude/skills/syne/SKILL.md:created',
      '.claude/skills/syne/references/adr-template.md:created',
      '.codex/skills/syne/SKILL.md:created',
      '.codex/skills/syne/references/adr-template.md:created',
      '.cursor/rules/syne.mdc:created',
      'syne.config.json:created',
    ]);

    const mcpObj = JSON.parse(first.mcpConfigJson);
    expect(mcpObj).toEqual({
      mcpServers: {
        syne: {
          command: 'npx',
          args: ['-y', 'syne-cli', 'mcp'],
        },
      },
    });

    const antigravitySkill = await readFile(
      path.join(root, '.agents/skills/syne/SKILL.md'),
      'utf8',
    );
    expect(antigravitySkill).toContain('syne_impact');
    expect(antigravitySkill).toContain('syne_context');
    expect(antigravitySkill).toContain('syne_check');

    const cursorRule = await readFile(path.join(root, '.cursor/rules/syne.mdc'), 'utf8');
    expect(cursorRule).toContain('alwaysApply: false');
    expect(cursorRule).toContain('syne_impact');

    // Re-running without --force must NOT overwrite customized files.
    await writeFile(path.join(root, 'syne.config.json'), '{"ignore":["custom/**"]}\n');
    const second = await runInit({ rootDir: root, agent: 'all', yes: true });
    expect(second.files.every((f) => f.status === 'skipped')).toBe(true);
    expect(await readFile(path.join(root, 'syne.config.json'), 'utf8')).toBe(
      '{"ignore":["custom/**"]}\n',
    );

    // Passing --force overwrites safely.
    const forced = await runInit({ rootDir: root, agent: 'antigravity', yes: true, force: true });
    expect(forced.files.map((f) => f.status)).toEqual([
      'overwritten',
      'overwritten',
      'overwritten',
    ]);
  });

  it('infers monorepo workspace layers and renders formatted output cleanly via CLI', async () => {
    const monoRoot = await makeTempRepo();
    await mkdir(path.join(monoRoot, 'apps/web'), { recursive: true });
    await mkdir(path.join(monoRoot, 'packages/ui'), { recursive: true });
    await mkdir(path.join(monoRoot, 'packages/db'), { recursive: true });
    await writeFile(
      path.join(monoRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - "apps/*"\n  - "packages/*"\n',
    );
    await writeFile(path.join(monoRoot, 'apps/web/package.json'), '{"name":"@acme/web"}');
    await writeFile(path.join(monoRoot, 'packages/ui/package.json'), '{"name":"@acme/ui"}');
    await writeFile(path.join(monoRoot, 'packages/db/package.json'), '{"name":"@acme/db"}');

    const cfg = await inferInitialSyneConfig(monoRoot);
    expect(cfg.layers).toEqual({
      app: ['apps/web/**'],
      ui: ['packages/ui/**'],
      db: ['packages/db/**'],
    });

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(' '));
    });
    process.exitCode = undefined;
    try {
      await createProgram().parseAsync(['node', 'syne', 'init', monoRoot, '--agent', 'claude', '--yes']);
      expect(Number(process.exitCode ?? 0)).toBe(0);
    } finally {
      spy.mockRestore();
      process.exitCode = undefined;
    }

    const terminalOut = logs.join('\n');
    expect(terminalOut).toContain('syne init');
    expect(terminalOut).toContain('.claude/skills/syne/SKILL.md');
    expect(terminalOut).toContain('"syne-cli"');

    const formattedJson = formatInitResult(
      await runInit({ rootDir: monoRoot, agent: 'cursor', yes: true }),
      { json: true },
    );
    expect(JSON.parse(formattedJson).agents).toEqual(['cursor']);
  });
});

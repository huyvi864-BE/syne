import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { type SyneConfig } from '../config/load.js';
import { compareAscii, normalizePosixPath } from '../schema/snapshot.js';
import { discoverWorkspaces } from '../scanners/workspace.js';

export type AgentKind = 'antigravity' | 'claude' | 'cursor' | 'codex';
export type AgentOption = AgentKind | 'all';

export interface InitFileAction {
  path: string;
  status: 'created' | 'overwritten' | 'skipped';
}

export interface InitOptions {
  rootDir: string;
  agent?: AgentOption;
  yes?: boolean;
  force?: boolean;
}

export interface InitResult {
  rootDir: string;
  agents: AgentKind[];
  files: InitFileAction[];
  suggestedConfig: SyneConfig;
  mcpConfigJson: string;
}

const VALID_AGENTS: readonly AgentKind[] = ['antigravity', 'claude', 'cursor', 'codex'];

const MCP_SNIPPET = {
  mcpServers: {
    syne: {
      command: 'npx',
      args: ['-y', 'syne-cli', 'mcp'],
    },
  },
};

export const DEFAULT_MCP_CONFIG_JSON = `${JSON.stringify(MCP_SNIPPET, null, 2)}\n`;

async function isDirectory(absPath: string): Promise<boolean> {
  try {
    return (await stat(absPath)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    return (await stat(absPath)).isFile();
  } catch {
    return false;
  }
}

function parseAgentChoice(raw: string): AgentKind[] {
  const clean = raw.trim().toLowerCase();
  if (!clean) return [];
  if (clean === 'all') return [...VALID_AGENTS];
  if ((VALID_AGENTS as readonly string[]).includes(clean)) {
    return [clean as AgentKind];
  }
  throw new Error(
    `Unsupported agent "${raw}". Expected one of: antigravity, claude, cursor, codex, all.`,
  );
}

async function detectExistingAgents(rootDir: string): Promise<AgentKind[]> {
  const detected: AgentKind[] = [];
  if (
    (await isDirectory(path.join(rootDir, '.agents'))) ||
    (await isDirectory(path.join(rootDir, '.gemini')))
  ) {
    detected.push('antigravity');
  }
  if (await isDirectory(path.join(rootDir, '.claude'))) detected.push('claude');
  if (await isDirectory(path.join(rootDir, '.cursor'))) detected.push('cursor');
  if (await isDirectory(path.join(rootDir, '.codex'))) detected.push('codex');
  return detected;
}

async function resolveInitAgents(
  rootDir: string,
  options: InitOptions,
): Promise<AgentKind[]> {
  if (options.agent) {
    return parseAgentChoice(options.agent);
  }

  const detected = await detectExistingAgents(rootDir);
  if (options.yes || !process.stdin.isTTY || !process.stdout.isTTY) {
    return detected.length > 0 ? detected : ['antigravity'];
  }

  const defaultChoice = detected.length === 1 ? detected[0]! : detected.length > 1 ? 'all' : 'antigravity';
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `Select AI agent target [antigravity/claude/cursor/codex/all] (default: ${defaultChoice}): `,
    );
    const trimmed = answer.trim();
    if (!trimmed) {
      return detected.length > 0 ? detected : ['antigravity'];
    }
    return parseAgentChoice(trimmed);
  } finally {
    rl.close();
  }
}

/** Suggests a starter syne.config.json aligned with the current repository directories/workspaces. */
export async function inferInitialSyneConfig(rootDir: string): Promise<SyneConfig> {
  const wsMap = await discoverWorkspaces(rootDir);
  const layers: Record<string, string[]> = {};

  if (wsMap.isMonorepo) {
    const appPatterns: string[] = [];
    const uiPatterns: string[] = [];
    const dbPatterns: string[] = [];
    const sharedPatterns: string[] = [];

    for (const ws of wsMap.workspaces) {
      const wsPath = normalizePosixPath(ws.path);
      const pattern = `${wsPath}/**`;
      const lower = `${ws.name} ${wsPath}`.toLowerCase();

      if (/(?:^|\/)(?:apps?)\//.test(wsPath)) {
        appPatterns.push(pattern);
      } else if (/(?:^|[-/_])(ui|components|design)(?:$|[-/_])/.test(lower)) {
        uiPatterns.push(pattern);
      } else if (/(?:^|[-/_])(db|database|prisma|drizzle|data)(?:$|[-/_])/.test(lower)) {
        dbPatterns.push(pattern);
      } else {
        sharedPatterns.push(pattern);
      }
    }

    if (appPatterns.length > 0) layers.app = [...new Set(appPatterns)].sort(compareAscii);
    if (uiPatterns.length > 0) layers.ui = [...new Set(uiPatterns)].sort(compareAscii);
    if (dbPatterns.length > 0) layers.db = [...new Set(dbPatterns)].sort(compareAscii);
    if (sharedPatterns.length > 0) layers.shared = [...new Set(sharedPatterns)].sort(compareAscii);
  } else {
    const layerCandidates: Array<[string, string[]]> = [
      ['ui', ['src/components', 'src/ui', 'components', 'app', 'src/app', 'pages', 'src/pages']],
      ['api', ['src/api', 'src/routes', 'src/controllers', 'api', 'routes']],
      ['domain', ['src/domain', 'src/core', 'src/services', 'domain', 'core', 'services']],
      ['db', ['src/db', 'src/models', 'src/schema', 'prisma', 'db', 'models']],
      ['infra', ['src/infra', 'src/config', 'infra']],
      ['shared', ['src/shared', 'src/lib', 'src/utils', 'shared', 'lib']],
    ];

    for (const [layerName, dirs] of layerCandidates) {
      const matched: string[] = [];
      for (const dir of dirs) {
        if (await isDirectory(path.join(rootDir, dir))) {
          matched.push(`${normalizePosixPath(dir)}/**`);
        }
      }
      if (matched.length > 0) {
        layers[layerName] = [...new Set(matched)].sort(compareAscii);
      }
    }
  }

  if (Object.keys(layers).length === 0) {
    layers.ui = ['src/components/**'];
    layers.domain = ['src/domain/**'];
    layers.db = ['src/db/**'];
  }

  return {
    ignore: [],
    thresholds: {
      maxFanIn: 8,
      maxOut: 10,
      snapshotBudgetKb: 15,
    },
    layers,
    rules: {
      forbiddenImports: [],
    },
  };
}

async function resolveBundledSkillDir(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../skill'),
    path.resolve(here, '../../skill'),
    path.resolve(here, '../../../skill'),
  ];

  for (const dir of candidates) {
    if (await fileExists(path.join(dir, 'SKILL.md'))) {
      return dir;
    }
  }

  throw new Error('Could not locate bundled syne skill templates.');
}

function buildCursorRuleContent(skillMarkdown: string): string {
  const body = skillMarkdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trimStart();
  const adjustedBody = body.replace(
    /\[references\/adr-template\.md\]\(\.\/references\/adr-template\.md\)/g,
    'your `docs/adr/` template',
  );
  return [
    '---',
    'description: Architecture context, blast radius (syne impact), and drift checks via syne MCP & CLI',
    'globs:',
    'alwaysApply: false',
    '---',
    '',
    adjustedBody.trimEnd(),
    '',
  ].join('\n');
}

async function writeFileSafely(
  rootDir: string,
  relPath: string,
  content: string,
  force: boolean,
): Promise<InitFileAction> {
  const normPath = normalizePosixPath(relPath);
  const absPath = path.join(rootDir, normPath);
  const exists = await fileExists(absPath);

  if (exists && !force) {
    return { path: normPath, status: 'skipped' };
  }

  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, content, 'utf8');
  return {
    path: normPath,
    status: exists ? 'overwritten' : 'created',
  };
}

/** Runs 1-touch project onboarding: creates syne.config.json, installs agent skills/rules, and emits MCP config. */
export async function runInit(options: InitOptions): Promise<InitResult> {
  const rootDir = path.resolve(options.rootDir);
  const force = Boolean(options.force);
  const agents = await resolveInitAgents(rootDir, options);
  const suggestedConfig = await inferInitialSyneConfig(rootDir);

  const skillDir = await resolveBundledSkillDir();
  const [skillMd, adrTemplate] = await Promise.all([
    readFile(path.join(skillDir, 'SKILL.md'), 'utf8'),
    readFile(path.join(skillDir, 'references', 'adr-template.md'), 'utf8'),
  ]);

  const files: InitFileAction[] = [];
  files.push(
    await writeFileSafely(
      rootDir,
      'syne.config.json',
      `${JSON.stringify(suggestedConfig, null, 2)}\n`,
      force,
    ),
  );

  const skillRootByAgent: Record<Exclude<AgentKind, 'cursor'>, string> = {
    antigravity: '.agents/skills/syne',
    claude: '.claude/skills/syne',
    codex: '.codex/skills/syne',
  };

  for (const agent of agents) {
    if (agent === 'cursor') {
      files.push(
        await writeFileSafely(
          rootDir,
          '.cursor/rules/syne.mdc',
          buildCursorRuleContent(skillMd),
          force,
        ),
      );
      continue;
    }

    const baseDir = skillRootByAgent[agent];
    files.push(await writeFileSafely(rootDir, `${baseDir}/SKILL.md`, skillMd, force));
    files.push(
      await writeFileSafely(
        rootDir,
        `${baseDir}/references/adr-template.md`,
        adrTemplate,
        force,
      ),
    );
  }

  files.sort((a, b) => compareAscii(a.path, b.path));

  return {
    rootDir,
    agents,
    files,
    suggestedConfig,
    mcpConfigJson: DEFAULT_MCP_CONFIG_JSON,
  };
}

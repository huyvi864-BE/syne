import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadEffectiveConfig } from '../config/load.js';
import { diffSnapshots } from '../core/drift.js';
import {
  extractContext,
  findMatchingFileModule,
  scanRepository,
} from '../core/graph.js';
import { analyzeImpact } from '../core/impact.js';
import { evaluateRules } from '../core/rules.js';
import { renderArchitectureDoc } from '../renderers/mermaid.js';
import {
  computeHealthScore,
  formatContextBundle,
  formatImpactReport,
} from '../renderers/terminal.js';
import {
  compareAscii,
  normalizePosixPath,
  parseSnapshot,
  serializeSnapshot,
  type Snapshot,
} from '../schema/snapshot.js';

export interface McpServerStartOptions {
  rootDir?: string;
}

const SYNE_MCP_VERSION = '0.2.0';

function resolveMcpRoot(defaultRoot: string, rawPath?: string): string {
  if (!rawPath || !rawPath.trim()) return path.resolve(defaultRoot);
  return path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(defaultRoot, rawPath);
}

function resolveUnderRoot(rootDir: string, targetPath: string): string {
  return path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);
}

async function loadSnapshotIfPresent(
  snapshotPath: string,
): Promise<{ snapshot: Snapshot; bytes: number } | null> {
  try {
    const raw = await readFile(snapshotPath, 'utf8');
    return {
      snapshot: parseSnapshot(JSON.parse(raw)),
      bytes: Buffer.byteLength(raw, 'utf8'),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function loadOrScanSnapshot(
  rootDir: string,
  snapshotRelOrAbs = '.syne/snapshot.json',
  live = false,
): Promise<{ snapshot: Snapshot; bytes: number }> {
  if (!live) {
    const loaded = await loadSnapshotIfPresent(resolveUnderRoot(rootDir, snapshotRelOrAbs));
    if (loaded) return loaded;
  }
  const { syneConfig } = await loadEffectiveConfig(rootDir);
  const snapshot = await scanRepository(rootDir, { config: syneConfig });
  const serialized = serializeSnapshot(snapshot);
  return {
    snapshot,
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };
}

function toolTextResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
  };
}

function toolErrorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

/** Creates an MCP server exposing Syne's 5 token-efficient architecture tools. */
export function createSyneMcpServer(options: McpServerStartOptions = {}): McpServer {
  const defaultRoot = path.resolve(options.rootDir ?? '.');

  const server = new McpServer({
    name: 'syne',
    version: SYNE_MCP_VERSION,
  });

  server.registerTool(
    'syne_scan',
    {
      description:
        'Scan repository architecture (infra, API routes, data models, imports, workspaces), update .syne/snapshot.json + ARCHITECTURE.md, and return a compact summary.',
      inputSchema: {
        path: z.string().optional().describe('Repository path (defaults to server root).'),
        writeDoc: z.boolean().optional().default(true).describe('Also write ARCHITECTURE.md.'),
        dryRun: z.boolean().optional().default(false).describe('Scan without writing files to disk.'),
        maxDepth: z.number().int().min(1).max(6).optional().describe('Maximum module collapse depth.'),
      },
    },
    async ({ path: targetPath, writeDoc, dryRun, maxDepth }) => {
      try {
        const startedAt = performance.now();
        const rootDir = resolveMcpRoot(defaultRoot, targetPath);
        const { syneConfig, rulesConfig } = await loadEffectiveConfig(rootDir);
        const snapshot = await scanRepository(rootDir, {
          config: syneConfig,
          graphOptions: maxDepth !== undefined ? { maxDepth } : undefined,
        });
        const snapshotJson = serializeSnapshot(snapshot);
        const snapshotBytes = Buffer.byteLength(snapshotJson, 'utf8');
        const checkResult = evaluateRules(snapshot, rulesConfig, snapshotBytes);
        const health = computeHealthScore(snapshot, checkResult);

        const snapshotPath = path.join(rootDir, '.syne', 'snapshot.json');
        const docPath = path.join(rootDir, 'ARCHITECTURE.md');
        if (!dryRun) {
          await mkdir(path.dirname(snapshotPath), { recursive: true });
          await writeFile(snapshotPath, snapshotJson, 'utf8');
          if (writeDoc !== false) {
            const docContent = renderArchitectureDoc(snapshot, { maxDepth });
            await writeFile(docPath, docContent, 'utf8');
          }
        }

        const topModules = [...snapshot.moduleGraph.nodes]
          .sort(
            (a, b) =>
              b.fanIn + b.fanOut - (a.fanIn + a.fanOut) || compareAscii(a.id, b.id),
          )
          .slice(0, 10)
          .map((n) => ({
            id: n.id,
            layer: n.layer,
            files: n.files,
            fanIn: n.fanIn,
            fanOut: n.fanOut,
          }));

        return toolTextResult(
          JSON.stringify(
            {
              project: snapshot.meta.name,
              languages: snapshot.meta.languages,
              frameworks: snapshot.meta.frameworks,
              ...(snapshot.workspaces ? { workspaces: snapshot.workspaces } : {}),
              snapshotPath: dryRun ? null : normalizePosixPath(path.relative(rootDir, snapshotPath)),
              docPath:
                dryRun || writeDoc === false
                  ? null
                  : normalizePosixPath(path.relative(rootDir, docPath)),
              snapshotBytes,
              durationMs: Math.round(performance.now() - startedAt),
              health,
              metrics: snapshot.metrics,
              topModules,
              issues: checkResult.issues,
              dryRun: Boolean(dryRun),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return toolErrorResult(`syne_scan failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    'syne_check',
    {
      description:
        'Evaluate built-in and custom syne.config.json architecture rules (cycles, god modules, layer boundaries, forbiddenImports) and return health score and violations.',
      inputSchema: {
        path: z.string().optional().describe('Repository path (defaults to server root).'),
        live: z.boolean().optional().default(true).describe('Scan live codebase instead of persisted snapshot.'),
        strict: z.boolean().optional().default(false).describe('Treat warning-level violations as failures.'),
        config: z.string().optional().describe('Optional path to syne.config.json or .syne/rules.json.'),
      },
    },
    async ({ path: targetPath, live, strict, config: configOpt }) => {
      try {
        const rootDir = resolveMcpRoot(defaultRoot, targetPath);
        const { syneConfig, rulesConfig } = await loadEffectiveConfig(rootDir, configOpt);

        let snapshot: Snapshot;
        let snapshotBytes: number;
        if (live === false) {
          const loaded = await loadSnapshotIfPresent(path.join(rootDir, '.syne', 'snapshot.json'));
          if (loaded) {
            snapshot = loaded.snapshot;
            snapshotBytes = loaded.bytes;
          } else {
            snapshot = await scanRepository(rootDir, { config: syneConfig });
            snapshotBytes = Buffer.byteLength(serializeSnapshot(snapshot), 'utf8');
          }
        } else {
          snapshot = await scanRepository(rootDir, { config: syneConfig });
          snapshotBytes = Buffer.byteLength(serializeSnapshot(snapshot), 'utf8');
        }

        const result = evaluateRules(snapshot, rulesConfig, snapshotBytes);
        const health = computeHealthScore(snapshot, result);
        const passed = result.passed && !(strict && result.counts.warnings > 0);

        return toolTextResult(
          JSON.stringify(
            {
              project: snapshot.meta.name,
              passed,
              strict: Boolean(strict),
              health,
              counts: result.counts,
              issues: result.issues,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return toolErrorResult(`syne_check failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    'syne_diff',
    {
      description:
        'Detect breaking, structural, and minor architecture drift by comparing live code against the baseline .syne/snapshot.json.',
      inputSchema: {
        path: z.string().optional().describe('Repository path (defaults to server root).'),
        snapshot: z
          .string()
          .optional()
          .default('.syne/snapshot.json')
          .describe('Baseline snapshot file path.'),
      },
    },
    async ({ path: targetPath, snapshot: snapshotOpt }) => {
      try {
        const rootDir = resolveMcpRoot(defaultRoot, targetPath);
        const snapshotPath = resolveUnderRoot(rootDir, snapshotOpt ?? '.syne/snapshot.json');
        const baseline = await loadSnapshotIfPresent(snapshotPath);
        if (!baseline) {
          return toolErrorResult(
            `Baseline snapshot not found at ${snapshotPath}. Run syne_scan first.`,
          );
        }

        const { syneConfig } = await loadEffectiveConfig(rootDir);
        const current = await scanRepository(rootDir, {
          config: syneConfig,
          graphOptions:
            baseline.snapshot.moduleGraph.collapsedDepth !== undefined
              ? { maxDepth: baseline.snapshot.moduleGraph.collapsedDepth }
              : undefined,
        });
        const report = diffSnapshots(baseline.snapshot, current);
        const maxItems = 40;

        return toolTextResult(
          JSON.stringify(
            {
              status: report.status,
              summary: report.summary,
              totalItems: report.items.length,
              items: report.items.slice(0, maxItems),
              truncatedItems: report.items.length > maxItems,
              metricDeltas: report.metricDeltas,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return toolErrorResult(`syne_diff failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    'syne_context',
    {
      description:
        'Extract a token-efficient N-hop architectural context slice for a module, route, data model, or infra service (<800 tokens by default).',
      inputSchema: {
        target: z.string().min(1).describe('Module ID, file stem, route path, model name, or service.'),
        path: z.string().optional().describe('Repository path (defaults to server root).'),
        depth: z.number().int().min(1).max(3).optional().default(1).describe('Neighborhood hop radius (1..3).'),
        maxTokens: z
          .number()
          .int()
          .min(150)
          .max(2000)
          .optional()
          .default(800)
          .describe('Approximate token budget.'),
        format: z.enum(['markdown', 'json']).optional().default('markdown').describe('Output format.'),
        live: z.boolean().optional().default(false).describe('Rescan live codebase instead of reading snapshot.'),
      },
    },
    async ({ target, path: targetPath, depth, maxTokens, format, live }) => {
      try {
        const rootDir = resolveMcpRoot(defaultRoot, targetPath);
        const { snapshot } = await loadOrScanSnapshot(rootDir, '.syne/snapshot.json', live);
        const effectiveDepth = depth ?? 1;
        const effectiveTokens = maxTokens ?? 800;

        let slice;
        try {
          slice = extractContext(snapshot, {
            target,
            depth: effectiveDepth,
            maxTokens: effectiveTokens,
          });
        } catch (err) {
          const fallback = await findMatchingFileModule(rootDir, snapshot, target);
          if (!fallback) throw err;
          slice = {
            ...extractContext(snapshot, {
              target: fallback.moduleId,
              depth: effectiveDepth,
              maxTokens: effectiveTokens,
            }),
            target: `${target} (${fallback.matchedFile} -> ${fallback.moduleId})`,
          };
        }

        return toolTextResult(
          formatContextBundle(slice, {
            format: format ?? 'markdown',
            maxTokens: effectiveTokens,
          }),
        );
      } catch (err) {
        return toolErrorResult(`syne_context failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    'syne_impact',
    {
      description:
        'Compute multi-hop reverse blast radius (direct & transitive dependents, affected routes, entry points, risk level) before refactoring code.',
      inputSchema: {
        target: z.string().min(1).describe('Module ID, workspace name, route, model, or file stem.'),
        path: z.string().optional().describe('Repository path (defaults to server root).'),
        depth: z.number().int().min(1).max(10).optional().default(3).describe('Reverse BFS traversal depth.'),
        format: z.enum(['markdown', 'json']).optional().default('markdown').describe('Output format.'),
        live: z.boolean().optional().default(false).describe('Rescan live codebase instead of reading snapshot.'),
      },
    },
    async ({ target, path: targetPath, depth, format, live }) => {
      try {
        const rootDir = resolveMcpRoot(defaultRoot, targetPath);
        const { snapshot } = await loadOrScanSnapshot(rootDir, '.syne/snapshot.json', live);
        const effectiveDepth = depth ?? 3;

        let report;
        try {
          report = analyzeImpact(snapshot, { target, depth: effectiveDepth });
        } catch (err) {
          const fallback = await findMatchingFileModule(rootDir, snapshot, target);
          if (!fallback) throw err;
          report = {
            ...analyzeImpact(snapshot, { target: fallback.moduleId, depth: effectiveDepth }),
            target: `${target} (${fallback.matchedFile} -> ${fallback.moduleId})`,
          };
        }

        const outFormat = format ?? 'markdown';
        return toolTextResult(
          formatImpactReport(report, {
            json: outFormat === 'json',
            markdown: outFormat === 'markdown',
            maxTokens: 800,
          }),
        );
      } catch (err) {
        return toolErrorResult(`syne_impact failed: ${(err as Error).message}`);
      }
    },
  );

  return server;
}

/**
 * Starts Syne's MCP stdio server.
 * Redirects `console.*` output to stderr so stdout carries pure JSON-RPC frames only.
 */
export async function startMcpServer(options: McpServerStartOptions = {}): Promise<void> {
  const writeStderr = (...args: unknown[]): void => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
  console.warn = writeStderr;

  const server = createSyneMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

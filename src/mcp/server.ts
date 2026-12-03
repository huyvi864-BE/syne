import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadEffectiveConfig, type SyneConfig } from '../config/load.js';
import { diffSnapshots, loadSnapshotFromGitRef } from '../core/drift.js';
import {
  collectEdgeSamplesForSnapshot,
  extractContext,
  findMatchingFileModule,
  scanRepositoryWithDetails,
  type EdgeSample,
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
  SYNE_VERSION,
  compareAscii,
  normalizePosixPath,
  parseSnapshot,
  serializeSnapshot,
  type Snapshot,
} from '../schema/snapshot.js';

export interface McpServerStartOptions {
  rootDir?: string;
}

const SYNE_MCP_VERSION = SYNE_VERSION;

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

const SCAN_CACHE_TTL_MS = 2500;

interface CachedScanEntry {
  configKey: string;
  snapshot: Snapshot;
  edgeSamples: Record<string, EdgeSample[]>;
  bytes: number;
  timestamp: number;
}

function makeConfigCacheKey(syneConfig: SyneConfig | undefined, maxDepthOverride?: number): string {
  return JSON.stringify({
    ignore: syneConfig?.ignore ?? [],
    layers: syneConfig?.layers ?? {},
    maxDepth: maxDepthOverride ?? syneConfig?.maxDepth ?? null,
  });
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

/** Creates an MCP server exposing Syne's 5 architecture tools and 2 read-only architecture resources. */
export function createSyneMcpServer(options: McpServerStartOptions = {}): McpServer {
  const defaultRoot = path.resolve(options.rootDir ?? '.');
  const liveCache = new Map<string, CachedScanEntry>();

  const server = new McpServer({
    name: 'syne',
    version: SYNE_MCP_VERSION,
  });

  const getCachedLiveScan = async (
    rootDir: string,
    syneConfig: SyneConfig | undefined,
    maxDepthOverride?: number,
    forceFresh = false,
  ): Promise<{ snapshot: Snapshot; edgeSamples: Record<string, EdgeSample[]>; bytes: number }> => {
    const configKey = makeConfigCacheKey(syneConfig, maxDepthOverride);
    const now = Date.now();
    if (!forceFresh) {
      const existing = liveCache.get(rootDir);
      if (
        existing &&
        existing.configKey === configKey &&
        now - existing.timestamp < SCAN_CACHE_TTL_MS
      ) {
        return {
          snapshot: existing.snapshot,
          edgeSamples: existing.edgeSamples,
          bytes: existing.bytes,
        };
      }
    }

    const { snapshot, edgeSamples } = await scanRepositoryWithDetails(rootDir, {
      config: syneConfig,
      graphOptions: maxDepthOverride !== undefined ? { maxDepth: maxDepthOverride } : undefined,
    });
    const bytes = Buffer.byteLength(serializeSnapshot(snapshot), 'utf8');
    liveCache.set(rootDir, {
      configKey,
      snapshot,
      edgeSamples,
      bytes,
      timestamp: Date.now(),
    });
    return { snapshot, edgeSamples, bytes };
  };

  const getSnapshotAndSamples = async (
    rootDir: string,
    syneConfig: SyneConfig | undefined,
    live: boolean,
    snapshotRelOrAbs = '.syne/snapshot.json',
  ): Promise<{
    snapshot: Snapshot;
    edgeSamples?: Record<string, EdgeSample[]>;
    bytes: number;
    fromDisk: boolean;
  }> => {
    if (!live) {
      const loaded = await loadSnapshotIfPresent(resolveUnderRoot(rootDir, snapshotRelOrAbs));
      if (loaded) {
        return {
          snapshot: loaded.snapshot,
          bytes: loaded.bytes,
          fromDisk: true,
        };
      }
    }
    const scanned = await getCachedLiveScan(rootDir, syneConfig);
    return { ...scanned, fromDisk: false };
  };

  server.registerResource(
    'syne-snapshot',
    'syne://snapshot',
    {
      title: 'Syne Architecture Snapshot',
      description: 'Deterministic .syne/snapshot.json describing modules, edges, routes, models, infra, and workspaces.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const { syneConfig } = await loadEffectiveConfig(defaultRoot);
      const { snapshot } = await getSnapshotAndSamples(defaultRoot, syneConfig, false);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: serializeSnapshot(snapshot),
          },
        ],
      };
    },
  );

  server.registerResource(
    'syne-architecture',
    'syne://architecture',
    {
      title: 'Syne Architecture Document',
      description: 'ARCHITECTURE.md containing Mermaid Container and Module Dependency diagrams.',
      mimeType: 'text/markdown',
    },
    async (uri) => {
      const docPath = path.join(defaultRoot, 'ARCHITECTURE.md');
      let text: string | null = null;
      try {
        text = await readFile(docPath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }

      if (text === null) {
        const { syneConfig } = await loadEffectiveConfig(defaultRoot);
        const { snapshot } = await getSnapshotAndSamples(defaultRoot, syneConfig, false);
        text = renderArchitectureDoc(snapshot, {
          maxDepth: syneConfig?.maxDepth,
          customLayers: syneConfig?.layers,
        });
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text,
          },
        ],
      };
    },
  );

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
        liveCache.delete(rootDir);
        const { syneConfig, rulesConfig } = await loadEffectiveConfig(rootDir);
        const { snapshot, edgeSamples, bytes: snapshotBytes } = await getCachedLiveScan(
          rootDir,
          syneConfig,
          maxDepth,
          true,
        );
        const snapshotJson = serializeSnapshot(snapshot);
        const checkResult = evaluateRules(
          snapshot,
          { ...rulesConfig, edgeSamples },
          snapshotBytes,
        );
        const health = computeHealthScore(snapshot, checkResult);

        const snapshotPath = path.join(rootDir, '.syne', 'snapshot.json');
        const docPath = path.join(rootDir, 'ARCHITECTURE.md');
        if (!dryRun) {
          await mkdir(path.dirname(snapshotPath), { recursive: true });
          await writeFile(snapshotPath, snapshotJson, 'utf8');
          if (writeDoc !== false) {
            const docContent = renderArchitectureDoc(snapshot, {
              maxDepth: maxDepth ?? syneConfig?.maxDepth,
              customLayers: syneConfig?.layers,
            });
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

        const { snapshot, edgeSamples, bytes: snapshotBytes, fromDisk } =
          await getSnapshotAndSamples(rootDir, syneConfig, live !== false);

        let result = evaluateRules(
          snapshot,
          edgeSamples ? { ...rulesConfig, edgeSamples } : rulesConfig,
          snapshotBytes,
        );
        const needsLocations =
          fromDisk &&
          result.issues.some(
            (issue) =>
              issue.ruleId === 'forbidden-imports' ||
              issue.ruleId === 'layer-boundaries' ||
              issue.ruleId === 'no-circular-deps',
          );
        if (needsLocations) {
          const collected = await collectEdgeSamplesForSnapshot(rootDir, snapshot, {
            config: syneConfig,
          });
          result = evaluateRules(
            snapshot,
            { ...rulesConfig, edgeSamples: collected },
            snapshotBytes,
          );
        }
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
        'Detect breaking, structural, and minor architecture drift by comparing live code against persisted .syne/snapshot.json or a git ref baseline.',
      inputSchema: {
        path: z.string().optional().describe('Repository path (defaults to server root).'),
        snapshot: z
          .string()
          .optional()
          .default('.syne/snapshot.json')
          .describe('Baseline snapshot file path.'),
        baseRef: z
          .string()
          .optional()
          .describe('Optional git reference baseline (e.g. main, HEAD~1) instead of working-tree snapshot file.'),
      },
    },
    async ({ path: targetPath, snapshot: snapshotOpt, baseRef }) => {
      try {
        const rootDir = resolveMcpRoot(defaultRoot, targetPath);
        const snapshotPath = resolveUnderRoot(rootDir, snapshotOpt ?? '.syne/snapshot.json');
        let baselineSnapshot: Snapshot;
        if (baseRef) {
          baselineSnapshot = await loadSnapshotFromGitRef(rootDir, baseRef, snapshotPath);
        } else {
          const loaded = await loadSnapshotIfPresent(snapshotPath);
          if (!loaded) {
            return toolErrorResult(
              `Baseline snapshot not found at ${snapshotPath}. Run syne_scan first.`,
            );
          }
          baselineSnapshot = loaded.snapshot;
        }

        const { syneConfig } = await loadEffectiveConfig(rootDir);
        const { snapshot: current } = await getCachedLiveScan(
          rootDir,
          syneConfig,
          baselineSnapshot.moduleGraph.collapsedDepth,
        );
        const report = diffSnapshots(baselineSnapshot, current);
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
        const { syneConfig } = await loadEffectiveConfig(rootDir);
        const { snapshot } = await getSnapshotAndSamples(rootDir, syneConfig, live === true);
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
          const fallback = await findMatchingFileModule(
            rootDir,
            snapshot,
            target,
            syneConfig?.ignore,
          );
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
        const { syneConfig } = await loadEffectiveConfig(rootDir);
        const { snapshot } = await getSnapshotAndSamples(rootDir, syneConfig, live === true);
        const effectiveDepth = depth ?? 3;

        let report;
        try {
          report = analyzeImpact(snapshot, { target, depth: effectiveDepth });
        } catch (err) {
          const fallback = await findMatchingFileModule(
            rootDir,
            snapshot,
            target,
            syneConfig?.ignore,
          );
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

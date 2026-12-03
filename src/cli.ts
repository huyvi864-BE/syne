#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import pc from 'picocolors';
import { loadEffectiveConfig } from './config/load.js';
import { diffSnapshots, loadSnapshotFromGitRef } from './core/drift.js';
import {
  collectEdgeSamplesForSnapshot,
  extractContext,
  findMatchingFileModule,
  scanRepository,
  scanRepositoryWithDetails,
  type EdgeSample,
} from './core/graph.js';
import { analyzeImpact } from './core/impact.js';
import { runInit, type AgentOption } from './core/init.js';
import { evaluateRules } from './core/rules.js';
import { startMcpServer } from './mcp/server.js';
import { renderArchitectureDoc, type MermaidGroupBy } from './renderers/mermaid.js';
import {
  computeHealthScore,
  formatCheckResult,
  formatContextBundle,
  formatDriftReport,
  formatImpactReport,
  formatInitResult,
  formatScanSummary,
  type InitBaselineSummary,
} from './renderers/terminal.js';
import {
  SYNE_VERSION,
  normalizePosixPath,
  parseSnapshot,
  serializeSnapshot,
  type Snapshot,
} from './schema/snapshot.js';

const CLI_VERSION = SYNE_VERSION;

function resolveTargetPath(rootDir: string, targetPath: string): string {
  return path.isAbsolute(targetPath) ? targetPath : path.resolve(rootDir, targetPath);
}

function resolveSnapshotOutput(rootDir: string, outOption: string): {
  outDir: string;
  snapshotPath: string;
} {
  const resolved = resolveTargetPath(rootDir, outOption);
  if (resolved.toLowerCase().endsWith('.json')) {
    return {
      outDir: path.dirname(resolved),
      snapshotPath: resolved,
    };
  }
  return {
    outDir: resolved,
    snapshotPath: path.join(resolved, 'snapshot.json'),
  };
}

async function loadSnapshotIfPresent(
  snapshotPath: string,
): Promise<{ snapshot: Snapshot; bytes: number } | null> {
  let rawText: string;
  try {
    rawText = await readFile(snapshotPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  const parsed = parseSnapshot(JSON.parse(rawText));
  return {
    snapshot: parsed,
    bytes: Buffer.byteLength(rawText, 'utf8'),
  };
}

async function resolveContextWithFileFallback(
  rootDir: string,
  snapshot: Snapshot,
  target: string,
  depth: number,
  maxTokens: number,
  extraIgnore: readonly string[] = [],
) {
  try {
    return extractContext(snapshot, { target, depth, maxTokens });
  } catch (err) {
    const resolved = await findMatchingFileModule(rootDir, snapshot, target, extraIgnore);
    if (!resolved) throw err;
    const slice = extractContext(snapshot, {
      target: resolved.moduleId,
      depth,
      maxTokens,
    });
    return {
      ...slice,
      target: `${target} (${normalizePosixPath(resolved.matchedFile)} -> ${resolved.moduleId})`,
    };
  }
}

async function resolveImpactWithFileFallback(
  rootDir: string,
  snapshot: Snapshot,
  target: string,
  depth: number,
  extraIgnore: readonly string[] = [],
) {
  try {
    return analyzeImpact(snapshot, { target, depth });
  } catch (err) {
    const resolved = await findMatchingFileModule(rootDir, snapshot, target, extraIgnore);
    if (!resolved) throw err;
    const report = analyzeImpact(snapshot, { target: resolved.moduleId, depth });
    return {
      ...report,
      target: `${target} (${normalizePosixPath(resolved.matchedFile)} -> ${resolved.moduleId})`,
    };
  }
}

function parseGroupByOption(raw?: string): MermaidGroupBy {
  const val = (raw ?? 'layer').trim().toLowerCase();
  if (val === 'layer' || val === 'domain' || val === 'workspace') {
    return val;
  }
  throw new Error(`Invalid --group-by "${raw}". Expected one of: layer, domain, workspace.`);
}

/** Builds the `syne` CLI program with all v0.1 subcommands and options. */
export function createProgram(): Command {
  const program = new Command();

  program
    .name('syne')
    .description('System Map Engine — sync real architecture from codebase into AI-ready snapshots')
    .version(CLI_VERSION);

  program
    .command('scan [path]')
    .description('Scan codebase and generate .syne/snapshot.json and ARCHITECTURE.md')
    .option('-o, --out <path>', 'Snapshot output file or directory', '.syne/snapshot.json')
    .option('--doc <file>', 'Markdown architecture document path', 'ARCHITECTURE.md')
    .option('--no-doc', 'Skip generating ARCHITECTURE.md')
    .option('-f, --format <format>', 'Output format (json|mermaid|both)', 'both')
    .option('--group-by <group>', 'Diagram subgraph grouping (layer|domain|workspace)', 'layer')
    .option('--max-depth <n>', 'Maximum module collapse depth')
    .option('--json', 'Print machine-readable summary metadata')
    .option('--dry-run', 'Run scan without writing output files')
    .action(
      async (
        targetPath: string | undefined,
        opts: {
          out: string;
          doc: string | false;
          format: string;
          groupBy: string;
          maxDepth?: string;
          json?: boolean;
          dryRun?: boolean;
        },
      ) => {
        try {
          const startedAt = performance.now();
          const rootDir = path.resolve(targetPath ?? '.');
          const groupBy = parseGroupByOption(opts.groupBy);
          const { syneConfig, rulesConfig } = await loadEffectiveConfig(rootDir);
          const parsedMaxDepth =
            opts.maxDepth !== undefined ? Number.parseInt(opts.maxDepth, 10) : undefined;
          const validMaxDepth =
            parsedMaxDepth !== undefined && Number.isFinite(parsedMaxDepth) && parsedMaxDepth >= 1
              ? parsedMaxDepth
              : syneConfig?.maxDepth;

          const { snapshot, edgeSamples } = await scanRepositoryWithDetails(rootDir, {
            config: syneConfig,
            graphOptions:
              validMaxDepth !== undefined ? { maxDepth: validMaxDepth } : undefined,
          });
          const snapshotJson = serializeSnapshot(snapshot);
          const snapshotBytes = Buffer.byteLength(snapshotJson, 'utf8');
          const checkResult = evaluateRules(
            snapshot,
            { ...rulesConfig, edgeSamples },
            snapshotBytes,
          );

          const { outDir, snapshotPath } = resolveSnapshotOutput(rootDir, opts.out);
          const format = (opts.format ?? 'both').toLowerCase();
          const writeSnapshot = format !== 'mermaid';
          const writeDoc = format !== 'json' && opts.doc !== false;
          const docPath =
            writeDoc && typeof opts.doc === 'string'
              ? resolveTargetPath(rootDir, opts.doc)
              : undefined;

          if (!opts.dryRun) {
            if (writeSnapshot) {
              await mkdir(path.dirname(snapshotPath), { recursive: true });
              await writeFile(snapshotPath, snapshotJson, 'utf8');
            }
            if (docPath) {
              const docContent = renderArchitectureDoc(snapshot, {
                maxDepth: validMaxDepth,
                groupBy,
                customLayers: syneConfig?.layers,
              });
              await mkdir(path.dirname(docPath), { recursive: true });
              await writeFile(docPath, docContent, 'utf8');
            }
          }

          const durationMs = performance.now() - startedAt;
          console.log(
            formatScanSummary(
              {
                snapshot,
                snapshotBytes,
                maxSnapshotBytes: rulesConfig?.maxSnapshotBytes,
                durationMs,
                outDir,
                snapshotPath: writeSnapshot ? snapshotPath : undefined,
                docPath,
                checkResult,
                dryRun: opts.dryRun,
              },
              { json: opts.json },
            ),
          );
        } catch (err) {
          console.error(pc.red(`syne scan failed: ${(err as Error).message}`));
          process.exitCode = 1;
        }
      },
    );

  program
    .command('diff [path]')
    .description('Detect architecture drift between persisted or git-ref baseline snapshot and live codebase')
    .option('-s, --snapshot <file>', 'Baseline snapshot path', '.syne/snapshot.json')
    .option('-b, --base <gitRef>', 'Compare against snapshot at a git ref (e.g. main, HEAD~1)')
    .option('--json', 'Print structured drift report as JSON')
    .option('--fail-on-drift', 'Exit with code 1 when any drift is detected')
    .action(
      async (
        targetPath: string | undefined,
        opts: { snapshot: string; base?: string; json?: boolean; failOnDrift?: boolean },
      ) => {
        try {
          const rootDir = path.resolve(targetPath ?? '.');
          const snapshotPath = resolveTargetPath(rootDir, opts.snapshot);
          let baselineSnapshot: Snapshot;
          if (opts.base) {
            baselineSnapshot = await loadSnapshotFromGitRef(rootDir, opts.base, snapshotPath);
          } else {
            const loaded = await loadSnapshotIfPresent(snapshotPath);
            if (!loaded) {
              console.error(
                pc.red(`Baseline snapshot not found at ${snapshotPath}. Run "syne scan" first.`),
              );
              process.exitCode = 1;
              return;
            }
            baselineSnapshot = loaded.snapshot;
          }

          const { syneConfig } = await loadEffectiveConfig(rootDir);
          const current = await scanRepository(rootDir, {
            config: syneConfig,
            graphOptions:
              baselineSnapshot.moduleGraph.collapsedDepth !== undefined
                ? { maxDepth: baselineSnapshot.moduleGraph.collapsedDepth }
                : undefined,
          });
          const report = diffSnapshots(baselineSnapshot, current);
          console.log(formatDriftReport(report, { json: opts.json }));

          if (report.summary.breaking > 0 || (opts.failOnDrift && report.status === 'drift')) {
            process.exitCode = 1;
          }
        } catch (err) {
          console.error(pc.red(`syne diff failed: ${(err as Error).message}`));
          process.exitCode = 1;
        }
      },
    );

  program
    .command('check [path]')
    .description('Evaluate architecture rules against snapshot or live codebase')
    .option('-c, --config <file>', 'Config file path (defaults to syne.config.json / .syne/rules.json)')
    .option('-s, --snapshot <file>', 'Snapshot file path', '.syne/snapshot.json')
    .option('--live', 'Run a live in-memory scan instead of reading persisted snapshot')
    .option('--json', 'Print structured check result as JSON')
    .option('--strict', 'Treat warning-level violations as failures')
    .action(
      async (
        targetPath: string | undefined,
        opts: {
          config?: string;
          snapshot: string;
          live?: boolean;
          json?: boolean;
          strict?: boolean;
        },
      ) => {
        try {
          const startedAt = performance.now();
          const rootDir = path.resolve(targetPath ?? '.');
          const snapshotPath = resolveTargetPath(rootDir, opts.snapshot);
          const { syneConfig, rulesConfig } = await loadEffectiveConfig(rootDir, opts.config);

          let snapshot: Snapshot;
          let snapshotBytes: number;
          let edgeSamples: Record<string, EdgeSample[]> | undefined;

          const loaded = opts.live ? null : await loadSnapshotIfPresent(snapshotPath);
          if (loaded) {
            snapshot = loaded.snapshot;
            snapshotBytes = loaded.bytes;
          } else {
            const scanned = await scanRepositoryWithDetails(rootDir, { config: syneConfig });
            snapshot = scanned.snapshot;
            edgeSamples = scanned.edgeSamples;
            snapshotBytes = Buffer.byteLength(serializeSnapshot(snapshot), 'utf8');
          }

          let result = evaluateRules(
            snapshot,
            edgeSamples ? { ...rulesConfig, edgeSamples } : rulesConfig,
            snapshotBytes,
          );

          const needsEdgeLocations =
            loaded !== null &&
            edgeSamples === undefined &&
            result.issues.some(
              (issue) =>
                issue.ruleId === 'forbidden-imports' ||
                issue.ruleId === 'layer-boundaries' ||
                issue.ruleId === 'no-circular-deps',
            );
          if (needsEdgeLocations) {
            const collected = await collectEdgeSamplesForSnapshot(rootDir, snapshot, {
              config: syneConfig,
            });
            result = evaluateRules(
              snapshot,
              { ...rulesConfig, edgeSamples: collected },
              snapshotBytes,
            );
          }

          const durationMs = performance.now() - startedAt;

          console.log(
            formatCheckResult(result, { json: opts.json }, { snapshot, durationMs }),
          );

          if (result.counts.errors > 0 || (opts.strict && result.counts.warnings > 0)) {
            process.exitCode = 1;
          }
        } catch (err) {
          console.error(pc.red(`syne check failed: ${(err as Error).message}`));
          process.exitCode = 1;
        }
      },
    );

  program
    .command('context <target> [path]')
    .description('Extract a token-efficient N-hop context slice for a module, route, model, or service')
    .option('-s, --snapshot <file>', 'Snapshot file path', '.syne/snapshot.json')
    .option('-d, --depth <n>', 'Neighborhood hop radius (max 3)', '1')
    .option('-f, --format <format>', 'Output format (markdown|json)', 'markdown')
    .option('--max-tokens <n>', 'Approximate token budget', '800')
    .option('--live', 'Run a live in-memory scan instead of reading persisted snapshot')
    .action(
      async (
        target: string,
        targetPath: string | undefined,
        opts: { snapshot: string; depth: string; format: string; maxTokens: string; live?: boolean },
      ) => {
        try {
          const rootDir = path.resolve(targetPath ?? '.');
          const snapshotPath = resolveTargetPath(rootDir, opts.snapshot);
          const depth = Number.parseInt(opts.depth ?? '1', 10);
          const maxTokens = Number.parseInt(opts.maxTokens ?? '800', 10);
          const format = opts.format === 'json' ? 'json' : 'markdown';

          const { syneConfig } = await loadEffectiveConfig(rootDir);
          const loaded = opts.live ? null : await loadSnapshotIfPresent(snapshotPath);
          const snapshot = loaded
            ? loaded.snapshot
            : await scanRepository(rootDir, { config: syneConfig });
          const slice = await resolveContextWithFileFallback(
            rootDir,
            snapshot,
            target,
            Number.isFinite(depth) ? depth : 1,
            Number.isFinite(maxTokens) ? maxTokens : 800,
            syneConfig?.ignore,
          );

          console.log(formatContextBundle(slice, { format, maxTokens }));
        } catch (err) {
          console.error(pc.red(`syne context failed: ${(err as Error).message}`));
          process.exitCode = 1;
        }
      },
    );

  program
    .command('impact <target> [path]')
    .description('Compute blast radius (reverse dependents, routes, entry points) for a module, workspace, route, or model')
    .option('-s, --snapshot <file>', 'Snapshot file path', '.syne/snapshot.json')
    .option('-d, --depth <n>', 'Reverse BFS traversal depth', '3')
    .option('--json', 'Print structured blast radius report as JSON')
    .option('--markdown', 'Print compact AI-ready markdown (<800 tokens)')
    .option('--live', 'Run a live in-memory scan instead of reading persisted snapshot')
    .action(
      async (
        target: string,
        targetPath: string | undefined,
        opts: {
          snapshot: string;
          depth: string;
          json?: boolean;
          markdown?: boolean;
          live?: boolean;
        },
      ) => {
        try {
          const rootDir = path.resolve(targetPath ?? '.');
          const snapshotPath = resolveTargetPath(rootDir, opts.snapshot);
          const parsedDepth = Number.parseInt(opts.depth ?? '3', 10);
          const depth = Number.isFinite(parsedDepth) && parsedDepth >= 1 ? parsedDepth : 3;

          const { syneConfig } = await loadEffectiveConfig(rootDir);
          const loaded = opts.live ? null : await loadSnapshotIfPresent(snapshotPath);
          const snapshot = loaded
            ? loaded.snapshot
            : await scanRepository(rootDir, { config: syneConfig });

          const report = await resolveImpactWithFileFallback(
            rootDir,
            snapshot,
            target,
            depth,
            syneConfig?.ignore,
          );
          console.log(
            formatImpactReport(report, {
              json: opts.json,
              markdown: opts.markdown,
            }),
          );
        } catch (err) {
          console.error(pc.red(`syne impact failed: ${(err as Error).message}`));
          process.exitCode = 1;
        }
      },
    );

  program
    .command('init [path]')
    .description('Onboard repository: generate syne.config.json, install AI agent skill, print MCP config, and run baseline scan')
    .option('-a, --agent <agent>', 'Target AI agent (antigravity|claude|cursor|codex|all)')
    .option('-y, --yes', 'Accept defaults without prompting')
    .option('-f, --force', 'Overwrite existing syne.config.json and skill files')
    .option('--no-scan', 'Skip running the initial baseline scan after onboarding')
    .option('--json', 'Print structured onboarding summary as JSON')
    .action(
      async (
        targetPath: string | undefined,
        opts: {
          agent?: string;
          yes?: boolean;
          force?: boolean;
          scan?: boolean;
          json?: boolean;
        },
      ) => {
        try {
          const rootDir = path.resolve(targetPath ?? '.');
          const result = await runInit({
            rootDir,
            agent: opts.agent as AgentOption | undefined,
            yes: opts.yes,
            force: opts.force,
          });

          let initialScan: InitBaselineSummary | undefined;
          if (opts.scan !== false) {
            const { syneConfig, rulesConfig } = await loadEffectiveConfig(rootDir);
            const { snapshot, edgeSamples } = await scanRepositoryWithDetails(rootDir, {
              config: syneConfig,
            });
            const snapshotJson = serializeSnapshot(snapshot);
            const snapshotBytes = Buffer.byteLength(snapshotJson, 'utf8');
            const snapshotPath = path.join(rootDir, '.syne', 'snapshot.json');
            const docPath = path.join(rootDir, 'ARCHITECTURE.md');
            await mkdir(path.dirname(snapshotPath), { recursive: true });
            await writeFile(snapshotPath, snapshotJson, 'utf8');
            await writeFile(
              docPath,
              renderArchitectureDoc(snapshot, {
                maxDepth: syneConfig?.maxDepth,
                customLayers: syneConfig?.layers,
              }),
              'utf8',
            );

            const checkResult = evaluateRules(
              snapshot,
              { ...rulesConfig, edgeSamples },
              snapshotBytes,
            );
            const health = computeHealthScore(snapshot, checkResult);
            initialScan = {
              modules: snapshot.metrics.modules,
              edges: snapshot.metrics.edges,
              routes: snapshot.metrics.routes,
              models: snapshot.metrics.models,
              errors: checkResult.counts.errors,
              warnings: checkResult.counts.warnings,
              healthScore: health.score,
              healthGrade: health.grade,
              snapshotPath: normalizePosixPath(path.relative(rootDir, snapshotPath)),
              docPath: normalizePosixPath(path.relative(rootDir, docPath)),
            };
          }

          console.log(formatInitResult(result, { json: opts.json }, initialScan));
        } catch (err) {
          console.error(pc.red(`syne init failed: ${(err as Error).message}`));
          process.exitCode = 1;
        }
      },
    );

  program
    .command('mcp')
    .description('Start built-in MCP server over stdio')
    .option('-r, --root <dir>', 'Default repository root directory', '.')
    .action(async (opts: { root: string }) => {
      try {
        await startMcpServer({ rootDir: path.resolve(opts.root ?? '.') });
      } catch (err) {
        process.stderr.write(`syne mcp failed: ${(err as Error).message}\n`);
        process.exitCode = 1;
      }
    });

  return program;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const program = createProgram();
  await program.parseAsync(process.argv);
}

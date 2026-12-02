import pc from 'picocolors';
import { type DriftReport, type DriftRisk } from '../core/drift.js';
import { type ContextSlice } from '../core/graph.js';
import { evaluateRules, type CheckResult, type RuleIssue } from '../core/rules.js';
import {
  SNAPSHOT_SIZE_BUDGET_BYTES,
  compareAscii,
  type Snapshot,
} from '../schema/snapshot.js';
import { renderContextMermaid } from './mermaid.js';

export interface TerminalRenderOptions {
  color?: boolean;
  json?: boolean;
}

export interface ScanSummaryInput {
  snapshot: Snapshot;
  snapshotBytes: number;
  maxSnapshotBytes?: number;
  durationMs: number;
  outDir: string;
  snapshotPath?: string;
  docPath?: string;
  checkResult?: CheckResult;
  dryRun?: boolean;
}

export interface HealthScore {
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
}

function getColors(options?: TerminalRenderOptions) {
  return pc.createColors(options?.color ?? pc.isColorSupported);
}

/** Computes a deterministic 0-100 Architecture Health score and letter grade. */
export function computeHealthScore(
  snapshot: Snapshot,
  checkResult?: CheckResult,
): HealthScore {
  const evaluated = checkResult ?? evaluateRules(snapshot);
  const countByRule = (ruleId: RuleIssue['ruleId']): number =>
    evaluated.issues.filter((i) => i.ruleId === ruleId).length;

  let score = 100;
  score -= Math.min(60, countByRule('no-circular-deps') * 20);
  score -= Math.min(36, countByRule('layer-boundaries') * 12);
  score -= Math.min(36, countByRule('forbidden-imports') * 12);
  score -= Math.min(24, countByRule('no-god-modules') * 6);
  score -= Math.min(16, countByRule('max-fan-out') * 4);
  score -= Math.min(10, countByRule('no-orphan-modules') * 2);
  score -= countByRule('snapshot-size-budget') > 0 ? 5 : 0;

  const clamped = Math.max(0, Math.min(100, score));
  const grade: HealthScore['grade'] =
    clamped >= 90
      ? 'A'
      : clamped >= 75
        ? 'B'
        : clamped >= 60
          ? 'C'
          : clamped >= 40
            ? 'D'
            : 'F';

  return { score: clamped, grade };
}

function renderRuleIssuesTable(
  issues: readonly RuleIssue[],
  c: ReturnType<typeof pc.createColors>,
): string[] {
  if (issues.length === 0) {
    return [`  ${c.green('✓')} ${c.green('No architecture violations detected.')}`];
  }

  const lines: string[] = [];
  const ruleWidth = Math.max(4, ...issues.map((i) => i.ruleId.length));
  lines.push(
    `  ${c.dim('SEV  ')}  ${c.dim('RULE'.padEnd(ruleWidth))}  ${c.dim('DETAILS')}`,
  );
  lines.push(
    `  ${c.dim('─────')}  ${c.dim('─'.repeat(ruleWidth))}  ${c.dim('───────────────────────────────')}`,
  );

  for (const issue of issues) {
    const sevBadge =
      issue.severity === 'error'
        ? c.red(c.bold('ERROR'))
        : c.yellow(c.bold('WARN '));
    const ruleText = issue.ruleId.padEnd(ruleWidth);
    lines.push(`  ${sevBadge}  ${c.cyan(ruleText)}  ${issue.message}`);
  }
  return lines;
}

function formatHealthBadge(
  health: HealthScore,
  c: ReturnType<typeof pc.createColors>,
): string {
  const label = `${health.score}/100 (Grade ${health.grade})`;
  if (health.score >= 90) return c.green(c.bold(label));
  if (health.score >= 70) return c.yellow(c.bold(label));
  return c.red(c.bold(label));
}

/** Formats a concise, screenshot-ready CLI summary for `syne scan`. */
export function formatScanSummary(
  input: ScanSummaryInput,
  options?: TerminalRenderOptions,
): string {
  const check =
    input.checkResult ?? evaluateRules(input.snapshot, undefined, input.snapshotBytes);
  const health = computeHealthScore(input.snapshot, check);

  if (options?.json) {
    return `${JSON.stringify(
      {
        project: input.snapshot.meta.name,
        durationMs: Math.round(input.durationMs),
        snapshotBytes: input.snapshotBytes,
        health,
        metrics: input.snapshot.metrics,
        issues: check.issues,
        dryRun: Boolean(input.dryRun),
      },
      null,
      2,
    )}\n`;
  }

  const c = getColors(options);
  const { meta, metrics } = input.snapshot;
  const kb = (input.snapshotBytes / 1024).toFixed(2);
  const budgetKb = ((input.maxSnapshotBytes ?? SNAPSHOT_SIZE_BUDGET_BYTES) / 1024).toFixed(2);
  const stack = [...meta.languages, ...meta.frameworks].join(', ') || 'none';
  const durationStr = `${Math.round(input.durationMs)}ms`;

  const lines: string[] = [
    '',
    `  ${c.cyan(c.bold('◆ syne scan'))}  ${c.bold(meta.name)} ${c.dim(`(${stack})`)}`,
    `  ${c.dim('──────────────────────────────────────────────────────────')}`,
    `  ${c.dim('Scan Time   :')} ${c.white(durationStr)}`,
    `  ${c.dim('Snapshot    :')} ${c.white(`${kb} KB`)} ${c.dim(`/ ${budgetKb} KB budget`)}`,
    `  ${c.dim('Health      :')} ${formatHealthBadge(health, c)}`,
    '',
    `  ${c.bold('Architecture Inventory')}`,
    `    Files Scanned : ${c.bold(String(metrics.filesScanned).padStart(4))}    Modules : ${c.bold(String(metrics.modules).padStart(4))}    Edges    : ${c.bold(String(metrics.edges).padStart(4))}`,
    `    API Routes    : ${c.bold(String(metrics.routes).padStart(4))}    Models  : ${c.bold(String(metrics.models).padStart(4))}    Services : ${c.bold(String(metrics.services).padStart(4))}`,
    `    Circular Deps : ${metrics.circularDeps > 0 ? c.red(c.bold(String(metrics.circularDeps).padStart(4))) : c.green(c.bold('   0'))}    Max In  : ${c.bold(String(metrics.maxFanIn).padStart(4))}    Max Out  : ${c.bold(String(metrics.maxFanOut).padStart(4))}`,
    '',
    `  ${c.bold('Rule Checks')}`,
    ...renderRuleIssuesTable(check.issues, c),
    '',
  ];

  if (input.dryRun) {
    lines.push(`  ${c.yellow('Dry run:')} no files written to disk.`);
  } else {
    if (input.snapshotPath) {
      lines.push(`  ${c.green('✓')} Snapshot : ${c.dim(input.snapshotPath)}`);
    } else {
      lines.push(`  ${c.green('✓')} Output   : ${c.dim(input.outDir)}`);
    }
    if (input.docPath) {
      lines.push(`  ${c.green('✓')} Diagrams : ${c.dim(input.docPath)}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

function formatRiskBadge(
  risk: DriftRisk,
  c: ReturnType<typeof pc.createColors>,
): string {
  if (risk === 'breaking') return c.red(c.bold('BREAKING  '));
  if (risk === 'structural') return c.yellow(c.bold('STRUCTURAL'));
  return c.cyan('MINOR     ');
}

/** Formats an architecture drift report for `syne diff`. */
export function formatDriftReport(
  report: DriftReport,
  options?: TerminalRenderOptions,
): string {
  if (options?.json) {
    return `${JSON.stringify(report, null, 2)}\n`;
  }

  const c = getColors(options);
  const lines: string[] = [
    '',
    `  ${c.cyan(c.bold('◆ syne diff'))}  ${report.status === 'clean' ? c.green(c.bold('CLEAN')) : c.yellow(c.bold('DRIFT DETECTED'))}`,
    `  ${c.dim('──────────────────────────────────────────────────────────')}`,
  ];

  if (report.status === 'clean') {
    lines.push(
      `  ${c.green('✓')} Codebase matches the persisted snapshot (0 drift items).`,
      '',
    );
    return lines.join('\n');
  }

  lines.push(
    `  Breaking: ${report.summary.breaking > 0 ? c.red(c.bold(String(report.summary.breaking))) : c.green('0')}  |  Structural: ${c.yellow(c.bold(String(report.summary.structural)))}  |  Minor: ${c.cyan(String(report.summary.minor))}`,
    '',
    `  ${c.dim('RISK      ')}  ${c.dim('CHANGE  ')}  ${c.dim('CATEGORY')}  ${c.dim('DETAILS')}`,
    `  ${c.dim('──────────')}  ${c.dim('────────')}  ${c.dim('────────')}  ${c.dim('────────────────────────────')}`,
  );

  for (const item of report.items) {
    lines.push(
      `  ${formatRiskBadge(item.risk, c)}  ${item.change.padEnd(8)}  ${item.category.padEnd(8)}  ${item.summary}`,
    );
  }

  if (report.metricDeltas.length > 0) {
    lines.push('', `  ${c.bold('Metric Deltas')}`);
    for (const d of report.metricDeltas) {
      const sign = d.delta > 0 ? `+${d.delta}` : String(d.delta);
      lines.push(`    ${d.key.padEnd(16)} ${d.before} -> ${d.after} (${sign})`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

/** Formats rule check results for `syne check`. */
export function formatCheckResult(
  result: CheckResult,
  options?: TerminalRenderOptions,
  meta?: { snapshot?: Snapshot; durationMs?: number },
): string {
  const health = meta?.snapshot ? computeHealthScore(meta.snapshot, result) : undefined;

  if (options?.json) {
    return `${JSON.stringify(
      {
        ...result,
        ...(health ? { health } : {}),
        ...(meta?.durationMs !== undefined
          ? { durationMs: Math.round(meta.durationMs) }
          : {}),
      },
      null,
      2,
    )}\n`;
  }

  const c = getColors(options);
  const statusBadge = result.passed
    ? c.green(c.bold('PASSED'))
    : c.red(c.bold('FAILED'));

  const lines: string[] = [
    '',
    `  ${c.cyan(c.bold('◆ syne check'))}  ${statusBadge}${meta?.snapshot ? c.dim(` (${meta.snapshot.meta.name})`) : ''}`,
    `  ${c.dim('──────────────────────────────────────────────────────────')}`,
  ];

  if (meta?.durationMs !== undefined) {
    lines.push(`  ${c.dim('Duration    :')} ${Math.round(meta.durationMs)}ms`);
  }
  if (health) {
    lines.push(`  ${c.dim('Health      :')} ${formatHealthBadge(health, c)}`);
  }
  lines.push(
    `  ${c.dim('Violations  :')} ${c.red(String(result.counts.errors))} error(s), ${c.yellow(String(result.counts.warnings))} warning(s)`,
    '',
    ...renderRuleIssuesTable(result.issues, c),
    '',
  );

  return lines.join('\n');
}

/** Formats an ultra-compact AI-ready context bundle (<800 tokens by default) for `syne context`. */
export function formatContextBundle(
  slice: ContextSlice,
  options: { format?: 'markdown' | 'json'; maxTokens?: number } = {},
): string {
  const format = options.format ?? 'markdown';
  const maxTokens = Math.max(150, options.maxTokens ?? 800);

  if (format === 'json') {
    return `${JSON.stringify(slice, null, 2)}\n`;
  }

  const matchedSet = new Set(
    slice.resolvedKind === 'route'
      ? slice.routes.map((r) => r.module)
      : slice.resolvedKind === 'model'
        ? slice.nodes.filter((n) => n.layer === 'data').map((n) => n.id)
        : slice.resolvedKind === 'service'
          ? slice.nodes.filter((n) => n.layer === 'infra' || n.layer === 'data').map((n) => n.id)
          : slice.matchedIds,
  );
  const upstream = slice.edges
    .filter((e) => matchedSet.has(e.to) && !matchedSet.has(e.from))
    .sort((a, b) => compareAscii(a.from, b.from));
  const downstream = slice.edges
    .filter((e) => matchedSet.has(e.from) && !matchedSet.has(e.to))
    .sort((a, b) => compareAscii(a.to, b.to));

  const sections: string[] = [
    `# Context: \`${slice.target}\` (${slice.resolvedKind})`,
    '',
    `**Matched:** ${slice.matchedIds.map((id) => `\`${id}\``).join(', ') || '_none_'}`,
    '',
    '## Modules',
    ...slice.nodes.slice(0, 12).map((n) => {
      const tag = matchedSet.has(n.id) ? ' **(focus)**' : '';
      return `- \`${n.id}\` [${n.layer}, ${n.files}f, in=${n.fanIn}, out=${n.fanOut}]${tag}`;
    }),
  ];

  sections.push(
    '',
    '## Direct Dependencies',
    `- **Upstream (callers):** ${
      upstream.length > 0
        ? upstream.map((e) => `\`${e.from}\` (${e.kind} x${e.weight})`).join(', ')
        : '_none_'
    }`,
    `- **Downstream (imports):** ${
      downstream.length > 0
        ? downstream.map((e) => `\`${e.to}\` (${e.kind} x${e.weight})`).join(', ')
        : '_none_'
    }`,
  );

  if (slice.routes.length > 0) {
    sections.push(
      '',
      '## Routes',
      ...slice.routes
        .slice(0, 8)
        .map((r) => `- \`${r.method} ${r.path}\` (${r.file})`),
    );
  }

  if (slice.models.length > 0) {
    sections.push(
      '',
      '## Data Models',
      ...slice.models.slice(0, 6).map((m) => {
        const fields = m.fields
          .slice(0, 6)
          .map((f) => `${f.name}:${f.type}`)
          .join(', ');
        return `- **${m.name}** (${m.kind}): ${fields}`;
      }),
    );
  }

  const miniGraph = renderContextMermaid(slice).trimEnd();
  const withGraph = [
    ...sections,
    '',
    '## Graph',
    '```mermaid',
    miniGraph,
    '```',
    '',
  ].join('\n');

  const charBudget = Math.floor(maxTokens * 3.8);
  if (withGraph.length <= charBudget) {
    return withGraph;
  }

  const withoutGraph = `${sections.join('\n')}\n`;
  if (withoutGraph.length <= charBudget) {
    return withoutGraph;
  }

  return `${withoutGraph.slice(0, Math.max(80, charBudget - 18)).trimEnd()}\n\n_[truncated]_\n`;
}

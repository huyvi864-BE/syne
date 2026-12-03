import pc from 'picocolors';
import { type DriftReport, type DriftRisk } from '../core/drift.js';
import { type ContextSlice } from '../core/graph.js';
import { type ImpactReport, type ImpactRiskLevel } from '../core/impact.js';
import { type InitResult } from '../core/init.js';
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
    if (issue.locations && issue.locations.length > 0) {
      const indent = ' '.repeat(2 + 5 + 2 + ruleWidth + 2);
      for (const loc of issue.locations) {
        lines.push(`${indent}${c.dim('↳')} ${c.dim(loc)}`);
      }
    }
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
    slice.seedModules && slice.seedModules.length > 0
      ? slice.seedModules
      : slice.resolvedKind === 'route'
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

function formatRiskLevelBadge(
  risk: ImpactRiskLevel,
  c: ReturnType<typeof pc.createColors>,
): string {
  if (risk === 'CRITICAL') return c.red(c.bold('CRITICAL'));
  if (risk === 'HIGH') return c.magenta(c.bold('HIGH'));
  if (risk === 'MEDIUM') return c.yellow(c.bold('MEDIUM'));
  return c.green(c.bold('LOW'));
}

function renderImpactMarkdown(
  report: ImpactReport,
  maxTokens: number,
): string {
  const charBudget = Math.max(200, Math.floor(maxTokens * 3.8));

  const formatLimited = <T>(
    items: readonly T[],
    limit: number,
    renderItem: (item: T) => string,
  ): string => {
    if (items.length === 0) return '_none_';
    const shown = items.slice(0, limit).map(renderItem);
    const remaining = items.length - shown.length;
    if (remaining > 0) {
      shown.push(`+${remaining} more`);
    }
    return shown.join(', ');
  };

  const buildDoc = (caps: {
    direct: number;
    transitive: number;
    routes: number;
    entries: number;
    models: number;
  }): string => {
    const s = report.summary;
    const lines: string[] = [
      `# Blast Radius: \`${report.target}\` (${report.resolvedKind})`,
      '',
      `- **Risk:** **${report.riskLevel}** — ${report.riskReason}`,
      `- **Seeds:** ${report.seedModules.map((id) => `\`${id}\``).join(', ') || '_none_'} (depth ${report.depth}${report.truncated ? ', truncated' : ''})`,
      `- **Coverage:** ${s.totalAffectedModules}/${s.totalModules} modules (${s.affectedModulePercent}%), ${s.directCount} direct, ${s.transitiveCount} transitive, ${s.affectedRoutesCount} route(s), ${s.affectedEntryPointsCount} entry point(s)`,
      '',
      '## Direct Dependents (hop 1)',
      report.directDependents.length > 0
        ? report.directDependents
            .slice(0, caps.direct)
            .map((d) => `- \`${d.moduleId}\` [${d.layer}]${d.entryPoint ? ' *(entry)*' : ''}`)
            .concat(
              report.directDependents.length > caps.direct
                ? [`- _+${report.directDependents.length - caps.direct} more_`]
                : [],
            )
            .join('\n')
        : '_none_',
      '',
      `## Transitive Dependents (hop 2..${report.depth})`,
      report.transitiveDependents.length > 0
        ? report.transitiveDependents
            .slice(0, caps.transitive)
            .map((d) => `- \`${d.moduleId}\` [hop ${d.hop}, ${d.layer}]: ${d.path.map((p) => `\`${p}\``).join(' -> ')}`)
            .concat(
              report.transitiveDependents.length > caps.transitive
                ? [`- _+${report.transitiveDependents.length - caps.transitive} more_`]
                : [],
            )
            .join('\n')
        : '_none_',
      '',
      '## Affected Entry Points & Routes',
      `- **Entry Points:** ${formatLimited(report.affectedEntryPoints, caps.entries, (e) => `\`${e}\``)}`,
      `- **Routes:** ${formatLimited(report.affectedRoutes, caps.routes, (r) => `\`${r.method} ${r.path}\``)}`,
    ];

    if (report.affectedModels.length > 0) {
      lines.push(
        `- **Models:** ${formatLimited(report.affectedModels, caps.models, (m) => `\`${m}\``)}`,
      );
    }

    lines.push('');
    return lines.join('\n');
  };

  for (const cap of [25, 12, 8, 5, 3, 1]) {
    const candidate = buildDoc({
      direct: cap,
      transitive: cap,
      routes: Math.max(2, cap),
      entries: Math.max(2, cap),
      models: Math.max(2, cap),
    });
    if (candidate.length <= charBudget) {
      return candidate;
    }
  }

  const tightest = buildDoc({
    direct: 1,
    transitive: 1,
    routes: 2,
    entries: 2,
    models: 2,
  });
  return `${tightest.slice(0, Math.max(80, charBudget - 18)).trimEnd()}\n\n_[truncated]_\n`;
}

/** Formats blast-radius impact output as JSON, compact AI Markdown, or terminal summary. */
export function formatImpactReport(
  report: ImpactReport,
  options: TerminalRenderOptions & { markdown?: boolean; maxTokens?: number } = {},
): string {
  if (options.json) {
    return `${JSON.stringify(report, null, 2)}\n`;
  }

  if (options.markdown) {
    return renderImpactMarkdown(report, options.maxTokens ?? 800);
  }

  const c = getColors(options);
  const s = report.summary;
  const lines: string[] = [
    '',
    `  ${c.cyan(c.bold('◆ syne impact'))}  ${c.bold(report.target)} ${c.dim(`(${report.resolvedKind})`)}`,
    `  ${c.dim('──────────────────────────────────────────────────────────')}`,
    `  ${c.dim('Risk Level  :')} ${formatRiskLevelBadge(report.riskLevel, c)}`,
    `  ${c.dim('Reason      :')} ${report.riskReason}`,
    `  ${c.dim('Depth       :')} ${report.depth}${report.truncated ? c.yellow(' (more nodes exist beyond depth limit)') : ''}`,
    `  ${c.dim('Seeds       :')} ${report.seedModules.join(', ') || c.dim('none')}`,
    `  ${c.dim('Blast Radius:')} ${c.bold(`${s.totalAffectedModules}/${s.totalModules}`)} modules (${s.affectedModulePercent}%), ${c.bold(String(s.directCount))} direct, ${c.bold(String(s.transitiveCount))} transitive`,
    '',
    `  ${c.bold('Direct Dependents (hop 1)')}`,
  ];

  if (report.directDependents.length === 0) {
    lines.push(`    ${c.dim('none')}`);
  } else {
    for (const dep of report.directDependents) {
      const entryTag = dep.entryPoint ? c.yellow(' [entry]') : '';
      lines.push(`    - ${c.white(dep.moduleId)} ${c.dim(`[${dep.layer}]`)}${entryTag}`);
    }
  }

  lines.push('', `  ${c.bold(`Transitive Dependents (hop 2..${report.depth})`)}`);
  if (report.transitiveDependents.length === 0) {
    lines.push(`    ${c.dim('none')}`);
  } else {
    for (const dep of report.transitiveDependents) {
      const entryTag = dep.entryPoint ? c.yellow(' [entry]') : '';
      lines.push(
        `    - ${c.white(dep.moduleId)} ${c.dim(`[hop ${dep.hop}, ${dep.layer}]`)}${entryTag} ${c.dim(`(${dep.path.join(' -> ')})`)}`,
      );
    }
  }

  lines.push('', `  ${c.bold(`Affected API Routes (${report.affectedRoutes.length})`)}`);
  if (report.affectedRoutes.length === 0) {
    lines.push(`    ${c.dim('none')}`);
  } else {
    for (const r of report.affectedRoutes) {
      lines.push(`    - ${c.cyan(r.method.padEnd(6))} ${r.path} ${c.dim(`(${r.module})`)}`);
    }
  }

  lines.push('', `  ${c.bold(`Affected Entry Points (${report.affectedEntryPoints.length})`)}`);
  if (report.affectedEntryPoints.length === 0) {
    lines.push(`    ${c.dim('none')}`);
  } else {
    for (const ep of report.affectedEntryPoints) {
      lines.push(`    - ${ep}`);
    }
  }

  if (report.affectedModels.length > 0) {
    lines.push('', `  ${c.bold(`Affected Data Models (${report.affectedModels.length})`)}`);
    lines.push(`    ${report.affectedModels.join(', ')}`);
  }

  lines.push('');
  return lines.join('\n');
}

export interface InitBaselineSummary {
  modules: number;
  edges: number;
  routes: number;
  models: number;
  errors: number;
  warnings: number;
  healthScore: number;
  healthGrade: HealthScore['grade'];
  snapshotPath: string;
  docPath?: string;
}

/** Formats 1-touch onboarding output (`syne init`) including installed files and MCP config snippet. */
export function formatInitResult(
  result: InitResult,
  options?: TerminalRenderOptions,
  initialScan?: InitBaselineSummary,
): string {
  if (options?.json) {
    return `${JSON.stringify(
      {
        ...result,
        ...(initialScan ? { initialScan } : {}),
      },
      null,
      2,
    )}\n`;
  }

  const c = getColors(options);
  const lines: string[] = [
    '',
    `  ${c.cyan(c.bold('◆ syne init'))}  ${c.dim(`agents: ${result.agents.join(', ')}`)}`,
    `  ${c.dim('──────────────────────────────────────────────────────────')}`,
    `  ${c.bold('Files')}`,
  ];

  for (const file of result.files) {
    if (file.status === 'created') {
      lines.push(`    ${c.green('+ created    ')} ${file.path}`);
    } else if (file.status === 'overwritten') {
      lines.push(`    ${c.yellow('~ overwritten')} ${file.path}`);
    } else {
      lines.push(`    ${c.dim('- skipped    ')} ${c.dim(`${file.path} (already exists; pass --force to overwrite)`)}`);
    }
  }

  if (initialScan) {
    const healthColor =
      initialScan.healthScore >= 90
        ? c.green
        : initialScan.healthScore >= 70
          ? c.yellow
          : c.red;
    lines.push(
      '',
      `  ${c.bold('Baseline Scan')}`,
      `    Modules : ${initialScan.modules}   Edges : ${initialScan.edges}   Routes : ${initialScan.routes}   Models : ${initialScan.models}`,
      `    Health  : ${healthColor(c.bold(`${initialScan.healthScore}/100 (Grade ${initialScan.healthGrade})`))}   (${initialScan.errors} error(s), ${initialScan.warnings} warning(s))`,
      `    Outputs : ${initialScan.snapshotPath}${initialScan.docPath ? `, ${initialScan.docPath}` : ''}`,
    );
  }

  lines.push(
    '',
    `  ${c.bold('MCP Server Configuration')} ${c.dim('(copy into your agent MCP settings)')}`,
    ...result.mcpConfigJson
      .trimEnd()
      .split('\n')
      .map((line) => `    ${c.cyan(line)}`),
    '',
    `  ${c.bold('Next Step')}`,
    initialScan
      ? `    Run ${c.white('npx syne-cli check')} or ${c.white('npx syne-cli impact <target>')} to inspect your codebase.`
      : `    Run ${c.white('npx syne-cli scan && npx syne-cli check')} to generate your architecture baseline.`,
    '',
  );

  return lines.join('\n');
}

import {
  SNAPSHOT_SIZE_BUDGET_BYTES,
  compareAscii,
  serializeSnapshot,
  type ArchitectureLayer,
  type Snapshot,
} from '../schema/snapshot.js';
import { detectCycles } from './graph.js';

export type RuleSeverity = 'error' | 'warn';

export type RuleId =
  | 'no-circular-deps'
  | 'no-god-modules'
  | 'layer-boundaries'
  | 'max-fan-out'
  | 'no-orphan-modules'
  | 'snapshot-size-budget';

export interface LayerBoundaryRule {
  from: ArchitectureLayer;
  disallow: ArchitectureLayer[];
}

export interface RulesConfig {
  maxFanIn?: number;
  maxFanOut?: number;
  maxSnapshotBytes?: number;
  allowOrphans?: string[];
  layerBoundaries?: LayerBoundaryRule[];
  severities?: Partial<Record<RuleId, RuleSeverity>>;
}

export interface RuleIssue {
  ruleId: RuleId;
  severity: RuleSeverity;
  message: string;
  targets: string[];
}

export interface CheckResult {
  passed: boolean;
  issues: RuleIssue[];
  counts: {
    errors: number;
    warnings: number;
  };
}

export const DEFAULT_LAYER_BOUNDARIES: readonly LayerBoundaryRule[] = [
  { from: 'ui', disallow: ['data', 'infra'] },
  { from: 'domain', disallow: ['ui', 'api'] },
  { from: 'data', disallow: ['ui', 'api'] },
  { from: 'shared', disallow: ['ui', 'api', 'app', 'domain', 'data', 'infra'] },
];

export const DEFAULT_RULES_CONFIG: Required<
  Pick<RulesConfig, 'maxFanIn' | 'maxFanOut' | 'maxSnapshotBytes'>
> & { layerBoundaries: readonly LayerBoundaryRule[] } = {
  maxFanIn: 8,
  maxFanOut: 10,
  maxSnapshotBytes: SNAPSHOT_SIZE_BUDGET_BYTES,
  layerBoundaries: DEFAULT_LAYER_BOUNDARIES,
};

const DEFAULT_RULE_SEVERITIES: Record<RuleId, RuleSeverity> = {
  'no-circular-deps': 'error',
  'layer-boundaries': 'error',
  'no-god-modules': 'warn',
  'max-fan-out': 'warn',
  'no-orphan-modules': 'warn',
  'snapshot-size-budget': 'warn',
};

const DEFAULT_ENTRYPOINT_IDS = new Set([
  'root',
  'src',
  'app',
  'cli',
  'main',
  'index',
  'server',
]);

/** Evaluates built-in and custom architecture rules against a snapshot. */
export function evaluateRules(
  snapshot: Snapshot,
  config: RulesConfig = {},
  snapshotBytes?: number,
): CheckResult {
  const maxFanIn = config.maxFanIn ?? DEFAULT_RULES_CONFIG.maxFanIn;
  const maxFanOut = config.maxFanOut ?? DEFAULT_RULES_CONFIG.maxFanOut;
  const maxSnapshotBytes = config.maxSnapshotBytes ?? DEFAULT_RULES_CONFIG.maxSnapshotBytes;
  const layerBoundaries = config.layerBoundaries ?? DEFAULT_RULES_CONFIG.layerBoundaries;
  const allowOrphans = new Set(config.allowOrphans ?? []);

  const severityOf = (ruleId: RuleId): RuleSeverity =>
    config.severities?.[ruleId] ?? DEFAULT_RULE_SEVERITIES[ruleId];

  const issues: RuleIssue[] = [];

  // Recompute edge-derived fanIn/fanOut so snapshots with edges remain accurate even if manually constructed.
  const incomingByNode = new Map<string, Set<string>>();
  const outgoingByNode = new Map<string, Set<string>>();
  for (const edge of snapshot.moduleGraph.edges) {
    if (edge.from === edge.to) continue;
    if (!outgoingByNode.has(edge.from)) outgoingByNode.set(edge.from, new Set());
    if (!incomingByNode.has(edge.to)) incomingByNode.set(edge.to, new Set());
    outgoingByNode.get(edge.from)!.add(edge.to);
    incomingByNode.get(edge.to)!.add(edge.from);
  }

  // 1. Circular dependency detection via Tarjan SCC.
  const cycles = detectCycles(snapshot.moduleGraph);
  for (const cycle of cycles) {
    issues.push({
      ruleId: 'no-circular-deps',
      severity: severityOf('no-circular-deps'),
      message: `Circular dependency detected across modules: ${cycle.nodes.join(' -> ')}`,
      targets: [...cycle.nodes],
    });
  }

  // 2. Layer boundary checks.
  const nodeMap = new Map(snapshot.moduleGraph.nodes.map((node) => [node.id, node]));
  const disallowMap = new Map<ArchitectureLayer, Set<ArchitectureLayer>>();
  for (const rule of layerBoundaries) {
    let set = disallowMap.get(rule.from);
    if (!set) {
      set = new Set<ArchitectureLayer>();
      disallowMap.set(rule.from, set);
    }
    for (const targetLayer of rule.disallow) {
      set.add(targetLayer);
    }
  }

  const seenBoundaryEdges = new Set<string>();
  for (const edge of snapshot.moduleGraph.edges) {
    if (edge.kind === 'type') continue;
    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    if (!fromNode || !toNode) continue;

    const disallowed = disallowMap.get(fromNode.layer);
    if (!disallowed?.has(toNode.layer)) continue;

    const dedupeKey = `${edge.from}\0${edge.to}`;
    if (seenBoundaryEdges.has(dedupeKey)) continue;
    seenBoundaryEdges.add(dedupeKey);

    issues.push({
      ruleId: 'layer-boundaries',
      severity: severityOf('layer-boundaries'),
      message: `Layer boundary violation: "${edge.from}" (${fromNode.layer}) imports "${edge.to}" (${toNode.layer})`,
      targets: [edge.from, edge.to],
    });
  }

  // 3. God modules (excessive fan-in), high fan-out, and orphan modules.
  for (const node of snapshot.moduleGraph.nodes) {
    const effectiveFanIn = Math.max(node.fanIn, incomingByNode.get(node.id)?.size ?? 0);
    const effectiveFanOut = Math.max(node.fanOut, outgoingByNode.get(node.id)?.size ?? 0);

    if (effectiveFanIn > maxFanIn) {
      issues.push({
        ruleId: 'no-god-modules',
        severity: severityOf('no-god-modules'),
        message: `God module candidate: "${node.id}" has fanIn ${effectiveFanIn} (max ${maxFanIn})`,
        targets: [node.id],
      });
    }

    if (effectiveFanOut > maxFanOut) {
      issues.push({
        ruleId: 'max-fan-out',
        severity: severityOf('max-fan-out'),
        message: `Excessive coupling: "${node.id}" has fanOut ${effectiveFanOut} (max ${maxFanOut})`,
        targets: [node.id],
      });
    }

    if (
      effectiveFanIn === 0 &&
      effectiveFanOut === 0 &&
      !allowOrphans.has(node.id) &&
      !DEFAULT_ENTRYPOINT_IDS.has(node.id)
    ) {
      issues.push({
        ruleId: 'no-orphan-modules',
        severity: severityOf('no-orphan-modules'),
        message: `Orphan module "${node.id}" has no incoming or outgoing module dependencies`,
        targets: [node.id],
      });
    }
  }

  // 4. Snapshot size budget.
  const measuredBytes =
    snapshotBytes ?? Buffer.byteLength(serializeSnapshot(snapshot), 'utf8');
  if (measuredBytes > maxSnapshotBytes) {
    issues.push({
      ruleId: 'snapshot-size-budget',
      severity: severityOf('snapshot-size-budget'),
      message: `Snapshot size ${measuredBytes} bytes exceeds ${maxSnapshotBytes} byte budget`,
      targets: ['.syne/snapshot.json'],
    });
  }

  issues.sort((a, b) => {
    const sevCmp = a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1;
    if (sevCmp !== 0) return sevCmp;
    const ruleCmp = compareAscii(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    const targetsCmp = compareAscii(a.targets.join(','), b.targets.join(','));
    return targetsCmp !== 0 ? targetsCmp : compareAscii(a.message, b.message);
  });

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warn').length;

  return {
    passed: errors === 0,
    issues,
    counts: {
      errors,
      warnings,
    },
  };
}

import type { ArchitectureLayer, Snapshot } from '../schema/snapshot.js';

export type RuleSeverity = 'error' | 'warn';

export type RuleId =
  | 'no-circular-deps'
  | 'layer-boundaries'
  | 'max-fan-out'
  | 'no-orphan-modules'
  | 'snapshot-size-budget';

export interface LayerBoundaryRule {
  from: ArchitectureLayer;
  disallow: ArchitectureLayer[];
}

export interface RulesConfig {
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

/** Evaluates built-in and custom architecture rules against a snapshot. */
export function evaluateRules(
  _snapshot: Snapshot,
  _config?: RulesConfig,
  _snapshotBytes?: number,
): CheckResult {
  throw new Error('Not implemented: evaluateRules');
}

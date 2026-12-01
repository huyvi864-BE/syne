import type { Snapshot } from '../schema/snapshot.js';

export type DriftStatus = 'clean' | 'drift';

export type DriftCategory =
  | 'infra'
  | 'route'
  | 'model'
  | 'module'
  | 'edge'
  | 'metric';

export type DriftChangeKind = 'added' | 'removed' | 'modified';

export interface DriftItem {
  category: DriftCategory;
  change: DriftChangeKind;
  id: string;
  summary: string;
}

export interface MetricDelta {
  key: keyof Snapshot['metrics'];
  before: number;
  after: number;
  delta: number;
}

export interface DriftReport {
  status: DriftStatus;
  items: DriftItem[];
  metricDeltas: MetricDelta[];
  summary: {
    added: number;
    removed: number;
    modified: number;
  };
}

/** Compares a persisted baseline snapshot against a live snapshot to detect architecture drift. */
export function diffSnapshots(_baseline: Snapshot, _current: Snapshot): DriftReport {
  throw new Error('Not implemented: diffSnapshots');
}

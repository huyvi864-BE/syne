import type { DriftReport } from '../core/drift.js';
import type { ContextSlice } from '../core/graph.js';
import type { CheckResult } from '../core/rules.js';
import type { Snapshot } from '../schema/snapshot.js';

export interface TerminalRenderOptions {
  color?: boolean;
  json?: boolean;
}

export interface ScanSummaryInput {
  snapshot: Snapshot;
  snapshotBytes: number;
  durationMs: number;
  outDir: string;
  dryRun?: boolean;
}

/** Formats a concise CLI summary for `syne scan`. */
export function formatScanSummary(
  _input: ScanSummaryInput,
  _options?: TerminalRenderOptions,
): string {
  throw new Error('Not implemented: formatScanSummary');
}

/** Formats an architecture drift report for `syne diff`. */
export function formatDriftReport(
  _report: DriftReport,
  _options?: TerminalRenderOptions,
): string {
  throw new Error('Not implemented: formatDriftReport');
}

/** Formats rule check results for `syne check`. */
export function formatCheckResult(
  _result: CheckResult,
  _options?: TerminalRenderOptions,
): string {
  throw new Error('Not implemented: formatCheckResult');
}

/** Formats an AI-ready context bundle in markdown or JSON for `syne context`. */
export function formatContextBundle(
  _slice: ContextSlice,
  _options?: { format?: 'markdown' | 'json'; maxTokens?: number },
): string {
  throw new Error('Not implemented: formatContextBundle');
}

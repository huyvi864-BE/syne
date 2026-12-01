import type { InfraInfo, SnapshotMeta } from '../schema/snapshot.js';

export interface InfraScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Optional relative paths already discovered to avoid redundant globbing. */
  files?: readonly string[];
}

export interface InfraScanResult {
  meta: SnapshotMeta;
  infra: InfraInfo;
}

export interface InfraScanner {
  scan(options: InfraScanOptions): Promise<InfraScanResult>;
}

/**
 * Extracts project metadata, container services, external dependencies, and env key names.
 *
 * Security rule: NEVER read secret values from `.env` or `.env.*` files —
 * only parse key names from template files such as `.env.example`.
 */
export async function scanInfra(_options: InfraScanOptions): Promise<InfraScanResult> {
  throw new Error('Not implemented: scanInfra');
}

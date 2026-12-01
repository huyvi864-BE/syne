import type { DataModel } from '../schema/snapshot.js';

export interface SchemaScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate schema/migration/ORM file paths (POSIX relative to rootDir). */
  files: readonly string[];
}

export interface SchemaScanResult {
  models: DataModel[];
}

export interface SchemaScanner {
  scan(options: SchemaScanOptions): Promise<SchemaScanResult>;
}

/** Extracts data models, fields, and relations from Prisma, Drizzle, and SQL files. */
export async function scanSchema(_options: SchemaScanOptions): Promise<SchemaScanResult> {
  throw new Error('Not implemented: scanSchema');
}

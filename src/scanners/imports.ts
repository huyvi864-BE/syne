import type { EdgeKind } from '../schema/snapshot.js';

export interface RawImportEdge {
  /** Source file path (POSIX relative to rootDir). */
  fromFile: string;
  /** Raw module specifier as written in source code. */
  specifier: string;
  /** Resolved target file path (POSIX relative to rootDir), or null if external/unresolved. */
  resolvedFile: string | null;
  kind: EdgeKind;
}

export interface FileImportInfo {
  file: string;
  imports: RawImportEdge[];
  externalPackages: string[];
}

export interface ImportScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate source file paths (POSIX relative to rootDir). */
  files: readonly string[];
}

export interface ImportScanResult {
  files: FileImportInfo[];
  unresolvedSpecifiers: string[];
}

export interface ImportScanner {
  scan(options: ImportScanOptions): Promise<ImportScanResult>;
}

/** Extracts static, dynamic, and type-only import relationships across JS/TS files. */
export async function scanImports(_options: ImportScanOptions): Promise<ImportScanResult> {
  throw new Error('Not implemented: scanImports');
}

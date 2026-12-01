import type { RouteEntry } from '../schema/snapshot.js';

export interface RouteScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate source file paths (POSIX relative to rootDir). */
  files: readonly string[];
}

export interface RouteScanResult {
  routes: RouteEntry[];
  detectedFrameworks: string[];
}

export interface RouteScanner {
  scan(options: RouteScanOptions): Promise<RouteScanResult>;
}

/** Extracts HTTP and WebSocket route definitions from framework conventions. */
export async function scanRoutes(_options: RouteScanOptions): Promise<RouteScanResult> {
  throw new Error('Not implemented: scanRoutes');
}

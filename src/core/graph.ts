import type {
  ArchitectureLayer,
  DataModel,
  GraphGranularity,
  InfraService,
  ModuleEdge,
  ModuleGraph,
  ModuleNode,
  RouteEntry,
  Snapshot,
} from '../schema/snapshot.js';
import type { FileImportInfo } from '../scanners/imports.js';

export interface GraphBuildOptions {
  granularity?: GraphGranularity;
  maxDepth?: number;
  layerHints?: Record<string, ArchitectureLayer>;
}

export interface CycleInfo {
  /** Ordered list of module IDs forming a strongly connected component cycle. */
  nodes: string[];
}

export interface GraphAnalysis {
  graph: ModuleGraph;
  cycles: CycleInfo[];
  orphanModules: string[];
  maxFanIn: number;
  maxFanOut: number;
}

export type ContextTargetKind = 'module' | 'route' | 'model' | 'service';

export interface ContextQuery {
  target: string;
  depth?: number;
  maxTokens?: number;
}

export interface ContextSlice {
  target: string;
  resolvedKind: ContextTargetKind;
  matchedIds: string[];
  nodes: ModuleNode[];
  edges: ModuleEdge[];
  routes: RouteEntry[];
  models: DataModel[];
  services: InfraService[];
  truncated: boolean;
}

/** Aggregates file-level import data into a deterministic module graph with coupling metrics. */
export function buildModuleGraph(
  _fileImports: readonly FileImportInfo[],
  _options?: GraphBuildOptions,
): GraphAnalysis {
  throw new Error('Not implemented: buildModuleGraph');
}

/** Detects strongly connected module dependency cycles (Tarjan SCC). */
export function detectCycles(_graph: ModuleGraph): CycleInfo[] {
  throw new Error('Not implemented: detectCycles');
}

/** Extracts an N-hop architectural context slice around a target module, route, model, or service. */
export function extractContext(_snapshot: Snapshot, _query: ContextQuery): ContextSlice {
  throw new Error('Not implemented: extractContext');
}

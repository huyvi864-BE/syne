import { matchesLayerPattern, type SyneConfig } from '../config/load.js';
import {
  SNAPSHOT_SCHEMA_VERSION,
  SnapshotSchema,
  canonicalizeSnapshot,
  compareAscii,
  normalizePosixPath,
  type ArchitectureLayer,
  type DataModel,
  type EdgeKind,
  type GraphGranularity,
  type InfraService,
  type ModuleEdge,
  type ModuleGraph,
  type ModuleNode,
  type RouteEntry,
  type Snapshot,
  type WorkspaceEntry,
} from '../schema/snapshot.js';
import {
  createScanFileCache,
  deriveModuleId,
  deriveModuleInfo,
  discoverRepoFiles,
  type ScanFileCache,
} from '../scanners/files.js';
import { scanImports, type FileImportInfo } from '../scanners/imports.js';
import { scanInfra, type InfraScanResult } from '../scanners/infra.js';
import { scanRoutes, type RouteScanResult } from '../scanners/routes.js';
import { scanSchema, type SchemaScanResult } from '../scanners/schema.js';
import { discoverWorkspaces, type WorkspaceMap } from '../scanners/workspace.js';
import { isOrphanExemptModule, resolvePackageEntryModules } from './rules.js';

export interface GraphBuildOptions {
  granularity?: GraphGranularity;
  maxDepth?: number;
  layerHints?: Record<string, ArchitectureLayer>;
  customLayers?: Record<string, string[]>;
  routeModules?: ReadonlySet<string>;
  packageEntryPaths?: readonly string[];
}

export interface CycleInfo {
  /** Ordered list of module IDs forming a strongly connected component cycle. */
  nodes: string[];
}

export interface EdgeSample {
  fromFile: string;
  toFile: string;
  specifier: string;
  kind: EdgeKind;
  line?: number;
}

export function edgeSampleKey(fromModule: string, toModule: string): string {
  return `${normalizePosixPath(fromModule)}\0${normalizePosixPath(toModule)}`;
}

export interface GraphAnalysis {
  graph: ModuleGraph;
  cycles: CycleInfo[];
  orphanModules: string[];
  maxFanIn: number;
  maxFanOut: number;
  edgeSamples?: Record<string, EdgeSample[]>;
}

export type ContextTargetKind = 'workspace' | 'module' | 'route' | 'model' | 'service';

export interface ContextQuery {
  target: string;
  depth?: number;
  maxTokens?: number;
}

export interface ContextSlice {
  target: string;
  resolvedKind: ContextTargetKind;
  matchedIds: string[];
  seedModules?: string[];
  nodes: ModuleNode[];
  edges: ModuleEdge[];
  routes: RouteEntry[];
  models: DataModel[];
  services: InfraService[];
  truncated: boolean;
}

export interface ScanRepositoryResult {
  snapshot: Snapshot;
  edgeSamples: Record<string, EdgeSample[]>;
  diskReads: number;
  workspaceMap: WorkspaceMap;
}

export interface AssembleSnapshotInput {
  infraResult: InfraScanResult;
  routeResult: RouteScanResult;
  schemaResult: SchemaScanResult;
  importResult: ImportScanResultLike;
  filesScanned?: number;
  workspaces?: WorkspaceEntry[];
  graphOptions?: GraphBuildOptions;
}

export interface ImportScanResultLike {
  files: FileImportInfo[];
}

export interface ScanRepositoryOptions {
  ignore?: readonly string[];
  config?: SyneConfig;
  graphOptions?: GraphBuildOptions;
}

const LAYER_SEGMENT_RULES: ReadonlyArray<{ layer: ArchitectureLayer; keywords: readonly string[] }> = [
  {
    layer: 'api',
    keywords: ['api', 'routes', 'route', 'controllers', 'controller', 'endpoints', 'handlers', 'routers', 'router', 'graphql'],
  },
  {
    layer: 'data',
    keywords: ['db', 'database', 'data', 'models', 'model', 'schema', 'schemas', 'prisma', 'drizzle', 'migrations', 'repositories', 'repository', 'repo', 'orm', 'entities', 'entity', 'sql'],
  },
  {
    layer: 'ui',
    keywords: ['ui', 'components', 'component', 'pages', 'views', 'view', 'screens', 'frontend', 'client', 'web', 'widgets', 'hooks', 'layouts'],
  },
  {
    layer: 'infra',
    keywords: ['infra', 'infrastructure', 'config', 'configs', 'env', 'docker', 'deploy', 'telemetry', 'cache', 'queue', 'queues', 'workers', 'worker', 'adapters', 'storage', 'clients'],
  },
  {
    layer: 'domain',
    keywords: ['domain', 'core', 'services', 'service', 'usecases', 'use-cases', 'business', 'logic', 'features', 'modules', 'engine'],
  },
  {
    layer: 'shared',
    keywords: ['shared', 'common', 'utils', 'util', 'helpers', 'helper', 'lib', 'types', 'constants', 'errors'],
  },
  {
    layer: 'app',
    keywords: ['app', 'apps', 'src', 'main', 'cli', 'server', 'cmd', 'root'],
  },
];

const GENERIC_SEGMENTS = new Set([
  'src',
  'app',
  'lib',
  'packages',
  'apps',
  'api',
  'ui',
  'db',
  'data',
  'domain',
  'core',
  'infra',
  'shared',
  'common',
  'utils',
  'routes',
  'services',
  'models',
  'root',
  '.',
]);

const BUILTIN_ARCH_LAYERS = new Set<ArchitectureLayer>([
  'api',
  'app',
  'domain',
  'data',
  'infra',
  'ui',
  'shared',
  'unknown',
]);

/** Infers architectural layer deterministically from module path and optional overrides. */
export function inferLayer(
  modulePath: string,
  layerHints?: Record<string, ArchitectureLayer>,
  customLayers?: Record<string, string[]>,
): ArchitectureLayer {
  const normalized = normalizePosixPath(modulePath);

  if (layerHints) {
    if (layerHints[normalized]) return layerHints[normalized];
    const hintKeys = Object.keys(layerHints).sort((a, b) => b.length - a.length || compareAscii(a, b));
    for (const prefix of hintKeys) {
      const normPrefix = normalizePosixPath(prefix);
      if (normalized === normPrefix || normalized.startsWith(`${normPrefix}/`)) {
        const layer = layerHints[prefix];
        if (layer) return layer;
      }
    }
  }

  if (customLayers) {
    for (const layerName of Object.keys(customLayers).sort(compareAscii)) {
      if (!BUILTIN_ARCH_LAYERS.has(layerName as ArchitectureLayer)) continue;
      const patterns = customLayers[layerName] ?? [];
      if (patterns.some((pat) => matchesLayerPattern(normalized, pat))) {
        return layerName as ArchitectureLayer;
      }
    }
  }

  const segments = normalized
    .toLowerCase()
    .split('/')
    .flatMap((seg) => seg.split(/[-_.]/))
    .filter(Boolean);

  for (const rule of LAYER_SEGMENT_RULES) {
    if (customLayers && Object.hasOwn(customLayers, rule.layer)) continue;
    if (segments.some((seg) => rule.keywords.includes(seg))) {
      return rule.layer;
    }
  }

  return 'unknown';
}

function inferDomain(modulePath: string): string | undefined {
  const normalized = normalizePosixPath(modulePath);
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (!GENERIC_SEGMENTS.has(seg.toLowerCase())) {
      return seg;
    }
  }
  return undefined;
}

/** Detects strongly connected module dependency cycles using Tarjan's SCC algorithm. */
export function detectCycles(graph: ModuleGraph): CycleInfo[] {
  const nodeIds = new Set<string>(graph.nodes.map((n) => normalizePosixPath(n.id)));
  const adj = new Map<string, Set<string>>();
  const selfLoops = new Set<string>();

  for (const edge of graph.edges) {
    if (edge.kind === 'type') continue;
    const from = normalizePosixPath(edge.from);
    const to = normalizePosixPath(edge.to);
    nodeIds.add(from);
    nodeIds.add(to);
    if (from === to) {
      selfLoops.add(from);
      continue;
    }
    let neighbors = adj.get(from);
    if (!neighbors) {
      neighbors = new Set<string>();
      adj.set(from, neighbors);
    }
    neighbors.add(to);
  }

  const sortedNodes = [...nodeIds].sort(compareAscii);
  const sortedAdj = new Map<string, string[]>();
  for (const id of sortedNodes) {
    sortedAdj.set(id, [...(adj.get(id) ?? [])].sort(compareAscii));
  }

  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: CycleInfo[] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of sortedAdj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        const lowV = lowlink.get(v) ?? 0;
        const lowW = lowlink.get(w) ?? 0;
        if (lowW < lowV) lowlink.set(v, lowW);
      } else if (onStack.has(w)) {
        const lowV = lowlink.get(v) ?? 0;
        const idxW = indices.get(w) ?? 0;
        if (idxW < lowV) lowlink.set(v, idxW);
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }

      if (scc.length > 1 || (scc.length === 1 && selfLoops.has(scc[0]!))) {
        cycles.push({ nodes: scc.sort(compareAscii) });
      }
    }
  };

  for (const id of sortedNodes) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }

  return cycles.sort((a, b) => compareAscii(a.nodes.join('\0'), b.nodes.join('\0')));
}

function getModuleKeyForFile(
  file: string,
  granularity: GraphGranularity,
  maxDepth: number,
): { id: string; path: string } {
  const normalized = normalizePosixPath(file);
  if (granularity === 'file') {
    return { id: normalized, path: normalized };
  }
  return deriveModuleInfo(normalized, maxDepth);
}

/** Aggregates file-level import data into a deterministic module graph with coupling metrics. */
export function buildModuleGraph(
  fileImports: readonly FileImportInfo[],
  options: GraphBuildOptions = {},
): GraphAnalysis {
  const granularity: GraphGranularity = options.granularity ?? 'module';
  const maxDepth = options.maxDepth ?? 2;

  const moduleFiles = new Map<string, { path: string; files: Set<string> }>();
  const ensureModule = (modId: string, modPath: string): { path: string; files: Set<string> } => {
    let entry = moduleFiles.get(modId);
    if (!entry) {
      entry = { path: modPath, files: new Set<string>() };
      moduleFiles.set(modId, entry);
    }
    return entry;
  };

  const edgeAccumulator = new Map<
    string,
    { from: string; to: string; kind: EdgeKind; weight: number }
  >();
  const rawSamplesByEdge = new Map<string, Map<string, EdgeSample>>();

  for (const info of fileImports) {
    const normFile = normalizePosixPath(info.file);
    const fromMod = getModuleKeyForFile(normFile, granularity, maxDepth);
    ensureModule(fromMod.id, fromMod.path).files.add(normFile);

    for (const imp of info.imports) {
      if (!imp.resolvedFile) continue;
      const normTarget = normalizePosixPath(imp.resolvedFile);
      const toMod = getModuleKeyForFile(normTarget, granularity, maxDepth);
      ensureModule(toMod.id, toMod.path).files.add(normTarget);

      if (fromMod.id === toMod.id) continue;
      const edgeKey = `${fromMod.id}\0${toMod.id}\0${imp.kind}`;
      const existing = edgeAccumulator.get(edgeKey);
      if (existing) {
        existing.weight += 1;
      } else {
        edgeAccumulator.set(edgeKey, {
          from: fromMod.id,
          to: toMod.id,
          kind: imp.kind,
          weight: 1,
        });
      }

      const sampleBucketKey = edgeSampleKey(fromMod.id, toMod.id);
      let sampleMap = rawSamplesByEdge.get(sampleBucketKey);
      if (!sampleMap) {
        sampleMap = new Map<string, EdgeSample>();
        rawSamplesByEdge.set(sampleBucketKey, sampleMap);
      }
      const dedupeKey = `${normFile}\0${imp.line ?? 0}\0${imp.specifier}\0${normTarget}\0${imp.kind}`;
      if (!sampleMap.has(dedupeKey)) {
        sampleMap.set(dedupeKey, {
          fromFile: normFile,
          toFile: normTarget,
          specifier: imp.specifier,
          kind: imp.kind,
          ...(imp.line !== undefined ? { line: imp.line } : {}),
        });
      }
    }
  }

  const edges: ModuleEdge[] = [...edgeAccumulator.values()].sort((a, b) => {
    const fromCmp = compareAscii(a.from, b.from);
    if (fromCmp !== 0) return fromCmp;
    const toCmp = compareAscii(a.to, b.to);
    return toCmp !== 0 ? toCmp : compareAscii(a.kind, b.kind);
  });

  const incomingByNode = new Map<string, Set<string>>();
  const outgoingByNode = new Map<string, Set<string>>();

  for (const edge of edges) {
    let outSet = outgoingByNode.get(edge.from);
    if (!outSet) {
      outSet = new Set<string>();
      outgoingByNode.set(edge.from, outSet);
    }
    outSet.add(edge.to);

    let inSet = incomingByNode.get(edge.to);
    if (!inSet) {
      inSet = new Set<string>();
      incomingByNode.set(edge.to, inSet);
    }
    inSet.add(edge.from);
  }

  const allFilesSet = new Set<string>();
  for (const entry of moduleFiles.values()) {
    for (const file of entry.files) {
      allFilesSet.add(file);
    }
  }
  const routeModules = options.routeModules ?? new Set<string>();
  const packageEntryModules = resolvePackageEntryModules(options.packageEntryPaths ?? [], {
    knownFiles: allFilesSet,
    granularity,
    maxDepth,
  });

  const nodes: ModuleNode[] = [...moduleFiles.entries()]
    .map(([id, data]) => {
      const fanIn = incomingByNode.get(id)?.size ?? 0;
      const fanOut = outgoingByNode.get(id)?.size ?? 0;
      const domain = inferDomain(data.path);
      const filesForMod = [...data.files].sort(compareAscii);
      const isExempt = isOrphanExemptModule({
        nodeId: id,
        nodePath: data.path,
        moduleFiles: filesForMod,
        routeModules,
        packageEntryModules,
      });
      return {
        id,
        path: data.path,
        layer: inferLayer(data.path, options.layerHints, options.customLayers),
        files: data.files.size,
        fanIn,
        fanOut,
        ...(domain !== undefined ? { domain } : {}),
        ...(isExempt ? { entryPoint: true } : {}),
      };
    })
    .sort((a, b) => {
      const idCmp = compareAscii(a.id, b.id);
      return idCmp !== 0 ? idCmp : compareAscii(a.path, b.path);
    });

  const graph: ModuleGraph = {
    granularity,
    ...(granularity === 'module' ? { collapsedDepth: maxDepth } : {}),
    nodes,
    edges,
  };

  const cycles = detectCycles(graph);
  const orphanModules = nodes
    .filter((n) => n.fanIn === 0 && n.fanOut === 0 && !n.entryPoint)
    .map((n) => n.id)
    .sort(compareAscii);

  const maxFanIn = nodes.reduce((max, n) => (n.fanIn > max ? n.fanIn : max), 0);
  const maxFanOut = nodes.reduce((max, n) => (n.fanOut > max ? n.fanOut : max), 0);

  const edgeSamples: Record<string, EdgeSample[]> = {};
  for (const key of [...rawSamplesByEdge.keys()].sort(compareAscii)) {
    const samples = [...(rawSamplesByEdge.get(key)?.values() ?? [])].sort((a, b) => {
      const aType = a.kind === 'type' ? 1 : 0;
      const bType = b.kind === 'type' ? 1 : 0;
      if (aType !== bType) return aType - bType;
      const fileCmp = compareAscii(a.fromFile, b.fromFile);
      if (fileCmp !== 0) return fileCmp;
      const lineCmp = (a.line ?? 0) - (b.line ?? 0);
      if (lineCmp !== 0) return lineCmp;
      const specCmp = compareAscii(a.specifier, b.specifier);
      return specCmp !== 0 ? specCmp : compareAscii(a.toFile, b.toFile);
    });
    edgeSamples[key] = samples.slice(0, 3);
  }

  return {
    graph,
    cycles,
    orphanModules,
    maxFanIn,
    maxFanOut,
    edgeSamples,
  };
}

/** Merges outputs from all 4 scanners into a validated, canonically sorted v0.1 snapshot. */
export function assembleSnapshot(input: AssembleSnapshotInput): Snapshot {
  const maxDepth = input.graphOptions?.maxDepth ?? 2;
  const granularity = input.graphOptions?.granularity ?? 'module';
  const routeModules = new Set<string>(input.graphOptions?.routeModules ?? []);
  for (const route of input.routeResult.routes) {
    routeModules.add(normalizePosixPath(route.module));
    routeModules.add(
      granularity === 'file'
        ? normalizePosixPath(route.file)
        : deriveModuleId(route.file, maxDepth),
    );
  }
  const packageEntryPaths =
    input.graphOptions?.packageEntryPaths ?? input.infraResult.entryPoints;
  const analysis = buildModuleGraph(input.importResult.files, {
    ...input.graphOptions,
    routeModules,
    packageEntryPaths,
  });
  const mergedFrameworks = new Set<string>([
    ...input.infraResult.meta.frameworks,
    ...input.routeResult.detectedFrameworks,
    ...(input.schemaResult.detectedFrameworks ?? []),
  ]);
  for (const model of input.schemaResult.models) {
    if (model.source.endsWith('.prisma')) {
      mergedFrameworks.add('prisma');
    }
  }

  const rawSnapshot: Snapshot = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    meta: {
      ...input.infraResult.meta,
      frameworks: [...mergedFrameworks].sort(compareAscii),
    },
    ...(input.workspaces && input.workspaces.length > 0 ? { workspaces: input.workspaces } : {}),
    infra: input.infraResult.infra,
    routes: input.routeResult.routes,
    dataModels: input.schemaResult.models,
    moduleGraph: analysis.graph,
    metrics: {
      filesScanned: input.filesScanned ?? input.importResult.files.length,
      modules: analysis.graph.nodes.length,
      routes: input.routeResult.routes.length,
      models: input.schemaResult.models.length,
      services: input.infraResult.infra.services.length,
      edges: analysis.graph.edges.length,
      circularDeps: analysis.cycles.length,
      orphanModules: analysis.orphanModules.length,
      maxFanIn: analysis.maxFanIn,
      maxFanOut: analysis.maxFanOut,
    },
  };

  const validated = SnapshotSchema.parse(rawSnapshot);
  return canonicalizeSnapshot(validated);
}

/** Scans an entire repository and returns both the snapshot and in-memory file/line edge samples. */
export async function scanRepositoryWithDetails(
  rootDir: string,
  options: ScanRepositoryOptions = {},
): Promise<ScanRepositoryResult> {
  const mergedIgnore = [
    ...(options.config?.ignore ?? []),
    ...(options.ignore ?? []),
  ];
  const cache = createScanFileCache(rootDir);
  const [files, workspaceMap] = await Promise.all([
    discoverRepoFiles(rootDir, mergedIgnore),
    discoverWorkspaces(rootDir),
  ]);
  const [infraResult, routeResult, schemaResult, importResult] = await Promise.all([
    scanInfra({ rootDir, files, cache }),
    scanRoutes({ rootDir, files, cache }),
    scanSchema({ rootDir, files, cache }),
    scanImports({ rootDir, files, workspaceMap, cache }),
  ]);

  const workspaces: WorkspaceEntry[] | undefined = workspaceMap.isMonorepo
    ? workspaceMap.workspaces.map((ws) => ({ name: ws.name, path: ws.path }))
    : undefined;

  const customLayers = options.graphOptions?.customLayers ?? options.config?.layers;
  const maxDepth = options.graphOptions?.maxDepth ?? options.config?.maxDepth;
  const graphOptions: GraphBuildOptions | undefined =
    options.graphOptions || customLayers || maxDepth !== undefined
      ? {
          ...options.graphOptions,
          ...(customLayers ? { customLayers } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        }
      : undefined;

  const snapshot = assembleSnapshot({
    infraResult,
    routeResult,
    schemaResult,
    importResult,
    filesScanned: files.length,
    workspaces,
    graphOptions,
  });

  const resolvedDepth = snapshot.moduleGraph.collapsedDepth ?? 2;
  const edgeSamples = buildModuleGraph(importResult.files, {
    granularity: snapshot.moduleGraph.granularity,
    maxDepth: resolvedDepth,
    routeModules: new Set(snapshot.routes.map((r) => normalizePosixPath(r.module))),
    packageEntryPaths: infraResult.entryPoints,
  }).edgeSamples ?? {};

  return {
    snapshot,
    edgeSamples,
    diskReads: cache.diskReads,
    workspaceMap,
  };
}

/** Scans an entire repository and produces a validated, deterministic architecture snapshot. */
export async function scanRepository(
  rootDir: string,
  options: ScanRepositoryOptions = {},
): Promise<Snapshot> {
  const { snapshot } = await scanRepositoryWithDetails(rootDir, options);
  return snapshot;
}

/** Collects in-memory file/line edge samples for an existing snapshot without altering snapshot.json. */
export async function collectEdgeSamplesForSnapshot(
  rootDir: string,
  snapshot: Snapshot,
  options: { ignore?: readonly string[]; config?: SyneConfig; cache?: ScanFileCache } = {},
): Promise<Record<string, EdgeSample[]>> {
  const mergedIgnore = [
    ...(options.config?.ignore ?? []),
    ...(options.ignore ?? []),
  ];
  const cache = options.cache ?? createScanFileCache(rootDir);
  const [files, workspaceMap] = await Promise.all([
    discoverRepoFiles(rootDir, mergedIgnore),
    discoverWorkspaces(rootDir),
  ]);
  const importResult = await scanImports({ rootDir, files, workspaceMap, cache });
  const granularity = snapshot.moduleGraph.granularity;
  const maxDepth = snapshot.moduleGraph.collapsedDepth ?? 2;

  const sampleMapByEdge = new Map<string, Map<string, EdgeSample>>();
  for (const info of importResult.files) {
    const normFile = normalizePosixPath(info.file);
    const fromId = granularity === 'file' ? normFile : deriveModuleId(normFile, maxDepth);

    for (const imp of info.imports) {
      if (!imp.resolvedFile) continue;
      const normTarget = normalizePosixPath(imp.resolvedFile);
      const toId = granularity === 'file' ? normTarget : deriveModuleId(normTarget, maxDepth);
      if (fromId === toId) continue;

      const key = edgeSampleKey(fromId, toId);
      let bucket = sampleMapByEdge.get(key);
      if (!bucket) {
        bucket = new Map<string, EdgeSample>();
        sampleMapByEdge.set(key, bucket);
      }
      const dedupeKey = `${normFile}\0${imp.line ?? 0}\0${imp.specifier}\0${normTarget}\0${imp.kind}`;
      if (!bucket.has(dedupeKey)) {
        bucket.set(dedupeKey, {
          fromFile: normFile,
          toFile: normTarget,
          specifier: imp.specifier,
          kind: imp.kind,
          ...(imp.line !== undefined ? { line: imp.line } : {}),
        });
      }
    }
  }

  const edgeSamples: Record<string, EdgeSample[]> = {};
  for (const key of [...sampleMapByEdge.keys()].sort(compareAscii)) {
    const samples = [...(sampleMapByEdge.get(key)?.values() ?? [])].sort((a, b) => {
      const aType = a.kind === 'type' ? 1 : 0;
      const bType = b.kind === 'type' ? 1 : 0;
      if (aType !== bType) return aType - bType;
      const fileCmp = compareAscii(a.fromFile, b.fromFile);
      if (fileCmp !== 0) return fileCmp;
      const lineCmp = (a.line ?? 0) - (b.line ?? 0);
      if (lineCmp !== 0) return lineCmp;
      const specCmp = compareAscii(a.specifier, b.specifier);
      return specCmp !== 0 ? specCmp : compareAscii(a.toFile, b.toFile);
    });
    edgeSamples[key] = samples.slice(0, 3);
  }
  return edgeSamples;
}

function findNodesInWorkspace(ws: WorkspaceEntry, nodes: readonly ModuleNode[]): string[] {
  const wsPath = normalizePosixPath(ws.path);
  return nodes
    .filter((n) => {
      const nid = normalizePosixPath(n.id);
      const npath = normalizePosixPath(n.path);
      return (
        nid === wsPath ||
        nid.startsWith(`${wsPath}/`) ||
        npath === wsPath ||
        npath.startsWith(`${wsPath}/`)
      );
    })
    .map((n) => normalizePosixPath(n.id))
    .sort(compareAscii);
}

/** Extracts an N-hop architectural context slice around a target workspace, module, route, model, or service. */
export function extractContext(snapshot: Snapshot, query: ContextQuery): ContextSlice {
  const target = query.target.trim();
  const depth = Math.max(1, Math.min(3, query.depth ?? 1));
  const maxTokens = Math.max(100, query.maxTokens ?? 1500);
  const normTarget = normalizePosixPath(target);
  const targetLower = target.toLowerCase();
  const targetUpper = target.toUpperCase();
  const workspaces = snapshot.workspaces ?? [];
  const granularity = snapshot.moduleGraph.granularity;
  const collapsedDepth = snapshot.moduleGraph.collapsedDepth ?? 2;
  const nodeMap = new Map<string, ModuleNode>(
    snapshot.moduleGraph.nodes.map((n) => [normalizePosixPath(n.id), n]),
  );

  let resolvedKind: ContextTargetKind | null = null;
  let matchedIds: string[] = [];
  const seedNodeIds = new Set<string>();

  const setModuleResolution = (ids: string[]): void => {
    resolvedKind = 'module';
    matchedIds = [...new Set(ids)].sort(compareAscii);
    for (const id of matchedIds) seedNodeIds.add(id);
  };

  const setWorkspaceResolution = (matchedWorkspaces: readonly WorkspaceEntry[]): void => {
    resolvedKind = 'workspace';
    matchedIds = [...new Set(matchedWorkspaces.map((w) => w.name))].sort(compareAscii);
    for (const ws of matchedWorkspaces) {
      for (const nid of findNodesInWorkspace(ws, snapshot.moduleGraph.nodes)) {
        seedNodeIds.add(nid);
      }
    }
  };

  const setRouteResolution = (matchedRoutes: readonly RouteEntry[]): void => {
    resolvedKind = 'route';
    matchedIds = [...new Set(matchedRoutes.map((r) => `${r.method} ${r.path}`))].sort(
      compareAscii,
    );
    for (const r of matchedRoutes) {
      const mod = normalizePosixPath(r.module);
      if (nodeMap.has(mod)) {
        seedNodeIds.add(mod);
      } else {
        const derived =
          granularity === 'file'
            ? normalizePosixPath(r.file)
            : deriveModuleId(r.file, collapsedDepth);
        if (nodeMap.has(derived)) seedNodeIds.add(derived);
      }
    }
  };

  const setModelResolution = (matchedModels: readonly DataModel[]): void => {
    resolvedKind = 'model';
    matchedIds = [...new Set(matchedModels.map((m) => m.name))].sort(compareAscii);
    for (const m of matchedModels) {
      const derived =
        granularity === 'file'
          ? normalizePosixPath(m.source)
          : deriveModuleId(m.source, collapsedDepth);
      if (nodeMap.has(derived)) seedNodeIds.add(derived);
    }
    if (seedNodeIds.size === 0) {
      for (const n of snapshot.moduleGraph.nodes) {
        if (n.layer === 'data') seedNodeIds.add(n.id);
      }
    }
    if (seedNodeIds.size === 0) {
      const tokens = new Set<string>();
      for (const m of matchedModels) {
        const lower = m.name.toLowerCase();
        tokens.add(lower);
        if (!lower.endsWith('s')) tokens.add(`${lower}s`);
      }
      for (const n of snapshot.moduleGraph.nodes) {
        const segs = normalizePosixPath(n.path)
          .toLowerCase()
          .split('/')
          .flatMap((s) => s.split(/[-_.]/))
          .filter(Boolean);
        if (segs.some((seg) => tokens.has(seg))) {
          seedNodeIds.add(n.id);
        }
      }
    }
  };

  const setServiceResolution = (matchedServices: readonly InfraService[]): void => {
    resolvedKind = 'service';
    matchedIds = [...new Set(matchedServices.map((s) => s.id))].sort(compareAscii);
    for (const n of snapshot.moduleGraph.nodes) {
      if (n.layer === 'infra' || n.layer === 'data') seedNodeIds.add(n.id);
    }
  };

  // Exact-first resolution: workspace name -> module/file -> workspace path -> route -> model -> service -> partial fallbacks.
  const exactWsByName = workspaces.filter((ws) => ws.name === target);
  if (exactWsByName.length > 0) {
    setWorkspaceResolution(exactWsByName);
  } else {
    const exactModule =
      nodeMap.get(normTarget) ??
      snapshot.moduleGraph.nodes.find((n) => normalizePosixPath(n.path) === normTarget);
    if (exactModule) {
      setModuleResolution([normalizePosixPath(exactModule.id)]);
    } else if (!normTarget.startsWith('/') && !normTarget.startsWith('@')) {
      const isWorkspacePath = workspaces.some(
        (ws) => normalizePosixPath(ws.path) === normTarget,
      );
      if (normTarget.includes('.') && !normTarget.endsWith('/')) {
        const derived =
          granularity === 'file' ? normTarget : deriveModuleId(normTarget, collapsedDepth);
        if (nodeMap.has(derived)) {
          setModuleResolution([derived]);
        }
      } else if (normTarget.includes('/') && !isWorkspacePath) {
        const ancestors = [...nodeMap.keys()]
          .filter((id) => normTarget.startsWith(`${id}/`))
          .sort((a, b) => b.length - a.length || compareAscii(a, b));
        if (ancestors[0]) {
          setModuleResolution([ancestors[0]]);
        }
      }
    }
  }

  if (resolvedKind === null) {
    const exactWsByPath = workspaces.filter(
      (ws) => normalizePosixPath(ws.path) === normTarget,
    );
    if (exactWsByPath.length > 0) {
      setWorkspaceResolution(exactWsByPath);
    }
  }

  if (resolvedKind === null) {
    const exactRoutes = snapshot.routes.filter(
      (r) =>
        r.path === target ||
        `${r.method} ${r.path}`.toUpperCase() === targetUpper,
    );
    if (exactRoutes.length > 0) {
      setRouteResolution(exactRoutes);
    }
  }

  if (resolvedKind === null) {
    const exactModelsCase = snapshot.dataModels.filter((m) => m.name === target);
    const exactModels =
      exactModelsCase.length > 0
        ? exactModelsCase
        : snapshot.dataModels.filter((m) => m.name.toLowerCase() === targetLower);
    if (exactModels.length > 0) {
      setModelResolution(exactModels);
    }
  }

  if (resolvedKind === null) {
    const exactServices = snapshot.infra.services.filter(
      (s) =>
        s.id.toLowerCase() === targetLower || s.name.toLowerCase() === targetLower,
    );
    if (exactServices.length > 0) {
      setServiceResolution(exactServices);
    }
  }

  if (resolvedKind === null) {
    const partialWs = workspaces.filter(
      (ws) =>
        ws.name.toLowerCase().includes(targetLower) ||
        normalizePosixPath(ws.path).toLowerCase().includes(targetLower),
    );
    if (partialWs.length > 0) {
      setWorkspaceResolution(partialWs);
    }
  }

  if (resolvedKind === null) {
    const partialModules = snapshot.moduleGraph.nodes.filter(
      (n) =>
        n.id.toLowerCase().includes(targetLower) ||
        n.path.toLowerCase().includes(targetLower),
    );
    if (partialModules.length > 0) {
      setModuleResolution(partialModules.map((m) => normalizePosixPath(m.id)));
    }
  }

  if (resolvedKind === null) {
    const partialRoutes = snapshot.routes.filter((r) =>
      r.path.toLowerCase().includes(targetLower),
    );
    if (partialRoutes.length > 0) {
      setRouteResolution(partialRoutes);
    }
  }

  if (resolvedKind === null) {
    const partialModels = snapshot.dataModels.filter((m) =>
      m.name.toLowerCase().includes(targetLower),
    );
    if (partialModels.length > 0) {
      setModelResolution(partialModels);
    }
  }

  if (resolvedKind === null) {
    const partialServices = snapshot.infra.services.filter(
      (s) =>
        s.id.toLowerCase().includes(targetLower) ||
        s.name.toLowerCase().includes(targetLower),
    );
    if (partialServices.length > 0) {
      setServiceResolution(partialServices);
    }
  }

  if (resolvedKind === null) {
    throw new Error(`Context target not found: ${query.target}`);
  }

  const undirectedAdj = new Map<string, Set<string>>();
  for (const edge of snapshot.moduleGraph.edges) {
    if (!undirectedAdj.has(edge.from)) undirectedAdj.set(edge.from, new Set());
    if (!undirectedAdj.has(edge.to)) undirectedAdj.set(edge.to, new Set());
    undirectedAdj.get(edge.from)!.add(edge.to);
    undirectedAdj.get(edge.to)!.add(edge.from);
  }

  const visited = new Set<string>(seedNodeIds);
  let frontier = [...seedNodeIds].sort(compareAscii);
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const nextFrontier = new Set<string>();
    for (const current of frontier) {
      const neighbors = [...(undirectedAdj.get(current) ?? [])].sort(compareAscii);
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          nextFrontier.add(neighbor);
        }
      }
    }
    frontier = [...nextFrontier].sort(compareAscii);
  }

  let nodes = snapshot.moduleGraph.nodes
    .filter((n) => visited.has(n.id))
    .sort((a, b) => compareAscii(a.id, b.id));
  let edges = snapshot.moduleGraph.edges
    .filter((e) => visited.has(e.from) && visited.has(e.to))
    .sort((a, b) => compareAscii(`${a.from}\0${a.to}`, `${b.from}\0${b.to}`));
  const routes = snapshot.routes
    .filter((r) => visited.has(r.module) || (resolvedKind === 'route' && r.path.toLowerCase().includes(targetLower)))
    .sort((a, b) => compareAscii(`${a.path}\0${a.method}`, `${b.path}\0${b.method}`));
  const models =
    resolvedKind === 'model'
      ? snapshot.dataModels.filter((m) => matchedIds.includes(m.name))
      : snapshot.dataModels.filter(() => nodes.some((n) => n.layer === 'data'));
  const services =
    resolvedKind === 'service'
      ? snapshot.infra.services.filter((s) => matchedIds.includes(s.id))
      : snapshot.infra.services;

  let truncated = false;
  const approxCharsBudget = maxTokens * 4;
  const slicePayloadSize = (): number =>
    JSON.stringify({ nodes, edges, routes, models, services }).length;

  if (slicePayloadSize() > approxCharsBudget && nodes.length > seedNodeIds.size) {
    truncated = true;
    const seedNodes = nodes.filter((n) => seedNodeIds.has(n.id));
    const nonSeedNodes = nodes.filter((n) => !seedNodeIds.has(n.id));
    while (nonSeedNodes.length > 0 && slicePayloadSize() > approxCharsBudget) {
      nonSeedNodes.pop();
      nodes = [...seedNodes, ...nonSeedNodes].sort((a, b) => compareAscii(a.id, b.id));
      const allowed = new Set(nodes.map((n) => n.id));
      edges = edges.filter((e) => allowed.has(e.from) && allowed.has(e.to));
    }
  }

  return {
    target,
    resolvedKind,
    matchedIds,
    seedModules: [...seedNodeIds].sort(compareAscii),
    nodes,
    edges,
    routes,
    models,
    services,
    truncated,
  };
}

/** Matches a file path/stem target against discovered repo files and returns its owning module ID. */
export async function findMatchingFileModule(
  rootDir: string,
  snapshot: Snapshot,
  target: string,
  extraIgnore: readonly string[] = [],
): Promise<{ matchedFile: string; moduleId: string } | null> {
  const needle = normalizePosixPath(target.trim()).toLowerCase();
  if (!needle) return null;

  const files = await discoverRepoFiles(rootDir, extraIgnore);
  const rankFile = (file: string): number => {
    const lower = file.toLowerCase();
    const lastSlash = lower.lastIndexOf('/');
    const base = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
    const dotIdx = base.lastIndexOf('.');
    const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    if (lower === needle) return 0;
    if (base === needle) return 1;
    if (stem === needle) return 2;
    if (lower.includes(needle)) return 3;
    return 99;
  };

  let matchedFile: string | undefined;
  let bestRank = 99;
  for (const f of files) {
    const rank = rankFile(f);
    if (rank < bestRank) {
      bestRank = rank;
      matchedFile = f;
      if (rank === 0) break;
    }
  }
  if (!matchedFile) return null;

  const normalizedFile = normalizePosixPath(matchedFile);
  const moduleId =
    snapshot.moduleGraph.granularity === 'file'
      ? normalizedFile
      : deriveModuleId(normalizedFile, snapshot.moduleGraph.collapsedDepth ?? 2);
  return { matchedFile: normalizedFile, moduleId };
}

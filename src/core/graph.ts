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
  deriveModuleId,
  deriveModuleInfo,
  discoverRepoFiles,
} from '../scanners/files.js';
import { scanImports, type FileImportInfo } from '../scanners/imports.js';
import { scanInfra, type InfraScanResult } from '../scanners/infra.js';
import { scanRoutes, type RouteScanResult } from '../scanners/routes.js';
import { scanSchema, type SchemaScanResult } from '../scanners/schema.js';
import { discoverWorkspaces } from '../scanners/workspace.js';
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

  return {
    graph,
    cycles,
    orphanModules,
    maxFanIn,
    maxFanOut,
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

/** Scans an entire repository and produces a validated, deterministic architecture snapshot. */
export async function scanRepository(
  rootDir: string,
  options: ScanRepositoryOptions = {},
): Promise<Snapshot> {
  const mergedIgnore = [
    ...(options.config?.ignore ?? []),
    ...(options.ignore ?? []),
  ];
  const [files, workspaceMap] = await Promise.all([
    discoverRepoFiles(rootDir, mergedIgnore),
    discoverWorkspaces(rootDir),
  ]);
  const [infraResult, routeResult, schemaResult, importResult] = await Promise.all([
    scanInfra({ rootDir, files }),
    scanRoutes({ rootDir, files }),
    scanSchema({ rootDir, files }),
    scanImports({ rootDir, files, workspaceMap }),
  ]);

  const workspaces: WorkspaceEntry[] | undefined = workspaceMap.isMonorepo
    ? workspaceMap.workspaces.map((ws) => ({ name: ws.name, path: ws.path }))
    : undefined;

  const customLayers = options.graphOptions?.customLayers ?? options.config?.layers;
  const graphOptions: GraphBuildOptions | undefined =
    options.graphOptions || customLayers
      ? {
          ...options.graphOptions,
          ...(customLayers ? { customLayers } : {}),
        }
      : undefined;

  return assembleSnapshot({
    infraResult,
    routeResult,
    schemaResult,
    importResult,
    filesScanned: files.length,
    workspaces,
    graphOptions,
  });
}

/** Extracts an N-hop architectural context slice around a target module, route, model, or service. */
export function extractContext(snapshot: Snapshot, query: ContextQuery): ContextSlice {
  const target = query.target.trim();
  const depth = Math.max(1, Math.min(3, query.depth ?? 1));
  const maxTokens = Math.max(100, query.maxTokens ?? 1500);
  const targetLower = target.toLowerCase();

  let resolvedKind: ContextTargetKind | null = null;
  let matchedIds: string[] = [];
  const seedNodeIds = new Set<string>();

  const matchingModules = snapshot.moduleGraph.nodes.filter(
    (n) =>
      n.id === target ||
      n.path === target ||
      n.id.toLowerCase().includes(targetLower) ||
      n.path.toLowerCase().includes(targetLower),
  );

  if (matchingModules.length > 0) {
    resolvedKind = 'module';
    matchedIds = matchingModules.map((m) => m.id).sort(compareAscii);
    for (const id of matchedIds) seedNodeIds.add(id);
  } else {
    const matchingRoutes = snapshot.routes.filter(
      (r) => r.path === target || r.path.toLowerCase().includes(targetLower),
    );
    if (matchingRoutes.length > 0) {
      resolvedKind = 'route';
      matchedIds = [...new Set(matchingRoutes.map((r) => `${r.method} ${r.path}`))].sort(
        compareAscii,
      );
      for (const r of matchingRoutes) seedNodeIds.add(r.module);
    } else {
      const matchingModels = snapshot.dataModels.filter(
        (m) => m.name.toLowerCase() === targetLower || m.name.toLowerCase().includes(targetLower),
      );
      if (matchingModels.length > 0) {
        resolvedKind = 'model';
        matchedIds = matchingModels.map((m) => m.name).sort(compareAscii);
        for (const n of snapshot.moduleGraph.nodes) {
          if (n.layer === 'data') seedNodeIds.add(n.id);
        }
      } else {
        const matchingServices = snapshot.infra.services.filter(
          (s) =>
            s.id.toLowerCase() === targetLower ||
            s.name.toLowerCase() === targetLower ||
            s.id.toLowerCase().includes(targetLower) ||
            s.name.toLowerCase().includes(targetLower),
        );
        if (matchingServices.length > 0) {
          resolvedKind = 'service';
          matchedIds = matchingServices.map((s) => s.id).sort(compareAscii);
          for (const n of snapshot.moduleGraph.nodes) {
            if (n.layer === 'infra' || n.layer === 'data') seedNodeIds.add(n.id);
          }
        }
      }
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
): Promise<{ matchedFile: string; moduleId: string } | null> {
  const needle = target.trim().toLowerCase();
  if (!needle) return null;

  const files = await discoverRepoFiles(rootDir);
  const matchedFile = files.find((f) => {
    const lower = f.toLowerCase();
    const lastSlash = lower.lastIndexOf('/');
    const base = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
    const dotIdx = base.lastIndexOf('.');
    const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    return lower === needle || base === needle || stem === needle || lower.includes(needle);
  });
  if (!matchedFile) return null;

  const normalizedFile = normalizePosixPath(matchedFile);
  const moduleId =
    snapshot.moduleGraph.granularity === 'file'
      ? normalizedFile
      : deriveModuleId(normalizedFile, snapshot.moduleGraph.collapsedDepth ?? 2);
  return { matchedFile: normalizedFile, moduleId };
}

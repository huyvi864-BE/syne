import path from 'node:path';
import {
  compareAscii,
  normalizePosixPath,
  type ArchitectureLayer,
  type ModuleNode,
  type RouteEntry,
  type Snapshot,
  type WorkspaceEntry,
} from '../schema/snapshot.js';
import { deriveModuleId } from '../scanners/files.js';

export type ImpactTargetKind = 'module' | 'workspace' | 'route' | 'model';

export type ImpactRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface ImpactOptions {
  target: string;
  depth?: number;
}

export interface ImpactDependent {
  moduleId: string;
  layer: ArchitectureLayer;
  hop: number;
  path: string[];
  entryPoint?: boolean;
}

export interface ImpactSummary {
  totalModules: number;
  seedModules: number;
  directCount: number;
  transitiveCount: number;
  totalAffectedModules: number;
  affectedModulePercent: number;
  totalRoutes: number;
  affectedRoutesCount: number;
  affectedRoutePercent: number;
  affectedEntryPointsCount: number;
}

export interface ImpactReport {
  target: string;
  resolvedKind: ImpactTargetKind;
  matchedTargets: string[];
  seedModules: string[];
  depth: number;
  truncated: boolean;
  riskLevel: ImpactRiskLevel;
  riskReason: string;
  directDependents: ImpactDependent[];
  transitiveDependents: ImpactDependent[];
  affectedRoutes: RouteEntry[];
  affectedEntryPoints: string[];
  affectedModels: string[];
  summary: ImpactSummary;
}

interface ResolvedImpactSeeds {
  resolvedKind: ImpactTargetKind;
  matchedTargets: string[];
  seedModules: string[];
  directRoutes: RouteEntry[];
  matchedModelNames: string[];
}

function dedupeSort(items: readonly string[]): string[] {
  return [...new Set(items)].sort(compareAscii);
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function deriveNodeIdForFile(
  filePath: string,
  granularity: Snapshot['moduleGraph']['granularity'],
  collapsedDepth: number,
): string {
  const norm = normalizePosixPath(filePath);
  return granularity === 'file' ? norm : deriveModuleId(norm, collapsedDepth);
}

function findNodesInWorkspace(
  ws: WorkspaceEntry,
  nodes: readonly ModuleNode[],
): string[] {
  const wsPath = normalizePosixPath(ws.path);
  return dedupeSort(
    nodes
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
      .map((n) => normalizePosixPath(n.id)),
  );
}

function resolveModelSeedModules(
  snapshot: Snapshot,
  matchedModels: Snapshot['dataModels'],
  nodeMap: ReadonlyMap<string, ModuleNode>,
): string[] {
  const granularity = snapshot.moduleGraph.granularity;
  const collapsedDepth = snapshot.moduleGraph.collapsedDepth ?? 2;

  const directSourceSeeds: string[] = [];
  for (const model of matchedModels) {
    const derived = deriveNodeIdForFile(model.source, granularity, collapsedDepth);
    if (nodeMap.has(derived)) {
      directSourceSeeds.push(derived);
    }
  }
  if (directSourceSeeds.length > 0) {
    return dedupeSort(directSourceSeeds);
  }

  const dataLayerSeeds = snapshot.moduleGraph.nodes
    .filter((n) => n.layer === 'data')
    .map((n) => normalizePosixPath(n.id));
  if (dataLayerSeeds.length > 0) {
    return dedupeSort(dataLayerSeeds);
  }

  const modelTokens = new Set<string>();
  for (const model of matchedModels) {
    const lower = model.name.toLowerCase();
    modelTokens.add(lower);
    if (!lower.endsWith('s')) modelTokens.add(`${lower}s`);
  }

  const heuristicSeeds = snapshot.moduleGraph.nodes
    .filter((n) => {
      if (n.domain && modelTokens.has(n.domain.toLowerCase())) return true;
      const segs = normalizePosixPath(n.path)
        .toLowerCase()
        .split('/')
        .flatMap((s) => s.split(/[-_.]/))
        .filter(Boolean);
      return segs.some((seg) => modelTokens.has(seg));
    })
    .map((n) => normalizePosixPath(n.id));

  return dedupeSort(heuristicSeeds);
}

function resolveTargetSeeds(snapshot: Snapshot, rawTarget: string): ResolvedImpactSeeds {
  const target = rawTarget.trim();
  if (!target) {
    throw new Error('Impact target not found: (empty)');
  }

  const nodes = snapshot.moduleGraph.nodes;
  const nodeMap = new Map<string, ModuleNode>(
    nodes.map((n) => [normalizePosixPath(n.id), n]),
  );
  const workspaces = snapshot.workspaces ?? [];
  const granularity = snapshot.moduleGraph.granularity;
  const collapsedDepth = snapshot.moduleGraph.collapsedDepth ?? 2;
  const normTarget = normalizePosixPath(target);
  const targetLower = target.toLowerCase();

  // 1. Exact workspace name (e.g. "@acme/db").
  const exactWsByName = workspaces.filter((ws) => ws.name === target);
  if (exactWsByName.length > 0) {
    return {
      resolvedKind: 'workspace',
      matchedTargets: dedupeSort(exactWsByName.map((w) => w.name)),
      seedModules: dedupeSort(exactWsByName.flatMap((w) => findNodesInWorkspace(w, nodes))),
      directRoutes: [],
      matchedModelNames: [],
    };
  }

  // 2. Exact module ID/path or file path inside a module.
  const exactModule =
    nodeMap.get(normTarget) ??
    nodes.find((n) => normalizePosixPath(n.path) === normTarget);
  if (exactModule) {
    const id = normalizePosixPath(exactModule.id);
    return {
      resolvedKind: 'module',
      matchedTargets: [id],
      seedModules: [id],
      directRoutes: [],
      matchedModelNames: [],
    };
  }

  if (!normTarget.startsWith('/') && !normTarget.startsWith('@')) {
    const hasExt = path.posix.extname(normTarget).length > 0;
    const isWorkspacePath = workspaces.some((w) => normalizePosixPath(w.path) === normTarget);
    if (hasExt) {
      const derived = deriveNodeIdForFile(normTarget, granularity, collapsedDepth);
      if (nodeMap.has(derived)) {
        return {
          resolvedKind: 'module',
          matchedTargets: [derived],
          seedModules: [derived],
          directRoutes: [],
          matchedModelNames: [],
        };
      }
    } else if (normTarget.includes('/') && !isWorkspacePath) {
      const ancestors = [...nodeMap.keys()]
        .filter((id) => normTarget.startsWith(`${id}/`))
        .sort((a, b) => b.length - a.length || compareAscii(a, b));
      if (ancestors[0]) {
        return {
          resolvedKind: 'module',
          matchedTargets: [ancestors[0]],
          seedModules: [ancestors[0]],
          directRoutes: [],
          matchedModelNames: [],
        };
      }
    }
  }

  // 3. Exact workspace path (e.g. "packages/db").
  const exactWsByPath = workspaces.filter(
    (ws) => normalizePosixPath(ws.path) === normTarget,
  );
  if (exactWsByPath.length > 0) {
    return {
      resolvedKind: 'workspace',
      matchedTargets: dedupeSort(exactWsByPath.map((w) => w.name)),
      seedModules: dedupeSort(exactWsByPath.flatMap((w) => findNodesInWorkspace(w, nodes))),
      directRoutes: [],
      matchedModelNames: [],
    };
  }

  // 4. Exact route path or "METHOD /path".
  const targetUpper = target.toUpperCase();
  const exactRoutes = snapshot.routes.filter(
    (r) =>
      r.path === target ||
      `${r.method} ${r.path}`.toUpperCase() === targetUpper,
  );
  if (exactRoutes.length > 0) {
    const seeds = dedupeSort(
      exactRoutes
        .map((r) => {
          const mod = normalizePosixPath(r.module);
          if (nodeMap.has(mod)) return mod;
          const derived = deriveNodeIdForFile(r.file, granularity, collapsedDepth);
          return nodeMap.has(derived) ? derived : null;
        })
        .filter((m): m is string => m !== null),
    );
    return {
      resolvedKind: 'route',
      matchedTargets: dedupeSort(exactRoutes.map((r) => `${r.method} ${r.path}`)),
      seedModules: seeds,
      directRoutes: exactRoutes,
      matchedModelNames: [],
    };
  }

  // 5. Exact data model name (case-sensitive then case-insensitive fallback).
  const exactModelsCase = snapshot.dataModels.filter((m) => m.name === target);
  const exactModels =
    exactModelsCase.length > 0
      ? exactModelsCase
      : snapshot.dataModels.filter((m) => m.name.toLowerCase() === targetLower);
  if (exactModels.length > 0) {
    return {
      resolvedKind: 'model',
      matchedTargets: dedupeSort(exactModels.map((m) => m.name)),
      seedModules: resolveModelSeedModules(snapshot, exactModels, nodeMap),
      directRoutes: [],
      matchedModelNames: dedupeSort(exactModels.map((m) => m.name)),
    };
  }

  // 6. Partial substring fallback: workspace -> module -> route -> model.
  const partialWorkspaces = workspaces.filter(
    (ws) =>
      ws.name.toLowerCase().includes(targetLower) ||
      normalizePosixPath(ws.path).toLowerCase().includes(targetLower),
  );
  if (partialWorkspaces.length > 0) {
    return {
      resolvedKind: 'workspace',
      matchedTargets: dedupeSort(partialWorkspaces.map((w) => w.name)),
      seedModules: dedupeSort(partialWorkspaces.flatMap((w) => findNodesInWorkspace(w, nodes))),
      directRoutes: [],
      matchedModelNames: [],
    };
  }

  const partialModules = nodes.filter(
    (n) =>
      normalizePosixPath(n.id).toLowerCase().includes(targetLower) ||
      normalizePosixPath(n.path).toLowerCase().includes(targetLower),
  );
  if (partialModules.length > 0) {
    const matchedIds = dedupeSort(partialModules.map((n) => normalizePosixPath(n.id)));
    return {
      resolvedKind: 'module',
      matchedTargets: matchedIds,
      seedModules: matchedIds,
      directRoutes: [],
      matchedModelNames: [],
    };
  }

  const partialRoutes = snapshot.routes.filter(
    (r) =>
      r.path.toLowerCase().includes(targetLower) ||
      `${r.method} ${r.path}`.toLowerCase().includes(targetLower),
  );
  if (partialRoutes.length > 0) {
    const seeds = dedupeSort(
      partialRoutes
        .map((r) => {
          const mod = normalizePosixPath(r.module);
          if (nodeMap.has(mod)) return mod;
          const derived = deriveNodeIdForFile(r.file, granularity, collapsedDepth);
          return nodeMap.has(derived) ? derived : null;
        })
        .filter((m): m is string => m !== null),
    );
    return {
      resolvedKind: 'route',
      matchedTargets: dedupeSort(partialRoutes.map((r) => `${r.method} ${r.path}`)),
      seedModules: seeds,
      directRoutes: partialRoutes,
      matchedModelNames: [],
    };
  }

  const partialModels = snapshot.dataModels.filter((m) =>
    m.name.toLowerCase().includes(targetLower),
  );
  if (partialModels.length > 0) {
    return {
      resolvedKind: 'model',
      matchedTargets: dedupeSort(partialModels.map((m) => m.name)),
      seedModules: resolveModelSeedModules(snapshot, partialModels, nodeMap),
      directRoutes: [],
      matchedModelNames: dedupeSort(partialModels.map((m) => m.name)),
    };
  }

  throw new Error(`Impact target not found: ${rawTarget}`);
}

function classifyImpactRisk(params: {
  affectedModulePercent: number;
  affectedRoutePercent: number;
  totalAffectedModules: number;
  affectedRoutesCount: number;
  totalModules: number;
  totalRoutes: number;
}): { riskLevel: ImpactRiskLevel; riskReason: string } {
  const peak = Math.max(params.affectedModulePercent, params.affectedRoutePercent);
  const stats = `${params.totalAffectedModules}/${params.totalModules} modules (${params.affectedModulePercent}%), ${params.affectedRoutesCount}/${params.totalRoutes} routes (${params.affectedRoutePercent}%)`;

  if (peak >= 60) {
    return {
      riskLevel: 'CRITICAL',
      riskReason: `Blast radius reaches ${peak}% (>=60%): ${stats}`,
    };
  }
  if (peak >= 35) {
    return {
      riskLevel: 'HIGH',
      riskReason: `Blast radius reaches ${peak}% (35%-59.9%): ${stats}`,
    };
  }
  if (peak >= 15 || (params.totalAffectedModules >= 1 && params.affectedRoutesCount >= 1)) {
    const trigger =
      peak >= 15
        ? `Blast radius reaches ${peak}% (15%-34.9%)`
        : 'Change impacts active API route(s)';
    return {
      riskLevel: 'MEDIUM',
      riskReason: `${trigger}: ${stats}`,
    };
  }
  return {
    riskLevel: 'LOW',
    riskReason: `Contained blast radius (<15% modules, 0 routes): ${stats}`,
  };
}

/**
 * Computes reverse-dependency blast radius for a module, workspace, route, or data model.
 */
export function analyzeImpact(
  snapshot: Snapshot,
  options: ImpactOptions,
): ImpactReport {
  const depth =
    options.depth !== undefined && Number.isFinite(options.depth)
      ? Math.max(1, Math.floor(options.depth))
      : 3;

  const resolved = resolveTargetSeeds(snapshot, options.target);
  const nodeMap = new Map<string, ModuleNode>(
    snapshot.moduleGraph.nodes.map((n) => [normalizePosixPath(n.id), n]),
  );

  // Build deterministic reverse adjacency list: edge (from -> to) means `from` depends on `to`.
  const revAdjSet = new Map<string, Set<string>>();
  for (const edge of snapshot.moduleGraph.edges) {
    const from = normalizePosixPath(edge.from);
    const to = normalizePosixPath(edge.to);
    if (from === to) continue;
    let deps = revAdjSet.get(to);
    if (!deps) {
      deps = new Set<string>();
      revAdjSet.set(to, deps);
    }
    deps.add(from);
  }
  const revAdj = new Map<string, string[]>();
  for (const [nodeId, deps] of revAdjSet.entries()) {
    revAdj.set(nodeId, [...deps].sort(compareAscii));
  }

  // Multi-hop reverse BFS protected against cycles via visited set.
  const visited = new Set<string>(resolved.seedModules);
  const queue: Array<{ moduleId: string; hop: number; path: string[] }> = resolved.seedModules.map(
    (seed) => ({ moduleId: seed, hop: 0, path: [seed] }),
  );
  const directDependents: ImpactDependent[] = [];
  const transitiveDependents: ImpactDependent[] = [];
  let truncated = false;

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    const neighbors = revAdj.get(curr.moduleId) ?? [];
    for (const depId of neighbors) {
      if (visited.has(depId)) continue;
      if (curr.hop >= depth) {
        truncated = true;
        continue;
      }
      visited.add(depId);
      const nextHop = curr.hop + 1;
      const nextPath = [depId, ...curr.path];
      const depNode = nodeMap.get(depId);
      const record: ImpactDependent = {
        moduleId: depId,
        layer: depNode?.layer ?? 'unknown',
        hop: nextHop,
        path: nextPath,
        ...(depNode?.entryPoint ? { entryPoint: true } : {}),
      };
      if (nextHop === 1) {
        directDependents.push(record);
      } else {
        transitiveDependents.push(record);
      }
      queue.push({ moduleId: depId, hop: nextHop, path: nextPath });
    }
  }

  directDependents.sort((a, b) => compareAscii(a.moduleId, b.moduleId));
  transitiveDependents.sort(
    (a, b) => a.hop - b.hop || compareAscii(a.moduleId, b.moduleId),
  );

  const impactedSet = new Set<string>(visited);

  const routeKey = (r: RouteEntry): string =>
    `${r.method}\0${r.path}\0${normalizePosixPath(r.module)}\0${normalizePosixPath(r.file)}`;
  const affectedRouteMap = new Map<string, RouteEntry>();
  for (const route of resolved.directRoutes) {
    affectedRouteMap.set(routeKey(route), route);
  }
  for (const route of snapshot.routes) {
    const routeMod = normalizePosixPath(route.module);
    if (impactedSet.has(routeMod)) {
      affectedRouteMap.set(routeKey(route), route);
    }
  }
  const affectedRoutes = [...affectedRouteMap.values()].sort((a, b) => {
    const pCmp = compareAscii(a.path, b.path);
    if (pCmp !== 0) return pCmp;
    const mCmp = compareAscii(a.method, b.method);
    if (mCmp !== 0) return mCmp;
    const modCmp = compareAscii(a.module, b.module);
    return modCmp !== 0 ? modCmp : compareAscii(a.file, b.file);
  });

  const routeModulesSet = new Set(
    affectedRoutes.map((r) => normalizePosixPath(r.module)),
  );
  const affectedEntryPointSet = new Set<string>();
  for (const modId of impactedSet) {
    const node = nodeMap.get(modId);
    if (node?.entryPoint || routeModulesSet.has(modId)) {
      affectedEntryPointSet.add(modId);
    }
  }
  const affectedEntryPoints = [...affectedEntryPointSet].sort(compareAscii);

  const affectedModelSet = new Set<string>(resolved.matchedModelNames);
  if (resolved.resolvedKind === 'model') {
    const seedNames = new Set(resolved.matchedModelNames);
    for (const model of snapshot.dataModels) {
      if (seedNames.has(model.name)) {
        for (const rel of model.relations) {
          affectedModelSet.add(rel.target);
        }
      } else if (model.relations.some((rel) => seedNames.has(rel.target))) {
        affectedModelSet.add(model.name);
      }
    }
  } else {
    const granularity = snapshot.moduleGraph.granularity;
    const collapsedDepth = snapshot.moduleGraph.collapsedDepth ?? 2;
    const hasDataLayerInImpact = [...impactedSet].some(
      (id) => nodeMap.get(id)?.layer === 'data',
    );
    for (const model of snapshot.dataModels) {
      const sourceMod = deriveNodeIdForFile(model.source, granularity, collapsedDepth);
      const ext = path.posix.extname(normalizePosixPath(model.source)).toLowerCase();
      if (
        impactedSet.has(sourceMod) ||
        (hasDataLayerInImpact && (ext === '.prisma' || ext === '.sql'))
      ) {
        affectedModelSet.add(model.name);
      }
    }
  }
  const affectedModels = [...affectedModelSet].sort(compareAscii);

  const totalModules = snapshot.moduleGraph.nodes.length;
  const totalRoutes = snapshot.routes.length;
  const totalAffectedModules = impactedSet.size;
  const affectedModulePercent =
    totalModules > 0 ? roundOneDecimal((totalAffectedModules / totalModules) * 100) : 0;
  const affectedRoutePercent =
    totalRoutes > 0 ? roundOneDecimal((affectedRoutes.length / totalRoutes) * 100) : 0;

  const { riskLevel, riskReason } = classifyImpactRisk({
    affectedModulePercent,
    affectedRoutePercent,
    totalAffectedModules,
    affectedRoutesCount: affectedRoutes.length,
    totalModules,
    totalRoutes,
  });

  return {
    target: options.target.trim(),
    resolvedKind: resolved.resolvedKind,
    matchedTargets: resolved.matchedTargets,
    seedModules: resolved.seedModules,
    depth,
    truncated,
    riskLevel,
    riskReason,
    directDependents,
    transitiveDependents,
    affectedRoutes,
    affectedEntryPoints,
    affectedModels,
    summary: {
      totalModules,
      seedModules: resolved.seedModules.length,
      directCount: directDependents.length,
      transitiveCount: transitiveDependents.length,
      totalAffectedModules,
      affectedModulePercent,
      totalRoutes,
      affectedRoutesCount: affectedRoutes.length,
      affectedRoutePercent,
      affectedEntryPointsCount: affectedEntryPoints.length,
    },
  };
}

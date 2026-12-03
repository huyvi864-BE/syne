import { detectCycles, inferLayer, type ContextSlice } from '../core/graph.js';
import {
  SYNE_VERSION,
  compareAscii,
  normalizePosixPath,
  type ArchitectureLayer,
  type EdgeKind,
  type ModuleEdge,
  type ModuleGraph,
  type ModuleNode,
  type Snapshot,
} from '../schema/snapshot.js';

export type MermaidGroupBy = 'layer' | 'domain' | 'workspace';

export type MermaidDirection = 'LR' | 'TD';

export interface MermaidRenderOptions {
  groupBy?: MermaidGroupBy;
  direction?: MermaidDirection;
  maxNodes?: number;
  maxEdges?: number;
  maxDepth?: number;
  includeInfra?: boolean;
  customLayers?: Record<string, string[]>;
}

export interface MermaidRenderResult {
  diagram: string;
  renderedNodes: number;
  renderedEdges: number;
  foldedNodes: number;
  suppressedUtilities: string[];
}

const LAYER_DISPLAY_ORDER: readonly ArchitectureLayer[] = [
  'ui',
  'api',
  'app',
  'domain',
  'data',
  'infra',
  'shared',
  'unknown',
];

const LAYER_LABELS: Record<ArchitectureLayer, string> = {
  ui: 'UI Layer',
  api: 'API Layer',
  app: 'Application Entry',
  domain: 'Domain & Core',
  data: 'Data & Schema',
  infra: 'Infrastructure',
  shared: 'Shared Utilities',
  unknown: 'Modules',
};

function escapeMermaidLabel(label: string): string {
  return label.replace(/["<>]/g, "'").replace(/[\r\n]+/g, ' ').trim();
}

function createIdAllocator(prefix: string): (rawKey: string) => string {
  const assigned = new Map<string, string>();
  const usedIds = new Set<string>();

  return (rawKey: string): string => {
    const existing = assigned.get(rawKey);
    if (existing) return existing;

    const rawSlug = rawKey
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const base = `${prefix}_${rawSlug || 'node'}`;
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix++;
    }
    usedIds.add(candidate);
    assigned.set(rawKey, candidate);
    return candidate;
  };
}

function collapsePathByDepth(nodePath: string, maxDepth: number): string {
  const normalized = normalizePosixPath(nodePath);
  if (normalized === '.' || normalized === 'root') return normalized;
  const segments = normalized.split('/').filter(Boolean);
  const bounded = Math.max(1, maxDepth);
  const isTopSrc = segments[0] === 'src' && segments.length > 1;
  const isMonorepoSrc =
    bounded >= 3 &&
    segments.length > 3 &&
    /^(?:apps|packages|services)$/.test(segments[0] ?? '') &&
    segments[2] === 'src';
  const effectiveDepth = isTopSrc || isMonorepoSrc ? bounded + 1 : bounded;
  return segments.slice(0, effectiveDepth).join('/');
}

function mergeParallelEdges(edges: readonly ModuleEdge[]): ModuleEdge[] {
  const merged = new Map<string, ModuleEdge>();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const key = `${edge.from}\0${edge.to}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...edge });
    } else {
      const nextKind: EdgeKind =
        existing.kind === 'type' && edge.kind !== 'type' ? edge.kind : existing.kind;
      merged.set(key, {
        from: edge.from,
        to: edge.to,
        kind: nextKind,
        weight: existing.weight + edge.weight,
      });
    }
  }
  return [...merged.values()].sort((a, b) => {
    const fCmp = compareAscii(a.from, b.from);
    return fCmp !== 0 ? fCmp : compareAscii(a.to, b.to);
  });
}

function foldGraphByDepth(
  graph: ModuleGraph,
  maxDepth: number,
  customLayers?: Record<string, string[]>,
): ModuleGraph {
  const remap = new Map<string, string>();
  const bucketMap = new Map<string, { path: string; files: number; domains: Set<string> }>();

  for (const node of graph.nodes) {
    const collapsed =
      node.path === '.' ? 'root' : collapsePathByDepth(node.path, maxDepth);
    remap.set(node.id, collapsed);
    const existing = bucketMap.get(collapsed);
    if (!existing) {
      bucketMap.set(collapsed, {
        path: collapsed === 'root' ? '.' : collapsed,
        files: node.files,
        domains: new Set(node.domain ? [node.domain] : []),
      });
    } else {
      existing.files += node.files;
      if (node.domain) existing.domains.add(node.domain);
    }
  }

  const remappedEdges: ModuleEdge[] = [];
  for (const edge of graph.edges) {
    const from = remap.get(edge.from) ?? edge.from;
    const to = remap.get(edge.to) ?? edge.to;
    if (from === to) continue;
    remappedEdges.push({ ...edge, from, to });
  }
  const mergedEdges = mergeParallelEdges(remappedEdges);

  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const edge of mergedEdges) {
    outDeg.set(edge.from, (outDeg.get(edge.from) ?? 0) + 1);
    inDeg.set(edge.to, (inDeg.get(edge.to) ?? 0) + 1);
  }

  const nodes: ModuleNode[] = [...bucketMap.entries()]
    .map(([id, data]) => {
      const domain = data.domains.size === 1 ? [...data.domains][0] : undefined;
      return {
        id,
        path: data.path,
        layer: inferLayer(data.path, undefined, customLayers),
        files: data.files,
        fanIn: inDeg.get(id) ?? 0,
        fanOut: outDeg.get(id) ?? 0,
        ...(domain !== undefined ? { domain } : {}),
      };
    })
    .sort((a, b) => compareAscii(a.id, b.id));

  return {
    granularity: graph.granularity,
    collapsedDepth: maxDepth,
    nodes,
    edges: mergedEdges,
  };
}

/** Renders Diagram 1: System Container Diagram (Client / UI / API / Core / DB & Cache / External). */
export function renderContainerMermaid(snapshot: Snapshot): string {
  const lines: string[] = ['flowchart LR'];
  const uiModules = snapshot.moduleGraph.nodes.filter((n) => n.layer === 'ui');
  const hasRoutes = snapshot.routes.length > 0;
  const isWebApp = hasRoutes || uiModules.length > 0;

  const clientLabel = isWebApp ? 'Client / Browser' : 'Developer / AI Agent';
  lines.push(`  c_client(["${escapeMermaidLabel(clientLabel)}"])`);

  const proxyServices = snapshot.infra.services.filter((s) => s.kind === 'proxy');
  const appServices = snapshot.infra.services.filter((s) => s.kind === 'app');
  const dataServices = snapshot.infra.services.filter(
    (s) =>
      s.kind === 'database' ||
      s.kind === 'storage' ||
      s.kind === 'cache' ||
      s.kind === 'queue',
  );
  const externalServices = snapshot.infra.externalDeps
    .filter((d) => d.category === 'ai' || d.category === 'http' || d.category === 'auth')
    .slice(0, 6);

  const allocService = createIdAllocator('svc');
  const allocExt = createIdAllocator('ext');

  lines.push(`  subgraph sg_app["Application (${escapeMermaidLabel(snapshot.meta.name)})"]`);
  if (uiModules.length > 0) {
    lines.push(`    c_ui["UI Layer (${uiModules.length} modules)"]`);
  }
  if (hasRoutes) {
    lines.push(`    c_api["API Endpoints (${snapshot.routes.length} routes)"]`);
  }
  lines.push(
    `    c_core["Core / Modules (${snapshot.moduleGraph.nodes.length} modules)"]`,
  );
  for (const svc of [...proxyServices, ...appServices]) {
    if (svc.id === 'dockerfile' && snapshot.moduleGraph.nodes.length > 0) continue;
    const svcId = allocService(svc.id);
    lines.push(`    ${svcId}["${escapeMermaidLabel(`${svc.name} (${svc.kind})`)}"]`);
  }
  lines.push('  end');

  const hasDatabaseSvc = dataServices.some((s) => s.kind === 'database');
  const includeFallbackDb = !hasDatabaseSvc && snapshot.dataModels.length > 0;
  if (dataServices.length > 0 || includeFallbackDb) {
    lines.push('  subgraph sg_data["Data, Cache & Messaging"]');
    for (const svc of dataServices) {
      const svcId = allocService(svc.id);
      const label = escapeMermaidLabel(`${svc.name} (${svc.kind})`);
      if (svc.kind === 'database' || svc.kind === 'storage') {
        lines.push(`    ${svcId}[("${label}")]`);
      } else {
        lines.push(`    ${svcId}(["${label}"])`);
      }
    }
    if (includeFallbackDb) {
      lines.push(
        `    svc_db[("Database (${snapshot.dataModels.length} models)")]`,
      );
    }
    lines.push('  end');
  }

  if (externalServices.length > 0) {
    lines.push('  subgraph sg_ext["External APIs & Providers"]');
    for (const dep of externalServices) {
      const extId = allocExt(dep.name);
      lines.push(
        `    ${extId}{{"${escapeMermaidLabel(`${dep.name} (${dep.category})`)}"}}`,
      );
    }
    lines.push('  end');
  }

  // Primary request flow edges
  let entryNode = 'c_client';
  if (proxyServices.length > 0) {
    const firstProxy = allocService(proxyServices[0]!.id);
    lines.push(`  ${entryNode} --> ${firstProxy}`);
    entryNode = firstProxy;
  }
  if (uiModules.length > 0) {
    lines.push(`  ${entryNode} --> c_ui`);
    entryNode = 'c_ui';
  }
  if (hasRoutes) {
    lines.push(`  ${entryNode} --> c_api`);
    lines.push('  c_api --> c_core');
  } else {
    lines.push(`  ${entryNode} --> c_core`);
  }

  for (const svc of dataServices) {
    const svcId = allocService(svc.id);
    lines.push(`  c_core --> ${svcId}`);
  }
  if (includeFallbackDb) {
    lines.push('  c_core --> svc_db');
  }
  for (const dep of externalServices) {
    const extId = allocExt(dep.name);
    lines.push(`  c_core -.-> ${extId}`);
  }

  return `${lines.join('\n')}\n`;
}

/** Renders Diagram 2: Anti-clutter Module Dependency Graph grouped by layer/domain with red cycle edges. */
export function renderMermaid(
  snapshot: Snapshot,
  options: MermaidRenderOptions = {},
): MermaidRenderResult {
  const groupBy: MermaidGroupBy = options.groupBy ?? 'layer';
  const direction: MermaidDirection = options.direction ?? 'LR';
  const maxNodes = Math.max(4, options.maxNodes ?? 25);
  const maxEdges = Math.max(5, options.maxEdges ?? 45);
  const maxDepth = Math.max(1, options.maxDepth ?? 2);
  const includeInfra = options.includeInfra ?? false;

  let workingGraph: ModuleGraph = {
    granularity: snapshot.moduleGraph.granularity,
    collapsedDepth: snapshot.moduleGraph.collapsedDepth,
    nodes: [...snapshot.moduleGraph.nodes]
      .map((node) =>
        options.customLayers
          ? { ...node, layer: inferLayer(node.path, undefined, options.customLayers) }
          : node,
      )
      .sort((a, b) => compareAscii(a.id, b.id)),
    edges: mergeParallelEdges(snapshot.moduleGraph.edges),
  };

  if (options.maxDepth !== undefined || workingGraph.nodes.length > maxNodes) {
    workingGraph = foldGraphByDepth(workingGraph, maxDepth, options.customLayers);
  }

  const cycles = detectCycles(workingGraph);
  const nodeToSccIndex = new Map<string, number>();
  cycles.forEach((cycle, idx) => {
    for (const id of cycle.nodes) {
      nodeToSccIndex.set(id, idx);
    }
  });

  // Suppress ubiquitous shared utilities (>60% incoming ratio, non-cycle) when graph is sizable
  const suppressedUtilities: string[] = [];
  if (workingGraph.nodes.length >= 6) {
    for (const node of workingGraph.nodes) {
      const ratio = node.fanIn / workingGraph.nodes.length;
      if (ratio > 0.6 && !nodeToSccIndex.has(node.id)) {
        suppressedUtilities.push(node.id);
      }
    }
  }
  suppressedUtilities.sort(compareAscii);
  const suppressedSet = new Set(suppressedUtilities);

  // Fold excess low-degree leaf nodes if still above maxNodes
  let foldedNodes = 0;
  let visibleNodes = [...workingGraph.nodes];
  const nodeRemap = new Map<string, string>();
  for (const n of visibleNodes) nodeRemap.set(n.id, n.id);

  if (visibleNodes.length > maxNodes) {
    const keepBudget = maxNodes - 1;
    const ranked = [...visibleNodes].sort((a, b) => {
      const aCycle = nodeToSccIndex.has(a.id) ? 1 : 0;
      const bCycle = nodeToSccIndex.has(b.id) ? 1 : 0;
      if (aCycle !== bCycle) return bCycle - aCycle;
      const degDiff = b.fanIn + b.fanOut - (a.fanIn + a.fanOut);
      if (degDiff !== 0) return degDiff;
      return compareAscii(a.id, b.id);
    });

    const kept = ranked.slice(0, keepBudget);
    const folded = ranked.slice(keepBudget);
    foldedNodes = folded.length;

    const summaryId = '+other_modules';
    let foldedFiles = 0;
    for (const n of folded) {
      foldedFiles += n.files;
      nodeRemap.set(n.id, summaryId);
    }
    visibleNodes = [
      ...kept,
      {
        id: summaryId,
        path: '+other',
        layer: 'shared' as const,
        files: foldedFiles,
        fanIn: 0,
        fanOut: 0,
      },
    ].sort((a, b) => compareAscii(a.id, b.id));
  }

  const visibleNodeSet = new Set(visibleNodes.map((n) => n.id));
  const remappedEdges = mergeParallelEdges(
    workingGraph.edges
      .filter((e) => !suppressedSet.has(e.to))
      .map((e) => ({
        ...e,
        from: nodeRemap.get(e.from) ?? e.from,
        to: nodeRemap.get(e.to) ?? e.to,
      }))
      .filter((e) => e.from !== e.to && visibleNodeSet.has(e.from) && visibleNodeSet.has(e.to)),
  );

  const isCycleEdge = (e: ModuleEdge): boolean => {
    const sccFrom = nodeToSccIndex.get(e.from);
    const sccTo = nodeToSccIndex.get(e.to);
    return sccFrom !== undefined && sccFrom === sccTo;
  };

  const cycleEdges = remappedEdges.filter(isCycleEdge);
  const nonCycleEdges = remappedEdges
    .filter((e) => !isCycleEdge(e))
    .sort((a, b) => {
      const wDiff = b.weight - a.weight;
      if (wDiff !== 0) return wDiff;
      const fCmp = compareAscii(a.from, b.from);
      return fCmp !== 0 ? fCmp : compareAscii(a.to, b.to);
    });

  const nonCycleBudget = Math.max(0, maxEdges - cycleEdges.length);
  const visibleEdges = [...cycleEdges, ...nonCycleEdges.slice(0, nonCycleBudget)].sort((a, b) => {
    const fCmp = compareAscii(a.from, b.from);
    return fCmp !== 0 ? fCmp : compareAscii(a.to, b.to);
  });

  const allocNode = createIdAllocator('m');
  const allocSubgraph = createIdAllocator('sg');
  const lines: string[] = [`flowchart ${direction}`];

  if (visibleNodes.length === 0) {
    lines.push('  m_empty["No internal modules detected"]');
    return {
      diagram: `${lines.join('\n')}\n`,
      renderedNodes: 0,
      renderedEdges: 0,
      foldedNodes: 0,
      suppressedUtilities,
    };
  }

  // Group nodes into subgraphs
  const workspaces = snapshot.workspaces ?? [];
  const resolveWorkspaceGroup = (
    node: ModuleNode,
  ): { key: string; title: string } => {
    const nid = normalizePosixPath(node.id);
    const npath = normalizePosixPath(node.path);
    let best: { name: string; path: string } | undefined;
    for (const ws of workspaces) {
      const wsPath = normalizePosixPath(ws.path);
      if (
        nid === wsPath ||
        nid.startsWith(`${wsPath}/`) ||
        npath === wsPath ||
        npath.startsWith(`${wsPath}/`)
      ) {
        if (!best || wsPath.length > best.path.length) {
          best = { name: ws.name, path: wsPath };
        }
      }
    }
    return best
      ? { key: `ws:${best.name}`, title: `${best.name} (${best.path})` }
      : { key: 'ws:__root__', title: 'Repository Root' };
  };

  const groups = new Map<string, { title: string; nodes: ModuleNode[] }>();
  for (const node of visibleNodes) {
    let groupKey: string;
    let groupTitle: string;
    if (groupBy === 'workspace') {
      const resolved = resolveWorkspaceGroup(node);
      groupKey = resolved.key;
      groupTitle = resolved.title;
    } else if (groupBy === 'domain') {
      groupKey = node.domain ?? LAYER_LABELS[node.layer];
      groupTitle = groupKey;
    } else {
      groupKey = node.layer;
      groupTitle = LAYER_LABELS[node.layer];
    }
    const existingGroup = groups.get(groupKey);
    if (existingGroup) {
      existingGroup.nodes.push(node);
    } else {
      groups.set(groupKey, { title: groupTitle, nodes: [node] });
    }
  }

  const orderedGroupKeys =
    groupBy === 'layer'
      ? LAYER_DISPLAY_ORDER.filter((l) => groups.has(l))
      : [...groups.keys()].sort(compareAscii);

  for (const key of orderedGroupKeys) {
    const groupEntry = groups.get(key);
    if (!groupEntry) continue;
    const groupNodes = [...groupEntry.nodes].sort((a, b) => compareAscii(a.id, b.id));
    const sgId = allocSubgraph(key);
    lines.push(`  subgraph ${sgId}["${escapeMermaidLabel(groupEntry.title)}"]`);
    for (const node of groupNodes) {
      const mId = allocNode(node.id);
      const displayText =
        node.id === '+other_modules'
          ? `+${foldedNodes} other modules (${node.files} files)`
          : `${node.id} (${node.files}f)`;
      lines.push(`    ${mId}["${escapeMermaidLabel(displayText)}"]`);
    }
    lines.push('  end');
  }

  if (includeInfra && snapshot.infra.services.length > 0) {
    lines.push('  subgraph sg_infra_services["Infrastructure Services"]');
    for (const svc of snapshot.infra.services.slice(0, 6)) {
      const sId = allocNode(`infra:${svc.id}`);
      const label = escapeMermaidLabel(`${svc.name} (${svc.kind})`);
      if (svc.kind === 'database' || svc.kind === 'storage') {
        lines.push(`    ${sId}[("${label}")]`);
      } else {
        lines.push(`    ${sId}(["${label}"])`);
      }
    }
    lines.push('  end');
  }

  const cycleEdgeIndices: number[] = [];
  const cycleNodeMermaidIds = new Set<string>();

  visibleEdges.forEach((edge, edgeIdx) => {
    const fromId = allocNode(edge.from);
    const toId = allocNode(edge.to);
    if (isCycleEdge(edge)) {
      cycleEdgeIndices.push(edgeIdx);
      cycleNodeMermaidIds.add(fromId);
      cycleNodeMermaidIds.add(toId);
      lines.push(`  ${fromId} ==>|"cycle"| ${toId}`);
    } else if (edge.kind === 'type') {
      lines.push(`  ${fromId} -.->|"type"| ${toId}`);
    } else if (edge.weight > 1) {
      lines.push(`  ${fromId} -->|"x${edge.weight}"| ${toId}`);
    } else {
      lines.push(`  ${fromId} --> ${toId}`);
    }
  });

  if (cycleEdgeIndices.length > 0) {
    lines.push('  classDef cycleNode stroke:#ef4444,stroke-width:2px;');
    lines.push(
      `  class ${[...cycleNodeMermaidIds].sort(compareAscii).join(',')} cycleNode;`,
    );
    for (const idx of cycleEdgeIndices) {
      lines.push(
        `  linkStyle ${idx} stroke:#ef4444,stroke-width:2.5px,color:#ef4444;`,
      );
    }
  }

  if (suppressedUtilities.length > 0) {
    lines.push(
      `  %% Shared utilities omitted from edge mesh (>60% fan-in): ${suppressedUtilities.join(', ')}`,
    );
  }

  return {
    diagram: `${lines.join('\n')}\n`,
    renderedNodes: visibleNodes.length,
    renderedEdges: visibleEdges.length,
    foldedNodes,
    suppressedUtilities,
  };
}

/** Renders a compact neighborhood Mermaid diagram for a `syne context` slice. */
export function renderContextMermaid(
  slice: ContextSlice,
  options: Pick<MermaidRenderOptions, 'direction'> = {},
): string {
  const direction: MermaidDirection = options.direction ?? 'LR';
  const alloc = createIdAllocator('c');
  const lines: string[] = [`flowchart ${direction}`];

  const nodes = slice.nodes.slice(0, 12);
  const nodeSet = new Set(nodes.map((n) => n.id));
  const edges = mergeParallelEdges(
    slice.edges.filter((e) => nodeSet.has(e.from) && nodeSet.has(e.to)),
  ).slice(0, 20);

  if (nodes.length === 0) {
    lines.push(`  c_target["${escapeMermaidLabel(slice.target)}"]`);
    return `${lines.join('\n')}\n`;
  }

  for (const node of nodes) {
    const id = alloc(node.id);
    lines.push(`  ${id}["${escapeMermaidLabel(`${node.id} (${node.layer})`)}"]`);
  }

  for (const edge of edges) {
    const fromId = alloc(edge.from);
    const toId = alloc(edge.to);
    if (edge.kind === 'type') {
      lines.push(`  ${fromId} -.->|"type"| ${toId}`);
    } else {
      lines.push(`  ${fromId} --> ${toId}`);
    }
  }

  const focusSource =
    slice.seedModules && slice.seedModules.length > 0 ? slice.seedModules : slice.matchedIds;
  const focusIds = nodes
    .filter((n) => focusSource.includes(n.id))
    .map((n) => alloc(n.id))
    .sort(compareAscii);

  if (focusIds.length > 0) {
    lines.push('  classDef focusNode stroke:#3b82f6,stroke-width:2.5px;');
    lines.push(`  class ${focusIds.join(',')} focusNode;`);
  }

  return `${lines.join('\n')}\n`;
}

/** Renders a complete, deterministic `ARCHITECTURE.md` document with Container & Module graphs. */
export function renderArchitectureDoc(
  snapshot: Snapshot,
  options: MermaidRenderOptions = {},
): string {
  const containerMermaid = renderContainerMermaid(snapshot).trimEnd();
  const moduleRender = renderMermaid(snapshot, options);
  const moduleMermaid = moduleRender.diagram.trimEnd();

  const stack = [
    ...snapshot.meta.languages,
    ...snapshot.meta.frameworks,
  ].join(', ') || 'unknown';

  const lines: string[] = [
    `# Architecture Map — ${snapshot.meta.name}`,
    '',
    `> Generated deterministically by **syne** v${SYNE_VERSION}.`,
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Stack | ${stack} |`,
    `| Files Scanned | ${snapshot.metrics.filesScanned} |`,
    `| Modules | ${snapshot.metrics.modules} |`,
    `| Dependencies | ${snapshot.metrics.edges} |`,
    `| API Routes | ${snapshot.metrics.routes} |`,
    `| Data Models | ${snapshot.metrics.models} |`,
    `| Infra Services | ${snapshot.metrics.services} |`,
    `| Circular Deps | ${snapshot.metrics.circularDeps} |`,
    '',
    '## 1. System Container Diagram',
    '',
    '```mermaid',
    containerMermaid,
    '```',
    '',
    '## 2. Module Dependency Graph',
    '',
    '```mermaid',
    moduleMermaid,
    '```',
    '',
  ];

  if (snapshot.metrics.circularDeps > 0) {
    lines.push(
      '> **Warning:** Red thick arrows (`==>`) highlight detected circular dependencies.',
      '',
    );
  }

  if (
    snapshot.routes.length > 0 ||
    snapshot.dataModels.length > 0 ||
    snapshot.infra.services.length > 0
  ) {
    lines.push('## 3. Key Surface', '');
    if (snapshot.routes.length > 0) {
      lines.push('### API Routes', '');
      for (const route of snapshot.routes.slice(0, 20)) {
        lines.push(`- \`${route.method} ${route.path}\` -> \`${route.file}\``);
      }
      if (snapshot.routes.length > 20) {
        lines.push(`- _...and ${snapshot.routes.length - 20} more routes_`);
      }
      lines.push('');
    }
    if (snapshot.dataModels.length > 0) {
      lines.push('### Data Models', '');
      for (const model of snapshot.dataModels.slice(0, 15)) {
        const relSummary =
          model.relations.length > 0
            ? ` -> ${model.relations.map((r) => `${r.target} (${r.kind})`).join(', ')}`
            : '';
        lines.push(
          `- **${model.name}** (\`${model.kind}\`, ${model.fields.length} fields${relSummary}) — \`${model.source}\``,
        );
      }
      lines.push('');
    }
    if (snapshot.infra.services.length > 0) {
      lines.push('### Infrastructure Services', '');
      for (const svc of snapshot.infra.services.slice(0, 15)) {
        const ports = svc.ports?.length ? ` ports=[${svc.ports.join(',')}]` : '';
        lines.push(`- **${svc.name}** (\`${svc.kind}\`${ports}) — \`${svc.source}\``);
      }
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

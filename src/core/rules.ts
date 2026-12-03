import path from 'node:path';
import { matchesLayerPattern, type ForbiddenImportRule } from '../config/load.js';
import {
  SNAPSHOT_SIZE_BUDGET_BYTES,
  compareAscii,
  normalizePosixPath,
  serializeSnapshot,
  type ArchitectureLayer,
  type GraphGranularity,
  type ModuleNode,
  type Snapshot,
} from '../schema/snapshot.js';
import { deriveModuleId } from '../scanners/files.js';
import { extractPackageJsonEntryFiles } from '../scanners/infra.js';
import { detectCycles, edgeSampleKey, type EdgeSample } from './graph.js';

export { extractPackageJsonEntryFiles };

export type RuleSeverity = 'error' | 'warn';

export type RuleId =
  | 'no-circular-deps'
  | 'no-god-modules'
  | 'layer-boundaries'
  | 'max-fan-out'
  | 'no-orphan-modules'
  | 'snapshot-size-budget'
  | 'forbidden-imports';

export interface LayerBoundaryRule {
  from: ArchitectureLayer;
  disallow: ArchitectureLayer[];
}

export interface RulesConfig {
  maxFanIn?: number;
  maxFanOut?: number;
  maxSnapshotBytes?: number;
  allowOrphans?: string[];
  layerBoundaries?: LayerBoundaryRule[];
  severities?: Partial<Record<RuleId, RuleSeverity>>;
  layers?: Record<string, string[]>;
  forbiddenImports?: ForbiddenImportRule[];
  moduleFiles?: Record<string, readonly string[]>;
  packageJson?: Record<string, unknown>;
  packageEntryPaths?: readonly string[];
  edgeSamples?: Record<string, EdgeSample[]>;
}

export interface RuleIssue {
  ruleId: RuleId;
  severity: RuleSeverity;
  message: string;
  targets: string[];
  locations?: string[];
}

export interface CheckResult {
  passed: boolean;
  issues: RuleIssue[];
  counts: {
    errors: number;
    warnings: number;
  };
}

export const DEFAULT_LAYER_BOUNDARIES: readonly LayerBoundaryRule[] = [
  { from: 'ui', disallow: ['data', 'infra'] },
  { from: 'domain', disallow: ['ui', 'api'] },
  { from: 'data', disallow: ['ui', 'api'] },
  { from: 'shared', disallow: ['ui', 'api', 'app', 'domain', 'data', 'infra'] },
];

export const DEFAULT_RULES_CONFIG: Required<
  Pick<RulesConfig, 'maxFanIn' | 'maxFanOut' | 'maxSnapshotBytes'>
> & { layerBoundaries: readonly LayerBoundaryRule[] } = {
  maxFanIn: 8,
  maxFanOut: 10,
  maxSnapshotBytes: SNAPSHOT_SIZE_BUDGET_BYTES,
  layerBoundaries: DEFAULT_LAYER_BOUNDARIES,
};

const DEFAULT_RULE_SEVERITIES: Record<RuleId, RuleSeverity> = {
  'no-circular-deps': 'error',
  'layer-boundaries': 'error',
  'forbidden-imports': 'error',
  'no-god-modules': 'warn',
  'max-fan-out': 'warn',
  'no-orphan-modules': 'warn',
  'snapshot-size-budget': 'warn',
};

const FALLBACK_ENTRYPOINT_IDS = new Set([
  'root',
  'cli',
  'main',
  'index',
  'server',
]);

const UNAMBIGUOUS_ENTRYPOINT_BASENAME_RE =
  /^(?:main|server|cli|entry(?:\.client|\.server)?)\.(?:[cm]?[jt]sx?|py)$/i;
const ROOT_ENTRYPOINT_BASENAME_RE =
  /^(?:index|app)\.(?:[cm]?[jt]sx?|py)$/i;
const ROOT_ENTRYPOINT_DIR_RE =
  /^(?:\.|src|app|lib|server|client|web|api|backend|frontend|bin|cmd|pages|(?:src\/)?pages(?:\/.+)?|(?:packages|apps|services)\/[^/]+(?:\/(?:src|app|lib))?)$/i;
const PYTHON_ENTRY_BASENAME_RE = /^(?:wsgi|asgi|manage|__main__)\.py$/i;
const FRAMEWORK_CONVENTION_BASENAME_RE =
  /^(?:page|layout|route|loading|error|global-error|not-found|template|default|middleware|instrumentation|_app|_document|robots|sitemap|manifest)\.(?:[cm]?[jt]sx?)$/i;

const CONFIG_BASENAME_RE =
  /^(?:.+\.config\.[^.]+|\.[a-z0-9._-]+rc\.[cm]?[jt]s)$/i;
const DTS_BASENAME_RE = /\.d\.[cm]?ts$/i;
const TEST_BASENAME_RE = /^.+\.(?:test|spec)\.[^.]+$/i;
const PYTHON_TEST_BASENAME_RE = /^(?:test_.+|.+_test)\.py$/i;

/** Returns true when filePath is a standard runtime entry point or framework convention file. */
export function isEntryPointOrConventionFile(filePath: string): boolean {
  const norm = normalizePosixPath(filePath);
  const base = path.posix.basename(norm);
  const dir = path.posix.dirname(norm);
  return (
    UNAMBIGUOUS_ENTRYPOINT_BASENAME_RE.test(base) ||
    PYTHON_ENTRY_BASENAME_RE.test(base) ||
    FRAMEWORK_CONVENTION_BASENAME_RE.test(base) ||
    (ROOT_ENTRYPOINT_BASENAME_RE.test(base) && ROOT_ENTRYPOINT_DIR_RE.test(dir))
  );
}

/** Returns true when filePath is purely configuration, ambient types, or automated tests. */
export function isConfigTypeOrTestFile(filePath: string): boolean {
  const norm = normalizePosixPath(filePath);
  if (/(?:^|\/)__tests__(?:\/|$)/i.test(norm)) {
    return true;
  }
  const base = path.posix.basename(norm);
  return (
    DTS_BASENAME_RE.test(base) ||
    CONFIG_BASENAME_RE.test(base) ||
    TEST_BASENAME_RE.test(base) ||
    PYTHON_TEST_BASENAME_RE.test(base)
  );
}

function expandCandidateExtensions(candidate: string): string[] {
  const norm = normalizePosixPath(candidate);
  const out = [norm];
  const dtsMatch = /^(.*)\.d\.[cm]?ts$/i.exec(norm);
  if (dtsMatch?.[1]) {
    const stem = dtsMatch[1];
    out.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.js`, `${stem}.jsx`);
    return out;
  }

  const ext = path.posix.extname(norm).toLowerCase();
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const stem = norm.slice(0, -ext.length);
    out.push(
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.cts`,
      `${stem}.js`,
      `${stem}.jsx`,
      `${stem}.mjs`,
      `${stem}.cjs`,
    );
    return out;
  }

  if (!ext) {
    out.push(
      `${norm}.ts`,
      `${norm}.tsx`,
      `${norm}.js`,
      `${norm}.jsx`,
      `${norm}/index.ts`,
      `${norm}/index.js`,
    );
  }
  return out;
}

/** Resolves package.json bin/main/module/exports entry paths back to repository module IDs. */
export function resolvePackageEntryModules(
  entryPaths: readonly string[],
  opts: {
    knownFiles?: ReadonlySet<string>;
    nodeIds?: ReadonlySet<string>;
    granularity?: GraphGranularity;
    maxDepth?: number;
  },
): Set<string> {
  const matched = new Set<string>();
  if (entryPaths.length === 0) return matched;

  const granularity = opts.granularity ?? 'module';
  const maxDepth = opts.maxDepth ?? 2;
  const toModuleId = (file: string): string =>
    granularity === 'file' ? normalizePosixPath(file) : deriveModuleId(file, maxDepth);

  const hasKnownFiles = Boolean(opts.knownFiles && opts.knownFiles.size > 0);

  for (const rawEntry of entryPaths) {
    const norm = normalizePosixPath(rawEntry);
    const candidates = new Set<string>(expandCandidateExtensions(norm));

    const buildMatch = /^(?:dist|build|out|lib)\/(?:(?:esm|cjs|mjs)\/)?(.+)$/i.exec(norm);
    if (buildMatch?.[1]) {
      const rel = buildMatch[1];
      for (const c of expandCandidateExtensions(`src/${rel}`)) candidates.add(c);
      for (const c of expandCandidateExtensions(rel)) candidates.add(c);
    }

    if (hasKnownFiles && opts.knownFiles) {
      for (const candidate of candidates) {
        if (opts.knownFiles.has(candidate)) {
          matched.add(toModuleId(candidate));
        }
      }
    } else if (opts.nodeIds && opts.nodeIds.size > 0) {
      for (const candidate of candidates) {
        const modId = toModuleId(candidate);
        if (opts.nodeIds.has(modId)) {
          matched.add(modId);
        }
      }
    }
  }

  return matched;
}

/** Returns true when an isolated module is an expected entry point, route, or config/test module. */
export function isOrphanExemptModule(params: {
  nodeId: string;
  nodePath: string;
  entryPoint?: boolean;
  moduleFiles?: readonly string[];
  routeModules: ReadonlySet<string>;
  packageEntryModules: ReadonlySet<string>;
}): boolean {
  if (params.entryPoint === true) return true;
  const normId = normalizePosixPath(params.nodeId);
  if (params.routeModules.has(normId)) return true;
  if (params.packageEntryModules.has(normId)) return true;

  if (params.moduleFiles && params.moduleFiles.length > 0) {
    if (params.moduleFiles.some(isEntryPointOrConventionFile)) return true;
    if (params.moduleFiles.every(isConfigTypeOrTestFile)) return true;
    return false;
  }

  const normPath = normalizePosixPath(params.nodePath);
  if (/(?:^|\/)__tests__(?:\/|$)/i.test(normPath)) {
    return true;
  }
  if (
    path.posix.extname(normPath).length > 0 &&
    (isEntryPointOrConventionFile(normPath) || isConfigTypeOrTestFile(normPath))
  ) {
    return true;
  }

  return FALLBACK_ENTRYPOINT_IDS.has(normId);
}

/** Matches a module node against a custom layer name, built-in layer, or path/glob pattern. */
export function matchesRuleEndpoint(
  node: Pick<ModuleNode, 'id' | 'path' | 'layer'>,
  endpoint: string,
  customLayers?: Record<string, string[]>,
): boolean {
  if (customLayers && Object.hasOwn(customLayers, endpoint)) {
    const patterns = customLayers[endpoint] ?? [];
    return patterns.some(
      (pattern) =>
        matchesLayerPattern(node.path, pattern) || matchesLayerPattern(node.id, pattern),
    );
  }

  return (
    node.layer === endpoint ||
    matchesLayerPattern(node.path, endpoint) ||
    matchesLayerPattern(node.id, endpoint)
  );
}

/** Evaluates built-in and custom architecture rules against a snapshot. */
export function evaluateRules(
  snapshot: Snapshot,
  config: RulesConfig = {},
  snapshotBytes?: number,
): CheckResult {
  const maxFanIn = config.maxFanIn ?? DEFAULT_RULES_CONFIG.maxFanIn;
  const maxFanOut = config.maxFanOut ?? DEFAULT_RULES_CONFIG.maxFanOut;
  const maxSnapshotBytes = config.maxSnapshotBytes ?? DEFAULT_RULES_CONFIG.maxSnapshotBytes;
  const layerBoundaries = config.layerBoundaries ?? DEFAULT_RULES_CONFIG.layerBoundaries;
  const allowOrphans = new Set(config.allowOrphans ?? []);

  const severityOf = (ruleId: RuleId): RuleSeverity =>
    config.severities?.[ruleId] ?? DEFAULT_RULE_SEVERITIES[ruleId];

  const issues: RuleIssue[] = [];

  // Recompute edge-derived fanIn/fanOut so snapshots with edges remain accurate even if manually constructed.
  const incomingByNode = new Map<string, Set<string>>();
  const outgoingByNode = new Map<string, Set<string>>();
  for (const edge of snapshot.moduleGraph.edges) {
    if (edge.from === edge.to) continue;
    if (!outgoingByNode.has(edge.from)) outgoingByNode.set(edge.from, new Set());
    if (!incomingByNode.has(edge.to)) incomingByNode.set(edge.to, new Set());
    outgoingByNode.get(edge.from)!.add(edge.to);
    incomingByNode.get(edge.to)!.add(edge.from);
  }

  const formatSampleLine = (sample: EdgeSample): string =>
    `${sample.fromFile}${sample.line !== undefined ? `:${sample.line}` : ''} -> ${sample.specifier} (${sample.toFile})`;

  const lookupEdgeLocations = (
    fromModule: string,
    toModule: string,
    limit = 3,
    runtimeOnly = true,
  ): string[] => {
    const samples = config.edgeSamples?.[edgeSampleKey(fromModule, toModule)];
    if (!samples || samples.length === 0) return [];
    const filtered = runtimeOnly ? samples.filter((s) => s.kind !== 'type') : samples;
    const pool = filtered.length > 0 ? filtered : samples;
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const s of pool) {
      const formatted = formatSampleLine(s);
      if (!seen.has(formatted)) {
        seen.add(formatted);
        unique.push(formatted);
        if (unique.length >= limit) break;
      }
    }
    return unique;
  };

  // 1. Circular dependency detection via Tarjan SCC.
  const cycles = detectCycles(snapshot.moduleGraph);
  for (const cycle of cycles) {
    const cycleLocations: string[] = [];
    const seenCycleLocs = new Set<string>();
    const hopPairs: Array<[string, string]> = [];
    if (cycle.nodes.length === 1 && cycle.nodes[0]) {
      hopPairs.push([cycle.nodes[0], cycle.nodes[0]]);
    } else {
      for (let i = 0; i < cycle.nodes.length; i++) {
        const fromMod = cycle.nodes[i];
        const toMod = cycle.nodes[(i + 1) % cycle.nodes.length];
        if (fromMod && toMod) hopPairs.push([fromMod, toMod]);
      }
    }
    for (const [fromMod, toMod] of hopPairs) {
      for (const loc of lookupEdgeLocations(fromMod, toMod, 2)) {
        if (!seenCycleLocs.has(loc)) {
          seenCycleLocs.add(loc);
          cycleLocations.push(loc);
          if (cycleLocations.length >= 4) break;
        }
      }
      if (cycleLocations.length >= 4) break;
    }

    issues.push({
      ruleId: 'no-circular-deps',
      severity: severityOf('no-circular-deps'),
      message: `Circular dependency detected across modules: ${cycle.nodes.join(' -> ')}`,
      targets: [...cycle.nodes],
      ...(cycleLocations.length > 0 ? { locations: cycleLocations } : {}),
    });
  }

  // 2. Custom forbidden-imports rules & built-in layer boundary checks.
  const nodeMap = new Map(snapshot.moduleGraph.nodes.map((node) => [node.id, node]));
  const customCoveredEdges = new Set<string>();
  const seenCustomViolations = new Set<string>();
  const forbiddenRules = config.forbiddenImports ?? [];

  for (let ruleIdx = 0; ruleIdx < forbiddenRules.length; ruleIdx++) {
    const rule = forbiddenRules[ruleIdx];
    if (!rule) continue;
    for (const edge of snapshot.moduleGraph.edges) {
      if (edge.kind === 'type' || edge.from === edge.to) continue;
      const fromNode = nodeMap.get(edge.from);
      const toNode = nodeMap.get(edge.to);
      if (!fromNode || !toNode) continue;

      if (
        !matchesRuleEndpoint(fromNode, rule.from, config.layers) ||
        !matchesRuleEndpoint(toNode, rule.to, config.layers)
      ) {
        continue;
      }

      customCoveredEdges.add(`${edge.from}\0${edge.to}`);
      const dedupeKey = `${ruleIdx}\0${edge.from}\0${edge.to}`;
      if (seenCustomViolations.has(dedupeKey)) continue;
      seenCustomViolations.add(dedupeKey);

      const severity = rule.severity ?? severityOf('forbidden-imports');
      const message = rule.message
        ? `${rule.message} ("${edge.from}" [${rule.from}] -> "${edge.to}" [${rule.to}])`
        : `Forbidden import: "${edge.from}" (${rule.from}) imports "${edge.to}" (${rule.to})`;
      const locations = lookupEdgeLocations(edge.from, edge.to, 3);

      issues.push({
        ruleId: 'forbidden-imports',
        severity,
        message,
        targets: [edge.from, edge.to],
        ...(locations.length > 0 ? { locations } : {}),
      });
    }
  }

  const matchesBuiltinLayer = (
    node: Pick<ModuleNode, 'id' | 'path' | 'layer'>,
    layer: ArchitectureLayer,
  ): boolean => {
    if (config.layers && Object.hasOwn(config.layers, layer)) {
      return matchesRuleEndpoint(node, layer, config.layers);
    }
    return node.layer === layer;
  };

  const seenBoundaryEdges = new Set<string>();
  for (const edge of snapshot.moduleGraph.edges) {
    if (edge.kind === 'type') continue;
    const dedupeKey = `${edge.from}\0${edge.to}`;
    if (config.layerBoundaries === undefined && customCoveredEdges.has(dedupeKey)) {
      continue;
    }

    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    if (!fromNode || !toNode) continue;

    let violatedFrom: ArchitectureLayer | null = null;
    let violatedTo: ArchitectureLayer | null = null;
    for (const rule of layerBoundaries) {
      if (!matchesBuiltinLayer(fromNode, rule.from)) continue;
      const matchedTarget = rule.disallow.find((targetLayer) =>
        matchesBuiltinLayer(toNode, targetLayer),
      );
      if (matchedTarget) {
        violatedFrom = rule.from;
        violatedTo = matchedTarget;
        break;
      }
    }
    if (!violatedFrom || !violatedTo) continue;

    if (seenBoundaryEdges.has(dedupeKey)) continue;
    seenBoundaryEdges.add(dedupeKey);

    const locations = lookupEdgeLocations(edge.from, edge.to, 3);
    issues.push({
      ruleId: 'layer-boundaries',
      severity: severityOf('layer-boundaries'),
      message: `Layer boundary violation: "${edge.from}" (${violatedFrom}) imports "${edge.to}" (${violatedTo})`,
      targets: [edge.from, edge.to],
      ...(locations.length > 0 ? { locations } : {}),
    });
  }

  // 3. God modules (excessive fan-in), high fan-out, and orphan modules.
  const collapsedDepth = snapshot.moduleGraph.collapsedDepth ?? 2;
  const granularity = snapshot.moduleGraph.granularity;
  const routeModules = new Set<string>();
  for (const route of snapshot.routes) {
    routeModules.add(normalizePosixPath(route.module));
    if (route.file) {
      routeModules.add(
        granularity === 'file'
          ? normalizePosixPath(route.file)
          : deriveModuleId(route.file, collapsedDepth),
      );
    }
  }

  const combinedEntryPaths = [
    ...(config.packageEntryPaths ?? []),
    ...(config.packageJson ? extractPackageJsonEntryFiles(config.packageJson) : []),
  ];
  const knownFiles = new Set<string>();
  for (const files of Object.values(config.moduleFiles ?? {})) {
    for (const file of files) {
      knownFiles.add(normalizePosixPath(file));
    }
  }
  const nodeIds = new Set(snapshot.moduleGraph.nodes.map((n) => normalizePosixPath(n.id)));
  const packageEntryModules = resolvePackageEntryModules(combinedEntryPaths, {
    knownFiles,
    nodeIds,
    granularity,
    maxDepth: collapsedDepth,
  });

  for (const node of snapshot.moduleGraph.nodes) {
    const effectiveFanIn = Math.max(node.fanIn, incomingByNode.get(node.id)?.size ?? 0);
    const effectiveFanOut = Math.max(node.fanOut, outgoingByNode.get(node.id)?.size ?? 0);

    if (effectiveFanIn > maxFanIn) {
      issues.push({
        ruleId: 'no-god-modules',
        severity: severityOf('no-god-modules'),
        message: `God module candidate: "${node.id}" has fanIn ${effectiveFanIn} (max ${maxFanIn})`,
        targets: [node.id],
      });
    }

    if (effectiveFanOut > maxFanOut) {
      issues.push({
        ruleId: 'max-fan-out',
        severity: severityOf('max-fan-out'),
        message: `Excessive coupling: "${node.id}" has fanOut ${effectiveFanOut} (max ${maxFanOut})`,
        targets: [node.id],
      });
    }

    if (
      effectiveFanIn === 0 &&
      effectiveFanOut === 0 &&
      !allowOrphans.has(node.id) &&
      !isOrphanExemptModule({
        nodeId: node.id,
        nodePath: node.path,
        entryPoint: node.entryPoint,
        moduleFiles: config.moduleFiles?.[node.id],
        routeModules,
        packageEntryModules,
      })
    ) {
      issues.push({
        ruleId: 'no-orphan-modules',
        severity: severityOf('no-orphan-modules'),
        message: `Orphan module "${node.id}" has no incoming or outgoing module dependencies`,
        targets: [node.id],
      });
    }
  }

  // 4. Snapshot size budget.
  const measuredBytes =
    snapshotBytes ?? Buffer.byteLength(serializeSnapshot(snapshot), 'utf8');
  if (measuredBytes > maxSnapshotBytes) {
    issues.push({
      ruleId: 'snapshot-size-budget',
      severity: severityOf('snapshot-size-budget'),
      message: `Snapshot size ${measuredBytes} bytes exceeds ${maxSnapshotBytes} byte budget`,
      targets: ['.syne/snapshot.json'],
    });
  }

  issues.sort((a, b) => {
    const sevCmp = a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1;
    if (sevCmp !== 0) return sevCmp;
    const ruleCmp = compareAscii(a.ruleId, b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    const targetsCmp = compareAscii(a.targets.join(','), b.targets.join(','));
    return targetsCmp !== 0 ? targetsCmp : compareAscii(a.message, b.message);
  });

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warn').length;

  return {
    passed: errors === 0,
    issues,
    counts: {
      errors,
      warnings,
    },
  };
}

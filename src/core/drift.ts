import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  canonicalizeSnapshot,
  compareAscii,
  normalizePosixPath,
  parseSnapshot,
  type DataModel,
  type Snapshot,
} from '../schema/snapshot.js';

const execFileAsync = promisify(execFile);

export type DriftStatus = 'clean' | 'drift';

export type DriftCategory =
  | 'infra'
  | 'route'
  | 'model'
  | 'module'
  | 'edge'
  | 'workspace'
  | 'metric';

export type DriftChangeKind = 'added' | 'removed' | 'modified';

export type DriftRisk = 'breaking' | 'structural' | 'minor';

export interface DriftItem {
  category: DriftCategory;
  change: DriftChangeKind;
  risk: DriftRisk;
  id: string;
  summary: string;
}

export interface MetricDelta {
  key: keyof Snapshot['metrics'];
  before: number;
  after: number;
  delta: number;
}

export interface DriftReport {
  status: DriftStatus;
  items: DriftItem[];
  metricDeltas: MetricDelta[];
  summary: {
    added: number;
    removed: number;
    modified: number;
    breaking: number;
    structural: number;
    minor: number;
  };
}

const RISK_PRIORITY: Record<DriftRisk, number> = {
  breaking: 0,
  structural: 1,
  minor: 2,
};

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

function classifyModelModification(
  before: DataModel,
  after: DataModel,
): { risk: DriftRisk; reason: string } | null {
  const beforeFields = new Map(before.fields.map((f) => [f.name, f]));
  const afterFields = new Map(after.fields.map((f) => [f.name, f]));

  const removedFields: string[] = [];
  const changedFields: string[] = [];
  const addedFields: string[] = [];

  for (const [name, prevField] of beforeFields) {
    const nextField = afterFields.get(name);
    if (!nextField) {
      removedFields.push(name);
    } else if (
      prevField.type !== nextField.type ||
      prevField.key !== nextField.key ||
      Boolean(prevField.nullable) !== Boolean(nextField.nullable)
    ) {
      changedFields.push(name);
    }
  }
  for (const name of afterFields.keys()) {
    if (!beforeFields.has(name)) addedFields.push(name);
  }

  const relKey = (r: DataModel['relations'][number]): string =>
    `${r.target}\0${r.kind}\0${r.field ?? ''}`;
  const beforeRels = new Set(before.relations.map(relKey));
  const afterRels = new Set(after.relations.map(relKey));
  const removedRels = [...beforeRels].filter((k) => !afterRels.has(k));
  const addedRels = [...afterRels].filter((k) => !beforeRels.has(k));

  if (removedFields.length > 0 || changedFields.length > 0 || removedRels.length > 0) {
    const details: string[] = [];
    if (removedFields.length > 0) details.push(`removed fields [${removedFields.join(', ')}]`);
    if (changedFields.length > 0) details.push(`changed fields [${changedFields.join(', ')}]`);
    if (removedRels.length > 0) details.push(`${removedRels.length} relation(s) removed`);
    return {
      risk: 'breaking',
      reason: `Model "${after.name}" breaking change: ${details.join('; ')}`,
    };
  }

  if (addedFields.length > 0 || addedRels.length > 0) {
    const details: string[] = [];
    if (addedFields.length > 0) details.push(`added fields [${addedFields.join(', ')}]`);
    if (addedRels.length > 0) details.push(`${addedRels.length} relation(s) added`);
    return {
      risk: 'structural',
      reason: `Model "${after.name}" updated: ${details.join('; ')}`,
    };
  }

  if (before.kind !== after.kind) {
    return {
      risk: 'structural',
      reason: `Model "${after.name}" kind changed from ${before.kind} to ${after.kind}`,
    };
  }

  if (before.source !== after.source) {
    return {
      risk: 'minor',
      reason: `Model "${after.name}" source moved from ${before.source} to ${after.source}`,
    };
  }

  return null;
}

/** Compares a persisted baseline snapshot against a live snapshot to detect architecture drift. */
export function diffSnapshots(baseline: Snapshot, current: Snapshot): DriftReport {
  const prev = canonicalizeSnapshot(baseline);
  const next = canonicalizeSnapshot(current);
  const items: DriftItem[] = [];

  // 1. Infra services
  const prevServices = new Map(prev.infra.services.map((s) => [s.id, s]));
  const nextServices = new Map(next.infra.services.map((s) => [s.id, s]));
  for (const [id, svc] of prevServices) {
    const after = nextServices.get(id);
    if (!after) {
      items.push({
        category: 'infra',
        change: 'removed',
        risk: 'breaking',
        id: `service:${id}`,
        summary: `Removed infra service "${svc.name}" (${svc.kind})`,
      });
    } else if (
      after.kind !== svc.kind ||
      after.image !== svc.image ||
      stableJson(after.ports ?? []) !== stableJson(svc.ports ?? []) ||
      stableJson(after.dependsOn ?? []) !== stableJson(svc.dependsOn ?? [])
    ) {
      items.push({
        category: 'infra',
        change: 'modified',
        risk: 'structural',
        id: `service:${id}`,
        summary: `Modified infra service "${after.name}" configuration`,
      });
    }
  }
  for (const [id, svc] of nextServices) {
    if (!prevServices.has(id)) {
      items.push({
        category: 'infra',
        change: 'added',
        risk: 'structural',
        id: `service:${id}`,
        summary: `Added infra service "${svc.name}" (${svc.kind})`,
      });
    }
  }

  // 2. Environment keys
  const prevEnv = new Set(prev.infra.envKeys);
  const nextEnv = new Set(next.infra.envKeys);
  for (const key of prevEnv) {
    if (!nextEnv.has(key)) {
      items.push({
        category: 'infra',
        change: 'removed',
        risk: 'breaking',
        id: `env:${key}`,
        summary: `Removed environment variable key "${key}"`,
      });
    }
  }
  for (const key of nextEnv) {
    if (!prevEnv.has(key)) {
      items.push({
        category: 'infra',
        change: 'added',
        risk: 'structural',
        id: `env:${key}`,
        summary: `Added environment variable key "${key}"`,
      });
    }
  }

  // 3. External dependencies
  const prevDeps = new Map(prev.infra.externalDeps.map((d) => [d.name, d]));
  const nextDeps = new Map(next.infra.externalDeps.map((d) => [d.name, d]));
  for (const [name, dep] of prevDeps) {
    const after = nextDeps.get(name);
    if (!after) {
      items.push({
        category: 'infra',
        change: 'removed',
        risk: 'structural',
        id: `dep:${name}`,
        summary: `Removed external dependency "${name}" (${dep.category})`,
      });
    } else if (after.category !== dep.category) {
      items.push({
        category: 'infra',
        change: 'modified',
        risk: 'structural',
        id: `dep:${name}`,
        summary: `External dependency "${name}" category changed (${dep.category} -> ${after.category})`,
      });
    } else if (after.version !== dep.version) {
      items.push({
        category: 'infra',
        change: 'modified',
        risk: 'minor',
        id: `dep:${name}`,
        summary: `External dependency "${name}" version changed (${dep.version ?? 'none'} -> ${after.version ?? 'none'})`,
      });
    }
  }
  for (const [name, dep] of nextDeps) {
    if (!prevDeps.has(name)) {
      items.push({
        category: 'infra',
        change: 'added',
        risk: 'structural',
        id: `dep:${name}`,
        summary: `Added external dependency "${name}" (${dep.category})`,
      });
    }
  }

  // 4. Routes
  const routeKey = (r: Snapshot['routes'][number]): string => `${r.method} ${r.path}`;
  const prevRoutes = new Map(prev.routes.map((r) => [routeKey(r), r]));
  const nextRoutes = new Map(next.routes.map((r) => [routeKey(r), r]));
  for (const [key, r] of prevRoutes) {
    const after = nextRoutes.get(key);
    if (!after) {
      items.push({
        category: 'route',
        change: 'removed',
        risk: 'breaking',
        id: key,
        summary: `Removed route ${key} (was in ${r.file})`,
      });
    } else if (
      after.handler !== r.handler ||
      after.framework !== r.framework ||
      after.file !== r.file ||
      after.module !== r.module
    ) {
      items.push({
        category: 'route',
        change: 'modified',
        risk: 'minor',
        id: key,
        summary: `Updated route ${key} metadata (${r.file} -> ${after.file})`,
      });
    }
  }
  for (const [key, r] of nextRoutes) {
    if (!prevRoutes.has(key)) {
      items.push({
        category: 'route',
        change: 'added',
        risk: 'structural',
        id: key,
        summary: `Added route ${key} in ${r.file}`,
      });
    }
  }

  // 5. Data models
  const prevModels = new Map(prev.dataModels.map((m) => [m.name, m]));
  const nextModels = new Map(next.dataModels.map((m) => [m.name, m]));
  for (const [name, m] of prevModels) {
    const after = nextModels.get(name);
    if (!after) {
      items.push({
        category: 'model',
        change: 'removed',
        risk: 'breaking',
        id: name,
        summary: `Removed data model "${name}" (${m.source})`,
      });
    } else {
      const modInfo = classifyModelModification(m, after);
      if (modInfo) {
        items.push({
          category: 'model',
          change: 'modified',
          risk: modInfo.risk,
          id: name,
          summary: modInfo.reason,
        });
      }
    }
  }
  for (const [name, m] of nextModels) {
    if (!prevModels.has(name)) {
      items.push({
        category: 'model',
        change: 'added',
        risk: 'structural',
        id: name,
        summary: `Added data model "${name}" (${m.kind} in ${m.source})`,
      });
    }
  }

  // 6. Module nodes
  const prevNodes = new Map(prev.moduleGraph.nodes.map((n) => [n.id, n]));
  const nextNodes = new Map(next.moduleGraph.nodes.map((n) => [n.id, n]));
  for (const [id, n] of prevNodes) {
    const after = nextNodes.get(id);
    if (!after) {
      items.push({
        category: 'module',
        change: 'removed',
        risk: 'structural',
        id,
        summary: `Removed module "${id}"`,
      });
    } else if (after.layer !== n.layer) {
      items.push({
        category: 'module',
        change: 'modified',
        risk: 'structural',
        id,
        summary: `Module "${id}" layer changed (${n.layer} -> ${after.layer})`,
      });
    } else if (
      after.files !== n.files ||
      after.fanIn !== n.fanIn ||
      after.fanOut !== n.fanOut ||
      after.domain !== n.domain
    ) {
      items.push({
        category: 'module',
        change: 'modified',
        risk: 'minor',
        id,
        summary: `Module "${id}" coupling/file metrics changed`,
      });
    }
  }
  for (const [id, n] of nextNodes) {
    if (!prevNodes.has(id)) {
      items.push({
        category: 'module',
        change: 'added',
        risk: 'structural',
        id,
        summary: `Added module "${id}" (${n.layer})`,
      });
    }
  }

  // 7. Module edges
  const edgeKey = (e: Snapshot['moduleGraph']['edges'][number]): string =>
    `${e.from} -> ${e.to} (${e.kind})`;
  const prevEdges = new Map(prev.moduleGraph.edges.map((e) => [edgeKey(e), e]));
  const nextEdges = new Map(next.moduleGraph.edges.map((e) => [edgeKey(e), e]));
  for (const [key, e] of prevEdges) {
    const after = nextEdges.get(key);
    if (!after) {
      items.push({
        category: 'edge',
        change: 'removed',
        risk: 'structural',
        id: key,
        summary: `Removed dependency ${key}`,
      });
    } else if (after.weight !== e.weight) {
      items.push({
        category: 'edge',
        change: 'modified',
        risk: 'minor',
        id: key,
        summary: `Dependency ${key} weight changed (${e.weight} -> ${after.weight})`,
      });
    }
  }
  for (const [key] of nextEdges) {
    if (!prevEdges.has(key)) {
      items.push({
        category: 'edge',
        change: 'added',
        risk: 'structural',
        id: key,
        summary: `Added dependency ${key}`,
      });
    }
  }

  // 7b. Workspaces (monorepo packages)
  const prevWorkspaces = new Map((prev.workspaces ?? []).map((ws) => [ws.name, ws]));
  const nextWorkspaces = new Map((next.workspaces ?? []).map((ws) => [ws.name, ws]));
  for (const [name, ws] of prevWorkspaces) {
    const after = nextWorkspaces.get(name);
    if (!after) {
      items.push({
        category: 'workspace',
        change: 'removed',
        risk: 'breaking',
        id: `workspace:${name}`,
        summary: `Removed workspace "${name}" (${ws.path})`,
      });
    } else if (after.path !== ws.path) {
      items.push({
        category: 'workspace',
        change: 'modified',
        risk: 'structural',
        id: `workspace:${name}`,
        summary: `Moved workspace "${name}" (${ws.path} -> ${after.path})`,
      });
    }
  }
  for (const [name, ws] of nextWorkspaces) {
    if (!prevWorkspaces.has(name)) {
      items.push({
        category: 'workspace',
        change: 'added',
        risk: 'structural',
        id: `workspace:${name}`,
        summary: `Added workspace "${name}" (${ws.path})`,
      });
    }
  }

  // 8. Metrics
  const metricKeys = Object.keys(prev.metrics) as Array<keyof Snapshot['metrics']>;
  metricKeys.sort(compareAscii);
  const metricDeltas: MetricDelta[] = [];
  for (const key of metricKeys) {
    const beforeVal = prev.metrics[key];
    const afterVal = next.metrics[key];
    if (beforeVal !== afterVal) {
      metricDeltas.push({
        key,
        before: beforeVal,
        after: afterVal,
        delta: afterVal - beforeVal,
      });
    }
  }

  if (next.metrics.circularDeps > prev.metrics.circularDeps) {
    items.push({
      category: 'metric',
      change: 'modified',
      risk: 'structural',
      id: 'metric:circularDeps',
      summary: `Circular dependency count increased (${prev.metrics.circularDeps} -> ${next.metrics.circularDeps})`,
    });
  }

  items.sort((a, b) => {
    const riskCmp = RISK_PRIORITY[a.risk] - RISK_PRIORITY[b.risk];
    if (riskCmp !== 0) return riskCmp;
    const catCmp = compareAscii(a.category, b.category);
    if (catCmp !== 0) return catCmp;
    const chgCmp = compareAscii(a.change, b.change);
    if (chgCmp !== 0) return chgCmp;
    return compareAscii(a.id, b.id);
  });

  const summary = {
    added: items.filter((i) => i.change === 'added').length,
    removed: items.filter((i) => i.change === 'removed').length,
    modified: items.filter((i) => i.change === 'modified').length,
    breaking: items.filter((i) => i.risk === 'breaking').length,
    structural: items.filter((i) => i.risk === 'structural').length,
    minor: items.filter((i) => i.risk === 'minor').length,
  };

  return {
    status: items.length > 0 ? 'drift' : 'clean',
    items,
    metricDeltas,
    summary,
  };
}

/** Loads and validates a historical snapshot JSON from a git ref (e.g. "main", "HEAD~1", commit SHA). */
export async function loadSnapshotFromGitRef(
  rootDir: string,
  gitRef: string,
  snapshotPath = '.syne/snapshot.json',
): Promise<Snapshot> {
  const ref = gitRef.trim();
  if (!ref || ref.startsWith('-') || /[\s\0]/.test(ref)) {
    throw new Error(`Invalid git reference: "${gitRef}"`);
  }

  const resolvedRoot = path.resolve(rootDir);
  let repoTopLevel = resolvedRoot;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolvedRoot,
      encoding: 'utf8',
    });
    const trimmedTop = stdout.trim();
    if (trimmedTop) {
      repoTopLevel = path.resolve(trimmedTop);
    }
  } catch (err) {
    throw new Error(
      `Failed to resolve git repository root at "${resolvedRoot}": ${(err as Error).message}`,
    );
  }

  const absSnapshot = path.isAbsolute(snapshotPath)
    ? path.resolve(snapshotPath)
    : path.resolve(resolvedRoot, snapshotPath);
  const gitRelPath = normalizePosixPath(path.relative(repoTopLevel, absSnapshot));
  if (!gitRelPath || gitRelPath.startsWith('..') || path.isAbsolute(gitRelPath)) {
    throw new Error(
      `Snapshot path "${snapshotPath}" must reside inside the git repository root`,
    );
  }

  let rawJson: string;
  try {
    const { stdout } = await execFileAsync('git', ['show', `${ref}:${gitRelPath}`], {
      cwd: repoTopLevel,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    rawJson = stdout;
  } catch (err) {
    throw new Error(
      `Could not load "${gitRelPath}" from git ref "${ref}": ${(err as Error).message}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(
      `Invalid JSON in "${gitRelPath}" at git ref "${ref}": ${(err as Error).message}`,
    );
  }

  return parseSnapshot(parsed);
}

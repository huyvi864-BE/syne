import { z } from 'zod';

export const SYNE_VERSION = '0.3.0' as const;
export const SNAPSHOT_SCHEMA_VERSION = '0.1' as const;
export const SNAPSHOT_SIZE_BUDGET_BYTES = 15_360;

export const ServiceKindSchema = z.enum([
  'app',
  'database',
  'cache',
  'queue',
  'storage',
  'proxy',
  'other',
]);

export const DependencyCategorySchema = z.enum([
  'db',
  'cache',
  'queue',
  'http',
  'auth',
  'ai',
  'framework',
  'other',
]);

export const HttpMethodSchema = z.enum([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'ALL',
  'WS',
]);

export const DataModelKindSchema = z.enum([
  'table',
  'model',
  'collection',
  'schema',
  'enum',
]);

export const FieldKeyKindSchema = z.enum(['pk', 'fk', 'unique']);

export const RelationKindSchema = z.enum(['1:1', '1:N', 'N:1', 'N:M']);

export const ArchitectureLayerSchema = z.enum([
  'api',
  'app',
  'domain',
  'data',
  'infra',
  'ui',
  'shared',
  'unknown',
]);

export const GraphGranularitySchema = z.enum(['module', 'file']);

export const EdgeKindSchema = z.enum(['import', 'dynamic', 'type']);

export const SnapshotMetaSchema = z.object({
  name: z.string().min(1),
  languages: z.array(z.string().min(1)),
  frameworks: z.array(z.string().min(1)),
  packageManager: z.string().min(1).optional(),
});

export const WorkspaceEntrySchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
});

export const InfraServiceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: ServiceKindSchema,
  source: z.string().min(1),
  image: z.string().min(1).optional(),
  ports: z.array(z.number().int().min(1).max(65535)).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
});

export const ExternalDepSchema = z.object({
  name: z.string().min(1),
  category: DependencyCategorySchema,
  version: z.string().min(1).optional(),
});

export const InfraSchema = z.object({
  services: z.array(InfraServiceSchema),
  envKeys: z.array(z.string().min(1)),
  externalDeps: z.array(ExternalDepSchema),
});

export const RouteSchema = z.object({
  method: HttpMethodSchema,
  path: z.string().min(1),
  module: z.string().min(1),
  file: z.string().min(1),
  handler: z.string().min(1).optional(),
  framework: z.string().min(1).optional(),
});

export const ModelFieldSchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
  key: FieldKeyKindSchema.optional(),
  nullable: z.boolean().optional(),
});

export const ModelRelationSchema = z.object({
  target: z.string().min(1),
  kind: RelationKindSchema,
  field: z.string().min(1).optional(),
});

export const DataModelSchema = z.object({
  name: z.string().min(1),
  kind: DataModelKindSchema,
  fields: z.array(ModelFieldSchema),
  relations: z.array(ModelRelationSchema),
  source: z.string().min(1),
});

export const ModuleNodeSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  layer: ArchitectureLayerSchema,
  files: z.number().int().min(0),
  fanIn: z.number().int().min(0),
  fanOut: z.number().int().min(0),
  domain: z.string().min(1).optional(),
  entryPoint: z.boolean().optional(),
});

export const ModuleEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  kind: EdgeKindSchema,
  weight: z.number().int().min(1),
});

export const ModuleGraphSchema = z.object({
  granularity: GraphGranularitySchema,
  collapsedDepth: z.number().int().min(0).optional(),
  nodes: z.array(ModuleNodeSchema),
  edges: z.array(ModuleEdgeSchema),
});

export const MetricsSchema = z.object({
  filesScanned: z.number().int().min(0),
  modules: z.number().int().min(0),
  routes: z.number().int().min(0),
  models: z.number().int().min(0),
  services: z.number().int().min(0),
  edges: z.number().int().min(0),
  circularDeps: z.number().int().min(0),
  orphanModules: z.number().int().min(0),
  maxFanIn: z.number().int().min(0),
  maxFanOut: z.number().int().min(0),
});

export const SnapshotSchema = z.object({
  schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION),
  meta: SnapshotMetaSchema,
  workspaces: z.array(WorkspaceEntrySchema).optional(),
  infra: InfraSchema,
  routes: z.array(RouteSchema),
  dataModels: z.array(DataModelSchema),
  moduleGraph: ModuleGraphSchema,
  metrics: MetricsSchema,
});

export type ServiceKind = z.infer<typeof ServiceKindSchema>;
export type DependencyCategory = z.infer<typeof DependencyCategorySchema>;
export type HttpMethod = z.infer<typeof HttpMethodSchema>;
export type DataModelKind = z.infer<typeof DataModelKindSchema>;
export type FieldKeyKind = z.infer<typeof FieldKeyKindSchema>;
export type RelationKind = z.infer<typeof RelationKindSchema>;
export type ArchitectureLayer = z.infer<typeof ArchitectureLayerSchema>;
export type GraphGranularity = z.infer<typeof GraphGranularitySchema>;
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;
export type InfraService = z.infer<typeof InfraServiceSchema>;
export type ExternalDep = z.infer<typeof ExternalDepSchema>;
export type InfraInfo = z.infer<typeof InfraSchema>;
export type RouteEntry = z.infer<typeof RouteSchema>;
export type ModelField = z.infer<typeof ModelFieldSchema>;
export type ModelRelation = z.infer<typeof ModelRelationSchema>;
export type DataModel = z.infer<typeof DataModelSchema>;
export type ModuleNode = z.infer<typeof ModuleNodeSchema>;
export type ModuleEdge = z.infer<typeof ModuleEdgeSchema>;
export type ModuleGraph = z.infer<typeof ModuleGraphSchema>;
export type SnapshotMetrics = z.infer<typeof MetricsSchema>;
export type Snapshot = z.infer<typeof SnapshotSchema>;

/** Compares two strings strictly by UTF-16/ASCII code point (never locale-dependent). */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Normalizes a relative path to POSIX forward slashes without a leading './'. */
export function normalizePosixPath(input: string): string {
  let normalized = input.replace(/\\/g, '/').replace(/\/+/g, '/');
  normalized = normalized.replace(/^(?:\.\/)+/, '');
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized === '' ? '.' : normalized;
}

function compareTuples(pairs: ReadonlyArray<[string, string]>): number {
  for (const [a, b] of pairs) {
    const cmp = compareAscii(a, b);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

function dedupeSortedStrings(items: readonly string[]): string[] {
  return [...new Set(items)].sort(compareAscii);
}

function dedupeSortedNumbers(items: readonly number[]): number[] {
  return [...new Set(items)].sort((a, b) => a - b);
}

/** Returns a deterministically sorted, path-normalized copy of a v0.1 snapshot. */
export function canonicalizeSnapshot(snapshot: Snapshot): Snapshot {
  const services = snapshot.infra.services
    .map((service) => ({
      ...service,
      source: normalizePosixPath(service.source),
      ...(service.ports !== undefined ? { ports: dedupeSortedNumbers(service.ports) } : {}),
      ...(service.dependsOn !== undefined
        ? { dependsOn: dedupeSortedStrings(service.dependsOn) }
        : {}),
    }))
    .sort((a, b) =>
      compareTuples([
        [a.id, b.id],
        [a.name, b.name],
        [a.source, b.source],
      ]),
    );

  const externalDeps = [...snapshot.infra.externalDeps].sort((a, b) =>
    compareTuples([
      [a.name, b.name],
      [a.category, b.category],
    ]),
  );

  const routes = snapshot.routes
    .map((route) => ({
      ...route,
      module: normalizePosixPath(route.module),
      file: normalizePosixPath(route.file),
    }))
    .sort((a, b) =>
      compareTuples([
        [a.path, b.path],
        [a.method, b.method],
        [a.module, b.module],
        [a.file, b.file],
      ]),
    );

  const dataModels = snapshot.dataModels
    .map((model) => ({
      ...model,
      source: normalizePosixPath(model.source),
      fields: [...model.fields].sort((a, b) =>
        compareTuples([
          [a.name, b.name],
          [a.type, b.type],
        ]),
      ),
      relations: [...model.relations].sort((a, b) =>
        compareTuples([
          [a.target, b.target],
          [a.kind, b.kind],
          [a.field ?? '', b.field ?? ''],
        ]),
      ),
    }))
    .sort((a, b) =>
      compareTuples([
        [a.name, b.name],
        [a.source, b.source],
      ]),
    );

  const nodes = snapshot.moduleGraph.nodes
    .map((node) => {
      const { entryPoint, ...rest } = node;
      return {
        ...rest,
        id: normalizePosixPath(node.id),
        path: normalizePosixPath(node.path),
        ...(entryPoint ? { entryPoint: true } : {}),
      };
    })
    .sort((a, b) =>
      compareTuples([
        [a.id, b.id],
        [a.path, b.path],
      ]),
    );

  const edges = snapshot.moduleGraph.edges
    .map((edge) => ({
      ...edge,
      from: normalizePosixPath(edge.from),
      to: normalizePosixPath(edge.to),
    }))
    .sort((a, b) =>
      compareTuples([
        [a.from, b.from],
        [a.to, b.to],
        [a.kind, b.kind],
      ]),
    );

  const workspaces = snapshot.workspaces
    ?.map((ws) => ({
      name: ws.name.trim(),
      path: normalizePosixPath(ws.path),
    }))
    .sort((a, b) =>
      compareTuples([
        [a.name, b.name],
        [a.path, b.path],
      ]),
    );

  return {
    schemaVersion: snapshot.schemaVersion,
    meta: {
      ...snapshot.meta,
      languages: dedupeSortedStrings(snapshot.meta.languages),
      frameworks: dedupeSortedStrings(snapshot.meta.frameworks),
    },
    ...(workspaces && workspaces.length > 0 ? { workspaces } : {}),
    infra: {
      services,
      envKeys: dedupeSortedStrings(snapshot.infra.envKeys),
      externalDeps,
    },
    routes,
    dataModels,
    moduleGraph: {
      ...snapshot.moduleGraph,
      nodes,
      edges,
    },
    metrics: { ...snapshot.metrics },
  };
}

/** Validates an unknown payload against the v0.1 snapshot schema. */
export function parseSnapshot(raw: unknown): Snapshot {
  return SnapshotSchema.parse(raw);
}

/** Validates, canonicalizes, and serializes a snapshot with deterministic 2-space formatting. */
export function serializeSnapshot(snapshot: Snapshot): string {
  const validated = SnapshotSchema.parse(snapshot);
  const canonical = canonicalizeSnapshot(validated);
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

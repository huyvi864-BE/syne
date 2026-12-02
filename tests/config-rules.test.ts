import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SNAPSHOT_SCHEMA_VERSION,
  evaluateRules,
  loadSyneConfig,
  matchesLayerPattern,
  parseSyneConfig,
  scanRepository,
  syneConfigToRulesConfig,
  type Snapshot,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('syne.config.json schema, loading, and custom layer rules', () => {
  it('supports zero-config, validates valid/invalid schemas, and matches layer patterns accurately', async () => {
    const emptyRoot = await makeTempRepo();
    expect(await loadSyneConfig(emptyRoot)).toBeNull();
    expect(parseSyneConfig({})).toEqual({});

    expect(matchesLayerPattern('packages/ui', 'packages/ui/**')).toBe(true);
    expect(matchesLayerPattern('packages/ui/src/button.tsx', 'packages/ui/**')).toBe(true);
    expect(matchesLayerPattern('packages/ui-kit', 'packages/ui/**')).toBe(false);
    expect(matchesLayerPattern('packages/ui-kit/src/index.ts', 'packages/ui/**')).toBe(false);
    expect(matchesLayerPattern('apps/web/src/app', 'apps/*/src/**')).toBe(true);
    expect(matchesLayerPattern('src/db/client', 'src/db')).toBe(true);
    expect(matchesLayerPattern('src/db-extra/client', 'src/db')).toBe(false);

    const cfgRoot = await makeTempRepo();
    await writeFile(
      path.join(cfgRoot, 'syne.config.json'),
      `{
        // Valid JSONC syne config
        "ignore": ["**/generated/**"],
        "thresholds": {
          "maxFanIn": 4,
          "maxOut": 5,
          "snapshotBudgetKb": 10
        },
        "layers": {
          "ui": ["packages/ui/**"],
          "db": ["packages/db/**"]
        },
        "rules": {
          "forbiddenImports": [
            { "from": "ui", "to": "db", "severity": "warn", "message": "Keep UI pure" }
          ],
          "allowOrphans": ["src/experimental"]
        }
      }`,
    );

    const loaded = await loadSyneConfig(cfgRoot);
    expect(loaded).not.toBeNull();
    const rulesCfg = syneConfigToRulesConfig(loaded!.config);
    expect(rulesCfg.maxFanIn).toBe(4);
    expect(rulesCfg.maxFanOut).toBe(5);
    expect(rulesCfg.maxSnapshotBytes).toBe(10240);
    expect(rulesCfg.allowOrphans).toEqual(['src/experimental']);
    expect(rulesCfg.forbiddenImports).toHaveLength(1);

    const invalidRoot = await makeTempRepo();
    await writeFile(
      path.join(invalidRoot, 'syne.config.json'),
      JSON.stringify({
        thresholds: { maxFanIn: -3 },
      }),
    );
    await expect(loadSyneConfig(invalidRoot)).rejects.toThrow(/Invalid syne config/);
  });

  it('enforces custom thresholds, ignore globs, and forbiddenImports without duplicate layer-boundaries', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/generated'), { recursive: true });
    await mkdir(path.join(root, 'src/features'), { recursive: true });
    await mkdir(path.join(root, 'src/infra'), { recursive: true });

    await writeFile(
      path.join(root, 'syne.config.json'),
      JSON.stringify({
        ignore: ['src/generated/**'],
        thresholds: {
          maxFanIn: 1,
          maxOut: 0,
          snapshotBudgetKb: 0.1,
        },
        layers: {
          features: ['src/features/**'],
          infra: ['src/infra/**'],
        },
        rules: {
          forbiddenImports: [
            {
              from: 'features',
              to: 'infra',
              severity: 'warn',
              message: 'Features must depend on domain ports instead of infra',
            },
          ],
        },
      }),
    );

    await writeFile(path.join(root, 'src/generated/dump.ts'), 'export const g = 1;\n');
    await writeFile(path.join(root, 'src/infra/client.ts'), 'export const client = {};\n');
    await writeFile(
      path.join(root, 'src/features/orders.ts'),
      "import { client } from '../infra/client.js';\nexport const run = () => client;\n",
    );

    const loaded = await loadSyneConfig(root);
    const snapshot = await scanRepository(root, { config: loaded!.config });
    expect(snapshot.moduleGraph.nodes.some((n) => n.id.includes('generated'))).toBe(false);

    const result = evaluateRules(snapshot, syneConfigToRulesConfig(loaded!.config));
    const ruleIds = result.issues.map((i) => i.ruleId);
    expect(ruleIds).toContain('forbidden-imports');
    expect(ruleIds).toContain('max-fan-out');
    expect(ruleIds).toContain('snapshot-size-budget');
    const forbidden = result.issues.find((i) => i.ruleId === 'forbidden-imports')!;
    expect(forbidden.severity).toBe('warn');
    expect(forbidden.message).toContain('Features must depend on domain ports instead of infra');
    expect(forbidden.targets).toEqual(['src/features', 'src/infra']);

    // Verify default layer-boundaries is NOT duplicated on edges already covered by custom forbiddenImports.
    const synthetic: Snapshot = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      meta: { name: 'dedupe', languages: ['typescript'], frameworks: [] },
      infra: { services: [], envKeys: [], externalDeps: [] },
      routes: [],
      dataModels: [],
      moduleGraph: {
        granularity: 'module',
        collapsedDepth: 2,
        nodes: [
          { id: 'packages/ui', path: 'packages/ui', layer: 'ui', files: 1, fanIn: 0, fanOut: 1 },
          { id: 'packages/db', path: 'packages/db', layer: 'data', files: 1, fanIn: 1, fanOut: 0 },
        ],
        edges: [{ from: 'packages/ui', to: 'packages/db', kind: 'import', weight: 1 }],
      },
      metrics: {
        filesScanned: 2,
        modules: 2,
        routes: 0,
        models: 0,
        services: 0,
        edges: 1,
        circularDeps: 0,
        orphanModules: 0,
        maxFanIn: 1,
        maxFanOut: 1,
      },
    };

    const customCheck = evaluateRules(synthetic, {
      layers: { ui: ['packages/ui/**'], db: ['packages/db/**'] },
      forbiddenImports: [
        { from: 'ui', to: 'db', severity: 'warn', message: 'Custom warning only' },
      ],
    });
    expect(customCheck.passed).toBe(true);
    expect(customCheck.counts).toEqual({ errors: 0, warnings: 1 });
    expect(customCheck.issues.map((i) => i.ruleId)).toEqual(['forbidden-imports']);
  });

  it('scans examples/monorepo-turbo and detects the intentional packages/ui -> packages/db violation', async () => {
    const exampleDir = path.resolve('examples/monorepo-turbo');
    const loaded = await loadSyneConfig(exampleDir);
    expect(loaded).not.toBeNull();

    const snapshot = await scanRepository(exampleDir, { config: loaded!.config });
    expect(snapshot.moduleGraph.nodes.find((n) => n.id === 'apps/web')?.layer).toBe('app');
    expect(snapshot.workspaces).toEqual([
      { name: '@acme/db', path: 'packages/db' },
      { name: '@acme/ui', path: 'packages/ui' },
      { name: '@acme/web', path: 'apps/web' },
    ]);
    expect(snapshot.moduleGraph.edges).toEqual([
      { from: 'apps/web', to: 'packages/db', kind: 'import', weight: 1 },
      { from: 'apps/web', to: 'packages/ui', kind: 'import', weight: 1 },
      { from: 'packages/ui', to: 'packages/db', kind: 'import', weight: 1 },
    ]);

    const result = evaluateRules(snapshot, syneConfigToRulesConfig(loaded!.config));
    expect(result.passed).toBe(false);
    expect(result.counts).toEqual({ errors: 1, warnings: 0 });
    expect(result.issues[0]?.ruleId).toBe('forbidden-imports');
    expect(result.issues[0]?.targets).toEqual(['packages/ui', 'packages/db']);
  });
});

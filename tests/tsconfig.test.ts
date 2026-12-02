import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadTsConfig, parseJsonc, stripJsonc } from '../src/scanners/tsconfig.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-tsconfig-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('JSONC parser & tsconfig loader', () => {
  it('parses JSONC with comments and trailing commas without corrupting "@/*" or string globs', () => {
    const rawJsonc = `
    // Leading line comment
    {
      /* Block comment before compilerOptions */
      "compilerOptions": {
        "baseUrl": ".", // inline comment
        "paths": {
          "@/*": ["./src/*", /* inline block comment */ "./fallback/*"],
          "@literal/*": ["/*not-a-comment*/", "http://example.com//keep", "a, } b"],
        },
      },
      "include": ["src/**/*.ts",],
    }
    `;

    const stripped = stripJsonc(rawJsonc);
    expect(stripped).toContain('"@/*"');
    expect(stripped).toContain('"./src/*"');
    expect(stripped).toContain('"/*not-a-comment*/"');

    const parsed = parseJsonc<{
      compilerOptions: { baseUrl: string; paths: Record<string, string[]> };
      include: string[];
    }>(rawJsonc);

    expect(parsed.compilerOptions.baseUrl).toBe('.');
    expect(parsed.compilerOptions.paths['@/*']).toEqual(['./src/*', './fallback/*']);
    expect(parsed.compilerOptions.paths['@literal/*']).toEqual([
      '/*not-a-comment*/',
      'http://example.com//keep',
      'a, } b',
    ]);
    expect(parsed.include).toEqual(['src/**/*.ts']);
  });

  it('loads jsconfig.json when tsconfig.json is absent and merges local extends chains', async () => {
    const jsRoot = await makeTempRepo();
    await writeFile(
      path.join(jsRoot, 'jsconfig.json'),
      `{
        // JS project config
        "compilerOptions": {
          "baseUrl": "src",
          "paths": {
            "@ui/*": ["components/*"],
          },
        },
      }`,
    );

    const jsCfg = await loadTsConfig(jsRoot);
    expect(jsCfg.configPath).toBe('jsconfig.json');
    expect(jsCfg.baseUrl).toBe('src');
    expect(jsCfg.paths.map((p) => p.pattern)).toEqual(['@ui/*']);

    const tsRoot = await makeTempRepo();
    await mkdir(path.join(tsRoot, 'configs'), { recursive: true });
    await writeFile(
      path.join(tsRoot, 'configs/tsconfig.base.json'),
      `{
        "compilerOptions": {
          "baseUrl": "..",
          "paths": {
            "@/*": ["src/*"],
            "@shared/*": ["packages/shared/*"],
          },
        },
      }`,
    );
    await writeFile(
      path.join(tsRoot, 'tsconfig.json'),
      `{
        "extends": ["./configs/tsconfig.base.json", "@tsconfig/node20/tsconfig.json"],
        "compilerOptions": {
          "paths": {
            "@shared/*": ["custom-shared/*"],
            "@config": ["src/config/env.ts"],
          },
        },
      }`,
    );

    const tsCfg = await loadTsConfig(tsRoot);
    expect(tsCfg.configPath).toBe('tsconfig.json');
    expect(tsCfg.baseUrl).toBe('.');
    const byPattern = new Map(tsCfg.paths.map((p) => [p.pattern, p]));
    expect(byPattern.get('@/*')?.targets).toEqual(['src/*']);
    expect(byPattern.get('@shared/*')?.targets).toEqual(['custom-shared/*']);
    expect(byPattern.get('@config')?.hasWildcard).toBe(false);
    expect(byPattern.get('@config')?.targets).toEqual(['src/config/env.ts']);
  });

  it('extracts NODE_PATH fallbackBaseUrls and declaredPackages from package.json when tsconfig/jsconfig are absent', async () => {
    const root = await makeTempRepo();
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'cra-app',
        dependencies: {
          firebase: '^4.1.3',
          react: '^15.6.1',
        },
        devDependencies: {
          vitest: '^3.0.0',
        },
        scripts: {
          build: 'cross-env NODE_PATH=. react-scripts build',
          test: 'NODE_PATH=./src:./node_modules react-scripts test',
        },
      }),
    );

    const cfg = await loadTsConfig(root);
    expect(cfg.configPath).toBeNull();
    expect(cfg.paths).toEqual([]);
    expect(cfg.fallbackBaseUrls).toEqual(['.', 'src']);
    expect(cfg.declaredPackages).toEqual(['firebase', 'react', 'vitest']);
  });
});

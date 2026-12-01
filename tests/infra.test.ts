import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanInfra } from '../src/scanners/infra.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-infra-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('scanInfra', () => {
  it('parses docker-compose, Dockerfile, package.json, requirements.txt, and .env.example', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'shop-api',
        packageManager: 'pnpm@9.1.0',
        dependencies: {
          express: '^4.21.0',
          '@prisma/client': '^6.0.0',
          ioredis: '^5.4.0',
        },
      }),
    );

    await writeFile(
      path.join(root, 'requirements.txt'),
      ['fastapi==0.115.0', 'celery>=5.4.0 # worker queue'].join('\n'),
    );

    await writeFile(
      path.join(root, 'docker-compose.yml'),
      [
        'services:',
        '  postgres:',
        '    image: postgres:16-alpine',
        '    ports:',
        '      - "5432:5432"',
        '    environment:',
        '      POSTGRES_USER: postgres',
        '      POSTGRES_PASSWORD: devpassword',
        '  cache:',
        '    image: redis:7-alpine',
        '    ports:',
        '      - 6379',
        '  broker:',
        '    image: rabbitmq:3-management',
        '  gateway:',
        '    image: nginx:1.27',
        '    depends_on:',
        '      postgres:',
        '        condition: service_healthy',
        '      cache:',
        '        condition: service_started',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'Dockerfile'),
      [
        'FROM node:20-alpine AS builder',
        'ARG BUILD_TOKEN=unused',
        'FROM node:20-slim',
        'ENV NODE_ENV=production PORT=3000',
        'EXPOSE 3000/tcp',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, '.env.example'),
      [
        '# Template only',
        'DATABASE_URL=postgres://user:pass@localhost:5432/app',
        'OPENAI_API_KEY=',
        'STRIPE_SECRET_KEY=sk_test_placeholder',
      ].join('\n'),
    );

    await writeFile(path.join(root, 'src/index.ts'), 'export const x = 1;\n');

    const result = await scanInfra({ rootDir: root });

    expect(result.meta.name).toBe('shop-api');
    expect(result.meta.packageManager).toBe('pnpm');
    expect(result.meta.languages).toEqual(['typescript']);
    expect(result.meta.frameworks).toEqual(['express', 'fastapi', 'prisma']);

    const byId = new Map(result.infra.services.map((s) => [s.id, s]));
    expect(byId.get('postgres')?.kind).toBe('database');
    expect(byId.get('postgres')?.ports).toEqual([5432]);
    expect(byId.get('cache')?.kind).toBe('cache');
    expect(byId.get('broker')?.kind).toBe('queue');
    expect(byId.get('gateway')?.kind).toBe('proxy');
    expect(byId.get('gateway')?.dependsOn).toEqual(['cache', 'postgres']);
    expect(byId.get('dockerfile')?.kind).toBe('app');
    expect(byId.get('dockerfile')?.ports).toEqual([3000]);

    expect(result.infra.envKeys).toEqual([
      'BUILD_TOKEN',
      'DATABASE_URL',
      'NODE_ENV',
      'OPENAI_API_KEY',
      'PORT',
      'POSTGRES_PASSWORD',
      'POSTGRES_USER',
      'STRIPE_SECRET_KEY',
    ]);

    const depNames = new Map(result.infra.externalDeps.map((d) => [d.name, d.category]));
    expect(depNames.get('openai')).toBe('ai');
    expect(depNames.get('stripe')).toBe('http');
    expect(depNames.get('celery')).toBe('queue');
    expect(depNames.get('ioredis')).toBe('cache');
  });

  it('never reads secret values or keys from .env or .env.local files', async () => {
    const root = await makeTempRepo();
    await writeFile(
      path.join(root, '.env'),
      'REAL_SECRET_KEY=super-secret-value-123\nDB_PASSWORD=hunter2\n',
    );
    await writeFile(
      path.join(root, '.env.local'),
      'LOCAL_ONLY_SECRET=do-not-leak\n',
    );
    await writeFile(path.join(root, '.env.example'), 'PUBLIC_EXAMPLE_KEY=changeme\n');

    const autoResult = await scanInfra({ rootDir: root });
    const explicitResult = await scanInfra({
      rootDir: root,
      files: ['.env', '.env.local', '.env.example'],
    });

    for (const res of [autoResult, explicitResult]) {
      const serialized = JSON.stringify(res);
      expect(res.infra.envKeys).toEqual(['PUBLIC_EXAMPLE_KEY']);
      expect(serialized).not.toContain('REAL_SECRET_KEY');
      expect(serialized).not.toContain('LOCAL_ONLY_SECRET');
      expect(serialized).not.toContain('super-secret-value-123');
      expect(serialized).not.toContain('hunter2');
      expect(serialized).not.toContain('changeme');
    }
  });
});

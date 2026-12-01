import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanSchema } from '../src/scanners/schema.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-schema-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('scanSchema', () => {
  it('extracts models, fields, keys, and relations from Prisma and SQL files', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'prisma'), { recursive: true });
    await mkdir(path.join(root, 'db/migrations'), { recursive: true });

    await writeFile(
      path.join(root, 'prisma/schema.prisma'),
      [
        'enum Role {',
        '  ADMIN',
        '  MEMBER',
        '}',
        '',
        'model User {',
        '  id      String   @id @default(cuid())',
        '  email   String   @unique',
        '  bio     String?',
        '  role    Role     @default(MEMBER)',
        '  orders  Order[]',
        '  profile Profile?',
        '}',
        '',
        'model Profile {',
        '  id     String @id',
        '  userId String @unique',
        '  user   User   @relation(fields: [userId], references: [id])',
        '}',
        '',
        'model Order {',
        '  id     String @id',
        '  userId String',
        '  user   User   @relation(fields: [userId], references: [id])',
        '}',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'db/migrations/001_init.sql'),
      [
        '-- CREATE TABLE ignored_commented (id INT);',
        '/* CREATE TABLE ignored_block (id INT); */',
        'CREATE TABLE IF NOT EXISTS public.customers (',
        '  id UUID PRIMARY KEY,',
        '  email VARCHAR(255) NOT NULL UNIQUE',
        ');',
        '',
        'CREATE TABLE invoices (',
        '  id INT PRIMARY KEY,',
        '  total DECIMAL(10, 2) NOT NULL,',
        '  customer_id UUID NOT NULL REFERENCES public.customers(id),',
        '  org_id INT,',
        '  CONSTRAINT fk_org FOREIGN KEY (org_id) REFERENCES organizations(id)',
        ');',
      ].join('\n'),
    );

    const result = await scanSchema({
      rootDir: root,
      files: ['prisma/schema.prisma', 'db/migrations/001_init.sql'],
    });

    const byName = new Map(result.models.map((m) => [m.name, m]));
    expect([...byName.keys()]).toEqual([
      'Order',
      'Profile',
      'Role',
      'User',
      'customers',
      'invoices',
    ]);

    const user = byName.get('User')!;
    expect(user.kind).toBe('model');
    expect(user.fields.find((f) => f.name === 'id')?.key).toBe('pk');
    expect(user.fields.find((f) => f.name === 'email')?.key).toBe('unique');
    expect(user.fields.find((f) => f.name === 'bio')?.nullable).toBe(true);
    expect(user.relations).toEqual([
      { target: 'Order', kind: '1:N' },
      { target: 'Profile', kind: '1:1' },
    ]);

    const profile = byName.get('Profile')!;
    expect(profile.fields.find((f) => f.name === 'userId')?.key).toBe('fk');
    expect(profile.relations).toEqual([{ target: 'User', kind: '1:1', field: 'userId' }]);

    const order = byName.get('Order')!;
    expect(order.fields.find((f) => f.name === 'userId')?.key).toBe('fk');
    expect(order.relations).toEqual([{ target: 'User', kind: 'N:1', field: 'userId' }]);

    const invoices = byName.get('invoices')!;
    expect(invoices.kind).toBe('table');
    expect(invoices.fields.find((f) => f.name === 'total')?.type).toBe('DECIMAL(10, 2)');
    expect(invoices.fields.find((f) => f.name === 'customer_id')?.key).toBe('fk');
    expect(invoices.fields.find((f) => f.name === 'org_id')?.key).toBe('fk');
    expect(invoices.relations).toEqual([
      { target: 'customers', kind: 'N:1', field: 'customer_id' },
      { target: 'organizations', kind: 'N:1', field: 'org_id' },
    ]);
  });
});

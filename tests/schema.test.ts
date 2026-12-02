import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanRepository, serializeSnapshot } from '../src/index.js';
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

  it('extracts Drizzle ORM pgTable/mysqlTable/sqliteTable schemas and cross-file references', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/db'), { recursive: true });

    await writeFile(
      path.join(root, 'src/db/users.ts'),
      [
        "import { pgTable, serial, varchar, text } from 'drizzle-orm/pg-core';",
        '// export const ignoredTable = pgTable("ignored", { id: serial("id") });',
        'export const users = pgTable("auth_users", {',
        '  id: serial("id").primaryKey(),',
        '  email: varchar("email", { length: 255 }).notNull().unique(),',
        '  bio: text("bio"),',
        '});',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/db/orders.ts'),
      [
        "import { mysqlTable, sqliteTable, integer, varchar, foreignKey } from 'drizzle-orm/pg-core';",
        "import { users as ownerUsers } from './users.js';",
        '',
        'export const orders = mysqlTable("orders", (t) => ({',
        '  id: t.integer("id").primaryKey(),',
        '  code: varchar("code", { length: 32 }).notNull().unique(),',
        '  userId: integer("user_id").notNull().references(() => ownerUsers.id, { onDelete: "cascade" }),',
        '  orgId: integer("org_id"),',
        '}), (t) => ({',
        '  orgFk: foreignKey({ columns: [t.orgId], foreignColumns: [organizations.id] }),',
        '}));',
        '',
        'export const auditItems = sqliteTable("audit_items", {',
        '  id: integer("id").primaryKey(),',
        '  orderId: integer("order_id").unique().references(() => orders.id),',
        '});',
      ].join('\n'),
    );

    const result = await scanSchema({
      rootDir: root,
      files: ['src/db/users.ts', 'src/db/orders.ts'],
    });

    expect(result.detectedFrameworks).toEqual(['drizzle']);
    const byName = new Map(result.models.map((m) => [m.name, m]));
    expect([...byName.keys()]).toEqual(['audit_items', 'auth_users', 'orders']);

    const authUsers = byName.get('auth_users')!;
    expect(authUsers.kind).toBe('table');
    expect(authUsers.fields.find((f) => f.name === 'id')?.key).toBe('pk');
    expect(authUsers.fields.find((f) => f.name === 'email')?.key).toBe('unique');
    expect(authUsers.fields.find((f) => f.name === 'bio')?.nullable).toBe(true);

    const orders = byName.get('orders')!;
    expect(orders.fields.find((f) => f.name === 'user_id')?.key).toBe('fk');
    expect(orders.relations).toEqual([
      { target: 'auth_users', kind: 'N:1', field: 'user_id' },
      { target: 'organizations', kind: 'N:1', field: 'org_id' },
    ]);

    const auditItems = byName.get('audit_items')!;
    expect(auditItems.relations).toEqual([
      { target: 'orders', kind: '1:1', field: 'order_id' },
    ]);
  });

  it('extracts Mongoose models, schemas, ObjectId refs, and nested array relations', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/models'), { recursive: true });

    await writeFile(
      path.join(root, 'src/models/user.ts'),
      [
        "import mongoose, { Schema, Types } from 'mongoose';",
        '',
        'const userSchema = new Schema({',
        '  email: { type: String, required: true, unique: true },',
        '  name: String,',
        "  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },",
        "  profileId: { type: Types.ObjectId, ref: 'Profile', unique: true },",
        "  roles: [{ type: Schema.Types.ObjectId, ref: 'Role' }],",
        '  tags: [String],',
        '}, { timestamps: true });',
        '',
        "// mongoose.model('Ignored', userSchema);",
        "export const User = mongoose.model<IUser>('User', userSchema);",
        '',
        "export const Session = mongoose.model('Session', new Schema({",
        "  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },",
        '  token: { type: String, required: true },',
        '}));',
      ].join('\n'),
    );

    const result = await scanSchema({
      rootDir: root,
      files: ['src/models/user.ts'],
    });

    expect(result.detectedFrameworks).toEqual(['mongoose']);
    expect(result.models.map((m) => `${m.name}:${m.kind}`)).toEqual([
      'Session:collection',
      'User:collection',
    ]);

    const user = result.models.find((m) => m.name === 'User')!;
    expect(user.fields.find((f) => f.name === 'email')).toEqual({
      name: 'email',
      type: 'String',
      key: 'unique',
    });
    expect(user.fields.find((f) => f.name === 'organizationId')?.type).toBe('ObjectId');
    expect(user.fields.find((f) => f.name === 'roles')?.type).toBe('ObjectId[]');
    expect(user.fields.find((f) => f.name === 'tags')).toEqual({
      name: 'tags',
      type: 'String[]',
      nullable: true,
    });
    expect(user.relations).toEqual([
      { target: 'Organization', kind: 'N:1', field: 'organizationId' },
      { target: 'Profile', kind: '1:1', field: 'profileId' },
      { target: 'Role', kind: '1:N', field: 'roles' },
    ]);
  });

  it('extracts SQLAlchemy Column and Mapped/mapped_column tables and ForeignKeys', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'backend/models'), { recursive: true });

    await writeFile(
      path.join(root, 'backend/models/billing.py'),
      [
        'from typing import Optional',
        'from sqlalchemy import Column, ForeignKey, Integer, Numeric, String, Text',
        'from sqlalchemy.orm import Mapped, mapped_column, relationship',
        '',
        'class User(Base):',
        '    __tablename__ = "users"',
        '    id = Column(Integer, primary_key=True)',
        '    email = Column("email_address", String(255), unique=True, nullable=False)',
        '    bio = Column(Text, nullable=True)',
        '',
        '    def is_active(self):',
        '        """ignored = Column(String)"""',
        '        return True',
        '',
        'class Invoice(Base):',
        '    __tablename__ = "invoices"',
        '    id: Mapped[int] = mapped_column(primary_key=True)',
        '    amount: Mapped[float] = mapped_column(Numeric(10, 2), nullable=False)',
        '    user_id: Mapped[int] = mapped_column(',
        '        ForeignKey("public.users.id", ondelete="CASCADE"),',
        '        nullable=False,',
        '    )',
        '    notes: Mapped[Optional[str]] = mapped_column(String(500))',
        '    user = relationship("User")',
      ].join('\n'),
    );

    const result = await scanSchema({
      rootDir: root,
      files: ['backend/models/billing.py'],
    });

    expect(result.detectedFrameworks).toEqual(['sqlalchemy']);
    expect(result.models.map((m) => m.name)).toEqual(['invoices', 'users']);

    const users = result.models.find((m) => m.name === 'users')!;
    expect(users.fields.find((f) => f.name === 'id')?.key).toBe('pk');
    expect(users.fields.find((f) => f.name === 'email')).toEqual({
      name: 'email',
      type: 'String(255)',
      key: 'unique',
    });
    expect(users.fields.find((f) => f.name === 'bio')?.nullable).toBe(true);

    const invoices = result.models.find((m) => m.name === 'invoices')!;
    expect(invoices.fields.find((f) => f.name === 'id')).toEqual({
      name: 'id',
      type: 'int',
      key: 'pk',
    });
    expect(invoices.fields.find((f) => f.name === 'amount')).toEqual({
      name: 'amount',
      type: 'Numeric(10, 2)',
    });
    expect(invoices.fields.find((f) => f.name === 'notes')?.nullable).toBe(true);
    expect(invoices.fields.find((f) => f.name === 'user_id')?.key).toBe('fk');
    expect(invoices.relations).toEqual([
      { target: 'users', kind: 'N:1', field: 'user_id' },
    ]);
  });

  it('produces deterministic snapshots across consecutive scans for Hono + Drizzle projects', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/db'), { recursive: true });
    await mkdir(path.join(root, 'src/routes'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'hono-drizzle-demo', dependencies: { hono: '^4.6.0', 'drizzle-orm': '^0.38.0' } }),
    );
    await writeFile(
      path.join(root, 'src/db/schema.ts'),
      [
        "import { pgTable, serial, text } from 'drizzle-orm/pg-core';",
        'export const tasks = pgTable("tasks", {',
        '  id: serial("id").primaryKey(),',
        '  title: text("title").notNull(),',
        '});',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'src/routes/tasks.ts'),
      [
        "import { Hono } from 'hono';",
        "import { tasks } from '../db/schema.js';",
        'const app = new Hono();',
        'app.get("/tasks", (c) => c.json(tasks));',
        'export default app;',
      ].join('\n'),
    );

    const snapA = await scanRepository(root);
    const snapB = await scanRepository(root);
    expect(serializeSnapshot(snapA)).toBe(serializeSnapshot(snapB));
    expect(snapA.meta.frameworks).toEqual(['drizzle', 'hono']);
    expect(snapA.dataModels.map((m) => m.name)).toEqual(['tasks']);
    expect(snapA.routes.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /tasks']);
  });
});

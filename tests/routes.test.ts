import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanRoutes } from '../src/scanners/routes.js';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-routes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('scanRoutes', () => {
  it('extracts Next.js App Router, Express, and FastAPI routes while ignoring comments', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'app/api/orders'), { recursive: true });
    await mkdir(path.join(root, 'src/app/(admin)/api/users/[id]'), { recursive: true });
    await mkdir(path.join(root, 'src/api'), { recursive: true });
    await mkdir(path.join(root, 'backend'), { recursive: true });

    await writeFile(
      path.join(root, 'app/api/orders/route.ts'),
      [
        '// export async function DELETE() {}',
        'export async function GET() { return Response.json([]); }',
        'export const POST = async () => Response.json({ ok: true });',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/app/(admin)/api/users/[id]/route.ts'),
      [
        'async function removeUser() {}',
        'export { removeUser as DELETE };',
        'export function PATCH() {}',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/api/items.ts'),
      [
        "import { Router } from 'express';",
        'const router = Router();',
        '// router.get("/commented-out", ignoredHandler);',
        'const map = new Map<string, string>();',
        'const token = map.get("authorization");',
        'router.get("/items", listItems);',
        'router.post("/items", requireAuth, createItem);',
        'router.route("/orders/:id")',
        '  .get(getOrder)',
        '  .delete(deleteOrder);',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'backend/billing.py'),
      [
        'from fastapi import APIRouter, FastAPI',
        'app = FastAPI()',
        'router = APIRouter(prefix="/v1/billing")',
        '',
        '# @app.get("/ignored-comment")',
        '@app.get("/health")',
        'def health_check():',
        '    """',
        '    @app.post("/ignored-docstring")',
        '    """',
        '    return {"ok": True}',
        '',
        '@router.post("/invoices")',
        'async def create_invoice():',
        '    return {}',
        '',
        '@router.websocket("/ws")',
        'async def billing_ws():',
        '    pass',
      ].join('\n'),
    );

    const files = [
      'app/api/orders/route.ts',
      'src/app/(admin)/api/users/[id]/route.ts',
      'src/api/items.ts',
      'backend/billing.py',
    ];

    const result = await scanRoutes({ rootDir: root, files });

    expect(result.detectedFrameworks).toEqual(['express', 'fastapi', 'nextjs']);

    const summary = result.routes.map((r) => `${r.method} ${r.path} [${r.framework}]`);
    expect(summary).toEqual([
      'GET /api/orders [nextjs]',
      'POST /api/orders [nextjs]',
      'DELETE /api/users/[id] [nextjs]',
      'PATCH /api/users/[id] [nextjs]',
      'GET /health [fastapi]',
      'GET /items [express]',
      'POST /items [express]',
      'DELETE /orders/:id [express]',
      'GET /orders/:id [express]',
      'POST /v1/billing/invoices [fastapi]',
      'WS /v1/billing/ws [fastapi]',
    ]);

    const postItems = result.routes.find((r) => r.method === 'POST' && r.path === '/items');
    expect(postItems?.handler).toBe('createItem');

    const invoiceRoute = result.routes.find((r) => r.path === '/v1/billing/invoices');
    expect(invoiceRoute?.handler).toBe('create_invoice');
  });

  it('extracts Hono routes (basePath, chained verbs, .on, same-file & cross-file .route)', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/routes'), { recursive: true });

    await writeFile(
      path.join(root, 'src/routes/users.ts'),
      [
        "import { Hono } from 'hono';",
        'const usersApp = new Hono();',
        'const getUser = (c: unknown) => c;',
        'usersApp',
        '  .get("/", (c) => c.json([]))',
        '  .post("/", createUser);',
        'usersApp.get("/:id", getUser);',
        'export default usersApp;',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/routes/billing.ts'),
      [
        "import { Hono } from 'hono';",
        'export const billingApp = new Hono()',
        '  .get("/invoices", listInvoices)',
        '  .delete("/invoices/:id", voidInvoice);',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/app.ts'),
      [
        "import { Hono } from 'hono';",
        "import usersApp from './routes/users';",
        "import { billingApp } from './routes/billing';",
        '',
        'const app = new Hono().basePath("/api");',
        'const admin = new Hono();',
        'admin.patch("/settings", updateSettings);',
        '',
        'app.get("/health", (c) => c.text("ok"));',
        'app.on(["GET", "PUT"], "/webhooks/stripe", handleStripe);',
        'app.route("/admin", admin);',
        'app.route("/users", usersApp);',
        'app.route("/billing", billingApp);',
        '// app.get("/commented", ignored);',
      ].join('\n'),
    );

    const result = await scanRoutes({
      rootDir: root,
      files: ['src/routes/users.ts', 'src/routes/billing.ts', 'src/app.ts'],
    });

    expect(result.detectedFrameworks).toEqual(['hono']);
    expect(result.routes.map((r) => `${r.method} ${r.path} (${r.file})`)).toEqual([
      'PATCH /api/admin/settings (src/app.ts)',
      'GET /api/billing/invoices (src/routes/billing.ts)',
      'DELETE /api/billing/invoices/:id (src/routes/billing.ts)',
      'GET /api/health (src/app.ts)',
      'GET /api/users (src/routes/users.ts)',
      'POST /api/users (src/routes/users.ts)',
      'GET /api/users/:id (src/routes/users.ts)',
      'GET /api/webhooks/stripe (src/app.ts)',
      'PUT /api/webhooks/stripe (src/app.ts)',
    ]);

    expect(result.routes.find((r) => r.method === 'POST' && r.path === '/api/users')?.handler).toBe(
      'createUser',
    );
    expect(result.routes.find((r) => r.method === 'GET' && r.path === '/api/health')?.handler).toBeUndefined();
  });

  it('extracts NestJS @Controller and HTTP method decorator routes accurately', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/orders'), { recursive: true });
    await mkdir(path.join(root, 'src/v2'), { recursive: true });

    await writeFile(
      path.join(root, 'src/orders/orders.controller.ts'),
      [
        "import { Controller, Get, Post, Put, Patch, Delete, UseGuards } from '@nestjs/common';",
        '',
        "// @Controller('ignored')",
        "@Controller('orders')",
        '@UseGuards(AuthGuard)',
        'export class OrdersController {',
        '  // @Get("ignored-method")',
        '  @Get()',
        '  async findAll() { return []; }',
        '',
        "  @Post(':id/confirm')",
        '  @HttpCode(201)',
        '  public async confirmOrder() { return true; }',
        '',
        "  @Patch(':id')",
        '  updateStatus() {}',
        '',
        "  @Put(':id')",
        '  replaceOrder() {}',
        '',
        "  @Delete(':id')",
        '  removeOrder() {}',
        '}',
      ].join('\n'),
    );

    await writeFile(
      path.join(root, 'src/v2/items.controller.ts'),
      [
        "import { Controller, Get } from '@nestjs/common';",
        '',
        "@Controller({ path: ['v1/items', 'v2/items'] })",
        'export class ItemsController {',
        "  @Get(['list', 'all'])",
        '  listItems() { return []; }',
        '}',
      ].join('\n'),
    );

    const result = await scanRoutes({
      rootDir: root,
      files: ['src/orders/orders.controller.ts', 'src/v2/items.controller.ts'],
    });

    expect(result.detectedFrameworks).toEqual(['nestjs']);
    expect(result.routes.map((r) => `${r.method} ${r.path}#${r.handler}`)).toEqual([
      'GET /orders#findAll',
      'DELETE /orders/:id#removeOrder',
      'PATCH /orders/:id#updateStatus',
      'PUT /orders/:id#replaceOrder',
      'POST /orders/:id/confirm#confirmOrder',
      'GET /v1/items/all#listItems',
      'GET /v1/items/list#listItems',
      'GET /v2/items/all#listItems',
      'GET /v2/items/list#listItems',
    ]);
  });
});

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
});

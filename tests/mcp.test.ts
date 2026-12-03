import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syne-mcp-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}

describe('MCP stdio server (`syne mcp`)', () => {
  it('communicates via clean JSON-RPC over stdio and serves all 5 tools without polluting stdout', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'src/db'), { recursive: true });
    await mkdir(path.join(root, 'src/ui'), { recursive: true });
    await mkdir(path.join(root, 'src/api'), { recursive: true });

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'mcp-test-app', dependencies: { hono: '^4.6.0' } }),
    );
    await writeFile(
      path.join(root, 'syne.config.json'),
      JSON.stringify({
        layers: {
          ui: ['src/ui/**'],
          db: ['src/db/**'],
        },
        rules: {
          forbiddenImports: [
            {
              from: 'ui',
              to: 'db',
              severity: 'error',
              message: 'UI must not import DB directly',
            },
          ],
        },
      }),
    );
    await writeFile(path.join(root, 'src/db/client.ts'), 'export const getDb = () => ({});\n');
    await writeFile(
      path.join(root, 'src/ui/widget.ts'),
      "import { getDb } from '../db/client.js';\nexport const Widget = () => getDb();\n",
    );
    await writeFile(
      path.join(root, 'src/api/items.ts'),
      [
        "import { Hono } from 'hono';",
        "import { Widget } from '../ui/widget.js';",
        'const app = new Hono();',
        "app.get('/items', () => Widget());",
        'export default app;',
      ].join('\n'),
    );

    const cliEntry = path.resolve('dist/cli.js');
    const child = spawn(process.execPath, [cliEntry, 'mcp', '--root', root], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutLines: string[] = [];
    let stderrText = '';
    let buffer = '';
    const pending = new Map<
      number,
      { resolve: (msg: JsonRpcResponse) => void; reject: (err: Error) => void }
    >();

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx < 0) break;
        const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);
        if (!line.trim()) continue;
        stdoutLines.push(line);

        let parsed: JsonRpcResponse;
        try {
          parsed = JSON.parse(line) as JsonRpcResponse;
        } catch {
          for (const waiter of pending.values()) {
            waiter.reject(new Error(`Non-JSON line emitted on stdout: ${line}`));
          }
          pending.clear();
          continue;
        }

        if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
          const waiter = pending.get(parsed.id)!;
          pending.delete(parsed.id);
          waiter.resolve(parsed);
        }
      }
    });

    const sendRequest = (
      id: number,
      method: string,
      params: Record<string, unknown>,
    ): Promise<JsonRpcResponse> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for MCP response id=${id} (${method}). stderr=${stderrText}`));
        }, 10_000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    const sendNotification = (method: string, params: Record<string, unknown> = {}): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    };

    try {
      // 1. initialize handshake
      const initRes = await sendRequest(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'syne-vitest-client', version: '0.2.0' },
      });
      expect(initRes.error).toBeUndefined();
      expect((initRes.result?.serverInfo as { name?: string })?.name).toBe('syne');
      sendNotification('notifications/initialized');

      // 2. tools/list verifies all 5 tools
      const listRes = await sendRequest(2, 'tools/list', {});
      expect(listRes.error).toBeUndefined();
      const tools = (listRes.result?.tools as Array<{ name: string }>) ?? [];
      expect(tools.map((t) => t.name).sort()).toEqual([
        'syne_check',
        'syne_context',
        'syne_diff',
        'syne_impact',
        'syne_scan',
      ]);

      // 3. Call syne_scan
      const scanRes = await sendRequest(3, 'tools/call', {
        name: 'syne_scan',
        arguments: {},
      });
      expect(scanRes.result?.isError).not.toBe(true);
      const scanText = (scanRes.result?.content as Array<{ text: string }>)[0]?.text ?? '';
      const scanSummary = JSON.parse(scanText);
      expect(scanSummary.project).toBe('mcp-test-app');
      expect(scanSummary.metrics.routes).toBe(1);
      expect(scanSummary.issues.some((i: { ruleId: string }) => i.ruleId === 'forbidden-imports')).toBe(
        true,
      );

      // 4. Call syne_check and verify pinpoint edge location hints
      const checkRes = await sendRequest(4, 'tools/call', {
        name: 'syne_check',
        arguments: { live: false },
      });
      expect(checkRes.result?.isError).not.toBe(true);
      const checkText = (checkRes.result?.content as Array<{ text: string }>)[0]?.text ?? '';
      const checkSummary = JSON.parse(checkText);
      expect(checkSummary.passed).toBe(false);
      expect(checkSummary.counts).toEqual({ errors: 1, warnings: 0 });
      expect(checkSummary.issues[0]?.locations?.[0]).toContain('src/ui/widget.ts:1');

      // 4b. Verify MCP resources/list and resources/read for syne://snapshot & syne://architecture
      const resList = await sendRequest(10, 'resources/list', {});
      expect(resList.error).toBeUndefined();
      const resources = (resList.result?.resources as Array<{ uri: string }>) ?? [];
      expect(resources.map((r) => r.uri).sort()).toEqual([
        'syne://architecture',
        'syne://snapshot',
      ]);

      const readSnapRes = await sendRequest(11, 'resources/read', {
        uri: 'syne://snapshot',
      });
      expect(readSnapRes.error).toBeUndefined();
      const snapResContent = (readSnapRes.result?.contents as Array<{ text: string }>)[0]?.text ?? '';
      expect(JSON.parse(snapResContent).meta.name).toBe('mcp-test-app');

      // 5. Call syne_impact
      const impactRes = await sendRequest(5, 'tools/call', {
        name: 'syne_impact',
        arguments: { target: 'src/db', format: 'markdown' },
      });
      expect(impactRes.result?.isError).not.toBe(true);
      const impactText = (impactRes.result?.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(impactText).toContain('# Blast Radius');
      expect(impactText).toContain('CRITICAL');
      expect(impactText).toContain('src/ui');
      expect(impactText).toContain('GET /items');

      // 6. Call syne_context
      const ctxRes = await sendRequest(6, 'tools/call', {
        name: 'syne_context',
        arguments: { target: 'src/ui', format: 'markdown' },
      });
      expect(ctxRes.result?.isError).not.toBe(true);
      const ctxText = (ctxRes.result?.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(ctxText).toContain('src/ui');
      expect(ctxText).toContain('src/db');

      // 7. Mutate route & call syne_diff
      await writeFile(
        path.join(root, 'src/api/items.ts'),
        [
          "import { Hono } from 'hono';",
          "import { Widget } from '../ui/widget.js';",
          'const app = new Hono();',
          "app.get('/items', () => Widget());",
          "app.post('/items', () => Widget());",
          'export default app;',
        ].join('\n'),
      );
      const diffRes = await sendRequest(7, 'tools/call', {
        name: 'syne_diff',
        arguments: {},
      });
      expect(diffRes.result?.isError).not.toBe(true);
      const diffText = (diffRes.result?.content as Array<{ text: string }>)[0]?.text ?? '';
      const diffReport = JSON.parse(diffText);
      expect(diffReport.status).toBe('drift');
      expect(diffReport.summary.structural).toBeGreaterThanOrEqual(1);

      // Every single stdout line emitted must be strictly valid JSON-RPC 2.0.
      expect(stdoutLines.length).toBeGreaterThanOrEqual(7);
      for (const line of stdoutLines) {
        const parsed = JSON.parse(line);
        expect(parsed.jsonrpc).toBe('2.0');
      }
      expect(stderrText).toBe('');
    } finally {
      child.stdin.end();
      child.kill();
    }
  });
});

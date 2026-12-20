import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SkillToolDispatcher } from '../agent/skillTools';
import { resolvePackageAssetPath } from '../runtimePaths';

export interface LoopbackMcpHandle {
  url: string;
  token: string;
  mcpCallCount: () => number;
  stdioCommand: { command: string; args: string[]; env: Record<string, string> };
  close(): Promise<void>;
}

function resolveLoopbackStdioLaunchSpec(url: string, token: string): LoopbackMcpHandle['stdioCommand'] {
  const env: Record<string, string> = { FIELDNOTES_MCP_URL: url, FIELDNOTES_MCP_TOKEN: token };
  const compiled = resolvePackageAssetPath('dist-cli', 'fieldnotes-mcp-server.mjs');
  if (fs.existsSync(compiled)) {
    return {
      command: process.execPath,
      args: [compiled],
      env: { ...env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    };
  }
  return {
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), resolvePackageAssetPath('server', 'mcp', 'fieldnotesMcpServer.ts')],
    env,
  };
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Starts an ephemeral 127.0.0.1 HTTP MCP JSON-RPC bridge protected by a 256-bit
 * per-turn bearer token while keeping single-writer PGlite inside the server process.
 */
export async function startLoopbackMcpBridge(dispatcher: SkillToolDispatcher): Promise<LoopbackMcpHandle> {
  const token = crypto.randomBytes(32).toString('hex');
  let callCount = 0;

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== '/mcp') {
      return send(404, { error: 'Not Found' });
    }
    const authMatch = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? '').trim());
    if (!authMatch || !constantTimeTokenMatch(token, authMatch[1]!.trim())) {
      return send(401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized MCP bridge access.' },
      });
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    let rpc: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }

    const id = rpc.id ?? null;
    const method = typeof rpc.method === 'string' ? rpc.method : '';

    if (method === 'initialize') {
      return send(200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'fieldnotes-skills-mcp', version: '1.0.0' },
        },
      });
    }
    if (method === 'notifications/initialized') return send(200, { ok: true });
    if (method === 'tools/list') {
      return send(200, {
        jsonrpc: '2.0',
        id,
        result: {
          tools: dispatcher.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.jsonSchema,
            annotations: { title: t.name, ...t.annotations },
          })),
        },
      });
    }
    if (method === 'tools/call') {
      callCount += 1;
      const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const rawArgs =
        rpc.params?.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments)
          ? (rpc.params.arguments as Record<string, unknown>)
          : {};
      const outcome = await dispatcher.executeTool(toolName, rawArgs);
      return send(200, {
        jsonrpc: '2.0',
        id,
        result: { isError: !outcome.ok, content: [{ type: 'text', text: JSON.stringify(outcome.result) }] },
      });
    }
    send(200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method "${method}" not found` } });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return {
    url,
    token,
    mcpCallCount: () => callCount,
    stdioCommand: resolveLoopbackStdioLaunchSpec(url, token),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}

import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SkillToolDispatcher } from '../agent/skillTools';

const MCP_SERVER_SCRIPT_PATH = path.resolve(
  fileURLToPath(new URL('./fieldnotesMcpServer.ts', import.meta.url)),
);

// Load tsx in the MCP process itself. The CLI opens an additional IPC socket
// under TMPDIR, which can exceed the OS path limit inside a nested agent turn.
const TSX_LOADER_URL = import.meta.resolve('tsx');

export interface LoopbackMcpHandle {
  url: string;
  token: string;
  mcpCallCount: () => number;
  stdioCommand: {
    command: string;
    args: string[];
    env: Record<string, string>;
  };
  close(): Promise<void>;
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Starts an ephemeral 127.0.0.1 HTTP MCP JSON-RPC bridge protected by a 256-bit
 * per-turn cryptographic bearer token. Keeps single-writer PGlite inside the
 * server process while giving external `agy acp` / `codex exec` child CLI agents
 * full autonomous MCP `tools/list` and `tools/call` access to FieldNotes skills.
 */
export async function startLoopbackMcpBridge(
  dispatcher: SkillToolDispatcher,
): Promise<LoopbackMcpHandle> {
  const token = crypto.randomBytes(32).toString('hex');
  let callCount = 0;

  const server = http.createServer(async (req, res) => {
    const respondJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== '/mcp') {
      respondJson(404, { error: 'Not Found' });
      return;
    }

    const authHeader = String(req.headers.authorization ?? '');
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !constantTimeTokenMatch(token, match[1]!.trim())) {
      respondJson(401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized MCP bridge access.' },
      });
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    let rpc: {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      respondJson(400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const id = rpc.id ?? null;
    const method = typeof rpc.method === 'string' ? rpc.method : '';

    if (method === 'initialize') {
      respondJson(200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'fieldnotes-skills-mcp',
            version: '1.0.0',
          },
        },
      });
      return;
    }

    if (method === 'notifications/initialized') {
      respondJson(200, { ok: true });
      return;
    }

    if (method === 'tools/list') {
      respondJson(200, {
        jsonrpc: '2.0',
        id,
        result: {
          tools: dispatcher.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.jsonSchema,
            annotations: {
              title: t.name,
              readOnlyHint: t.annotations.readOnlyHint,
              destructiveHint: t.annotations.destructiveHint,
              idempotentHint: t.annotations.idempotentHint,
              openWorldHint: t.annotations.openWorldHint,
            },
          })),
        },
      });
      return;
    }

    if (method === 'tools/call') {
      callCount += 1;
      const toolName =
        typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const rawArgs =
        rpc.params?.arguments &&
        typeof rpc.params.arguments === 'object' &&
        !Array.isArray(rpc.params.arguments)
          ? (rpc.params.arguments as Record<string, unknown>)
          : {};

      const outcome = await dispatcher.executeTool(toolName, rawArgs);
      respondJson(200, {
        jsonrpc: '2.0',
        id,
        result: {
          isError: !outcome.ok,
          content: [
            {
              type: 'text',
              text: JSON.stringify(outcome.result),
            },
          ],
        },
      });
      return;
    }

    respondJson(200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method "${method}" not found` },
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/mcp`;

  return {
    url,
    token,
    mcpCallCount: () => callCount,
    stdioCommand: {
      command: process.execPath,
      args: ['--import', TSX_LOADER_URL, MCP_SERVER_SCRIPT_PATH],
      env: {
        FIELDNOTES_MCP_URL: url,
        FIELDNOTES_MCP_TOKEN: token,
      },
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}

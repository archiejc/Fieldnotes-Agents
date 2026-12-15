/**
 * Standalone Stdio MCP (Model Context Protocol) JSON-RPC 2.0 bridge server for
 * external agent CLIs (`agy acp` / `codex exec`).
 * Forwards `initialize`, `tools/list`, and `tools/call` over authenticated loopback HTTP
 * to the running FieldNotes server without opening a second PGlite handle.
 */

import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMcpFrameParser,
  encodeMcpFrame,
  installStdoutLogGuard,
  type McpFrameStyle,
} from './mcpStdioFraming';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export async function startFieldnotesMcpLoopbackServer(): Promise<void> {
  installStdoutLogGuard(process.stderr);

  const mcpUrl = (process.env.FIELDNOTES_MCP_URL ?? '').trim();
  const mcpToken = (process.env.FIELDNOTES_MCP_TOKEN ?? '').trim();

  if (!mcpUrl || !mcpToken) {
    process.stderr.write(
      'fieldnotesMcpServer requires FIELDNOTES_MCP_URL and FIELDNOTES_MCP_TOKEN.\n',
    );
    process.exit(2);
  }

  function writeResponse(payload: unknown, framing: McpFrameStyle): void {
    process.stdout.write(encodeMcpFrame(payload, framing), 'utf8');
  }

  async function handleRpcFrame(
    req: JsonRpcRequest,
    framing: McpFrameStyle,
  ): Promise<void> {
    if (req.id === undefined || req.id === null) {
      if (req.method === 'notifications/initialized') {
        await fetch(mcpUrl, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${mcpToken}`,
          },
          body: JSON.stringify(req),
        }).catch(() => undefined);
      }
      return;
    }

    try {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mcpToken}`,
        },
        body: JSON.stringify(req),
      });

      const text = await res.text();
      if (!text.trim()) {
        writeResponse(
          {
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32603,
              message: `Empty response from FieldNotes MCP bridge (HTTP ${res.status}).`,
            },
          },
          framing,
        );
        return;
      }

      const parsed = JSON.parse(text) as Record<string, unknown>;
      writeResponse(
        {
          ...parsed,
          jsonrpc: '2.0',
          id: req.id,
        },
        framing,
      );
    } catch (err) {
      writeResponse(
        {
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        },
        framing,
      );
    }
  }

  let pending = Promise.resolve();
  const parser = createMcpFrameParser(
    (frame) => {
      if (
        frame.payload &&
        typeof frame.payload === 'object' &&
        !Array.isArray(frame.payload)
      ) {
        pending = pending.then(() =>
          handleRpcFrame(frame.payload as JsonRpcRequest, frame.framing),
        );
      }
    },
    (err) => {
      process.stderr.write(
        `[fieldnotes-mcp-server] Malformed JSON-RPC frame: ${err.message}\n`,
      );
    },
  );

  await new Promise<void>((resolve) => {
    process.stdin.on('data', (chunk: Buffer) => {
      parser.push(chunk);
    });

    process.stdin.once('end', () => {
      parser.flush();
      void pending.finally(() => {
        process.stdout.write('', () => {
          resolve();
          process.exit(0);
        });
      });
    });
  });
}

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    const realSelf = fsSync.realpathSync(fileURLToPath(import.meta.url));
    if (realEntry === realSelf) return true;
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes-mcp-server.mjs' || base === 'fieldnotesmcpserver.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  installStdoutLogGuard(process.stderr);
  startFieldnotesMcpLoopbackServer().catch((err) => {
    process.stderr.write(
      `[fieldnotes-mcp-server] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}

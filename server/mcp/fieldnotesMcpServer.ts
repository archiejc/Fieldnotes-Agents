/**
 * Standalone Stdio MCP JSON-RPC 2.0 loopback bridge for external agent CLIs.
 * Forwards frames over authenticated loopback HTTP to the running FieldNotes server.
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
    process.stderr.write('fieldnotesMcpServer requires FIELDNOTES_MCP_URL and FIELDNOTES_MCP_TOKEN.\n');
    process.exit(2);
  }

  const writeError = (id: string | number | null, message: string, framing: McpFrameStyle) => {
    process.stdout.write(
      encodeMcpFrame({ jsonrpc: '2.0', id, error: { code: -32603, message } }, framing),
      'utf8',
    );
  };

  const postRpc = (req: JsonRpcRequest) =>
    fetch(mcpUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify(req),
    });

  const handleRpcFrame = async (req: JsonRpcRequest, framing: McpFrameStyle): Promise<void> => {
    if (req.id === undefined || req.id === null) {
      if (req.method === 'notifications/initialized') {
        await postRpc(req).catch(() => undefined);
      }
      return;
    }
    try {
      const res = await postRpc(req);
      const text = await res.text();
      if (!text.trim()) {
        writeError(req.id, `Empty response from FieldNotes MCP bridge (HTTP ${res.status}).`, framing);
        return;
      }
      const parsed = JSON.parse(text) as Record<string, unknown>;
      process.stdout.write(encodeMcpFrame({ ...parsed, jsonrpc: '2.0', id: req.id }, framing), 'utf8');
    } catch (err) {
      writeError(req.id, err instanceof Error ? err.message : String(err), framing);
    }
  };

  let pending = Promise.resolve();
  const parser = createMcpFrameParser(
    (frame) => {
      if (frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)) {
        pending = pending.then(() => handleRpcFrame(frame.payload as JsonRpcRequest, frame.framing));
      }
    },
    (err) => {
      process.stderr.write(`[fieldnotes-mcp-server] Malformed JSON-RPC frame: ${err.message}\n`);
    },
  );

  await new Promise<void>((resolve) => {
    process.stdin.on('data', (chunk: Buffer) => parser.push(chunk));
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
    if (realEntry === fsSync.realpathSync(fileURLToPath(import.meta.url))) return true;
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes-mcp-server.mjs' || base === 'fieldnotesmcpserver.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  installStdoutLogGuard(process.stderr);
  startFieldnotesMcpLoopbackServer().catch((err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    process.stderr.write(`[fieldnotes-mcp-server] Fatal error: ${msg}\n`);
    process.exit(1);
  });
}

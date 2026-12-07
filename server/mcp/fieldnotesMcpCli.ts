/**
 * Standalone Stdio MCP Server CLI for FieldNotes Plugin Mode.
 * Compatible with OpenAI Codex CLI, Google Antigravity (`agy`), Claude Code,
 * and DeepSeek Harness.
 *
 * Connects over loopback HTTP to a running FieldNotes local viewer (`FIELDNOTES_URL`,
 * default `http://127.0.0.1:3000`). If no viewer is running and `FIELDNOTES_AUTO_START`
 * is not `false`, boots an embedded local viewer server on 127.0.0.1 automatically so
 * the researcher can immediately open the URL in an IDE built-in browser.
 *
 * IMPORTANT: Never write logs to stdout — stdout is reserved exclusively for MCP JSON-RPC.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app';

const DEFAULT_BASE_URL = (process.env.FIELDNOTES_URL?.trim() || 'http://127.0.0.1:3000').replace(
  /\/+$/,
  '',
);
const MCP_TOKEN = process.env.FIELDNOTES_MCP_TOKEN?.trim() || '';
const AUTO_START = process.env.FIELDNOTES_AUTO_START !== 'false';

let activeMcpUrl = `${DEFAULT_BASE_URL}/api/mcp`;
let embeddedClose: (() => Promise<void>) | null = null;

async function isServerHealthy(baseUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureBackendReady(): Promise<string> {
  if (await isServerHealthy(DEFAULT_BASE_URL)) {
    activeMcpUrl = `${DEFAULT_BASE_URL}/api/mcp`;
    return activeMcpUrl;
  }

  // If FIELDNOTES_URL was set to a proxied HTTPS URL (e.g., https://localhost:3000 or Cloud Run origin),
  // probe the live local HTTP loopback server before ever spawning a duplicate embedded server.
  let loopbackPort = 3000;
  try {
    const parsedUrl = new URL(DEFAULT_BASE_URL);
    if (parsedUrl.port) {
      loopbackPort = Number(parsedUrl.port);
    }
  } catch {
    // keep 3000
  }
  const loopbackUrl = `http://127.0.0.1:${loopbackPort}`;
  if (loopbackUrl !== DEFAULT_BASE_URL && (await isServerHealthy(loopbackUrl))) {
    activeMcpUrl = `${loopbackUrl}/api/mcp`;
    return activeMcpUrl;
  }

  if (!AUTO_START) {
    throw new Error(
      `FieldNotes viewer is not reachable at ${DEFAULT_BASE_URL}. Start it with \`npm run dev\` or unset FIELDNOTES_AUTO_START=false.`,
    );
  }

  const parsed = new URL(DEFAULT_BASE_URL);
  const desiredPort = parsed.port ? Number(parsed.port) : 3000;
  const httpServer = http.createServer();
  const appInstance = await createApp({
    httpServer,
    enableFrontend: true,
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
  });
  httpServer.on('request', appInstance.app);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', () => {
      // Fallback to an ephemeral port if desiredPort is taken by another service
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    httpServer.listen(desiredPort, '127.0.0.1', () => resolve());
  }).catch(async (err) => {
    await appInstance.close().catch(() => undefined);
    throw err;
  });

  const addr = httpServer.address() as AddressInfo | null;
  const boundPort = addr?.port ?? desiredPort;
  const origin = `http://127.0.0.1:${boundPort}`;
  activeMcpUrl = `${origin}/api/mcp`;
  process.stderr.write(`[fieldnotes-mcp] Embedded local viewer started at ${origin}\n`);

  embeddedClose = async () => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeIdleConnections?.();
    });
    await appInstance.closeFrontend().catch(() => undefined);
    await appInstance.close().catch(() => undefined);
  };

  return activeMcpUrl;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function writeJsonLine(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`, 'utf8');
}

async function forwardRpc(req: JsonRpcRequest): Promise<void> {
  const isNotification = req.id === undefined || req.id === null;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(MCP_TOKEN ? { Authorization: `Bearer ${MCP_TOKEN}` } : {}),
  };

  try {
    const endpoint = embeddedClose ? activeMcpUrl : await ensureBackendReady();
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
    });

    if (isNotification) return;

    const text = await res.text();
    if (!text.trim()) {
      writeJsonLine({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32603,
          message: `Empty response from FieldNotes MCP endpoint (HTTP ${res.status}).`,
        },
      });
      return;
    }

    const parsed = JSON.parse(text) as Record<string, unknown>;
    writeJsonLine({
      ...parsed,
      jsonrpc: '2.0',
      id: req.id,
    });
  } catch (err) {
    if (isNotification) return;
    writeJsonLine({
      jsonrpc: '2.0',
      id: req.id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

let rawBuffer = '';
let queue = Promise.resolve();

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  rawBuffer += chunk;
  let nlIdx = rawBuffer.indexOf('\n');
  while (nlIdx >= 0) {
    const line = rawBuffer.slice(0, nlIdx).trim();
    rawBuffer = rawBuffer.slice(nlIdx + 1);
    if (line && line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as JsonRpcRequest;
        queue = queue.then(() => forwardRpc(parsed));
      } catch {
        // Ignore non-JSON lines such as Content-Length header lines
      }
    }
    nlIdx = rawBuffer.indexOf('\n');
  }
});

async function shutdown(): Promise<void> {
  if (embeddedClose) {
    const closeFn = embeddedClose;
    embeddedClose = null;
    await closeFn().catch(() => undefined);
  }
  process.exit(0);
}

process.stdin.on('end', () => {
  void queue.finally(() => shutdown());
});
process.once('SIGTERM', () => {
  void shutdown();
});
process.once('SIGINT', () => {
  void shutdown();
});

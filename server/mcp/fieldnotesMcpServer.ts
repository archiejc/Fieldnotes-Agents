/**
 * Standalone Stdio MCP (Model Context Protocol) JSON-RPC 2.0 server for FieldNotes Skills.
 * Launched by external agent CLIs (`agy acp` / `codex exec`).
 * Forwards `initialize`, `tools/list`, and `tools/call` over authenticated loopback HTTP
 * to the running FieldNotes server without opening a second PGlite handle.
 */

const mcpUrl = (process.env.FIELDNOTES_MCP_URL ?? '').trim();
const mcpToken = (process.env.FIELDNOTES_MCP_TOKEN ?? '').trim();

if (!mcpUrl || !mcpToken) {
  process.stderr.write(
    'fieldnotesMcpServer requires FIELDNOTES_MCP_URL and FIELDNOTES_MCP_TOKEN.\n',
  );
  process.exit(2);
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function writeResponse(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`, 'utf8');
}

async function handleRpcLine(rawLine: string): Promise<void> {
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(rawLine) as JsonRpcRequest;
  } catch {
    return;
  }

  // Notifications without an id do not expect a JSON-RPC response
  if (req.id === undefined || req.id === null) {
    if (req.method === 'notifications/initialized') {
      await fetch(mcpUrl, {
        method: 'POST',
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
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify(req),
    });

    const text = await res.text();
    if (!text.trim()) {
      writeResponse({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32603,
          message: `Empty response from FieldNotes MCP bridge (HTTP ${res.status}).`,
        },
      });
      return;
    }

    const parsed = JSON.parse(text) as Record<string, unknown>;
    writeResponse({
      ...parsed,
      jsonrpc: '2.0',
      id: req.id,
    });
  } catch (err) {
    writeResponse({
      jsonrpc: '2.0',
      id: req.id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

let buffer = '';
let pending = Promise.resolve();

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nlIdx = buffer.indexOf('\n');
  while (nlIdx >= 0) {
    const line = buffer.slice(0, nlIdx).trim();
    buffer = buffer.slice(nlIdx + 1);
    if (line) {
      pending = pending.then(() => handleRpcLine(line));
    }
    nlIdx = buffer.indexOf('\n');
  }
});

process.stdin.on('end', () => {
  void pending.finally(() => {
    process.exit(0);
  });
});

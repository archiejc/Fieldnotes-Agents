/**
 * Thin standalone entrypoint for `fieldnotes-mcp` stdio server.
 * Core logic lives in `./fieldnotesMcpRuntime` (zero top-level side effects).
 */
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FatalMcpStartupError,
  startFieldnotesMcpStdio,
  type StartFieldnotesMcpStdioOptions,
} from './fieldnotesMcpRuntime';
import { installStdoutLogGuard } from './mcpStdioFraming';

export { FatalMcpStartupError, startFieldnotesMcpStdio, type StartFieldnotesMcpStdioOptions };

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    if (realEntry === fsSync.realpathSync(fileURLToPath(import.meta.url))) return true;
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes-mcp.mjs' || base === 'fieldnotesmcpcli.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  installStdoutLogGuard(process.stderr);
  startFieldnotesMcpStdio().catch((err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    process.stderr.write(`[fieldnotes-mcp] Fatal error: ${msg}\n`);
    process.exit(1);
  });
}

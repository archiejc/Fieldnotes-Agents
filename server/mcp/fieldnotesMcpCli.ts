/**
 * Thin standalone entrypoint for `fieldnotes-mcp` stdio server.
 * All core logic resides in `./fieldnotesMcpRuntime` (zero top-level side effects)
 * so importing `startFieldnotesMcpStdio` from `fieldnotesCliRuntime.ts` never
 * pulls a second entrypoint runner into the `fieldnotes` CLI bundle.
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

export {
  FatalMcpStartupError,
  startFieldnotesMcpStdio,
  type StartFieldnotesMcpStdioOptions,
};

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    const realSelf = fsSync.realpathSync(fileURLToPath(import.meta.url));
    if (realEntry === realSelf) {
      return true;
    }
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes-mcp.mjs' || base === 'fieldnotesmcpcli.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  installStdoutLogGuard(process.stderr);
  startFieldnotesMcpStdio().catch((err) => {
    process.stderr.write(
      `[fieldnotes-mcp] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}

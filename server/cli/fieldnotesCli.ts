/**
 * Thin standalone entrypoint for the `fieldnotes` CLI (`fieldnotes`, `fieldnotes serve`, `fieldnotes mcp`).
 * Notice: NO shebang in `.ts` source — `scripts/build-cli.mjs` injects a single line-1 shebang
 * into `dist-cli/fieldnotes.mjs` so no duplicate shebang lines can ever occur.
 */

import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseFieldnotesCliMode,
  runFieldnotesCli,
  type FieldnotesCliMode,
} from './fieldnotesCliRuntime';

export {
  parseFieldnotesCliMode,
  runFieldnotesCli,
  type FieldnotesCliMode,
};

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    const realSelf = fsSync.realpathSync(fileURLToPath(import.meta.url));
    if (realEntry === realSelf) return true;
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes.mjs' || base === 'fieldnotescli.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runFieldnotesCli().catch((err) => {
    process.stderr.write(
      `[fieldnotes] Failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}

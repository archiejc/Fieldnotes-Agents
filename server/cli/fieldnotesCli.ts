import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFieldnotesCliMode, runFieldnotesCli, type FieldnotesCliMode } from './fieldnotesCliRuntime';

export { parseFieldnotesCliMode, runFieldnotesCli, type FieldnotesCliMode };

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    if (realEntry === fsSync.realpathSync(fileURLToPath(import.meta.url))) return true;
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes.mjs' || base === 'fieldnotescli.ts';
  } catch { return false; }
}

if (isExecutedDirectly()) {
  runFieldnotesCli().catch((err) => {
    process.stderr.write(`[fieldnotes] Failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

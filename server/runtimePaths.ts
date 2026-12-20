import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'fieldnotes';
const ASAR_SEGMENT_RE = /([^/\\]+\.asar)([/\\]|$)/i;
const ALREADY_UNPACKED_RE = /\.asar\.unpacked(?:[/\\]|$)/i;

function isFieldnotesPkg(pkgJsonPath: string): boolean {
  try {
    return fs.existsSync(pkgJsonPath) && (JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown } | null)?.name === PACKAGE_NAME;
  } catch { return false; }
}

function normalizeStartDir(metaUrl?: string): string {
  const target = metaUrl ?? import.meta.url;
  const fsPath = target.startsWith('file://') ? fileURLToPath(target) : path.resolve(target);
  try { if (fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory()) return fsPath; } catch { /* file */ }
  return path.dirname(fsPath);
}

export function toAsarUnpackedPath(targetPath: string): string | null {
  if (!targetPath || ALREADY_UNPACKED_RE.test(targetPath) || !ASAR_SEGMENT_RE.test(targetPath)) return null;
  return targetPath.replace(ASAR_SEGMENT_RE, '$1.unpacked$2');
}

export function preferUnpackedPath(targetPath: string, existsSyncFn: (p: string) => boolean = fs.existsSync): string {
  const unpacked = toAsarUnpackedPath(targetPath);
  if (unpacked) {
    try { if (existsSyncFn(unpacked)) return unpacked; } catch { /* fallback */ }
  }
  return targetPath;
}

export function resolvePackageRoot(metaUrl?: string, env: Record<string, string | undefined> = process.env): string {
  const envRoot = env.FIELDNOTES_APP_ROOT?.trim();
  if (envRoot) {
    const raw = path.resolve(envRoot);
    for (const c of [raw, preferUnpackedPath(raw)]) {
      try {
        if (fs.existsSync(c) && (isFieldnotesPkg(path.join(c, 'package.json')) || fs.existsSync(path.join(c, 'dist-cli')) || fs.existsSync(path.join(c, 'server')) || fs.existsSync(path.join(c, '.agents')))) {
          return c;
        }
      } catch { /* next */ }
    }
  }
  let dir = normalizeStartDir(metaUrl);
  while (true) {
    if (isFieldnotesPkg(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(normalizeStartDir(metaUrl), '..');
}

export const resolvePackageAssetPathFrom = (
  opts: { root: string; existsSyncFn?: (p: string) => boolean },
  ...segments: string[]
): string => preferUnpackedPath(path.join(opts.root, ...segments), opts.existsSyncFn ?? fs.existsSync);

export const resolvePackageAssetPath = (...segments: string[]): string =>
  resolvePackageAssetPathFrom({ root: resolvePackageRoot(import.meta.url) }, ...segments);

export function resolveSkillMarkdownPath(skillName: string, metaUrl?: string): string {
  if (metaUrl) {
    const callerDir = normalizeStartDir(metaUrl);
    if (path.basename(callerDir) === skillName) {
      const sibling = preferUnpackedPath(path.join(callerDir, 'SKILL.md'));
      if (fs.existsSync(sibling)) return sibling;
    }
  }
  return resolvePackageAssetPath('server', 'skills', skillName, 'SKILL.md');
}

export function resolveSkillMarkdownPathWithFallback(candidatePath: string, skillName: string): string {
  const preferred = preferUnpackedPath(candidatePath);
  try { if (fs.existsSync(preferred)) return preferred; } catch { /* fallback */ }
  return resolvePackageAssetPath('server', 'skills', skillName, 'SKILL.md');
}

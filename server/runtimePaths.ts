import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'fieldnotes';
const ASAR_SEGMENT_RE = /([^/\\]+\.asar)([/\\]|$)/i;
const ALREADY_UNPACKED_RE = /\.asar\.unpacked(?:[/\\]|$)/i;

function safeIsFieldnotesPackageJson(pkgJsonPath: string): boolean {
  try {
    if (!fs.existsSync(pkgJsonPath)) return false;
    const raw = fs.readFileSync(pkgJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as { name?: unknown } | null;
    return parsed?.name === PACKAGE_NAME;
  } catch {
    return false;
  }
}

function normalizeStartDir(metaUrl?: string): string {
  const target = metaUrl ?? import.meta.url;
  let fsPath: string;
  if (target.startsWith('file://')) {
    fsPath = fileURLToPath(target);
  } else {
    fsPath = path.resolve(target);
  }
  try {
    if (fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory()) {
      return fsPath;
    }
  } catch {
    // treat as file path below
  }
  return path.dirname(fsPath);
}

/**
 * Converts an Electron `app.asar/...` path to `app.asar.unpacked/...`.
 * Returns `null` if the path is not inside an `.asar` archive or is already unpacked.
 */
export function toAsarUnpackedPath(targetPath: string): string | null {
  if (!targetPath || ALREADY_UNPACKED_RE.test(targetPath)) {
    return null;
  }
  const match = ASAR_SEGMENT_RE.exec(targetPath);
  if (!match) {
    return null;
  }
  return targetPath.replace(ASAR_SEGMENT_RE, '$1.unpacked$2');
}

/**
 * Prefers the corresponding `app.asar.unpacked` disk path when running inside a
 * packaged Electron ASAR bundle and the unpacked file/directory exists.
 */
export function preferUnpackedPath(
  targetPath: string,
  existsSyncFn: (p: string) => boolean = fs.existsSync,
): string {
  const unpacked = toAsarUnpackedPath(targetPath);
  if (unpacked) {
    try {
      if (existsSyncFn(unpacked)) {
        return unpacked;
      }
    } catch {
      // Fall back to original path if probe fails
    }
  }
  return targetPath;
}

/**
 * Resolves the FieldNotes package root reliably across:
 * - `tsx` source execution (`server/*.ts`)
 * - compiled `dist-cli/*.mjs` (`esbuild` bundle at depth 1)
 * - `npm pack` installed under `/tmp/.../node_modules/fieldnotes/dist-cli/*.mjs`
 * - Electron ASAR (`FIELDNOTES_APP_ROOT` = `app.getAppPath()`)
 */
export function resolvePackageRoot(
  metaUrl?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const envRoot = env.FIELDNOTES_APP_ROOT?.trim();
  if (envRoot) {
    const rawCandidate = path.resolve(envRoot);
    for (const candidate of [rawCandidate, preferUnpackedPath(rawCandidate)]) {
      try {
        if (
          fs.existsSync(candidate) &&
          (safeIsFieldnotesPackageJson(path.join(candidate, 'package.json')) ||
            fs.existsSync(path.join(candidate, 'dist-cli')) ||
            fs.existsSync(path.join(candidate, 'server')) ||
            fs.existsSync(path.join(candidate, '.agents')))
        ) {
          return candidate;
        }
      } catch {
        // Fall through to next candidate / metaUrl discovery
      }
    }
  }

  let dir = normalizeStartDir(metaUrl);
  while (true) {
    if (safeIsFieldnotesPackageJson(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return path.resolve(normalizeStartDir(metaUrl), '..');
}

export function resolvePackageAssetPathFrom(
  opts: { root: string; existsSyncFn?: (p: string) => boolean },
  ...segments: string[]
): string {
  const joined = path.join(opts.root, ...segments);
  return preferUnpackedPath(joined, opts.existsSyncFn ?? fs.existsSync);
}

/**
 * Resolves an asset path relative to the FieldNotes package root, automatically
 * preferring `app.asar.unpacked/...` when running inside a packaged Electron app.
 */
export function resolvePackageAssetPath(...segments: string[]): string {
  const root = resolvePackageRoot(import.meta.url);
  return resolvePackageAssetPathFrom({ root }, ...segments);
}

/**
 * Resolves `server/skills/<skillName>/SKILL.md` across both unbundled source (`tsx`)
 * and single-file bundled CLI/desktop outputs (`dist-cli/*.mjs`).
 */
export function resolveSkillMarkdownPath(
  skillName: string,
  metaUrl?: string,
): string {
  if (metaUrl) {
    const callerDir = normalizeStartDir(metaUrl);
    if (path.basename(callerDir) === skillName) {
      const siblingPath = preferUnpackedPath(path.join(callerDir, 'SKILL.md'));
      if (fs.existsSync(siblingPath)) {
        return siblingPath;
      }
    }
  }
  return resolvePackageAssetPath('server', 'skills', skillName, 'SKILL.md');
}

export function resolveSkillMarkdownPathWithFallback(
  candidatePath: string,
  skillName: string,
): string {
  const preferred = preferUnpackedPath(candidatePath);
  try {
    if (fs.existsSync(preferred)) {
      return preferred;
    }
  } catch {
    // Fall through to package asset lookup
  }
  return resolvePackageAssetPath('server', 'skills', skillName, 'SKILL.md');
}

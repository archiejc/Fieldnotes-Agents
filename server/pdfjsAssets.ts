import fs from 'node:fs';
import path from 'node:path';

/**
 * hq#19: Single source of truth for serving and bundling `/pdfjs/*` runtime
 * assets (worker + cmaps + standard_fonts + whitelisted wasm decoders).
 * Shared by `server/app.ts` (Express development middleware) and
 * `vite.config.ts` (standalone Vite dev server + production `writeBundle`).
 */

export const PDFJS_ALLOWED_SINGLE_FILES: ReadonlySet<string> = new Set([
  'pdf.worker.min.mjs',
]);

export const PDFJS_ALLOWED_SUBDIRS: ReadonlySet<string> = new Set([
  'cmaps',
  'standard_fonts',
  'wasm',
]);

/**
 * Exact whitelist for `/pdfjs/wasm/*` decoders (CCITT/JBIG2, OpenJPEG JPX, QCMS).
 * Deliberately excludes `quickjs-eval.*` and `LICENSE_*`.
 */
export const PDFJS_WASM_ALLOWED_FILES: ReadonlySet<string> = new Set([
  'jbig2.wasm',
  'jbig2_nowasm_fallback.js',
  'openjpeg.wasm',
  'openjpeg_nowasm_fallback.js',
  'qcms_bg.wasm',
]);

// Strictly safe single-segment filenames: no dotfiles, no '..', no path chars, no '%'.
export const PDFJS_SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Maps a GET/HEAD `/pdfjs/*` request path to an absolute regular file inside
 * its corresponding whitelisted subdirectory under `pdfjsRoot`, or `null` when
 * not whitelisted / unsafe / symlinked / missing.
 */
export function resolvePdfjsDevAssetPath(
  pdfjsRoot: string,
  rawPath: string,
): string | null {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.length > 512) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  // Reject raw or decoded traversal, encoded dots (including double-encoded %252e),
  // backslashes, null bytes, and dotfiles.
  if (
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    /%2e/i.test(rawPath) ||
    /%2e/i.test(decoded) ||
    /%25(?:2e|2f|5c|00)/i.test(rawPath) ||
    decoded.split('/').some((seg) => seg === '..' || seg === '.' || seg.startsWith('.'))
  ) {
    return null;
  }

  const segments = decoded.split('/').filter((seg) => seg.length > 0);
  if (segments.length === 0 || segments.length > 2) return null;

  let subdir: string;
  let fileName: string;
  if (segments.length === 1) {
    const file = segments[0]!;
    if (!PDFJS_ALLOWED_SINGLE_FILES.has(file)) return null;
    if (!PDFJS_SAFE_FILE_RE.test(file)) return null;
    subdir = 'build';
    fileName = file;
  } else {
    const [dir, file] = segments as [string, string];
    if (!PDFJS_ALLOWED_SUBDIRS.has(dir)) return null;
    if (!PDFJS_SAFE_FILE_RE.test(file)) return null;
    if (dir === 'wasm' && !PDFJS_WASM_ALLOWED_FILES.has(file)) return null;
    subdir = dir;
    fileName = file;
  }

  const rootResolved = path.resolve(pdfjsRoot);
  const allowedDir = path.resolve(rootResolved, subdir);
  if (!allowedDir.startsWith(rootResolved + path.sep)) return null;

  const candidate = path.resolve(allowedDir, fileName);
  if (!candidate.startsWith(allowedDir + path.sep)) return null;

  try {
    // Reject symlinked root subdirectory itself AND verify it stays at the exact
    // expected location under realRoot (blocks intra-package symlink redirects).
    const realRoot = fs.realpathSync(rootResolved);
    const dirStats = fs.lstatSync(allowedDir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) return null;
    const realAllowedDir = fs.realpathSync(allowedDir);
    if (realAllowedDir !== path.join(realRoot, subdir)) return null;

    // Reject leaf symlinks and verify realpath containment inside THIS specific
    // whitelisted subdirectory (never merely anywhere inside pdfjsRoot).
    const fileStats = fs.lstatSync(candidate);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) return null;
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realAllowedDir + path.sep)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

export function contentTypeForPdfjsAsset(fileName: string): string {
  if (fileName.endsWith('.mjs') || fileName.endsWith('.js')) {
    return 'text/javascript; charset=utf-8';
  }
  if (fileName.endsWith('.wasm')) return 'application/wasm';
  if (fileName.endsWith('.ttf')) return 'font/ttf';
  return 'application/octet-stream';
}

/**
 * Copies the exact production `/pdfjs/*` runtime surface from `pdfjsRoot` into
 * `pdfjsOut` (`dist/pdfjs`), including only the whitelisted `/wasm/` decoders.
 */
export function copyPdfjsDistAssets(pdfjsRoot: string, pdfjsOut: string): void {
  const workerSrc = path.join(pdfjsRoot, 'build', 'pdf.worker.min.mjs');
  if (fs.existsSync(workerSrc)) {
    fs.mkdirSync(pdfjsOut, { recursive: true });
    fs.cpSync(workerSrc, path.join(pdfjsOut, 'pdf.worker.min.mjs'), { force: true });
  }
  const cmapsSrc = path.join(pdfjsRoot, 'cmaps');
  if (fs.existsSync(cmapsSrc)) {
    fs.cpSync(cmapsSrc, path.join(pdfjsOut, 'cmaps'), { recursive: true, force: true });
  }
  const fontsSrc = path.join(pdfjsRoot, 'standard_fonts');
  if (fs.existsSync(fontsSrc)) {
    fs.cpSync(fontsSrc, path.join(pdfjsOut, 'standard_fonts'), { recursive: true, force: true });
  }
  const wasmSrc = path.join(pdfjsRoot, 'wasm');
  if (fs.existsSync(wasmSrc)) {
    const wasmOut = path.join(pdfjsOut, 'wasm');
    fs.mkdirSync(wasmOut, { recursive: true });
    for (const fileName of PDFJS_WASM_ALLOWED_FILES) {
      const srcFile = path.join(wasmSrc, fileName);
      if (fs.existsSync(srcFile)) {
        fs.cpSync(srcFile, path.join(wasmOut, fileName), { force: true });
      }
    }
  }
}

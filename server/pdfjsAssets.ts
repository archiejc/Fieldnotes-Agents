import fs from 'node:fs';
import path from 'node:path';

export const PDFJS_ALLOWED_SINGLE_FILES: ReadonlySet<string> = new Set(['pdf.worker.min.mjs']);
export const PDFJS_ALLOWED_SUBDIRS: ReadonlySet<string> = new Set(['cmaps', 'standard_fonts', 'wasm']);
export const PDFJS_WASM_ALLOWED_FILES: ReadonlySet<string> = new Set([
  'jbig2.wasm', 'jbig2_nowasm_fallback.js', 'openjpeg.wasm', 'openjpeg_nowasm_fallback.js', 'qcms_bg.wasm',
]);
export const PDFJS_SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function resolvePdfjsDevAssetPath(pdfjsRoot: string, rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.length > 512) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (
    decoded.includes('\\') || decoded.includes('\0') || /%2e/i.test(rawPath) || /%2e/i.test(decoded) ||
    /%25(?:2e|2f|5c|00)/i.test(rawPath) || decoded.split('/').some((s) => s === '..' || s === '.' || s.startsWith('.'))
  ) return null;

  const segments = decoded.split('/').filter(Boolean);
  if (segments.length === 0 || segments.length > 2) return null;
  let subdir: string;
  let fileName: string;
  if (segments.length === 1) {
    fileName = segments[0]!;
    if (!PDFJS_ALLOWED_SINGLE_FILES.has(fileName) || !PDFJS_SAFE_FILE_RE.test(fileName)) return null;
    subdir = 'build';
  } else {
    [subdir, fileName] = segments as [string, string];
    if (!PDFJS_ALLOWED_SUBDIRS.has(subdir) || !PDFJS_SAFE_FILE_RE.test(fileName)) return null;
    if (subdir === 'wasm' && !PDFJS_WASM_ALLOWED_FILES.has(fileName)) return null;
  }

  const rootResolved = path.resolve(pdfjsRoot);
  const allowedDir = path.resolve(rootResolved, subdir);
  const candidate = path.resolve(allowedDir, fileName);
  if (!allowedDir.startsWith(rootResolved + path.sep) || !candidate.startsWith(allowedDir + path.sep)) return null;
  try {
    const realRoot = fs.realpathSync(rootResolved);
    const dirStats = fs.lstatSync(allowedDir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) return null;
    const realAllowedDir = fs.realpathSync(allowedDir);
    if (realAllowedDir !== path.join(realRoot, subdir)) return null;
    const fileStats = fs.lstatSync(candidate);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) return null;
    const realCandidate = fs.realpathSync(candidate);
    return realCandidate.startsWith(realAllowedDir + path.sep) ? realCandidate : null;
  } catch { return null; }
}

export function contentTypeForPdfjsAsset(fileName: string): string {
  if (fileName.endsWith('.mjs') || fileName.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (fileName.endsWith('.wasm')) return 'application/wasm';
  if (fileName.endsWith('.ttf')) return 'font/ttf';
  return 'application/octet-stream';
}

export function copyPdfjsDistAssets(pdfjsRoot: string, pdfjsOut: string): void {
  const workerSrc = path.join(pdfjsRoot, 'build', 'pdf.worker.min.mjs');
  if (fs.existsSync(workerSrc)) {
    fs.mkdirSync(pdfjsOut, { recursive: true });
    fs.cpSync(workerSrc, path.join(pdfjsOut, 'pdf.worker.min.mjs'), { force: true });
  }
  for (const dir of ['cmaps', 'standard_fonts'] as const) {
    const src = path.join(pdfjsRoot, dir);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(pdfjsOut, dir), { recursive: true, force: true });
  }
  const wasmSrc = path.join(pdfjsRoot, 'wasm');
  if (fs.existsSync(wasmSrc)) {
    const wasmOut = path.join(pdfjsOut, 'wasm');
    fs.mkdirSync(wasmOut, { recursive: true });
    for (const file of PDFJS_WASM_ALLOWED_FILES) {
      const srcFile = path.join(wasmSrc, file);
      if (fs.existsSync(srcFile)) fs.cpSync(srcFile, path.join(wasmOut, file), { force: true });
    }
  }
}

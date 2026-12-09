import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

export const DEFAULT_VISION_RENDER_DPI = 150;
export const MIN_VISION_RENDER_DPI = 96;
export const MAX_VISION_RENDER_DPI = 300;

const DEFAULT_RENDER_SUBPROCESS_TIMEOUT_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

export type PdfRenderBackend = 'pdftoppm' | 'pymupdf' | 'gs' | 'pure_js_fallback';

export interface PdfRendererAvailability {
  pdftoppm: string | null;
  pymupdf: boolean;
  gs: string | null;
  preferredBackend: PdfRenderBackend;
}

export interface RenderedPdfPage {
  pageNo: number;
  pngPath: string;
  pngBuffer: Buffer;
}

export interface RenderPdfPagesOptions {
  startPage?: number;
  endPage?: number;
  maxPages?: number;
  dpi?: number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  keepFiles?: boolean;
  forceBackend?: PdfRenderBackend;
  timeoutMs?: number;
}

export interface RenderedPdfPagesResult {
  pages: RenderedPdfPage[];
  totalPages: number;
  backend: PdfRenderBackend;
  tempDir: string | null;
  cleanup: () => Promise<void>;
}

export interface RenderSinglePdfPageOptions {
  dpi?: number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  allowPureJsFallback?: boolean;
  forceBackend?: PdfRenderBackend;
  timeoutMs?: number;
}

const PYMUPDF_RENDER_SCRIPT = [
  'import os, sys, fitz',
  'pdf_path, out_dir = sys.argv[1], sys.argv[2]',
  'start_p, end_p, dpi = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])',
  'doc = fitz.open(pdf_path)',
  'try:',
  '    last_p = min(end_p, len(doc))',
  '    for p in range(max(1, start_p), last_p + 1):',
  '        pix = doc[p - 1].get_pixmap(dpi=dpi)',
  '        pix.save(os.path.join(out_dir, f"page-{p:04d}.png"))',
  'finally:',
  '    doc.close()',
].join('\n');

export function resolveVisionRenderDpi(
  explicitDpi?: number,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): number {
  const sourceEnv = env ?? process.env;
  const candidate =
    explicitDpi !== undefined
      ? explicitDpi
      : sourceEnv.FIELDNOTES_VISION_RENDER_DPI !== undefined &&
          sourceEnv.FIELDNOTES_VISION_RENDER_DPI.trim() !== ''
        ? Number(sourceEnv.FIELDNOTES_VISION_RENDER_DPI.trim())
        : DEFAULT_VISION_RENDER_DPI;

  if (!Number.isFinite(candidate)) {
    return DEFAULT_VISION_RENDER_DPI;
  }
  return Math.max(
    MIN_VISION_RENDER_DPI,
    Math.min(MAX_VISION_RENDER_DPI, Math.round(candidate)),
  );
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = fsSync.statSync(candidate);
    if (!st.isFile()) return false;
    fsSync.accessSync(candidate, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableInEnv(
  binaryName: string,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fallbackAbsolutePaths: ReadonlyArray<string> = [],
): string | null {
  const trimmed = binaryName.trim();
  if (!trimmed) return null;

  if (trimmed.includes('/') || trimmed.includes(path.sep)) {
    const resolved = path.resolve(trimmed);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const hasExplicitPath =
    env !== undefined && Object.prototype.hasOwnProperty.call(env, 'PATH');
  const rawPath = hasExplicitPath ? (env.PATH ?? '') : (process.env.PATH ?? '');

  if (rawPath) {
    for (const rawDir of rawPath.split(path.delimiter)) {
      const dir = rawDir.trim();
      if (!dir) continue;
      const candidate = path.join(dir, trimmed);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  // Only probe standard system fallback paths when the caller did not explicitly pin PATH
  // (or passed process.env directly), keeping mocked PATH environments deterministic.
  if (!hasExplicitPath || env === process.env) {
    for (const absCandidate of fallbackAbsolutePaths) {
      if (isExecutableFile(absCandidate)) {
        return absCandidate;
      }
    }
  }

  return null;
}

function buildSafeExecEnv(
  tempDir: string | null,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const childEnv: NodeJS.ProcessEnv = {
    ...(source as NodeJS.ProcessEnv),
  };
  if (tempDir) {
    childEnv.TMPDIR = tempDir;
  }
  delete childEnv.NODE_OPTIONS;
  return childEnv;
}

function execFileSafe(
  file: string,
  args: string[],
  opts: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  },
): Promise<{ ok: boolean; stdout: string; stderr: string; errorMessage?: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        shell: false,
      },
      (err, stdout, stderr) => {
        const outStr = String(stdout ?? '');
        const errStr = String(stderr ?? '');
        if (err) {
          resolve({
            ok: false,
            stdout: outStr,
            stderr: errStr,
            errorMessage: err.message,
          });
          return;
        }
        resolve({ ok: true, stdout: outStr, stderr: errStr });
      },
    );
  });
}

async function probePyMuPdf(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Promise<{ available: boolean; pythonBin: string | null }> {
  const pythonBin = resolveExecutableInEnv('python3', env);
  if (!pythonBin) {
    return { available: false, pythonBin: null };
  }
  const safeEnv = buildSafeExecEnv(null, env);
  const res = await execFileSafe(pythonBin, ['-c', 'import fitz'], {
    env: safeEnv,
    timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
  });
  return { available: res.ok, pythonBin: res.ok ? pythonBin : null };
}

/**
 * Probes host PDF rasterization backends in strict priority order:
 * 1. `pdftoppm` (Poppler)
 * 2. `python3` + `pymupdf` (`fitz`)
 * 3. `gs` (Ghostscript)
 * 4. `pure_js_fallback` (`pdfjs-dist` + Node `zlib` minimal PNG)
 */
export async function detectAvailablePdfRenderers(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Promise<PdfRendererAvailability> {
  const pdftoppm = resolveExecutableInEnv('pdftoppm', env);
  const gs = resolveExecutableInEnv('gs', env, ['/usr/bin/gs']);
  const pyProbe = await probePyMuPdf(env);
  const pymupdf = pyProbe.available;

  let preferredBackend: PdfRenderBackend = 'pure_js_fallback';
  if (pdftoppm) {
    preferredBackend = 'pdftoppm';
  } else if (pymupdf) {
    preferredBackend = 'pymupdf';
  } else if (gs) {
    preferredBackend = 'gs';
  }

  return {
    pdftoppm,
    pymupdf,
    gs,
    preferredBackend,
  };
}

// --- Pure-JS PNG generator (RFC 2083 compliant via Node zlib) ---

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeMinimalRgbPng(width: number, height: number): Buffer {
  const w = Math.max(1, Math.min(256, Math.round(width)));
  const h = Math.max(1, Math.min(256, Math.round(height)));

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowStride = 1 + w * 3;
  const raw = Buffer.alloc(rowStride * h);
  for (let y = 0; y < h; y++) {
    const rowOffset = y * rowStride;
    raw[rowOffset] = 0; // filter type None
    // White page fill with subtle border
    const isBorder = y === 0 || y === h - 1;
    for (let x = 0; x < w; x++) {
      const px = rowOffset + 1 + x * 3;
      const val = isBorder || x === 0 || x === w - 1 ? 0xd8 : 0xff;
      raw[px] = val;
      raw[px + 1] = val;
      raw[px + 2] = val;
    }
  }

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function inspectPdfMetadataWithPdfjs(
  pdfBuffer: Buffer,
): Promise<{ totalPages: number; pageDimensions: Array<{ width: number; height: number }> }> {
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(pdfBuffer),
      disableFontFace: true,
      useSystemFonts: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const totalPages = Math.max(1, pdfDoc.numPages);
    const pageDimensions: Array<{ width: number; height: number }> = [];
    try {
      for (let p = 1; p <= totalPages; p++) {
        try {
          const page = await pdfDoc.getPage(p);
          const vp = page.getViewport({ scale: 1.0 });
          pageDimensions.push({
            width: Math.max(1, Math.round(vp.width)),
            height: Math.max(1, Math.round(vp.height)),
          });
        } catch {
          pageDimensions.push({ width: 612, height: 792 });
        }
      }
    } finally {
      await loadingTask.destroy().catch(() => undefined);
    }
    return { totalPages, pageDimensions };
  } catch {
    // Fallback heuristic if synthetic buffer cannot be parsed by pdfjs
    const latin1 = pdfBuffer.toString('latin1');
    const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
    const totalPages = Math.max(1, pageMatches ? pageMatches.length : 1);
    const pageDimensions = Array.from({ length: totalPages }, () => ({
      width: 612,
      height: 792,
    }));
    return { totalPages, pageDimensions };
  }
}

async function collectRenderedPngs(
  tempDir: string,
  pattern: RegExp,
  mapMatchToPageNo: (match: RegExpExecArray, index: number) => number,
): Promise<RenderedPdfPage[]> {
  const entries = await fs.readdir(tempDir);
  const matched: Array<{ name: string; sortKey: number; match: RegExpExecArray }> = [];
  for (const name of entries) {
    const m = pattern.exec(name);
    if (!m) continue;
    matched.push({ name, sortKey: Number(m[1] ?? 0), match: m });
  }
  matched.sort((a, b) => a.sortKey - b.sortKey || a.name.localeCompare(b.name));

  const pages: RenderedPdfPage[] = [];
  for (let i = 0; i < matched.length; i++) {
    const item = matched[i]!;
    const pngPath = path.join(tempDir, item.name);
    const pngBuffer = await fs.readFile(pngPath);
    if (pngBuffer.byteLength < 8) continue;
    pages.push({
      pageNo: mapMatchToPageNo(item.match, i),
      pngPath,
      pngBuffer,
    });
  }
  return pages;
}

/**
 * Renders PDF pages to PNG buffers/files using the highest-priority available host backend:
 * `pdftoppm` -> `pymupdf` -> `gs` -> `pure_js_fallback`.
 *
 * When `keepFiles` is false/omitted, the isolated temporary directory is ALWAYS removed in `finally`.
 * When `keepFiles` is true, the caller MUST invoke `result.cleanup()` in its own `finally` block.
 */
export async function renderPdfPagesToPng(
  pdfBuffer: Buffer,
  opts?: RenderPdfPagesOptions,
): Promise<RenderedPdfPagesResult> {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.byteLength === 0) {
    throw new Error('renderPdfPagesToPng requires a non-empty PDF Buffer.');
  }

  const dpi = resolveVisionRenderDpi(opts?.dpi, opts?.env);
  const timeoutMs = Math.max(1_000, opts?.timeoutMs ?? DEFAULT_RENDER_SUBPROCESS_TIMEOUT_MS);
  const meta = await inspectPdfMetadataWithPdfjs(pdfBuffer);
  const totalPages = meta.totalPages;

  const startPage = Math.max(1, Math.min(totalPages, Math.floor(opts?.startPage ?? 1)));
  let endPage =
    opts?.endPage !== undefined
      ? Math.max(startPage, Math.min(totalPages, Math.floor(opts.endPage)))
      : totalPages;
  if (opts?.maxPages !== undefined && Number.isFinite(opts.maxPages) && opts.maxPages > 0) {
    endPage = Math.min(endPage, startPage + Math.floor(opts.maxPages) - 1);
  }

  const keepFiles = opts?.keepFiles === true;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-pdf-render-'));
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  };

  let succeeded = false;
  try {
    const pdfPath = path.join(tempDir, 'input.pdf');
    await fs.writeFile(pdfPath, pdfBuffer);
    const safeEnv = buildSafeExecEnv(tempDir, opts?.env);

    const backendsToTry: PdfRenderBackend[] = opts?.forceBackend
      ? [opts.forceBackend]
      : ['pdftoppm', 'pymupdf', 'gs', 'pure_js_fallback'];

    const availability =
      opts?.forceBackend === 'pure_js_fallback'
        ? {
            pdftoppm: null,
            pymupdf: false,
            gs: null,
            preferredBackend: 'pure_js_fallback' as PdfRenderBackend,
          }
        : await detectAvailablePdfRenderers(opts?.env);

    let pages: RenderedPdfPage[] = [];
    let usedBackend: PdfRenderBackend | null = null;
    const errors: string[] = [];

    for (const backend of backendsToTry) {
      if (backend === 'pdftoppm') {
        if (!availability.pdftoppm) {
          errors.push('pdftoppm not found');
          continue;
        }
        const outPrefix = path.join(tempDir, 'page');
        const res = await execFileSafe(
          availability.pdftoppm,
          [
            '-png',
            '-r',
            String(dpi),
            '-f',
            String(startPage),
            '-l',
            String(endPage),
            pdfPath,
            outPrefix,
          ],
          { cwd: tempDir, env: safeEnv, timeoutMs },
        );
        if (res.ok) {
          const collected = await collectRenderedPngs(
            tempDir,
            /^page-(\d+)\.png$/,
            (m) => Number(m[1]),
          );
          if (collected.length > 0) {
            pages = collected;
            usedBackend = 'pdftoppm';
            break;
          }
        }
        errors.push(`pdftoppm failed: ${res.stderr.trim() || res.errorMessage || 'no output'}`);
      } else if (backend === 'pymupdf') {
        const pythonBin = availability.pymupdf
          ? resolveExecutableInEnv('python3', opts?.env)
          : null;
        if (!pythonBin) {
          errors.push('pymupdf unavailable');
          continue;
        }
        const res = await execFileSafe(
          pythonBin,
          [
            '-c',
            PYMUPDF_RENDER_SCRIPT,
            pdfPath,
            tempDir,
            String(startPage),
            String(endPage),
            String(dpi),
          ],
          { cwd: tempDir, env: safeEnv, timeoutMs },
        );
        if (res.ok) {
          const collected = await collectRenderedPngs(
            tempDir,
            /^page-(\d+)\.png$/,
            (m) => Number(m[1]),
          );
          if (collected.length > 0) {
            pages = collected;
            usedBackend = 'pymupdf';
            break;
          }
        }
        errors.push(`pymupdf failed: ${res.stderr.trim() || res.errorMessage || 'no output'}`);
      } else if (backend === 'gs') {
        if (!availability.gs) {
          errors.push('gs not found');
          continue;
        }
        const outPattern = path.join(tempDir, 'gs-page-%04d.png');
        const res = await execFileSafe(
          availability.gs,
          [
            '-q',
            '-dNOPAUSE',
            '-dBATCH',
            '-dSAFER',
            '-sDEVICE=png16m',
            `-r${dpi}`,
            `-dFirstPage=${startPage}`,
            `-dLastPage=${endPage}`,
            `-sOutputFile=${outPattern}`,
            pdfPath,
          ],
          { cwd: tempDir, env: safeEnv, timeoutMs },
        );
        if (res.ok) {
          const collected = await collectRenderedPngs(
            tempDir,
            /^gs-page-(\d+)\.png$/,
            (_m, idx) => startPage + idx,
          );
          if (collected.length > 0) {
            pages = collected;
            usedBackend = 'gs';
            break;
          }
        }
        errors.push(`gs failed: ${res.stderr.trim() || res.errorMessage || 'no output'}`);
      } else if (backend === 'pure_js_fallback') {
        const fallbackPages: RenderedPdfPage[] = [];
        for (let p = startPage; p <= endPage; p++) {
          const dim = meta.pageDimensions[p - 1] ?? { width: 612, height: 792 };
          // Preserve aspect ratio in a compact valid PNG (max 64px side)
          const aspect = dim.width / Math.max(1, dim.height);
          const pngH = 48;
          const pngW = Math.max(16, Math.min(96, Math.round(pngH * aspect)));
          const pngBuffer = encodeMinimalRgbPng(pngW, pngH);
          const pngPath = path.join(tempDir, `fallback-page-${String(p).padStart(4, '0')}.png`);
          if (keepFiles) {
            await fs.writeFile(pngPath, pngBuffer);
          }
          fallbackPages.push({
            pageNo: p,
            pngPath: keepFiles ? pngPath : '',
            pngBuffer,
          });
        }
        pages = fallbackPages;
        usedBackend = 'pure_js_fallback';
        break;
      }
    }

    if (!usedBackend || pages.length === 0) {
      throw new Error(
        `Failed to render PDF pages (${startPage}..${endPage}): ${errors.join('; ') || 'no backend succeeded'}.`,
      );
    }

    succeeded = true;
    return {
      pages: keepFiles
        ? pages
        : pages.map((p) => ({ pageNo: p.pageNo, pngPath: '', pngBuffer: p.pngBuffer })),
      totalPages,
      backend: usedBackend,
      tempDir: keepFiles ? tempDir : null,
      cleanup,
    };
  } finally {
    if (!keepFiles || !succeeded) {
      await cleanup();
    }
  }
}

/**
 * Renders a single 1-indexed PDF page to a PNG buffer and ALWAYS cleans up its temp directory in `finally`.
 * Returns `null` when only `pure_js_fallback` is available unless `allowPureJsFallback: true`.
 */
export async function renderSinglePdfPagePng(
  pdfBuffer: Buffer,
  pageNo: number,
  opts?: RenderSinglePdfPageOptions,
): Promise<{ buffer: Buffer; backend: PdfRenderBackend } | null> {
  const safePage = Math.max(1, Math.floor(pageNo));
  const result = await renderPdfPagesToPng(pdfBuffer, {
    startPage: safePage,
    endPage: safePage,
    dpi: opts?.dpi,
    env: opts?.env,
    keepFiles: false,
    forceBackend: opts?.forceBackend,
    timeoutMs: opts?.timeoutMs,
  });

  if (result.backend === 'pure_js_fallback' && !opts?.allowPureJsFallback) {
    return null;
  }

  const first = result.pages[0];
  if (!first) {
    return null;
  }
  return {
    buffer: first.pngBuffer,
    backend: result.backend,
  };
}

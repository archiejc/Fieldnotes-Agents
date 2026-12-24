import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { clamp } from './parserShared';

export const DEFAULT_VISION_RENDER_DPI = 150;
export const MIN_VISION_RENDER_DPI = 96;
export const MAX_VISION_RENDER_DPI = 300;
const DEFAULT_RENDER_SUBPROCESS_TIMEOUT_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

export type PdfRenderBackend = 'pdftoppm' | 'pymupdf' | 'gs' | 'pure_js_fallback';

export interface PdfRendererAvailability { pdftoppm: string | null; pymupdf: boolean; gs: string | null; preferredBackend: PdfRenderBackend }
export interface RenderedPdfPage { pageNo: number; pngPath: string; pngBuffer: Buffer }
export interface RenderPdfPagesOptions { startPage?: number; endPage?: number; maxPages?: number; dpi?: number; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; keepFiles?: boolean; forceBackend?: PdfRenderBackend; timeoutMs?: number; signal?: AbortSignal }
export interface RenderedPdfPagesResult { pages: RenderedPdfPage[]; totalPages: number; backend: PdfRenderBackend; tempDir: string | null; cleanup: () => Promise<void> }
export interface RenderSinglePdfPageOptions { dpi?: number; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; allowPureJsFallback?: boolean; forceBackend?: PdfRenderBackend; timeoutMs?: number; signal?: AbortSignal }

const PYMUPDF_RENDER_SCRIPT = [
  'import os, sys, fitz',
  'pdf_path, out_dir = sys.argv[1], sys.argv[2]',
  'start_p, end_p, dpi = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])',
  'doc = fitz.open(pdf_path)',
  'try:',
  '    for p in range(max(1, start_p), min(end_p, len(doc)) + 1):',
  '        doc[p - 1].get_pixmap(dpi=dpi).save(os.path.join(out_dir, f"page-{p:04d}.png"))',
  'finally:',
  '    doc.close()',
].join('\n');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function resolveVisionRenderDpi(
  explicitDpi?: number,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): number {
  const raw = (env ?? process.env).FIELDNOTES_VISION_RENDER_DPI;
  const candidate = explicitDpi !== undefined
    ? explicitDpi
    : raw !== undefined && raw.trim() !== ''
      ? Number(raw.trim())
      : DEFAULT_VISION_RENDER_DPI;
  return Number.isFinite(candidate) ? clamp(Math.round(candidate), MIN_VISION_RENDER_DPI, MAX_VISION_RENDER_DPI) : DEFAULT_VISION_RENDER_DPI;
}

function isExecutableFile(candidate: string): boolean {
  try {
    return fsSync.statSync(candidate).isFile() && (fsSync.accessSync(candidate, fsSync.constants.X_OK), true);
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
  const hasExplicitPath = env !== undefined && Object.prototype.hasOwnProperty.call(env, 'PATH');
  const rawPath = hasExplicitPath ? (env.PATH ?? '') : (process.env.PATH ?? '');
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (dir && isExecutableFile(path.join(dir, trimmed))) return path.join(dir, trimmed);
  }
  if (!hasExplicitPath || env === process.env) {
    for (const abs of fallbackAbsolutePaths) {
      if (isExecutableFile(abs)) return abs;
    }
  }
  return null;
}

function buildSafeExecEnv(tempDir: string | null, env?: NodeJS.ProcessEnv | Record<string, string | undefined>): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...((env ?? process.env) as NodeJS.ProcessEnv) };
  if (tempDir) childEnv.TMPDIR = tempDir;
  delete childEnv.NODE_OPTIONS;
  return childEnv;
}

function makeRenderAbortError(message: string, signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') return signal.reason;
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isRenderAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
}

function execFileSafe(
  file: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<{ ok: boolean; stderr: string; errorMessage?: string }> {
  if (opts.signal?.aborted) {
    return Promise.reject(makeRenderAbortError('PDF render subprocess cancelled by caller AbortSignal.', opts.signal));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
    const clearEscalation = () => {
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    };
    const cleanup = () => {
      clearEscalation();
      opts.signal?.removeEventListener('abort', onAbort);
    };
    let child: ReturnType<typeof execFile>;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      try {
        if (child && child.exitCode === null && !child.killed) {
          child.kill('SIGTERM');
          killEscalationTimer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {
              // ignore already exited child
            }
          }, 1_500);
          killEscalationTimer.unref?.();
        }
      } catch {
        // ignore kill race
      }
      reject(makeRenderAbortError('PDF render subprocess cancelled by caller AbortSignal.', opts.signal));
    };

    child = execFile(
      file,
      args,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, maxBuffer: 4 * 1024 * 1024, shell: false },
      (err, _stdout, stderr) => {
        cleanup();
        if (settled) return;
        settled = true;
        if (opts.signal?.aborted) {
          reject(makeRenderAbortError('PDF render subprocess cancelled by caller AbortSignal.', opts.signal));
          return;
        }
        resolve({ ok: !err, stderr: String(stderr ?? ''), errorMessage: err?.message });
      },
    );
    child.once('exit', () => clearEscalation());
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
  });
}

/** Probes host PDF rasterizers in priority order: `pdftoppm` -> `pymupdf` -> `gs` -> `pure_js_fallback`. */
export async function detectAvailablePdfRenderers(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<PdfRendererAvailability> {
  if (signal?.aborted) throw makeRenderAbortError('PDF renderer detection cancelled by caller AbortSignal.', signal);
  const pdftoppm = resolveExecutableInEnv('pdftoppm', env);
  const gs = resolveExecutableInEnv('gs', env, ['/usr/bin/gs']);
  const pythonBin = resolveExecutableInEnv('python3', env);
  const pymupdf = pythonBin
    ? (await execFileSafe(pythonBin, ['-c', 'import fitz'], { env: buildSafeExecEnv(null, env), timeoutMs: DEFAULT_PROBE_TIMEOUT_MS, signal })).ok
    : false;
  const preferredBackend: PdfRenderBackend = pdftoppm ? 'pdftoppm' : pymupdf ? 'pymupdf' : gs ? 'gs' : 'pure_js_fallback';
  return { pdftoppm, pymupdf, gs, preferredBackend };
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeMinimalRgbPng(width: number, height: number): Buffer {
  const w = clamp(Math.round(width), 1, 256);
  const h = clamp(Math.round(height), 1, 256);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const rowStride = 1 + w * 3;
  const raw = Buffer.alloc(rowStride * h);
  for (let y = 0; y < h; y++) {
    const rowOffset = y * rowStride;
    raw[rowOffset] = 0;
    const isBorder = y === 0 || y === h - 1;
    for (let x = 0; x < w; x++) {
      const val = isBorder || x === 0 || x === w - 1 ? 0xd8 : 0xff;
      raw.fill(val, rowOffset + 1 + x * 3, rowOffset + 4 + x * 3);
    }
  }
  return Buffer.concat([PNG_SIGNATURE, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', zlib.deflateSync(raw)), makePngChunk('IEND', Buffer.alloc(0))]);
}

async function inspectPdfMetadataWithPdfjs(
  pdfBuffer: Buffer,
): Promise<{ totalPages: number; pageDimensions: Array<{ width: number; height: number }> }> {
  try {
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(pdfBuffer), disableFontFace: true, useSystemFonts: true, verbosity: 0 });
    const pdfDoc = await loadingTask.promise;
    const totalPages = Math.max(1, pdfDoc.numPages);
    const pageDimensions: Array<{ width: number; height: number }> = [];
    try {
      for (let p = 1; p <= totalPages; p++) {
        try {
          const vp = (await pdfDoc.getPage(p)).getViewport({ scale: 1.0 });
          pageDimensions.push({ width: Math.max(1, Math.round(vp.width)), height: Math.max(1, Math.round(vp.height)) });
        } catch {
          pageDimensions.push({ width: 612, height: 792 });
        }
      }
    } finally {
      await loadingTask.destroy().catch(() => undefined);
    }
    return { totalPages, pageDimensions };
  } catch {
    const pageMatches = pdfBuffer.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g);
    const totalPages = Math.max(1, pageMatches ? pageMatches.length : 1);
    return { totalPages, pageDimensions: Array.from({ length: totalPages }, () => ({ width: 612, height: 792 })) };
  }
}

async function collectRenderedPngs(
  tempDir: string,
  pattern: RegExp,
  mapPageNo: (match: RegExpExecArray, index: number) => number,
): Promise<RenderedPdfPage[]> {
  const matched = (await fs.readdir(tempDir))
    .map((name) => ({ name, match: pattern.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => item.match !== null)
    .sort((a, b) => Number(a.match[1] ?? 0) - Number(b.match[1] ?? 0) || a.name.localeCompare(b.name));

  const pages: RenderedPdfPage[] = [];
  for (let i = 0; i < matched.length; i++) {
    const pngPath = path.join(tempDir, matched[i]!.name);
    const pngBuffer = await fs.readFile(pngPath);
    if (pngBuffer.byteLength >= 8) pages.push({ pageNo: mapPageNo(matched[i]!.match, i), pngPath, pngBuffer });
  }
  return pages;
}

/**
 * Renders PDF pages to PNG buffers/files via `pdftoppm` -> `pymupdf` -> `gs` -> `pure_js_fallback`.
 * When `keepFiles` is true, caller MUST invoke `result.cleanup()` in `finally`.
 */
export async function renderPdfPagesToPng(
  pdfBuffer: Buffer,
  opts?: RenderPdfPagesOptions,
): Promise<RenderedPdfPagesResult> {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.byteLength === 0) {
    throw new Error('renderPdfPagesToPng requires a non-empty PDF Buffer.');
  }
  if (opts?.signal?.aborted) {
    throw makeRenderAbortError('PDF page rendering cancelled by caller AbortSignal.', opts.signal);
  }
  const dpi = resolveVisionRenderDpi(opts?.dpi, opts?.env);
  const meta = await inspectPdfMetadataWithPdfjs(pdfBuffer);
  const { totalPages } = meta;
  const timeoutMs = opts?.timeoutMs !== undefined
    ? Math.max(1_000, opts.timeoutMs)
    : Math.max(DEFAULT_RENDER_SUBPROCESS_TIMEOUT_MS, totalPages * 3_000);

  const startPage = clamp(Math.floor(opts?.startPage ?? 1), 1, totalPages);
  let endPage = opts?.endPage !== undefined ? clamp(Math.floor(opts.endPage), startPage, totalPages) : totalPages;
  if (opts?.maxPages !== undefined && Number.isFinite(opts.maxPages) && opts.maxPages > 0) {
    endPage = Math.min(endPage, startPage + Math.floor(opts.maxPages) - 1);
  }

  const keepFiles = opts?.keepFiles === true;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-pdf-render-'));
  let cleaned = false;
  const cleanup = async () => {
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
    const availability: PdfRendererAvailability = opts?.forceBackend === 'pure_js_fallback'
      ? { pdftoppm: null, pymupdf: false, gs: null, preferredBackend: 'pure_js_fallback' }
      : await detectAvailablePdfRenderers(opts?.env, opts?.signal);

    const subprocessSpecs: Record<
      Exclude<PdfRenderBackend, 'pure_js_fallback'>,
      { bin: () => string | null; args: () => string[]; pattern: RegExp; mapPage: (m: RegExpExecArray, idx: number) => number; missing: string }
    > = {
      pdftoppm: {
        bin: () => availability.pdftoppm,
        args: () => ['-png', '-r', String(dpi), '-f', String(startPage), '-l', String(endPage), pdfPath, path.join(tempDir, 'page')],
        pattern: /^page-(\d+)\.png$/,
        mapPage: (m) => Number(m[1]),
        missing: 'pdftoppm not found',
      },
      pymupdf: {
        bin: () => (availability.pymupdf ? resolveExecutableInEnv('python3', opts?.env) : null),
        args: () => ['-c', PYMUPDF_RENDER_SCRIPT, pdfPath, tempDir, String(startPage), String(endPage), String(dpi)],
        pattern: /^page-(\d+)\.png$/,
        mapPage: (m) => Number(m[1]),
        missing: 'pymupdf unavailable',
      },
      gs: {
        bin: () => availability.gs,
        args: () => ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=png16m', `-r${dpi}`, `-dFirstPage=${startPage}`, `-dLastPage=${endPage}`, `-sOutputFile=${path.join(tempDir, 'gs-page-%04d.png')}`, pdfPath],
        pattern: /^gs-page-(\d+)\.png$/,
        mapPage: (_m, idx) => startPage + idx,
        missing: 'gs not found',
      },
    };

    let pages: RenderedPdfPage[] = [];
    let usedBackend: PdfRenderBackend | null = null;
    const errors: string[] = [];

    for (const backend of backendsToTry) {
      if (opts?.signal?.aborted) {
        throw makeRenderAbortError('PDF page rendering cancelled by caller AbortSignal.', opts.signal);
      }
      if (backend === 'pure_js_fallback') {
        for (let p = startPage; p <= endPage; p++) {
          const dim = meta.pageDimensions[p - 1] ?? { width: 612, height: 792 };
          const pngBuffer = encodeMinimalRgbPng(clamp(Math.round(48 * (dim.width / Math.max(1, dim.height))), 16, 96), 48);
          const pngPath = path.join(tempDir, `fallback-page-${String(p).padStart(4, '0')}.png`);
          if (keepFiles) await fs.writeFile(pngPath, pngBuffer);
          pages.push({ pageNo: p, pngPath: keepFiles ? pngPath : '', pngBuffer });
        }
        usedBackend = 'pure_js_fallback';
        break;
      }
      const spec = subprocessSpecs[backend];
      const bin = spec.bin();
      if (!bin) {
        errors.push(spec.missing);
        continue;
      }
      let res: { ok: boolean; stderr: string; errorMessage?: string };
      try {
        res = await execFileSafe(bin, spec.args(), { cwd: tempDir, env: safeEnv, timeoutMs, signal: opts?.signal });
      } catch (err) {
        if (isRenderAbortError(err, opts?.signal)) throw err;
        res = { ok: false, stderr: '', errorMessage: err instanceof Error ? err.message : String(err) };
      }
      if (res.ok) {
        const collected = await collectRenderedPngs(tempDir, spec.pattern, spec.mapPage);
        if (collected.length > 0) {
          pages = collected;
          usedBackend = backend;
          break;
        }
      }
      errors.push(`${backend} failed: ${res.stderr.trim() || res.errorMessage || 'no output'}`);
    }

    if (!usedBackend || pages.length === 0) {
      throw new Error(`Failed to render PDF pages (${startPage}..${endPage}): ${errors.join('; ') || 'no backend succeeded'}.`);
    }
    succeeded = true;
    return {
      pages: keepFiles ? pages : pages.map((p) => ({ pageNo: p.pageNo, pngPath: '', pngBuffer: p.pngBuffer })),
      totalPages,
      backend: usedBackend,
      tempDir: keepFiles ? tempDir : null,
      cleanup,
    };
  } finally {
    if (!keepFiles || !succeeded) await cleanup();
  }
}

/** Renders a single 1-indexed PDF page to a PNG buffer and cleans up its temp dir. */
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
    signal: opts?.signal,
  });
  if (result.backend === 'pure_js_fallback' && !opts?.allowPureJsFallback) return null;
  const first = result.pages[0];
  return first ? { buffer: first.pngBuffer, backend: result.backend } : null;
}

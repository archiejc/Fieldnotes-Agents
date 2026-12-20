import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, Eye, FileText, Loader2, Maximize2, Minimize2 } from 'lucide-react';
import type { SourceAnchorKind } from '../domain/data';
import { fetchWithApiAuth, hasApiAuthTokenProvider, resolveApiUrl, subscribeAuthTokenProviderChange } from '../api/client';
import { InlineAcademicText } from './AcademicContent';

export interface PdfAnchorPreviewProps {
  projectId: string;
  sourceId: string;
  sliceId: string;
  sourceTitle: string;
  pageNo: number;
  locator: string;
  anchorKind?: SourceAnchorKind;
  bbox?: { x: number; y: number; w: number; h: number } | null;
  figureCaption?: string | null;
  defaultCollapsed?: boolean;
  cacheKeySuffix?: string | null;
  isEn: boolean;
}

type RenderSourceBitmap = HTMLCanvasElement | HTMLImageElement;
interface PdfJsLoadingTaskLike { promise: Promise<PdfJsDocumentLike>; destroy(): Promise<void>; }
interface PdfJsDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number };
    render(params: { canvasContext: CanvasRenderingContext2D; canvas?: HTMLCanvasElement; viewport: { width: number; height: number } }): { promise: Promise<void> };
  }>;
  destroy?: () => Promise<void>;
}
interface CachedPdfEntry {
  cacheKey: string; mediaUrl: string; epoch: number; abortController: AbortController;
  loadingTask: PdfJsLoadingTaskLike | null; promise: Promise<PdfJsDocumentLike>;
  activeConsumers: number; settled: boolean; stale: boolean; destroyed: boolean;
}
interface CachedPageCanvasEntry { pageCacheKey: string; epoch: number; promise: Promise<HTMLCanvasElement>; stale: boolean; }

const PDF_DOC_CACHE_MAX = 6;
const PDF_PAGE_CANVAS_CACHE_MAX = 24;
const pdfDocCache = new Map<string, CachedPdfEntry>();
const pageCache = new Map<string, CachedPageCanvasEntry>();
const cacheInvalidationListeners = new Set<(nextEpoch: number) => void>();
let pdfCacheEpoch = 0;
let pdfAuthTransitioning = false;

const abortErr = (msg: string) => Object.assign(new Error(msg), { name: 'AbortError' });
const safeTry = (fn: () => void) => {
  try {
    fn();
  } catch { /* noop */ }
};
const fillWhite = (ctx: CanvasRenderingContext2D, c: HTMLCanvasElement, w: number, h: number) => {
  c.width = w;
  c.height = h;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
};
const markStaleDel = <T extends { stale: boolean }>(m: Map<string, T>, k: string) => {
  const e = m.get(k);
  if (e) e.stale = true;
  m.delete(k);
};
const PDF_ACT_CLS = 'inline-flex items-center gap-1 text-[12px] font-medium whitespace-nowrap';
const notifyInvalidation = () => {
  for (const fn of Array.from(cacheInvalidationListeners)) safeTry(() => fn(pdfCacheEpoch));
};
const buildPdfDocCacheKey = (mediaUrl: string, suffix?: string | null) => {
  const norm = resolveApiUrl(mediaUrl);
  return suffix ? `${norm}::v=${suffix}` : norm;
};

export const getPdfPreviewCacheEpoch = () => pdfCacheEpoch;
export const isPdfPreviewAuthTransitioning = () => pdfAuthTransitioning;

export function setPdfPreviewAuthTransitioning(active: boolean): void {
  if (active) {
    pdfAuthTransitioning = true;
    clearPdfPreviewCaches();
    return;
  }
  if (!pdfAuthTransitioning) return;
  pdfAuthTransitioning = false;
  pdfCacheEpoch += 1;
  notifyInvalidation();
}

export function subscribePdfPreviewCacheInvalidation(listener: (nextEpoch: number) => void): () => void {
  cacheInvalidationListeners.add(listener);
  return () => {
    cacheInvalidationListeners.delete(listener);
  };
}

function dropPageCanvasEntriesForDocKey(docCacheKey: string): void {
  const prefix = `${docCacheKey}::p`;
  for (const k of Array.from(pageCache.keys())) {
    if (k.startsWith(prefix)) markStaleDel(pageCache, k);
  }
}

function destroyPdfCacheEntry(entry?: CachedPdfEntry): void {
  if (!entry || entry.destroyed) return;
  entry.destroyed = true;
  entry.stale = true;
  dropPageCanvasEntriesForDocKey(entry.cacheKey);
  safeTry(() => entry.abortController.abort());
  if (entry.loadingTask && typeof entry.loadingTask.destroy === 'function') {
    void Promise.resolve(entry.loadingTask.destroy()).catch(() => {});
    return;
  }
  entry.promise.then((doc) => doc?.destroy?.().catch(() => {})).catch(() => {});
}

function evictIdlePdfEntries(): void {
  for (const [k, e] of Array.from(pdfDocCache.entries())) {
    if (pdfDocCache.size <= PDF_DOC_CACHE_MAX) break;
    if (e.activeConsumers === 0 && e.settled) {
      pdfDocCache.delete(k);
      destroyPdfCacheEntry(e);
    }
  }
}

export function clearPdfPreviewCaches(): void {
  pdfCacheEpoch += 1;
  const entries = Array.from(pdfDocCache.values());
  pdfDocCache.clear();
  for (const p of pageCache.values()) p.stale = true;
  pageCache.clear();
  for (const e of entries) destroyPdfCacheEntry(e);
  notifyInvalidation();
}

subscribeAuthTokenProviderChange(clearPdfPreviewCaches);

const getBitmapDimensions = (src: RenderSourceBitmap) =>
  typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement
    ? { w: Math.max(1, src.width), h: Math.max(1, src.height) }
    : { w: Math.max(1, (src as HTMLImageElement).naturalWidth), h: Math.max(1, (src as HTMLImageElement).naturalHeight) };

export interface AcquirePdfDocumentOptions {
  cacheKeySuffix?: string | null;
  getDocumentImpl?: (params: Record<string, unknown>) => PdfJsLoadingTaskLike;
}
export interface AcquiredPdfDocumentLease { doc: PdfJsDocumentLike; release: () => void; }

export async function acquirePdfDocument(mediaUrl: string, options?: AcquirePdfDocumentOptions): Promise<AcquiredPdfDocumentLease> {
  if (pdfAuthTransitioning) throw abortErr('PDF load paused during auth transition.');
  const normalizedUrl = resolveApiUrl(mediaUrl);
  const cacheKey = buildPdfDocCacheKey(normalizedUrl, options?.cacheKeySuffix);

  for (const [k, e] of Array.from(pdfDocCache.entries())) {
    if (e.mediaUrl === normalizedUrl && k !== cacheKey) {
      pdfDocCache.delete(k);
      e.stale = true;
      dropPageCanvasEntriesForDocKey(k);
      if (e.activeConsumers === 0) destroyPdfCacheEntry(e);
    }
  }

  let entry = pdfDocCache.get(cacheKey);
  if (entry && !entry.stale && !entry.destroyed && entry.epoch === pdfCacheEpoch) {
    entry.activeConsumers += 1;
    pdfDocCache.delete(cacheKey);
    pdfDocCache.set(cacheKey, entry);
  } else {
    if (entry) {
      pdfDocCache.delete(cacheKey);
      if (entry.activeConsumers === 0) destroyPdfCacheEntry(entry);
    }
    const createdEpoch = pdfCacheEpoch;
    const ac = new AbortController();
    const newEntry: CachedPdfEntry = {
      cacheKey, mediaUrl: normalizedUrl, epoch: createdEpoch, abortController: ac,
      loadingTask: null, promise: Promise.resolve(null as unknown as PdfJsDocumentLike),
      activeConsumers: 1, settled: false, stale: false, destroyed: false,
    };
    const isStale = () => newEntry.stale || newEntry.destroyed || newEntry.epoch !== pdfCacheEpoch;
    newEntry.promise = (async () => {
      const getDocFn = options?.getDocumentImpl ?? await (async () => {
        const pdfjsLib = await import('pdfjs-dist');
        if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs';
        return (params: Record<string, unknown>) => pdfjsLib.getDocument(params as Parameters<typeof pdfjsLib.getDocument>[0]) as unknown as PdfJsLoadingTaskLike;
      })();
      if (isStale()) throw abortErr('PDF load cancelled.');
      const resp = await fetchWithApiAuth(normalizedUrl, { signal: ac.signal, ...(options?.cacheKeySuffix ? { cache: 'no-store' as RequestCache } : {}) });
      if (!resp.ok) throw new Error(`PDF fetch failed with HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      if (isStale()) throw abortErr('PDF load cancelled.');
      const task = getDocFn({ data: new Uint8Array(buf), cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/', wasmUrl: '/pdfjs/wasm/' });
      newEntry.loadingTask = task;
      if (isStale() || pdfDocCache.get(cacheKey) !== newEntry) {
        void Promise.resolve(task.destroy()).catch(() => {});
        throw abortErr('PDF load superseded or cache cleared.');
      }
      const doc = await task.promise;
      newEntry.settled = true;
      return doc;
    })().catch((err) => {
      newEntry.settled = true;
      if (pdfDocCache.get(cacheKey) === newEntry) pdfDocCache.delete(cacheKey);
      destroyPdfCacheEntry(newEntry);
      throw err;
    });
    entry = newEntry;
    pdfDocCache.set(cacheKey, newEntry);
    evictIdlePdfEntries();
  }

  let released = false;
  const held = entry;
  const release = () => {
    if (released) return;
    released = true;
    held.activeConsumers = Math.max(0, held.activeConsumers - 1);
    if (held.stale && held.activeConsumers === 0) {
      destroyPdfCacheEntry(held);
      return;
    }
    evictIdlePdfEntries();
  };
  try {
    const doc = await held.promise;
    if (held.destroyed) {
      release();
      throw abortErr('PDF lease invalidated before return.');
    }
    return { doc, release };
  } catch (err) {
    release();
    throw err;
  }
}

async function renderPdfPageViaPdfJs(mediaUrl: string, pageNo: number, options?: { cacheKeySuffix?: string | null }): Promise<HTMLCanvasElement> {
  const pageCacheKey = `${buildPdfDocCacheKey(mediaUrl, options?.cacheKeySuffix)}::p${pageNo}`;
  const existing = pageCache.get(pageCacheKey);
  if (existing && !existing.stale && existing.epoch === pdfCacheEpoch) return existing.promise;
  if (existing) markStaleDel(pageCache, pageCacheKey);

  const startEpoch = pdfCacheEpoch;
  const pageEntry: CachedPageCanvasEntry = { pageCacheKey, epoch: startEpoch, promise: Promise.resolve(null as unknown as HTMLCanvasElement), stale: false };
  pageEntry.promise = (async () => {
    const acquired = await acquirePdfDocument(mediaUrl, { cacheKeySuffix: options?.cacheKeySuffix });
    try {
      if (pageEntry.stale || startEpoch !== pdfCacheEpoch) throw abortErr('PDF render cancelled.');
      const page = await acquired.doc.getPage(Math.max(1, Math.min(acquired.doc.numPages, Math.floor(pageNo))));
      const viewport = page.getViewport({ scale: Math.max(1.2, Math.min(2.0, 2000 / Math.max(1, page.getViewport({ scale: 1 }).width))) });
      const offscreen = document.createElement('canvas');
      offscreen.width = Math.max(1, Math.round(viewport.width));
      offscreen.height = Math.max(1, Math.round(viewport.height));
      const ctx = offscreen.getContext('2d');
      if (!ctx) throw new Error('2D canvas context unavailable.');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, offscreen.width, offscreen.height);
      await page.render({ canvasContext: ctx, canvas: offscreen, viewport }).promise;
      return offscreen;
    } finally {
      acquired.release();
    }
  })().catch((err) => {
    pageEntry.stale = true;
    if (pageCache.get(pageCacheKey) === pageEntry) pageCache.delete(pageCacheKey);
    throw err;
  });

  if (pageCache.size >= PDF_PAGE_CANVAS_CACHE_MAX) {
    const oldestKey = pageCache.keys().next().value;
    if (oldestKey) markStaleDel(pageCache, oldestKey);
  }
  pageCache.set(pageCacheKey, pageEntry);
  return pageEntry.promise;
}

export async function loadServerRenderedPagePng(pageImageUrl: string, options?: { signal?: AbortSignal; cacheKeySuffix?: string | null }): Promise<HTMLImageElement> {
  const url = options?.cacheKeySuffix ? `${pageImageUrl}${pageImageUrl.includes('?') ? '&' : '?'}v=${encodeURIComponent(options.cacheKeySuffix)}` : pageImageUrl;
  const resp = await fetchWithApiAuth(url, { ...(options?.signal ? { signal: options.signal } : {}), ...(options?.cacheKeySuffix ? { cache: 'no-store' as RequestCache } : {}) });
  if (!resp.ok) throw new Error(`Server PDF page PNG unavailable (HTTP ${resp.status}).`);
  const objectUrl = URL.createObjectURL(await resp.blob());
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Server PDF page PNG unavailable.'));
      image.src = objectUrl;
    });
    if (img.naturalWidth < 120 || img.naturalHeight < 120) throw new Error('Server returned placeholder PNG without native PDF rasterizer.');
    return img;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function openAuthenticatedPdf(mediaPathOrUrl: string, pageNo: number, options?: { revokeDelayMs?: number }): Promise<string> {
  if (pdfAuthTransitioning) throw abortErr('PDF open paused during auth transition.');
  const safePage = Math.max(1, Math.floor(pageNo));
  const startEpoch = getPdfPreviewCacheEpoch();
  const controller = new AbortController();
  let previewWin: Window | null = null;
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    previewWin = window.open('', '_blank');
    if (previewWin) safeTry(() => {
      previewWin!.opener = null;
    });
  }
  let objectUrl: string | null = null;
  const closeAndRevoke = () => {
    if (previewWin && !previewWin.closed) safeTry(() => previewWin!.close());
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };
  const unsubscribe = subscribePdfPreviewCacheInvalidation(() => {
    safeTry(() => controller.abort());
    closeAndRevoke();
  });
  const assertEpoch = () => {
    if (getPdfPreviewCacheEpoch() !== startEpoch || controller.signal.aborted) {
      throw abortErr('PDF open cancelled because auth identity changed.');
    }
  };
  try {
    const resp = await fetchWithApiAuth(mediaPathOrUrl, { signal: controller.signal });
    assertEpoch();
    if (!resp.ok) throw new Error(`PDF open failed with HTTP ${resp.status}.`);
    const raw = await resp.blob();
    assertEpoch();
    objectUrl = URL.createObjectURL(raw.type === 'application/pdf' ? raw : new Blob([raw], { type: 'application/pdf' }));
    const targetUrl = `${objectUrl}#page=${safePage}`;
    assertEpoch();
    if (previewWin && !previewWin.closed) {
      try {
        previewWin.location.replace(targetUrl);
      } catch {
        previewWin.location.href = targetUrl;
      }
    } else if (!previewWin && typeof document !== 'undefined') {
      const a = document.createElement('a');
      a.href = targetUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.click();
    }
    const revokedRef = objectUrl;
    const timer = setTimeout(() => URL.revokeObjectURL(revokedRef), options?.revokeDelayMs ?? 60_000);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    return targetUrl;
  } catch (err) {
    closeAndRevoke();
    throw err;
  } finally {
    unsubscribe();
  }
}

export const PdfAnchorPreview: React.FC<PdfAnchorPreviewProps> = ({
  projectId, sourceId, sliceId, sourceTitle, pageNo, locator, anchorKind, bbox, figureCaption, defaultCollapsed = false, cacheKeySuffix, isEn,
}) => {
  const hasValidBBox = Boolean(bbox && Number.isFinite(bbox.x) && Number.isFinite(bbox.y) && Number.isFinite(bbox.w) && Number.isFinite(bbox.h) && bbox.w >= 3 && bbox.h >= 2.5);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [viewMode, setViewMode] = useState<'crop' | 'page'>(hasValidBBox ? 'crop' : 'page');
  const [openError, setOpenError] = useState<string | null>(null);
  const [cacheEpoch, setCacheEpoch] = useState(getPdfPreviewCacheEpoch);
  const [authTransitioning, setAuthTransitioning] = useState(isPdfPreviewAuthTransitioning);
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>(defaultCollapsed ? 'idle' : 'loading');
  const openLabel = <><ExternalLink className="w-3 h-3" aria-hidden="true" /><span>{isEn ? 'Open PDF' : '打开原件'}</span></>;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loadedRef = useRef<{ key: string; bitmap: RenderSourceBitmap } | null>(null);
  const activeKeyRef = useRef('');

  const mediaPath = `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/media`;
  const pageImagePath = `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/pdf-page/${pageNo}`;
  const mediaUrl = resolveApiUrl(mediaPath);
  const bitmapKey = `${buildPdfDocCacheKey(mediaUrl, cacheKeySuffix)}::p${pageNo}::e${cacheEpoch}`;
  activeKeyRef.current = bitmapKey;

  const clearCanvas = () => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (ctx && c.width > 0 && c.height > 0) ctx.clearRect(0, 0, c.width, c.height);
    c.width = 0;
    c.height = 0;
  };
  const resetBitmap = () => {
    loadedRef.current = null;
    clearCanvas();
  };

  useEffect(() => subscribePdfPreviewCacheInvalidation((nextEpoch) => {
    resetBitmap();
    setOpenError(null);
    setAuthTransitioning(isPdfPreviewAuthTransitioning());
    setLoadState((prev) => (prev === 'idle' ? 'idle' : 'loading'));
    setCacheEpoch(nextEpoch);
  }), []);

  const drawToCanvas = (bitmap: RenderSourceBitmap, mode: 'crop' | 'page') => {
    const c = canvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const { w: natW, h: natH } = getBitmapDimensions(bitmap);
    if (mode === 'crop' && hasValidBBox && bbox) {
      const padX = anchorKind === 'formula' ? 5 : 3.5, padY = anchorKind === 'formula' ? 3.5 : 3;
      const x0 = Math.max(0, bbox.x - padX), y0 = Math.max(0, bbox.y - padY);
      const sx = Math.round((x0 / 100) * natW), sy = Math.round((y0 / 100) * natH);
      const sw = Math.max(24, Math.round(((Math.min(100, bbox.x + bbox.w + padX) - x0) / 100) * natW));
      const sh = Math.max(20, Math.round(((Math.min(100, bbox.y + bbox.h + padY) - y0) / 100) * natH));
      fillWhite(ctx, c, sw, sh);
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
      return;
    }
    fillWhite(ctx, c, natW, natH);
    ctx.drawImage(bitmap, 0, 0, natW, natH);
    if (hasValidBBox && bbox) {
      const rx = (bbox.x / 100) * natW, ry = (bbox.y / 100) * natH, rw = (bbox.w / 100) * natW, rh = (bbox.h / 100) * natH;
      ctx.fillStyle = 'rgba(18, 88, 220, 0.10)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = '#1258DC';
      ctx.lineWidth = Math.max(2, Math.round(natW * 0.0025));
      ctx.strokeRect(rx, ry, rw, rh);
    }
  };

  useEffect(() => {
    if (collapsed) return;
    if (isPdfPreviewAuthTransitioning()) {
      resetBitmap();
      setLoadState('loading');
      return;
    }
    if (loadedRef.current?.key === bitmapKey) {
      setLoadState('ready');
      drawToCanvas(loadedRef.current.bitmap, viewMode);
      return;
    }
    resetBitmap();
    const ac = new AbortController();
    let cancelled = false;
    const effectEpoch = cacheEpoch, effectKey = bitmapKey;
    setLoadState('loading');
    const stillValid = () => !cancelled && !ac.signal.aborted && effectEpoch === getPdfPreviewCacheEpoch() && activeKeyRef.current === effectKey;
    const loadPdfJs = () => renderPdfPageViaPdfJs(mediaPath, pageNo, { cacheKeySuffix });
    (async () => {
      let bitmap: RenderSourceBitmap;
      try {
        try {
          bitmap = await loadPdfJs();
        } catch (err) {
          if (!cancelled && effectEpoch === getPdfPreviewCacheEpoch() && err instanceof Error && err.name === 'AbortError') bitmap = await loadPdfJs();
          else throw err;
        }
      } catch (err) {
        if (cancelled || effectEpoch !== getPdfPreviewCacheEpoch() || isPdfPreviewAuthTransitioning()) return;
        if (err instanceof Error && err.name === 'AuthTokenUnavailableError') throw err;
        bitmap = await loadServerRenderedPagePng(pageImagePath, { signal: ac.signal, cacheKeySuffix });
      }
      if (!stillValid()) return;
      loadedRef.current = { key: effectKey, bitmap };
      setLoadState('ready');
      drawToCanvas(bitmap, viewMode);
    })().catch(() => {
      if (stillValid()) setLoadState('error');
    });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [collapsed, bitmapKey, mediaPath, pageImagePath, pageNo, cacheKeySuffix, cacheEpoch]);

  useEffect(() => {
    if (!collapsed && loadedRef.current?.key === bitmapKey && loadState === 'ready') drawToCanvas(loadedRef.current.bitmap, viewMode);
  }, [collapsed, bitmapKey, viewMode, loadState, bbox?.x, bbox?.y, bbox?.w, bbox?.h]);

  if (collapsed) {
    return (
      <div className="pt-0.5">
        <button type="button" data-testid={`slice-pdf-expand-${sliceId}`} onClick={() => setCollapsed(false)}
          className="inline-flex items-center gap-1.5 h-[30px] px-3 rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)]
            border border-[var(--border)] text-[12.5px] font-medium text-[var(--accent-text)] cursor-pointer whitespace-nowrap transition-colors">
          <Eye className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{isEn ? `Preview PDF Page ${pageNo} Region` : `查看 PDF 第 ${pageNo} 页原文定位`}</span>
        </button>
      </div>);
  }

  return (
    <div data-testid={`slice-pdf-preview-${sliceId}`} className="rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] p-4 space-y-3 max-w-[680px]">
      <div className="flex items-center justify-between gap-3 text-[12.5px]">
        <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[var(--ink-secondary)]">
          <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--ink-secondary)]" aria-hidden="true" />
          <span className="font-medium text-[var(--ink)] truncate">{sourceTitle}</span>
          <span aria-hidden="true" className="text-[var(--ink-faint)]">·</span>
          <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">{isEn ? `Page ${pageNo}` : `第 ${pageNo} 页`}</span>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {hasValidBBox && loadState === 'ready' && (
            <button type="button" data-testid={`slice-pdf-mode-${sliceId}`} onClick={() => setViewMode((p) => (p === 'crop' ? 'page' : 'crop'))}
              className={`${PDF_ACT_CLS} text-[var(--accent-text)] hover:underline cursor-pointer`}>
              {viewMode === 'crop'
                ? <><Maximize2 className="w-3 h-3" aria-hidden="true" /><span>{isEn ? 'Full Page' : '查看整页定位'}</span></>
                : <><Minimize2 className="w-3 h-3" aria-hidden="true" /><span>{isEn ? 'Region Crop' : '聚焦局部区域'}</span></>}
            </button>
          )}
          {authTransitioning ? (
            <button type="button" disabled aria-disabled="true" data-testid={`slice-pdf-open-${sliceId}`} className={`${PDF_ACT_CLS} text-[var(--disabled-ink)] cursor-not-allowed`}>
              {openLabel}
            </button>
          ) : (
            <a href={`${mediaUrl}#page=${pageNo}`} target="_blank" rel="noopener noreferrer" data-testid={`slice-pdf-open-${sliceId}`} onClick={(e) => {
                if (isPdfPreviewAuthTransitioning()) return e.preventDefault();
                if (!hasApiAuthTokenProvider()) return;
                e.preventDefault();
                setOpenError(null);
                void openAuthenticatedPdf(mediaPath, pageNo).catch((err) => {
                  if (err instanceof Error && err.name === 'AbortError') return;
                  setOpenError(isEn ? 'Unable to open PDF with current credentials.' : '无法使用当前登录凭证打开原件。');
                });
              }}
              className={`${PDF_ACT_CLS} text-[var(--ink-secondary)] hover:text-[var(--accent-text)] hover:underline transition-colors`}
            >{openLabel}</a>
          )}
          {defaultCollapsed && (
            <button type="button" onClick={() => setCollapsed(true)} className="text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer whitespace-nowrap">
              {isEn ? 'Hide' : '收起'}
            </button>
          )}
        </div>
      </div>

      {loadState === 'loading' && (
        <div className="h-36 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] flex items-center justify-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>{isEn ? `Rendering PDF page ${pageNo}…` : `正在渲染 PDF 第 ${pageNo} 页…`}</span>
        </div>
      )}
      <canvas ref={canvasRef} aria-label={`${sourceTitle} — ${locator}`}
        className={`w-full max-h-[420px] object-contain rounded-[6px] bg-[#FFFFFF] border border-[var(--border)] ${loadState === 'ready' ? 'block' : 'hidden'}`} />
      {loadState === 'error' && (
        <div className="rounded-[6px] bg-[var(--surface)] border border-[var(--border)] px-3.5 py-3 flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
          <FileText className="w-4 h-4 shrink-0 text-[var(--ink-secondary)]" aria-hidden="true" />
          <span>{figureCaption ? <InlineAcademicText text={figureCaption} /> : `${sourceTitle} · ${locator}`}</span>
        </div>
      )}
      {openError && <p role="alert" data-testid={`slice-pdf-open-error-${sliceId}`} className="text-[12px] text-[var(--tension-text)]">{openError}</p>}
      {figureCaption && <p data-testid={`slice-figure-caption-${sliceId}`} className="text-[14px] text-[var(--ink-secondary)] leading-[1.68]"><InlineAcademicText text={figureCaption} /></p>}
    </div>);
};

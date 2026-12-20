import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, Eye, FileText, Loader2, Maximize2, Minimize2 } from 'lucide-react';
import type { SourceAnchorKind } from '../domain/data';
import {
  fetchWithApiAuth,
  hasApiAuthTokenProvider,
  resolveApiUrl,
  subscribeAuthTokenProviderChange,
} from '../api/client';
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

interface PdfJsLoadingTaskLike {
  promise: Promise<PdfJsDocumentLike>;
  destroy(): Promise<void>;
}

interface PdfJsDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number };
    render(params: {
      canvasContext: CanvasRenderingContext2D;
      canvas?: HTMLCanvasElement;
      viewport: { width: number; height: number };
    }): { promise: Promise<void> };
  }>;
  destroy?: () => Promise<void>;
}

interface CachedPdfEntry {
  cacheKey: string;
  mediaUrl: string;
  epoch: number;
  abortController: AbortController;
  loadingTask: PdfJsLoadingTaskLike | null;
  promise: Promise<PdfJsDocumentLike>;
  activeConsumers: number;
  settled: boolean;
  stale: boolean;
  destroyed: boolean;
}

interface CachedPageCanvasEntry {
  pageCacheKey: string;
  epoch: number;
  promise: Promise<HTMLCanvasElement>;
  stale: boolean;
}

const PDF_DOC_CACHE_MAX = 6;
const PDF_PAGE_CANVAS_CACHE_MAX = 24;
const pdfDocCache = new Map<string, CachedPdfEntry>();
const renderedPageCanvasCache = new Map<string, CachedPageCanvasEntry>();
const cacheInvalidationListeners = new Set<(nextEpoch: number) => void>();
let pdfCacheEpoch = 0;
let pdfAuthTransitioning = false;

export function getPdfPreviewCacheEpoch(): number {
  return pdfCacheEpoch;
}

export function isPdfPreviewAuthTransitioning(): boolean {
  return pdfAuthTransitioning;
}

/**
 * hq#19: Auth-switch gate. While `active === true`, all mounted previews are
 * immediately wiped, in-flight requests abort, and new media fetches are blocked
 * until the new session/token sync finishes and `setPdfPreviewAuthTransitioning(false)`
 * bumps `cacheEpoch` to trigger a clean reload under the new identity.
 */
export function setPdfPreviewAuthTransitioning(active: boolean): void {
  if (active) {
    pdfAuthTransitioning = true;
    clearPdfPreviewCaches();
    return;
  }
  if (!pdfAuthTransitioning) return;
  pdfAuthTransitioning = false;
  pdfCacheEpoch += 1;
  for (const listener of Array.from(cacheInvalidationListeners)) {
    try {
      listener(pdfCacheEpoch);
    } catch {
      // Ignore subscriber errors during transition release
    }
  }
}

export function subscribePdfPreviewCacheInvalidation(
  listener: (nextEpoch: number) => void,
): () => void {
  cacheInvalidationListeners.add(listener);
  return () => {
    cacheInvalidationListeners.delete(listener);
  };
}

function buildPdfDocCacheKey(mediaUrl: string, cacheKeySuffix?: string | null): string {
  const normalizedUrl = resolveApiUrl(mediaUrl);
  return cacheKeySuffix ? `${normalizedUrl}::v=${cacheKeySuffix}` : normalizedUrl;
}

function dropPageCanvasEntriesForDocKey(docCacheKey: string): void {
  const prefix = `${docCacheKey}::p`;
  for (const [pageKey, entry] of Array.from(renderedPageCanvasCache.entries())) {
    if (pageKey.startsWith(prefix)) {
      entry.stale = true;
      renderedPageCanvasCache.delete(pageKey);
    }
  }
}

function destroyPdfCacheEntry(entry: CachedPdfEntry | undefined): void {
  if (!entry || entry.destroyed) return;
  entry.destroyed = true;
  entry.stale = true;
  dropPageCanvasEntriesForDocKey(entry.cacheKey);
  try {
    entry.abortController.abort();
  } catch {
    // Ignore abort errors during teardown
  }
  if (entry.loadingTask && typeof entry.loadingTask.destroy === 'function') {
    void Promise.resolve(entry.loadingTask.destroy()).catch(() => {});
    return;
  }
  entry.promise
    .then((doc) => {
      if (doc && typeof doc.destroy === 'function') {
        return doc.destroy().catch(() => {});
      }
      return undefined;
    })
    .catch(() => {});
}

function evictIdlePdfEntries(): void {
  if (pdfDocCache.size <= PDF_DOC_CACHE_MAX) return;
  for (const [key, entry] of Array.from(pdfDocCache.entries())) {
    if (pdfDocCache.size <= PDF_DOC_CACHE_MAX) break;
    if (entry.activeConsumers === 0 && entry.settled) {
      pdfDocCache.delete(key);
      destroyPdfCacheEntry(entry);
    }
  }
}

function evictOldVersionsForMediaUrl(normalizedMediaUrl: string, keepCacheKey: string): void {
  for (const [key, entry] of Array.from(pdfDocCache.entries())) {
    if (entry.mediaUrl === normalizedMediaUrl && key !== keepCacheKey) {
      pdfDocCache.delete(key);
      entry.stale = true;
      dropPageCanvasEntriesForDocKey(key);
      if (entry.activeConsumers === 0) {
        destroyPdfCacheEntry(entry);
      }
    }
  }
}

/**
 * hq#19: Bumps global `cacheEpoch`, destroys every cached pdf.js `loadingTask`
 * (terminating Web Workers), clears both document and page-canvas caches, and
 * notifies all mounted `PdfAnchorPreview` components so stale pixels are wiped
 * immediately and re-fetched under the new identity.
 */
export function clearPdfPreviewCaches(): void {
  pdfCacheEpoch += 1;
  const entries = Array.from(pdfDocCache.values());
  pdfDocCache.clear();
  for (const pageEntry of renderedPageCanvasCache.values()) {
    pageEntry.stale = true;
  }
  renderedPageCanvasCache.clear();
  for (const entry of entries) {
    destroyPdfCacheEntry(entry);
  }
  for (const listener of Array.from(cacheInvalidationListeners)) {
    try {
      listener(pdfCacheEpoch);
    } catch {
      // Ignore subscriber errors during teardown
    }
  }
}

// Automatically invalidate caches & mounted previews whenever auth provider changes.
subscribeAuthTokenProviderChange(() => {
  clearPdfPreviewCaches();
});

function getBitmapDimensions(src: RenderSourceBitmap): { w: number; h: number } {
  if (typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement) {
    return { w: Math.max(1, src.width), h: Math.max(1, src.height) };
  }
  const img = src as HTMLImageElement;
  return { w: Math.max(1, img.naturalWidth), h: Math.max(1, img.naturalHeight) };
}

export interface AcquirePdfDocumentOptions {
  cacheKeySuffix?: string | null;
  getDocumentImpl?: (params: Record<string, unknown>) => PdfJsLoadingTaskLike;
}

export interface AcquiredPdfDocumentLease {
  doc: PdfJsDocumentLike;
  release: () => void;
}

/**
 * hq#19: Explicit lease API for shared pdf.js documents.
 *
 * - Never accepts a single caller's AbortSignal so mid-load page switches or React
 *   StrictMode double-mounts NEVER cancel a shared document fetch/worker.
 * - Pins the cache entry (`activeConsumers`) until the caller invokes `release()`
 *   AFTER `getPage()` / `render()` finishes.
 */
export async function acquirePdfDocument(
  mediaUrl: string,
  options?: AcquirePdfDocumentOptions,
): Promise<AcquiredPdfDocumentLease> {
  if (pdfAuthTransitioning) {
    const abortErr = new Error('PDF load paused during auth transition.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const normalizedUrl = resolveApiUrl(mediaUrl);
  const cacheKey = buildPdfDocCacheKey(normalizedUrl, options?.cacheKeySuffix);

  // If the same mediaUrl was rebound to a new blobKey/cacheKeySuffix, immediately
  // drop older versions from both document and page caches.
  evictOldVersionsForMediaUrl(normalizedUrl, cacheKey);

  let entry = pdfDocCache.get(cacheKey);
  if (entry && !entry.stale && !entry.destroyed && entry.epoch === pdfCacheEpoch) {
    entry.activeConsumers += 1;
    // Refresh insertion order for LRU
    pdfDocCache.delete(cacheKey);
    pdfDocCache.set(cacheKey, entry);
  } else {
    if (entry) {
      pdfDocCache.delete(cacheKey);
      if (entry.activeConsumers === 0) destroyPdfCacheEntry(entry);
    }
    const createdEpoch = pdfCacheEpoch;
    const entryAbortController = new AbortController();
    const newEntry: CachedPdfEntry = {
      cacheKey,
      mediaUrl: normalizedUrl,
      epoch: createdEpoch,
      abortController: entryAbortController,
      loadingTask: null,
      promise: Promise.resolve(null as unknown as PdfJsDocumentLike),
      activeConsumers: 1,
      settled: false,
      stale: false,
      destroyed: false,
    };

    const pending = (async (): Promise<PdfJsDocumentLike> => {
      const getDocumentFn =
        options?.getDocumentImpl ??
        (await (async () => {
          const pdfjsLib = await import('pdfjs-dist');
          if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
            pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs';
          }
          return (params: Record<string, unknown>) =>
            pdfjsLib.getDocument(
              params as Parameters<typeof pdfjsLib.getDocument>[0],
            ) as unknown as PdfJsLoadingTaskLike;
        })());

      if (newEntry.stale || newEntry.destroyed || newEntry.epoch !== pdfCacheEpoch) {
        const abortErr = new Error('PDF load cancelled.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const resp = await fetchWithApiAuth(normalizedUrl, {
        signal: entryAbortController.signal,
        ...(options?.cacheKeySuffix ? { cache: 'no-store' as RequestCache } : {}),
      });
      if (!resp.ok) {
        throw new Error(`PDF fetch failed with HTTP ${resp.status}`);
      }
      const arrayBuffer = await resp.arrayBuffer();

      if (newEntry.stale || newEntry.destroyed || newEntry.epoch !== pdfCacheEpoch) {
        const abortErr = new Error('PDF load cancelled.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const loadingTask = getDocumentFn({
        data: new Uint8Array(arrayBuffer),
        cMapUrl: '/pdfjs/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/pdfjs/standard_fonts/',
        wasmUrl: '/pdfjs/wasm/',
      });
      newEntry.loadingTask = loadingTask;

      if (
        newEntry.stale ||
        newEntry.destroyed ||
        newEntry.epoch !== pdfCacheEpoch ||
        pdfDocCache.get(cacheKey) !== newEntry
      ) {
        void Promise.resolve(loadingTask.destroy()).catch(() => {});
        const abortErr = new Error('PDF load superseded or cache cleared.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const doc = await loadingTask.promise;
      newEntry.settled = true;
      return doc;
    })().catch((err) => {
      newEntry.settled = true;
      // Only remove this exact entry so a late failure never wipes a newer version.
      if (pdfDocCache.get(cacheKey) === newEntry) {
        pdfDocCache.delete(cacheKey);
      }
      destroyPdfCacheEntry(newEntry);
      throw err;
    });

    newEntry.promise = pending;
    entry = newEntry;
    pdfDocCache.set(cacheKey, newEntry);
    // Only evict idle (activeConsumers === 0 && settled) entries; never destroy
    // in-flight concurrent PDF loads!
    evictIdlePdfEntries();
  }

  let released = false;
  const heldEntry = entry;
  const release = () => {
    if (released) return;
    released = true;
    heldEntry.activeConsumers = Math.max(0, heldEntry.activeConsumers - 1);
    if (heldEntry.stale && heldEntry.activeConsumers === 0) {
      destroyPdfCacheEntry(heldEntry);
      return;
    }
    evictIdlePdfEntries();
  };

  try {
    const doc = await heldEntry.promise;
    if (heldEntry.destroyed) {
      release();
      const abortErr = new Error('PDF lease invalidated before return.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    return { doc, release };
  } catch (err) {
    release();
    throw err;
  }
}

async function renderPdfPageViaPdfJs(
  mediaUrl: string,
  pageNo: number,
  options?: { cacheKeySuffix?: string | null },
): Promise<HTMLCanvasElement> {
  const docCacheKey = buildPdfDocCacheKey(mediaUrl, options?.cacheKeySuffix);
  const pageCacheKey = `${docCacheKey}::p${pageNo}`;
  const existing = renderedPageCanvasCache.get(pageCacheKey);
  if (existing && !existing.stale && existing.epoch === pdfCacheEpoch) {
    return existing.promise;
  }
  if (existing) {
    existing.stale = true;
    renderedPageCanvasCache.delete(pageCacheKey);
  }

  const startEpoch = pdfCacheEpoch;
  const pageEntry: CachedPageCanvasEntry = {
    pageCacheKey,
    epoch: startEpoch,
    promise: Promise.resolve(null as unknown as HTMLCanvasElement),
    stale: false,
  };

  const pending = (async (): Promise<HTMLCanvasElement> => {
    const acquired = await acquirePdfDocument(mediaUrl, {
      cacheKeySuffix: options?.cacheKeySuffix,
    });
    try {
      if (pageEntry.stale || startEpoch !== pdfCacheEpoch) {
        const abortErr = new Error('PDF render cancelled.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const safePage = Math.max(1, Math.min(acquired.doc.numPages, Math.floor(pageNo)));
      const page = await acquired.doc.getPage(safePage);
      const baseViewport = page.getViewport({ scale: 1 });
      const targetScale = Math.min(2.0, 2000 / Math.max(1, baseViewport.width));
      const viewport = page.getViewport({ scale: Math.max(1.2, targetScale) });

      const offscreen = document.createElement('canvas');
      offscreen.width = Math.max(1, Math.round(viewport.width));
      offscreen.height = Math.max(1, Math.round(viewport.height));
      const ctx = offscreen.getContext('2d');
      if (!ctx) {
        throw new Error('2D canvas context unavailable.');
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, offscreen.width, offscreen.height);

      await page.render({
        canvasContext: ctx,
        canvas: offscreen,
        viewport,
      }).promise;

      return offscreen;
    } finally {
      acquired.release();
    }
  })().catch((err) => {
    pageEntry.stale = true;
    if (renderedPageCanvasCache.get(pageCacheKey) === pageEntry) {
      renderedPageCanvasCache.delete(pageCacheKey);
    }
    throw err;
  });

  pageEntry.promise = pending;

  if (renderedPageCanvasCache.size >= PDF_PAGE_CANVAS_CACHE_MAX) {
    const oldestKey = renderedPageCanvasCache.keys().next().value;
    if (oldestKey) {
      const oldest = renderedPageCanvasCache.get(oldestKey);
      if (oldest) oldest.stale = true;
      renderedPageCanvasCache.delete(oldestKey);
    }
  }
  renderedPageCanvasCache.set(pageCacheKey, pageEntry);
  return pending;
}

/**
 * hq#19: fetches the server-rendered page PNG through the authenticated
 * pipeline (Bearer token + same-origin cookies) and loads the bytes via an
 * object URL so the <img> never needs ambient credentials. Rejects on any
 * non-OK status (501 PDF_RENDER_UNAVAILABLE / 401 AUTH_REQUIRED) and on
 * tiny pure_js_fallback placeholder PNGs (<= 96px blank white boxes).
 */
export async function loadServerRenderedPagePng(
  pageImageUrl: string,
  options?: { signal?: AbortSignal; cacheKeySuffix?: string | null },
): Promise<HTMLImageElement> {
  const fetchUrl = options?.cacheKeySuffix
    ? `${pageImageUrl}${pageImageUrl.includes('?') ? '&' : '?'}v=${encodeURIComponent(options.cacheKeySuffix)}`
    : pageImageUrl;
  const resp = await fetchWithApiAuth(fetchUrl, {
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.cacheKeySuffix ? { cache: 'no-store' as RequestCache } : {}),
  });
  if (!resp.ok) {
    throw new Error(`Server PDF page PNG unavailable (HTTP ${resp.status}).`);
  }
  const pngBlob = await resp.blob();
  const objectUrl = URL.createObjectURL(pngBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Server PDF page PNG unavailable.'));
      image.src = objectUrl;
    });
    if (img.naturalWidth < 120 || img.naturalHeight < 120) {
      throw new Error('Server returned placeholder PNG without native PDF rasterizer.');
    }
    return img;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * hq#19: opens a PDF in strictly ONE new browser tab using an authenticated Blob URL
 * so Bearer-only cloud mode never hits 401 or opens duplicate tabs.
 */
export async function openAuthenticatedPdf(
  mediaPathOrUrl: string,
  pageNo: number,
  options?: { revokeDelayMs?: number },
): Promise<string> {
  if (pdfAuthTransitioning) {
    const abortErr = new Error('PDF open paused during auth transition.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const safePage = Math.max(1, Math.floor(pageNo));
  const revokeDelayMs = options?.revokeDelayMs ?? 60_000;
  const startEpoch = getPdfPreviewCacheEpoch();
  const controller = new AbortController();

  let previewWin: Window | null = null;
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    previewWin = window.open('', '_blank');
    if (previewWin) {
      try {
        previewWin.opener = null;
      } catch {
        // Ignore cross-origin opener guard errors
      }
    }
  }

  let objectUrl: string | null = null;
  const closeAndRevoke = () => {
    if (previewWin && !previewWin.closed) {
      try {
        previewWin.close();
      } catch {
        // Ignore close errors
      }
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };

  const unsubscribe = subscribePdfPreviewCacheInvalidation(() => {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors
    }
    closeAndRevoke();
  });

  const assertStillCurrentEpoch = () => {
    if (getPdfPreviewCacheEpoch() !== startEpoch || controller.signal.aborted) {
      const abortErr = new Error('PDF open cancelled because auth identity changed.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
  };

  try {
    const resp = await fetchWithApiAuth(mediaPathOrUrl, { signal: controller.signal });
    assertStillCurrentEpoch();
    if (!resp.ok) {
      throw new Error(`PDF open failed with HTTP ${resp.status}.`);
    }
    const rawBlob = await resp.blob();
    assertStillCurrentEpoch();
    const pdfBlob =
      rawBlob.type === 'application/pdf'
        ? rawBlob
        : new Blob([rawBlob], { type: 'application/pdf' });
    objectUrl = URL.createObjectURL(pdfBlob);
    const targetUrl = `${objectUrl}#page=${safePage}`;

    assertStillCurrentEpoch();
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
    const timer = setTimeout(() => {
      URL.revokeObjectURL(revokedRef);
    }, revokeDelayMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    return targetUrl;
  } catch (err) {
    closeAndRevoke();
    throw err;
  } finally {
    unsubscribe();
  }
}

export const PdfAnchorPreview: React.FC<PdfAnchorPreviewProps> = ({
  projectId,
  sourceId,
  sliceId,
  sourceTitle,
  pageNo,
  locator,
  anchorKind,
  bbox,
  figureCaption,
  defaultCollapsed = false,
  cacheKeySuffix,
  isEn,
}) => {
  const hasValidBBox = Boolean(
    bbox &&
      Number.isFinite(bbox.x) &&
      Number.isFinite(bbox.y) &&
      Number.isFinite(bbox.w) &&
      Number.isFinite(bbox.h) &&
      bbox.w >= 3 &&
      bbox.h >= 2.5,
  );

  const [collapsed, setCollapsed] = useState<boolean>(defaultCollapsed);
  const [viewMode, setViewMode] = useState<'crop' | 'page'>(
    hasValidBBox ? 'crop' : 'page',
  );
  const [openError, setOpenError] = useState<string | null>(null);
  const [cacheEpoch, setCacheEpoch] = useState<number>(() => getPdfPreviewCacheEpoch());
  const [authTransitioning, setAuthTransitioning] = useState<boolean>(() =>
    isPdfPreviewAuthTransitioning(),
  );
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    defaultCollapsed ? 'idle' : 'loading',
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loadedBitmapRef = useRef<{ key: string; bitmap: RenderSourceBitmap } | null>(null);
  const activeKeyRef = useRef<string>('');

  const mediaPath = `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/media`;
  const pageImagePath = `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/pdf-page/${pageNo}`;
  const mediaUrl = resolveApiUrl(mediaPath);
  const pageImageUrl = resolveApiUrl(pageImagePath);
  const bitmapKey = `${buildPdfDocCacheKey(mediaUrl, cacheKeySuffix)}::p${pageNo}::e${cacheEpoch}`;
  activeKeyRef.current = bitmapKey;

  const clearCanvasPixels = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    canvas.width = 0;
    canvas.height = 0;
  };

  // Wipe stale bitmap & canvas pixels immediately when caches are invalidated (logout / A->B switch)
  useEffect(() => {
    return subscribePdfPreviewCacheInvalidation((nextEpoch) => {
      const transitioning = isPdfPreviewAuthTransitioning();
      loadedBitmapRef.current = null;
      clearCanvasPixels();
      setOpenError(null);
      setAuthTransitioning(transitioning);
      setLoadState((prev) => (prev === 'idle' ? 'idle' : 'loading'));
      setCacheEpoch(nextEpoch);
    });
  }, []);

  const drawToCanvas = (bitmap: RenderSourceBitmap, mode: 'crop' | 'page') => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { w: natW, h: natH } = getBitmapDimensions(bitmap);

    if (mode === 'crop' && hasValidBBox && bbox) {
      const padX = anchorKind === 'formula' ? 5 : 3.5;
      const padY = anchorKind === 'formula' ? 3.5 : 3;
      const x0 = Math.max(0, bbox.x - padX);
      const y0 = Math.max(0, bbox.y - padY);
      const x1 = Math.min(100, bbox.x + bbox.w + padX);
      const y1 = Math.min(100, bbox.y + bbox.h + padY);

      const sx = Math.round((x0 / 100) * natW);
      const sy = Math.round((y0 / 100) * natH);
      const sw = Math.max(24, Math.round(((x1 - x0) / 100) * natW));
      const sh = Math.max(20, Math.round(((y1 - y0) / 100) * natH));

      canvas.width = sw;
      canvas.height = sh;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, sw, sh);
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
      return;
    }

    canvas.width = natW;
    canvas.height = natH;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, natW, natH);
    ctx.drawImage(bitmap, 0, 0, natW, natH);

    if (hasValidBBox && bbox) {
      const rx = (bbox.x / 100) * natW;
      const ry = (bbox.y / 100) * natH;
      const rw = (bbox.w / 100) * natW;
      const rh = (bbox.h / 100) * natH;

      ctx.fillStyle = 'rgba(18, 88, 220, 0.10)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = '#1258DC';
      ctx.lineWidth = Math.max(2, Math.round(natW * 0.0025));
      ctx.strokeRect(rx, ry, rw, rh);
    }
  };

  useEffect(() => {
    if (collapsed) return;

    // While auth identity/session transition is active, keep canvas wiped & loading
    // without issuing any media request that could race stale cookies or old tokens.
    if (isPdfPreviewAuthTransitioning()) {
      loadedBitmapRef.current = null;
      clearCanvasPixels();
      setLoadState('loading');
      return;
    }

    if (loadedBitmapRef.current && loadedBitmapRef.current.key === bitmapKey) {
      setLoadState('ready');
      drawToCanvas(loadedBitmapRef.current.bitmap, viewMode);
      return;
    }

    // Rebind or epoch change: wipe stale bitmap & canvas pixels immediately before fetching new version.
    loadedBitmapRef.current = null;
    clearCanvasPixels();

    const controller = new AbortController();
    let cancelled = false;
    const effectEpoch = cacheEpoch;
    const effectKey = bitmapKey;
    setLoadState('loading');

    (async () => {
      let bitmap: RenderSourceBitmap;
      try {
        // Do NOT pass per-effect AbortSignal into the shared pdf.js cache task;
        // mid-load page switches / StrictMode remounts must reuse the healthy fetch.
        try {
          bitmap = await renderPdfPageViaPdfJs(mediaPath, pageNo, {
            cacheKeySuffix,
          });
        } catch (firstErr) {
          if (
            !cancelled &&
            effectEpoch === getPdfPreviewCacheEpoch() &&
            firstErr instanceof Error &&
            firstErr.name === 'AbortError'
          ) {
            bitmap = await renderPdfPageViaPdfJs(mediaPath, pageNo, {
              cacheKeySuffix,
            });
          } else {
            throw firstErr;
          }
        }
      } catch (err) {
        // Only bail silently when THIS consumer was cancelled or cache epoch changed.
        if (cancelled || effectEpoch !== getPdfPreviewCacheEpoch() || isPdfPreviewAuthTransitioning()) {
          return;
        }
        // Fail closed when auth token retrieval failed — NEVER fall back to a cookie-only /pdf-page request.
        if (err instanceof Error && err.name === 'AuthTokenUnavailableError') {
          throw err;
        }
        bitmap = await loadServerRenderedPagePng(pageImagePath, {
          signal: controller.signal,
          cacheKeySuffix,
        });
      }
      if (
        cancelled ||
        controller.signal.aborted ||
        effectEpoch !== getPdfPreviewCacheEpoch() ||
        activeKeyRef.current !== effectKey
      ) {
        return;
      }
      loadedBitmapRef.current = { key: effectKey, bitmap };
      setLoadState('ready');
      drawToCanvas(bitmap, viewMode);
    })().catch(() => {
      if (
        cancelled ||
        controller.signal.aborted ||
        effectEpoch !== getPdfPreviewCacheEpoch() ||
        activeKeyRef.current !== effectKey
      ) {
        return;
      }
      setLoadState('error');
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [collapsed, bitmapKey, mediaPath, pageImagePath, pageNo, cacheKeySuffix, cacheEpoch]);

  useEffect(() => {
    if (
      !collapsed &&
      loadedBitmapRef.current &&
      loadedBitmapRef.current.key === bitmapKey &&
      loadState === 'ready'
    ) {
      drawToCanvas(loadedBitmapRef.current.bitmap, viewMode);
    }
  }, [collapsed, bitmapKey, viewMode, loadState, bbox?.x, bbox?.y, bbox?.w, bbox?.h]);

  if (collapsed) {
    return (
      <div className="pt-0.5">
        <button
          type="button"
          data-testid={`slice-pdf-expand-${sliceId}`}
          onClick={() => setCollapsed(false)}
          className="inline-flex items-center gap-1.5 h-[30px] px-3 rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)] text-[12.5px] font-medium text-[var(--accent-text)] cursor-pointer whitespace-nowrap transition-colors"
        >
          <Eye className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>
            {isEn
              ? `Preview PDF Page ${pageNo} Region`
              : `查看 PDF 第 ${pageNo} 页原文定位`}
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid={`slice-pdf-preview-${sliceId}`}
      className="rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] p-4 space-y-3 max-w-[680px]"
    >
      <div className="flex items-center justify-between gap-3 text-[12.5px]">
        <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[var(--ink-secondary)]">
          <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--ink-secondary)]" aria-hidden="true" />
          <span className="font-medium text-[var(--ink)] truncate">
            {sourceTitle}
          </span>
          <span aria-hidden="true" className="text-[var(--ink-faint)]">
            ·
          </span>
          <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">
            {isEn ? `Page ${pageNo}` : `第 ${pageNo} 页`}
          </span>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {hasValidBBox && loadState === 'ready' && (
            <button
              type="button"
              data-testid={`slice-pdf-mode-${sliceId}`}
              onClick={() =>
                setViewMode((prev) => (prev === 'crop' ? 'page' : 'crop'))
              }
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer whitespace-nowrap"
            >
              {viewMode === 'crop' ? (
                <>
                  <Maximize2 className="w-3 h-3" aria-hidden="true" />
                  <span>{isEn ? 'Full Page' : '查看整页定位'}</span>
                </>
              ) : (
                <>
                  <Minimize2 className="w-3 h-3" aria-hidden="true" />
                  <span>{isEn ? 'Region Crop' : '聚焦局部区域'}</span>
                </>
              )}
            </button>
          )}
          {authTransitioning ? (
            <button
              type="button"
              disabled
              aria-disabled="true"
              data-testid={`slice-pdf-open-${sliceId}`}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--disabled-ink)] cursor-not-allowed whitespace-nowrap"
            >
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
              <span>{isEn ? 'Open PDF' : '打开原件'}</span>
            </button>
          ) : (
            <a
              href={`${mediaUrl}#page=${pageNo}`}
              target="_blank"
              rel="noopener noreferrer"
              data-testid={`slice-pdf-open-${sliceId}`}
              onClick={(e) => {
                if (isPdfPreviewAuthTransitioning()) {
                  e.preventDefault();
                  return;
                }
                if (!hasApiAuthTokenProvider()) return;
                e.preventDefault();
                setOpenError(null);
                void openAuthenticatedPdf(mediaPath, pageNo).catch((err) => {
                  if (err instanceof Error && err.name === 'AbortError') return;
                  setOpenError(
                    isEn
                      ? 'Unable to open PDF with current credentials.'
                      : '无法使用当前登录凭证打开原件。',
                  );
                });
              }}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--accent-text)] hover:underline whitespace-nowrap transition-colors"
            >
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
              <span>{isEn ? 'Open PDF' : '打开原件'}</span>
            </a>
          )}
          {defaultCollapsed && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer whitespace-nowrap"
            >
              {isEn ? 'Hide' : '收起'}
            </button>
          )}
        </div>
      </div>

      {loadState === 'loading' && (
        <div className="h-36 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] flex items-center justify-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>
            {isEn
              ? `Rendering PDF page ${pageNo}…`
              : `正在渲染 PDF 第 ${pageNo} 页…`}
          </span>
        </div>
      )}

      <canvas
        ref={canvasRef}
        aria-label={`${sourceTitle} — ${locator}`}
        className={`w-full max-h-[420px] object-contain rounded-[6px] bg-[#FFFFFF] border border-[var(--border)] ${
          loadState === 'ready' ? 'block' : 'hidden'
        }`}
      />

      {loadState === 'error' && (
        <div className="rounded-[6px] bg-[var(--surface)] border border-[var(--border)] px-3.5 py-3 flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
          <FileText className="w-4 h-4 shrink-0 text-[var(--ink-secondary)]" aria-hidden="true" />
          <span>
            {figureCaption
              ? <InlineAcademicText text={figureCaption} />
              : `${sourceTitle} · ${locator}`}
          </span>
        </div>
      )}

      {openError && (
        <p
          role="alert"
          data-testid={`slice-pdf-open-error-${sliceId}`}
          className="text-[12px] text-[var(--tension-text)]"
        >
          {openError}
        </p>
      )}

      {figureCaption && (
        <p
          data-testid={`slice-figure-caption-${sliceId}`}
          className="text-[14px] text-[var(--ink-secondary)] leading-[1.68]"
        >
          <InlineAcademicText text={figureCaption} />
        </p>
      )}
    </div>
  );
};

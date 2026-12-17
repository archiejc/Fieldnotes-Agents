import React, { useEffect, useRef, useState } from 'react';
import { Eye, FileText, Loader2, Maximize2, Minimize2 } from 'lucide-react';
import type { SourceAnchorKind } from '../domain/data';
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
  isEn: boolean;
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
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    defaultCollapsed ? 'idle' : 'loading',
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loadedImageRef = useRef<HTMLImageElement | null>(null);

  const pageImageUrl = `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/pdf-page/${pageNo}`;

  const drawToCanvas = (img: HTMLImageElement, mode: 'crop' | 'page') => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const natW = Math.max(1, img.naturalWidth);
    const natH = Math.max(1, img.naturalHeight);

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
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      return;
    }

    canvas.width = natW;
    canvas.height = natH;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, natW, natH);
    ctx.drawImage(img, 0, 0, natW, natH);

    if (hasValidBBox && bbox) {
      const rx = (bbox.x / 100) * natW;
      const ry = (bbox.y / 100) * natH;
      const rw = (bbox.w / 100) * natW;
      const rh = (bbox.h / 100) * natH;

      ctx.fillStyle = 'rgba(18, 88, 220, 0.12)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = '#1258DC';
      ctx.lineWidth = Math.max(2, Math.round(natW * 0.003));
      ctx.strokeRect(rx, ry, rw, rh);
    }
  };

  useEffect(() => {
    if (collapsed) return;

    if (loadedImageRef.current) {
      setLoadState('ready');
      drawToCanvas(loadedImageRef.current, viewMode);
      return;
    }

    let cancelled = false;
    setLoadState('loading');

    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.onload = () => {
      if (cancelled) return;
      loadedImageRef.current = img;
      setLoadState('ready');
      drawToCanvas(img, viewMode);
    };
    img.onerror = () => {
      if (cancelled) return;
      setLoadState('error');
    };
    img.src = pageImageUrl;

    return () => {
      cancelled = true;
    };
  }, [collapsed, pageImageUrl]);

  useEffect(() => {
    if (!collapsed && loadedImageRef.current && loadState === 'ready') {
      drawToCanvas(loadedImageRef.current, viewMode);
    }
  }, [collapsed, viewMode, loadState, bbox?.x, bbox?.y, bbox?.w, bbox?.h]);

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

        <div className="flex items-center gap-2.5 shrink-0">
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
        className={`w-full max-h-[360px] object-contain rounded-[6px] bg-[#FFFFFF] border border-[var(--border)] ${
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


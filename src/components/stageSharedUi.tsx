import React, { useState } from 'react';
import { ExternalLink, Pause, Play, Search, X } from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  type DataSlice,
  type ProjectThemeItem,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import { formatExcerptChipLabel } from '../domain/i18n';
import {
  ENTITY_SEMANTIC_COLORS_DARK,
  MODALITY_SEMANTIC_COLORS,
  MODALITY_SEMANTIC_COLORS_DARK,
} from '../lib/designTokens';

export const CASE04_THEME_TAKEAWAY: Record<'zh' | 'en', Record<Exclude<SliceFocusThemeId, 'all'>, string>> = {
  zh: {
    contradiction: '6 月 12 日维修结单声明 vs. 6 月 16–18 日夜间持续熄灯',
    mobility: '行人夜间避开东巷并绕行至南街商业路段',
    hardware: '#07 号路灯与 R-04 壁挂继电箱物理运行状态',
  },
  en: {
    contradiction: 'Jun 12 repair closure claim vs. Jun 16–18 persistent nighttime blackout',
    mobility: 'Pedestrians avoid East Alley after 21:00 and detour via South Street',
    hardware: 'Physical diagnostics across Streetlamp #07 and R-04 Relay Cabinet',
  },
};

export function resolveEntityPalette(isDark: boolean) {
  return isDark ? ENTITY_SEMANTIC_COLORS_DARK : ENTITY_COLOR_STYLES;
}

export function resolveModalityHex(isDark: boolean): Record<SourceModality, string> {
  const src = isDark ? MODALITY_SEMANTIC_COLORS_DARK : MODALITY_SEMANTIC_COLORS;
  return {
    document: src.document.hex,
    audio: src.audio.hex,
    image: src.image.hex,
    video: src.video.hex,
  };
}

export function truncateCompactLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function formatClipTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatSlicePageLabel(sl: Pick<DataSlice, 'pageNo' | 'locator'>, isEn: boolean): string {
  return sl.pageNo ? (isEn ? `p. ${sl.pageNo}` : `第 ${sl.pageNo} 页`) : sl.locator;
}

export function resolveThemeTakeaway(
  resolvedSlug: string,
  themeMeta: ProjectThemeItem | undefined,
  itemFallback: { takeaway?: string; description?: string },
  isEn: boolean,
): string {
  const builtin =
    resolvedSlug === 'contradiction' || resolvedSlug === 'mobility' || resolvedSlug === 'hardware'
      ? CASE04_THEME_TAKEAWAY[isEn ? 'en' : 'zh'][resolvedSlug]
      : '';
  return themeMeta?.takeaway || itemFallback.takeaway || builtin || themeMeta?.description || itemFallback.description || '';
}

export function isThemeKeySelected(
  activeKey: string,
  resolvedSlug: string,
  itemId: string,
  themeId?: string,
  themeMeta?: ProjectThemeItem,
): boolean {
  if (activeKey === 'all') return false;
  return (
    (Boolean(resolvedSlug) && activeKey === resolvedSlug) ||
    (Boolean(themeId) && activeKey === themeId) ||
    activeKey === itemId ||
    Boolean(themeMeta && (activeKey === themeMeta.id || activeKey === themeMeta.slug))
  );
}

export function useCopyMarkdown(markdown: string, resetMs = 1800) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!markdown.trim()) return;
    try {
      await navigator.clipboard?.writeText(markdown);
      setCopied(true);
      if (typeof window !== 'undefined') window.setTimeout(() => setCopied(false), resetMs);
    } catch {
      // ignore clipboard errors in headless environments
    }
  };
  return { copied, copy };
}

export const BTN_ACCENT_CHIP =
  'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold';
export const BTN_SUBTLE_CHIP =
  'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium';
export const BTN_SURFACE_SM = [
  'h-[28px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors',
  'disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed',
].join(' ');

export function SliceJumpChip({
  sliceId,
  isEn,
  onInspect,
  testId,
  className = '',
}: {
  sliceId: string;
  isEn: boolean;
  onInspect?: (id: string) => void;
  testId?: string;
  className?: string;
}) {
  const label = formatExcerptChipLabel(sliceId, isEn);
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={() => onInspect?.(sliceId)}
      disabled={!onInspect}
      title={isEn ? `Jump to ${label}` : `跳转到${label}`}
      className={[
        'h-[24px] px-2 rounded-[6px] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 border border-[var(--accent-border)] text-[11.5px] font-medium text-[var(--accent-text)] tabular-nums inline-flex items-center gap-1 shrink-0',
        `cursor-pointer disabled:cursor-default transition-colors ${className}`,
      ].join(' ')}
    >
      <span>{label}</span>
      {onInspect && <ExternalLink className="w-3 h-3" aria-hidden="true" />}
    </button>
  );
}

export function RailSearchInput({
  value,
  onChange,
  onClear,
  placeholder,
  ariaLabel,
  clearLabel,
  testId,
  inputRef,
  className = '',
  showIcon = true,
}: {
  value: string;
  onChange: (val: string) => void;
  onClear: () => void;
  placeholder: string;
  ariaLabel: string;
  clearLabel: string;
  testId?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  className?: string;
  showIcon?: boolean;
}) {
  return (
    <div className={`relative ${className}`}>
      {showIcon && (
        <Search className="w-3.5 h-3.5 text-[var(--ink-faint)] absolute left-2 xl:left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
      )}
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-testid={testId}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={[
          `w-full h-[32px] ${showIcon ? 'pl-7 xl:pl-8' : 'pl-3'} ${value ? 'pr-6' : showIcon ? 'pr-1.5 xl:pr-2.5' : 'pr-3'} [&::-webkit-search-cancel-button]:hidden rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]`,
          'text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none transition-colors',
        ].join(' ')}
      />
      {value && (
        <button
          type="button"
          onClick={onClear}
          aria-label={clearLabel}
          className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
        >
          <X className="w-3 h-3" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function ClipPlayButton({
  isPlaying,
  ariaLabel,
  onClick,
  sizeClass = 'h-8 w-8 rounded-[6px]',
  iconClass = 'w-3.5 h-3.5',
}: {
  isPlaying: boolean;
  ariaLabel: string;
  onClick: () => void;
  sizeClass?: string;
  iconClass?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      className={`lg-btn-primary ${sizeClass} inline-flex items-center justify-center shrink-0 cursor-pointer`}
    >
      {isPlaying ? <Pause className={iconClass} aria-hidden="true" /> : <Play className={`${iconClass} ml-0.5`} aria-hidden="true" />}
    </button>
  );
}

export function StageFooterBar({
  testId,
  left,
  right,
  className = 'px-5 py-3',
}: {
  testId: string;
  left: React.ReactNode;
  right: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-testid={testId}
      className={`${className} border-t border-[var(--border-subtle)] bg-[var(--bg)] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-secondary)] shrink-0`}
    >
      <span className="tabular-nums">{left}</span>
      <span className="tabular-nums">{right}</span>
    </div>
  );
}

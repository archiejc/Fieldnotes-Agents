import { PanelLeftClose, PanelLeftOpen, RefreshCw } from 'lucide-react';
import {
  type DataSlice,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import { formatShortSourceNameForLocale, useLocale } from '../domain/i18n';
import { ModalityVisualIcon } from './ModalityVisualIcon';

interface EvidenceLockerProps {
  sources: ProjectSource[];
  slices: DataSlice[];
  sourceFilterId: string | null;
  collapsed: boolean;
  reslicingSourceId?: string | null;
  onResliceSource?: (sourceId: string) => void;
  onSelectSourceFilter: (sourceId: string | null) => void;
  onToggleCollapsed: () => void;
}

export const MODALITY_SHORT: Record<SourceModality, string> = {
  document: '文档',
  audio: '音频',
  image: '照片',
  video: '视频',
};

export function EvidenceLocker({
  sources,
  slices,
  sourceFilterId,
  collapsed,
  reslicingSourceId = null,
  onResliceSource,
  onSelectSourceFilter,
  onToggleCollapsed,
}: EvidenceLockerProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  return (
    <>
      {/* Desktop Liquid Glass Sources Sheet */}
      {collapsed ? (
        <aside
          aria-label={isEn ? 'Sources' : '素材源'}
          className="hidden lg:flex shrink-0 flex-col items-center gap-1.5 self-start lg-card rounded-[22px] p-2"
        >
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label={isEn ? 'Expand sources panel' : '展开素材源面板'}
            title={isEn ? 'Expand sources' : '展开素材源'}
            className="h-9 w-9 rounded-xl inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer"
          >
            <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
          </button>

          <div className="w-5 h-px bg-[var(--border)] my-0.5" aria-hidden="true" />

          {sources.map((src) => {
            const active = sourceFilterId === src.id;
            const inScope = slices.some((sl) => sl.sourceId === src.id && sl.focused);
            return (
              <button
                key={src.id}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectSourceFilter(active ? null : src.id)}
                aria-label={
                  isEn ? `Filter by ${src.title}` : `按 ${src.title} 筛选`
                }
                title={src.title}
                className={`h-10 w-10 rounded-2xl inline-flex items-center justify-center transition-all cursor-pointer ${
                  active
                    ? 'lg-pill-active ring-1 ring-[var(--accent)]/35'
                    : 'hover:bg-[var(--subtle)]'
                } ${!inScope && !active ? 'opacity-40 hover:opacity-95' : ''}`}
              >
                <ModalityVisualIcon kind={src.modality} size="sm" decorative />
              </button>
            );
          })}
        </aside>
      ) : (
        <aside
          aria-label={isEn ? 'Sources' : '素材源'}
          className="hidden lg:flex lg:w-[248px] shrink-0 flex-col gap-2 self-start lg:max-h-full lg:overflow-y-auto no-scrollbar lg-card rounded-[24px] p-3"
        >
          <div className="px-2 py-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="lg-eyebrow">{isEn ? 'Sources' : '素材源'}</span>
              <span className="font-mono text-[11px] text-[var(--ink-muted)] tabular-nums">
                {sources.length}
              </span>
            </div>
            <div className="flex items-center gap-1">
              {sourceFilterId && (
                <button
                  type="button"
                  onClick={() => onSelectSourceFilter(null)}
                  className="px-2 py-0.5 rounded-full text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent)]/10 cursor-pointer transition-colors"
                >
                  {isEn ? 'All' : '全部'}
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label={isEn ? 'Collapse sources panel' : '收起素材源面板'}
                title={isEn ? 'Collapse sources' : '收起素材源'}
                className="h-7 w-7 rounded-full inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer"
              >
                <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <ul className="space-y-1">
            {sources.map((src) => {
              const isSelected = sourceFilterId === src.id;
              const srcSlices = slices.filter((sl) => sl.sourceId === src.id);
              const inScopeCount = srcSlices.filter((sl) => sl.focused).length;
              const dimmed = inScopeCount === 0 && !isSelected;

              const isReslicing = reslicingSourceId === src.id;

              return (
                <li key={src.id} className="group flex items-center gap-1">
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    title={src.title}
                    onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
                    className={`flex-1 min-w-0 rounded-2xl px-2.5 py-2 text-left flex items-center justify-between gap-2 transition-all duration-150 cursor-pointer ${
                      isSelected
                        ? 'lg-pill-active'
                        : 'hover:bg-[var(--subtle)]'
                    } ${dimmed ? 'opacity-40 hover:opacity-90' : ''}`}
                  >
                    <div className="min-w-0 flex items-center gap-2.5">
                      <ModalityVisualIcon kind={src.modality} size="sm" decorative />
                      <span
                        className={`text-[13px] leading-snug truncate ${
                          isSelected
                            ? 'font-semibold text-[var(--ink)]'
                            : 'font-medium text-[var(--ink)]'
                        }`}
                      >
                        {formatShortSourceNameForLocale(src.id, locale, src.title)}
                      </span>
                    </div>

                    <span
                      className={`font-mono text-[11px] tabular-nums shrink-0 pr-0.5 ${
                        isSelected
                          ? 'text-[var(--accent)] font-semibold'
                          : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      {inScopeCount === srcSlices.length
                        ? srcSlices.length
                        : `${inScopeCount}/${srcSlices.length}`}
                    </span>
                  </button>

                  {src.hasBlob && onResliceSource && (
                    <button
                      type="button"
                      disabled={Boolean(reslicingSourceId)}
                      onClick={() => onResliceSource(src.id)}
                      aria-label={
                        isEn ? `Re-slice ${src.title}` : `重新切片 ${src.title}`
                      }
                      title={
                        isReslicing
                          ? isEn
                            ? 'Re-slicing with PP-StructureV3…'
                            : '正在使用 PP-StructureV3 重新切片…'
                          : isEn
                            ? 'Re-slice with PP-StructureV3'
                            : '使用 PP-StructureV3 重新切片'
                      }
                      className={`h-7 w-7 rounded-full shrink-0 inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--accent)] hover:bg-[var(--subtle)] disabled:opacity-45 cursor-pointer transition-opacity ${
                        isSelected || isReslicing
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                      }`}
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${isReslicing ? 'animate-spin text-[var(--accent)]' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </aside>
      )}

      {/* Mobile / Tablet Compact Liquid Glass Source Strip */}
      <div
        aria-label={isEn ? 'Mobile source filter' : '移动端素材源筛选'}
        className="lg:hidden flex items-center gap-1.5 overflow-x-auto no-scrollbar p-1 rounded-2xl lg-track"
      >
        <button
          type="button"
          aria-pressed={sourceFilterId === null}
          onClick={() => onSelectSourceFilter(null)}
          className={`min-h-[34px] px-3.5 rounded-xl text-[12.5px] whitespace-nowrap shrink-0 transition-all cursor-pointer ${
            sourceFilterId === null
              ? 'lg-pill-active font-semibold'
              : 'text-[var(--ink-muted)] font-medium'
          }`}
        >
          {isEn ? `All (${sources.length})` : `全部 (${sources.length})`}
        </button>

        {sources.map((src) => {
          const isSelected = sourceFilterId === src.id;
          const inScope = slices.some((sl) => sl.sourceId === src.id && sl.focused);
          return (
            <button
              key={src.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
              className={`min-h-[34px] px-3 rounded-xl inline-flex items-center gap-2 text-[12.5px] whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                isSelected
                  ? 'lg-pill-active font-semibold'
                  : 'text-[var(--ink)] font-medium'
              } ${!inScope && !isSelected ? 'opacity-40' : ''}`}
            >
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[136px] truncate">
                {formatShortSourceNameForLocale(src.id, locale, src.title)}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

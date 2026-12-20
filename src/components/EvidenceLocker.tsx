import { FileText, Film, Image as ImageIcon, Mic, PanelLeftClose, PanelLeftOpen, RefreshCw } from 'lucide-react';
import { type DataSlice, type ProjectSource, type SourceModality } from '../domain/data';
import { formatShortSourceNameForLocale, useLocale } from '../domain/i18n';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { StageFooterBar } from './stageSharedUi';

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

const MODALITY_ICONS: Record<SourceModality, typeof FileText> = {
  document: FileText, audio: Mic, image: ImageIcon, video: Film,
};

const SELECTED_CLS = 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)]';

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
  const countBySource = (id: string) => slices.filter((sl) => sl.sourceId === id).length;

  return (
    <>
      <aside
        aria-label={isEn ? 'Sources' : '研究资料'}
        data-testid="sources-left-rail"
        className={`hidden lg:flex lg:h-full lg:min-h-0 shrink-0 flex-col rounded-none bg-[var(--rail-bg)] border-0 lg:border-r lg:border-[var(--border)] shadow-none overflow-hidden ${collapsed ? 'lg:w-[52px] items-center' : 'w-full lg:w-[244px] xl:w-[264px]'}`}
      >
        <div
          data-testid="sources-left-rail-header"
          className={`border-b border-[var(--border)] shrink-0 bg-[var(--rail-bg)] ${collapsed ? 'p-2 w-full flex justify-center' : 'px-4 py-3.5 flex items-center justify-between gap-2'}`}
        >
          {collapsed ? (
            <button type="button" onClick={onToggleCollapsed} aria-label={isEn ? 'Expand sources panel' : '展开资料面板'} title={isEn ? 'Expand sources' : '展开资料'} className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer">
              <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
            </button>
          ) : (
            <>
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[14px] font-semibold text-[var(--ink)]">{isEn ? 'Sources' : '研究资料'}</span>
                <span className="px-2 py-0.5 rounded-[4px] bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink-secondary)] tabular-nums">
                  {isEn ? `${sources.length}` : `${sources.length} 份`}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {sourceFilterId && (
                  <button type="button" onClick={() => onSelectSourceFilter(null)} className="px-2 py-0.5 rounded-[6px] text-[11.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-tint)] cursor-pointer transition-colors">
                    {isEn ? 'All' : '全部'}
                  </button>
                )}
                <button type="button" onClick={onToggleCollapsed} aria-label={isEn ? 'Collapse sources panel' : '收起资料面板'} title={isEn ? 'Collapse sources' : '收起资料'} className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer">
                  <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </>
          )}
        </div>

        {collapsed ? (
          <div data-testid="sources-left-rail-list" className="flex-1 min-h-0 overflow-y-auto fn-scroll py-2 px-1.5 flex flex-col items-center gap-1.5 w-full">
            {sources.map((src) => {
              const active = sourceFilterId === src.id;
              const Icon = MODALITY_ICONS[src.modality];
              return (
                <button key={src.id} type="button" aria-pressed={active} onClick={() => onSelectSourceFilter(active ? null : src.id)} aria-label={isEn ? `Filter by ${src.title}` : `按 ${src.title} 筛选`} title={src.title} className={`h-9 w-9 rounded-[6px] inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 border ${active ? SELECTED_CLS : 'bg-transparent border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)]'}`}>
                  <Icon className="w-4 h-4" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        ) : (
          <>
            <ul data-testid="sources-left-rail-list" className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2 space-y-0.5">
              {sources.map((src) => {
                const isSelected = sourceFilterId === src.id;
                const isReslicing = reslicingSourceId === src.id;
                return (
                  <li key={src.id} className="group flex items-start gap-1">
                    <button type="button" aria-pressed={isSelected} title={src.title} onClick={() => onSelectSourceFilter(isSelected ? null : src.id)} className={`flex-1 min-w-0 rounded-[6px] px-2.5 py-2 text-left transition-colors cursor-pointer border ${isSelected ? SELECTED_CLS : 'bg-transparent border-transparent hover:bg-[var(--subtle)] text-[var(--ink-body)]'}`}>
                      <div className="flex items-start justify-between gap-2">
                        <p title={src.title} className={`flex-1 min-w-0 text-[12.5px] leading-[1.4] break-words [overflow-wrap:break-word] ${isSelected ? 'font-semibold text-[var(--accent-text)]' : 'font-normal text-[var(--ink)]'}`}>
                          {src.title}
                        </p>
                        <span className={`text-[11.5px] tabular-nums shrink-0 pt-0.5 ${isSelected ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-faint)]'}`}>
                          {countBySource(src.id)}
                        </span>
                      </div>
                    </button>
                    {src.hasBlob && onResliceSource && (
                      <button
                        type="button"
                        disabled={Boolean(reslicingSourceId)}
                        onClick={() => onResliceSource(src.id)}
                        aria-label={isEn ? `Re-extract ${src.title}` : `重新提取 ${src.title}`}
                        title={isReslicing ? (isEn ? 'Re-extracting document…' : '正在重新提取…') : (isEn ? 'Re-extract document' : '重新提取摘录')}
                        className={`mt-1.5 h-7 w-7 rounded-[6px] shrink-0 inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--accent-text)] hover:bg-[var(--accent-tint)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer transition-opacity ${isSelected || isReslicing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`}
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isReslicing ? 'animate-spin text-[var(--accent-text)]' : ''}`} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            <StageFooterBar
              testId="sources-left-rail-footer"
              className="px-4 py-3 bg-[var(--rail-bg)]"
              left={isEn ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'}` : `${sources.length} 份资料`}
              right={isEn ? `${slices.length} ${slices.length === 1 ? 'excerpt' : 'excerpts'}` : `${slices.length} 条摘录`}
            />
          </>
        )}
      </aside>

      <div aria-label={isEn ? 'Mobile source filter' : '移动端资料筛选'} className="lg:hidden flex items-center gap-1.5 overflow-x-auto fn-scroll p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] shrink-0">
        <button type="button" aria-pressed={sourceFilterId === null} onClick={() => onSelectSourceFilter(null)} className={`min-h-[32px] px-3 rounded-[4px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${sourceFilterId === null ? `${SELECTED_CLS} border font-semibold` : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'}`}>
          {isEn ? `All (${sources.length})` : `全部 (${sources.length})`}
        </button>
        {sources.map((src) => {
          const isSelected = sourceFilterId === src.id;
          return (
            <button key={src.id} type="button" title={src.title} aria-pressed={isSelected} onClick={() => onSelectSourceFilter(isSelected ? null : src.id)} className={`min-h-[32px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${isSelected ? `${SELECTED_CLS} border font-semibold` : 'text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'}`}>
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">{formatShortSourceNameForLocale(src, locale)}</span>
              <span className={`text-[11px] tabular-nums ${isSelected ? 'text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'}`}>{countBySource(src.id)}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

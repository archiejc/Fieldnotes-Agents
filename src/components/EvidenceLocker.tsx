import {
  FileText,
  Film,
  Image as ImageIcon,
  Mic,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
} from 'lucide-react';
import {
  type DataSlice,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import {
  formatShortSourceNameForLocale,
  useLocale,
} from '../domain/i18n';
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

function renderModalityLineIcon(modality: SourceModality, sizeClass = 'w-3.5 h-3.5') {
  switch (modality) {
    case 'audio':
      return <Mic className={sizeClass} aria-hidden="true" />;
    case 'image':
      return <ImageIcon className={sizeClass} aria-hidden="true" />;
    case 'video':
      return <Film className={sizeClass} aria-hidden="true" />;
    case 'document':
    default:
      return <FileText className={sizeClass} aria-hidden="true" />;
  }
}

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
      {/* Desktop Sheet & Biro Sources Rail (Full-Height Aligned, Scroll-Pinned Header, Inner Scroll) */}
      {collapsed ? (
        <aside
          aria-label={isEn ? 'Sources' : '研究资料'}
          data-testid="sources-left-rail"
          className="hidden lg:flex lg:w-[52px] lg:h-full lg:min-h-0 shrink-0 flex-col items-center rounded-none bg-[#FAFAFB] border-0 lg:border-r lg:border-[#E8EAEE] shadow-none overflow-hidden"
        >
          <div
            data-testid="sources-left-rail-header"
            className="p-2 border-b border-[#E8EAEE] w-full flex justify-center shrink-0 bg-[#FAFAFB]"
          >
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label={isEn ? 'Expand sources panel' : '展开资料面板'}
              title={isEn ? 'Expand sources' : '展开资料'}
              className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] hover:bg-[#F4F5F7] transition-colors cursor-pointer"
            >
              <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div
            data-testid="sources-left-rail-list"
            className="flex-1 min-h-0 overflow-y-auto fn-scroll py-2 px-1.5 flex flex-col items-center gap-1.5 w-full"
          >
            {sources.map((src) => {
              const active = sourceFilterId === src.id;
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
                  className={`h-9 w-9 rounded-[6px] inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 border ${
                    active
                      ? 'bg-[#EEF3FE] border-[#D8E5FD] text-[#1A4BE0]'
                      : 'bg-transparent border-transparent text-[#5A606D] hover:text-[#111318] hover:bg-[#F4F5F7]'
                  }`}
                >
                  {renderModalityLineIcon(src.modality, 'w-4 h-4')}
                </button>
              );
            })}
          </div>
        </aside>
      ) : (
        <aside
          aria-label={isEn ? 'Sources' : '研究资料'}
          data-testid="sources-left-rail"
          className="hidden lg:flex w-full lg:w-[244px] xl:w-[264px] lg:h-full lg:min-h-0 shrink-0 flex-col rounded-none bg-[#FAFAFB] border-0 lg:border-r lg:border-[#E8EAEE] shadow-none overflow-hidden"
        >
          <div
            data-testid="sources-left-rail-header"
            className="px-4 py-3.5 flex items-center justify-between gap-2 border-b border-[#E8EAEE] shrink-0 bg-[#FAFAFB]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[14px] font-semibold text-[#111318]">
                {isEn ? 'Sources' : '研究资料'}
              </span>
              <span className="px-2 py-0.5 rounded-[4px] bg-[#F4F5F7] text-[11.5px] font-medium text-[#5A606D] tabular-nums">
                {isEn ? `${sources.length}` : `${sources.length} 份`}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {sourceFilterId && (
                <button
                  type="button"
                  onClick={() => onSelectSourceFilter(null)}
                  className="px-2 py-0.5 rounded-[6px] text-[11.5px] font-medium text-[#1A4BE0] hover:bg-[#EEF3FE] cursor-pointer transition-colors"
                >
                  {isEn ? 'All' : '全部'}
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label={isEn ? 'Collapse sources panel' : '收起资料面板'}
                title={isEn ? 'Collapse sources' : '收起资料'}
                className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] hover:bg-[#F4F5F7] transition-colors cursor-pointer"
              >
                <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <ul
            data-testid="sources-left-rail-list"
            className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2 space-y-0.5"
          >
            {sources.map((src) => {
              const isSelected = sourceFilterId === src.id;
              const srcSlices = slices.filter((sl) => sl.sourceId === src.id);
              const isReslicing = reslicingSourceId === src.id;

              return (
                <li key={src.id} className="group flex items-start gap-1">
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    title={src.title}
                    onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
                    className={`flex-1 min-w-0 rounded-[6px] px-2.5 py-2 text-left transition-colors cursor-pointer border ${
                      isSelected
                        ? 'bg-[#EEF3FE] border-[#D8E5FD] text-[#1A4BE0]'
                        : 'bg-transparent border-transparent hover:bg-[#F4F5F7] text-[#232730]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p
                        title={src.title}
                        className={`flex-1 min-w-0 text-[12.5px] leading-[1.4] break-words [overflow-wrap:break-word] ${
                          isSelected
                            ? 'font-semibold text-[#1A4BE0]'
                            : 'font-normal text-[#111318]'
                        }`}
                      >
                        {src.title}
                      </p>
                      <span
                        className={`text-[11.5px] tabular-nums shrink-0 pt-0.5 ${
                          isSelected ? 'text-[#1A4BE0] font-semibold' : 'text-[#8A919E]'
                        }`}
                      >
                        {srcSlices.length}
                      </span>
                    </div>
                  </button>

                  {src.hasBlob && onResliceSource && (
                    <button
                      type="button"
                      disabled={Boolean(reslicingSourceId)}
                      onClick={() => onResliceSource(src.id)}
                      aria-label={
                        isEn ? `Re-extract ${src.title}` : `重新提取 ${src.title}`
                      }
                      title={
                        isReslicing
                          ? isEn
                            ? 'Re-extracting document…'
                            : '正在重新提取…'
                          : isEn
                            ? 'Re-extract document'
                            : '重新提取摘录'
                      }
                      className={`mt-1.5 h-7 w-7 rounded-[6px] shrink-0 inline-flex items-center justify-center text-[#5A606D] hover:text-[#1A4BE0] hover:bg-[#EEF3FE] disabled:opacity-45 cursor-pointer transition-opacity ${
                        isSelected || isReslicing
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                      }`}
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${isReslicing ? 'animate-spin text-[#1A4BE0]' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>

          <div
            data-testid="sources-left-rail-footer"
            className="px-4 py-3 border-t border-[#E8EAEE] text-[12px] text-[#5A606D] flex items-center justify-between gap-2 shrink-0 bg-[#FAFAFB]"
          >
            <span className="tabular-nums">
              {isEn
                ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'}`
                : `${sources.length} 份资料`}
            </span>
            <span className="tabular-nums">
              {isEn
                ? `${slices.length} ${slices.length === 1 ? 'excerpt' : 'excerpts'}`
                : `${slices.length} 条摘录`}
            </span>
          </div>
        </aside>
      )}

      {/* Mobile / Tablet Compact Source Strip */}
      <div
        aria-label={isEn ? 'Mobile source filter' : '移动端资料筛选'}
        className="lg:hidden flex items-center gap-1.5 overflow-x-auto fn-scroll p-1 rounded-[6px] bg-[#F4F5F7] border border-[#E8EAEE] shrink-0"
      >
        <button
          type="button"
          aria-pressed={sourceFilterId === null}
          onClick={() => onSelectSourceFilter(null)}
          className={`min-h-[32px] px-3 rounded-[4px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            sourceFilterId === null
              ? 'bg-[#EEF3FE] border border-[#D8E5FD] text-[#1A4BE0] font-semibold'
              : 'text-[#5A606D] hover:text-[#111318] font-medium'
          }`}
        >
          {isEn ? `All (${sources.length})` : `全部 (${sources.length})`}
        </button>

        {sources.map((src) => {
          const isSelected = sourceFilterId === src.id;
          const srcSlicesCount = slices.filter((sl) => sl.sourceId === src.id).length;
          return (
            <button
              key={src.id}
              type="button"
              title={src.title}
              aria-pressed={isSelected}
              onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
              className={`min-h-[32px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-[#EEF3FE] border border-[#D8E5FD] text-[#1A4BE0] font-semibold'
                  : 'text-[#111318] hover:bg-[#EFEFF2] font-medium'
              }`}
            >
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">
                {formatShortSourceNameForLocale(src.id, locale, src.title)}
              </span>
              <span
                className={`text-[11px] tabular-nums ${
                  isSelected ? 'text-[#1A4BE0]' : 'text-[#5A606D]'
                }`}
              >
                {srcSlicesCount}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}


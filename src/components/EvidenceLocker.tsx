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
      {/* Desktop v7 White-Paper Sources Rail (Full-Height Aligned, Fixed Header, Inner Scroll) */}
      {collapsed ? (
        <aside
          aria-label={isEn ? 'Sources' : '素材源'}
          data-testid="sources-left-rail"
          className="hidden lg:flex lg:w-[52px] lg:h-full min-h-0 shrink-0 flex-col items-center fn-paper-card rounded-[20px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] shadow-none overflow-hidden"
        >
          <div
            data-testid="sources-left-rail-header"
            className="p-2 border-b border-[rgba(29,37,48,0.08)] w-full flex justify-center shrink-0 bg-[#FFFFFF]"
          >
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label={isEn ? 'Expand sources panel' : '展开素材源面板'}
              title={isEn ? 'Expand sources' : '展开素材源'}
              className="h-8 w-8 rounded-[8px] inline-flex items-center justify-center text-[#4E5663] hover:text-[#1D2530] hover:bg-[#F6F5F1] transition-colors cursor-pointer"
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
                  className={`h-9 w-9 rounded-[10px] inline-flex items-center justify-center transition-colors cursor-pointer border shrink-0 ${
                    active
                      ? 'bg-[#F6F5F1] border-[rgba(29,37,48,0.12)] text-[#2C5877]'
                      : 'bg-transparent border-transparent text-[#4E5663] hover:text-[#1D2530] hover:bg-[#F6F5F1]'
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
          aria-label={isEn ? 'Sources' : '素材源'}
          data-testid="sources-left-rail"
          className="hidden lg:flex lg:w-[248px] xl:w-[300px] lg:h-full min-h-0 shrink-0 flex-col fn-paper-card rounded-[20px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] shadow-none overflow-hidden"
        >
          <div
            data-testid="sources-left-rail-header"
            className="px-4 py-3.5 flex items-center justify-between gap-2 border-b border-[rgba(29,37,48,0.08)] shrink-0 bg-[#FFFFFF]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[14px] font-semibold text-[#1D2530]">
                {isEn ? 'Sources' : '文献与素材'}
              </span>
              <span className="px-2.5 py-0.5 rounded-full bg-[#F6F5F1] font-mono text-[11.5px] font-medium text-[#4E5663] tabular-nums">
                {isEn ? `${sources.length}` : `${sources.length} 篇`}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {sourceFilterId && (
                <button
                  type="button"
                  onClick={() => onSelectSourceFilter(null)}
                  className="px-2 py-0.5 rounded-[6px] text-[11.5px] font-medium text-[#2C5877] hover:bg-[#F6F5F1] cursor-pointer transition-colors"
                >
                  {isEn ? 'All' : '全部'}
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label={isEn ? 'Collapse sources panel' : '收起素材源面板'}
                title={isEn ? 'Collapse sources' : '收起素材源'}
                className="h-7 w-7 rounded-[8px] inline-flex items-center justify-center text-[#4E5663] hover:text-[#1D2530] hover:bg-[#F6F5F1] transition-colors cursor-pointer"
              >
                <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <ul
            data-testid="sources-left-rail-list"
            className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2.5 space-y-1"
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
                    className={`flex-1 min-w-0 rounded-[12px] px-2.5 py-2 text-left transition-colors cursor-pointer border ${
                      isSelected
                        ? 'bg-[#F6F5F1] border-[rgba(29,37,48,0.12)] text-[#1D2530]'
                        : 'bg-transparent border-transparent hover:bg-[#F6F5F1] text-[#1D2530]'
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      <span
                        className={`w-[28px] h-[28px] rounded-[8px] flex items-center justify-center shrink-0 transition-colors ${
                          isSelected
                            ? 'bg-[#FFFFFF] text-[#2C5877] border border-[rgba(29,37,48,0.08)]'
                            : 'bg-[#F4F3EF] text-[#4E5663]'
                        }`}
                      >
                        {renderModalityLineIcon(src.modality, 'w-3.5 h-3.5')}
                      </span>
                      <p
                        title={src.title}
                        className={`flex-1 min-w-0 whitespace-normal break-words [overflow-wrap:break-word] leading-[1.38] text-[13.5px] pt-0.5 ${
                          isSelected
                            ? 'font-semibold text-[#1D2530]'
                            : 'font-medium text-[#1D2530]'
                        }`}
                      >
                        {src.title}
                      </p>
                      <span className="font-mono text-[12px] text-[#525A66] tabular-nums shrink-0 pt-0.5">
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
                        isEn ? `Re-slice ${src.title}` : `重新切片 ${src.title}`
                      }
                      title={
                        isReslicing
                          ? isEn
                            ? 'Re-slicing document…'
                            : '正在重新切片…'
                          : isEn
                            ? 'Re-slice document'
                            : '重新切片解析'
                      }
                      className={`mt-1.5 h-7 w-7 rounded-[8px] shrink-0 inline-flex items-center justify-center text-[#4E5663] hover:text-[#2C5877] hover:bg-[#F6F5F1] disabled:opacity-45 cursor-pointer transition-opacity ${
                        isSelected || isReslicing
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                      }`}
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${isReslicing ? 'animate-spin text-[#2C5877]' : ''}`}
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
            className="px-4 py-3 border-t border-[rgba(29,37,48,0.08)] text-[12px] font-mono text-[#525A66] flex items-center justify-between gap-2 shrink-0 bg-[#FFFFFF]"
          >
            <span className="tabular-nums">
              {isEn ? `${sources.length} sources` : `${sources.length} 份文献`}
            </span>
            <span className="tabular-nums">
              {isEn ? `${slices.length} slices` : `${slices.length} 条切片`}
            </span>
          </div>
        </aside>
      )}

      {/* Mobile / Tablet Compact Source Strip */}
      <div
        aria-label={isEn ? 'Mobile source filter' : '移动端素材源筛选'}
        className="lg:hidden flex items-center gap-1.5 overflow-x-auto fn-scroll p-1 rounded-[10px] lg-track shrink-0"
      >
        <button
          type="button"
          aria-pressed={sourceFilterId === null}
          onClick={() => onSelectSourceFilter(null)}
          className={`min-h-[32px] px-3 rounded-[8px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            sourceFilterId === null
              ? 'bg-[#1D2530] text-[#FFFFFF] font-semibold'
              : 'text-[#4E5663] hover:text-[#1D2530] font-medium'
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
              className={`min-h-[32px] px-2.5 rounded-[8px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-[#1D2530] text-[#FFFFFF] font-semibold'
                  : 'text-[#1D2530] hover:bg-[#EFECE5] font-medium'
              }`}
            >
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">
                {formatShortSourceNameForLocale(src.id, locale, src.title)}
              </span>
              <span
                className={`font-mono text-[11px] tabular-nums ${
                  isSelected ? 'text-[#E6E2D9]' : 'text-[#525A66]'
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


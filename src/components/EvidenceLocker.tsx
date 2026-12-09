import { PanelLeftClose, PanelLeftOpen, RefreshCw } from 'lucide-react';
import {
  SHORT_SOURCE_NAMES,
  type DataSlice,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import { resolveSourceParserProvenance } from '../domain/curationHelpers';
import {
  SHORT_SOURCE_NAMES_EN,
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

function formatCompactParserTag(raw: string | null, isEn: boolean): string | null {
  if (!raw) return null;
  if (raw === 'pp_structure_v3_gpu') return 'PP-GPU';
  if (raw === 'pp_structure_v3_remote') return 'PP-Remote';
  if (raw === 'pp_structure_v3_docker') return 'PP-Structure';
  if (raw === 'local_vlm_openai') return 'Local VLM';
  if (raw === 'host_cli_vision') return 'CLI Vision';
  if (raw === 'builtin_local') return isEn ? 'Local' : '本地解析';
  if (raw === 'hybrid_vlm') return 'Hybrid VLM';
  return raw;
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
      {/* Desktop Warm-Paper Sources Rail (Full-Height Aligned, Fixed Header, Inner Scroll) */}
      {collapsed ? (
        <aside
          aria-label={isEn ? 'Sources' : '素材源'}
          data-testid="sources-left-rail"
          className="hidden lg:flex lg:w-[52px] lg:h-full min-h-0 shrink-0 flex-col items-center fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] overflow-hidden"
        >
          <div
            data-testid="sources-left-rail-header"
            className="p-2 border-b border-[#ECE7DC] w-full flex justify-center shrink-0"
          >
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label={isEn ? 'Expand sources panel' : '展开素材源面板'}
              title={isEn ? 'Expand sources' : '展开素材源'}
              className="h-8 w-8 rounded-[8px] inline-flex items-center justify-center text-[#525A66] hover:text-[#1D2530] hover:bg-[#F3F1EC] transition-colors cursor-pointer"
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
                  className={`h-9 w-9 rounded-[8px] inline-flex items-center justify-center transition-colors cursor-pointer border shrink-0 ${
                    active
                      ? 'bg-[#EBF1F5] border-[#2C5877]'
                      : 'border-transparent hover:bg-[#F3F1EC]'
                  } ${!inScope && !active ? 'opacity-45 hover:opacity-95' : ''}`}
                >
                  <ModalityVisualIcon kind={src.modality} size="sm" decorative />
                </button>
              );
            })}
          </div>
        </aside>
      ) : (
        <aside
          aria-label={isEn ? 'Sources' : '素材源'}
          data-testid="sources-left-rail"
          className="hidden lg:flex lg:w-[268px] xl:w-[276px] lg:h-full min-h-0 shrink-0 flex-col fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] overflow-hidden"
        >
          <div
            data-testid="sources-left-rail-header"
            className="px-3.5 py-3 flex items-center justify-between gap-2 border-b border-[#ECE7DC] shrink-0 bg-[#FBFAF7]"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="lg-eyebrow text-[#1C1B18]">
                {isEn ? 'Sources' : '文献与素材'}
              </span>
              <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
                ({sources.length})
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {sourceFilterId && (
                <button
                  type="button"
                  onClick={() => onSelectSourceFilter(null)}
                  className="px-2 py-0.5 rounded-[6px] text-[11.5px] font-medium text-[#2C5877] hover:bg-[#EBF1F5] cursor-pointer transition-colors"
                >
                  {isEn ? 'All' : '全部'}
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label={isEn ? 'Collapse sources panel' : '收起素材源面板'}
                title={isEn ? 'Collapse sources' : '收起素材源'}
                className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[#525A66] hover:text-[#1D2530] hover:bg-[#F3F1EC] transition-colors cursor-pointer"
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
              const inScopeCount = srcSlices.filter((sl) => sl.focused).length;
              const dimmed = inScopeCount === 0 && !isSelected && srcSlices.length > 0;
              const isReslicing = reslicingSourceId === src.id;
              const parserTag = formatCompactParserTag(
                resolveSourceParserProvenance(src.id, slices),
                isEn,
              );
              const presetShortName = isEn
                ? SHORT_SOURCE_NAMES_EN[src.id]
                : SHORT_SOURCE_NAMES[src.id];
              const displayTitle = presetShortName ?? src.title;

              return (
                <li key={src.id} className="group flex items-start gap-1">
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    title={src.title}
                    onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
                    className={`flex-1 min-w-0 rounded-[10px] px-2.5 py-2 text-left transition-colors cursor-pointer border ${
                      isSelected
                        ? 'bg-[#EBF1F5] border-[#2C5877]/45 text-[#1C1B18]'
                        : 'bg-transparent border-transparent hover:bg-[#F3F1EC]'
                    } ${dimmed ? 'opacity-55 hover:opacity-95' : ''}`}
                  >
                    <div className="flex items-start gap-2">
                      <div className="pt-0.5 shrink-0">
                        <ModalityVisualIcon kind={src.modality} size="xs" decorative />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <p
                          title={src.title}
                          className={`text-[13px] leading-[1.35] line-clamp-2 break-words ${
                            isSelected
                              ? 'font-semibold text-[#1C1B18]'
                              : 'font-medium text-[#1C1B18]'
                          }`}
                        >
                          {displayTitle}
                        </p>
                        <div className="flex items-center justify-between gap-1.5 text-[11px] font-mono text-[#6B665E]">
                          <span className="tabular-nums">
                            {isEn
                              ? `${srcSlices.length} slices`
                              : `${srcSlices.length} 条切片`}
                          </span>
                          {parserTag && (
                            <span
                              data-testid={`source-parser-status-${src.id}`}
                              className="px-1.5 py-0.25 rounded-[5px] bg-[#F3F1EC] text-[#525A66] text-[10px] truncate max-w-[100px]"
                            >
                              {parserTag}
                            </span>
                          )}
                        </div>
                      </div>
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
                      className={`mt-1.5 h-7 w-7 rounded-[6px] shrink-0 inline-flex items-center justify-center text-[#525A66] hover:text-[#2C5877] hover:bg-[#F3F1EC] disabled:opacity-45 cursor-pointer transition-opacity ${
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
            className="px-3.5 py-2.5 border-t border-[#ECE7DC] text-[11.5px] font-mono text-[#6B665E] flex items-center justify-between gap-2 shrink-0 bg-[#FBFAF7]"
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
        className="lg:hidden flex items-center gap-1.5 overflow-x-auto fn-scroll p-1 rounded-[8px] lg-track shrink-0"
      >
        <button
          type="button"
          aria-pressed={sourceFilterId === null}
          onClick={() => onSelectSourceFilter(null)}
          className={`min-h-[32px] px-3 rounded-[6px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            sourceFilterId === null
              ? 'lg-pill-active font-semibold'
              : 'text-[#525A66] font-medium'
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
              className={`min-h-[32px] px-2.5 rounded-[6px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                isSelected
                  ? 'lg-pill-active font-semibold'
                  : 'text-[#1D2530] font-medium'
              }`}
            >
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">
                {formatShortSourceNameForLocale(src.id, locale, src.title)}
              </span>
              <span className="font-mono text-[11px] text-[#525A66] tabular-nums">
                {srcSlicesCount}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

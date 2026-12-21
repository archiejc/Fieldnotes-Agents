import { useState } from 'react';
import { FileText, Film, Image as ImageIcon, Mic, PanelLeftClose, PanelLeftOpen, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { type DataSlice, type ProjectSource, type SourceModality } from '../domain/data';
import type { TrashedSourceItem } from '../domain/apiTypes';
import { formatShortSourceNameForLocale, useLocale } from '../domain/i18n';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { StageFooterBar } from './stageSharedUi';

interface EvidenceLockerProps {
  sources: ProjectSource[];
  slices: DataSlice[];
  sourceFilterId: string | null;
  collapsed: boolean;
  reslicingSourceId?: string | null;
  trashedSources?: TrashedSourceItem[];
  deletingSourceId?: string | null;
  restoringSourceId?: string | null;
  emptyingTrash?: boolean;
  onResliceSource?: (sourceId: string) => void;
  onDeleteSource?: (sourceId: string) => void | Promise<void>;
  onRestoreSource?: (sourceId: string) => void | Promise<void>;
  onPermanentDeleteSource?: (sourceId: string) => void | Promise<void>;
  onEmptyTrash?: () => void | Promise<void>;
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
const ICON_BTN_CLS = 'rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer';
const RAIL_ASIDE_CLS = 'hidden lg:flex lg:h-full lg:min-h-0 shrink-0 flex-col rounded-none bg-[var(--rail-bg)] border-0 lg:border-r lg:border-[var(--border)] shadow-none overflow-hidden';
const MOB_CHIP_BASE = 'min-h-[32px] rounded-[4px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer';
const RESLICE_ICON_CLS = 'mt-1.5 h-7 w-7 rounded-[6px] shrink-0 inline-flex items-center justify-center text-[var(--ink-secondary)]'
  + ' hover:text-[var(--accent-text)] hover:bg-[var(--accent-tint)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer transition-opacity';
const DELETE_ICON_CLS = 'mt-1.5 h-7 w-7 rounded-[6px] shrink-0 inline-flex items-center justify-center text-[var(--ink-secondary)]'
  + ' hover:text-[var(--danger-text)] hover:bg-[var(--danger-tint)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer transition-opacity';

export function EvidenceLocker({
  sources,
  slices,
  sourceFilterId,
  collapsed,
  reslicingSourceId = null,
  trashedSources = [],
  deletingSourceId = null,
  restoringSourceId = null,
  emptyingTrash = false,
  onResliceSource,
  onDeleteSource,
  onRestoreSource,
  onPermanentDeleteSource,
  onEmptyTrash,
  onSelectSourceFilter,
  onToggleCollapsed,
}: EvidenceLockerProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [confirmDeleteSourceId, setConfirmDeleteSourceId] = useState<string | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [confirmPermanentDeleteId, setConfirmPermanentDeleteId] = useState<string | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const countBySource = (id: string) => slices.filter((sl) => sl.sourceId === id).length;

  return (
    <>
      <aside aria-label={isEn ? 'Sources' : '研究资料'} data-testid="sources-left-rail"
        className={`${RAIL_ASIDE_CLS} ${collapsed ? 'lg:w-[52px] items-center' : 'w-full lg:w-[244px] xl:w-[264px]'}`}>
        <div data-testid="sources-left-rail-header"
          className={`border-b border-[var(--border)] shrink-0 bg-[var(--rail-bg)] ${collapsed ? 'p-2 w-full flex justify-center' : 'px-4 py-3.5 flex items-center justify-between gap-2'}`}>
          {collapsed ? (
            <button type="button" onClick={onToggleCollapsed} aria-label={isEn ? 'Expand sources panel' : '展开资料面板'}
              title={isEn ? 'Expand sources' : '展开资料'} className={`h-8 w-8 ${ICON_BTN_CLS}`}>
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
                  <button type="button" onClick={() => onSelectSourceFilter(null)}
                    className="px-2 py-0.5 rounded-[6px] text-[11.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-tint)] cursor-pointer">
                    {isEn ? 'All' : '全部'}
                  </button>
                )}
                <button type="button" onClick={onToggleCollapsed} aria-label={isEn ? 'Collapse sources panel' : '收起资料面板'}
                  title={isEn ? 'Collapse sources' : '收起资料'} className={`h-7 w-7 ${ICON_BTN_CLS}`}>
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
              const cls = active ? SELECTED_CLS : 'bg-transparent border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)]';
              return (
                <button key={src.id} type="button" aria-pressed={active} onClick={() => onSelectSourceFilter(active ? null : src.id)}
                  aria-label={isEn ? `Filter by ${src.title}` : `按 ${src.title} 筛选`} title={src.title}
                  className={`h-9 w-9 rounded-[6px] inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 border ${cls}`}>
                  <Icon className="w-4 h-4" aria-hidden="true" />
                </button>);
            })}
          </div>
        ) : (
          <>
            <ul data-testid="sources-left-rail-list" className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2 space-y-0.5">
              {sources.map((src) => {
                const isSelected = sourceFilterId === src.id;
                const isReslicing = reslicingSourceId === src.id;
                const isDeleting = deletingSourceId === src.id;
                const confirmingDelete = confirmDeleteSourceId === src.id;
                const sliceCount = countBySource(src.id);
                const rowCls = isSelected ? SELECTED_CLS : 'bg-transparent border-transparent hover:bg-[var(--subtle)] text-[var(--ink-body)]';
                return (
                  <li key={src.id} className="space-y-1">
                    <div className="group flex items-start gap-0.5">
                      <button type="button" aria-pressed={isSelected} title={src.title} onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
                        className={`flex-1 min-w-0 rounded-[6px] px-2.5 py-2 text-left transition-colors cursor-pointer border ${rowCls}`}>
                        <div className="flex items-start justify-between gap-2">
                          <p title={src.title} className={`flex-1 min-w-0 text-[12.5px] leading-[1.4] break-words ${
                            isSelected ? 'font-semibold text-[var(--accent-text)]' : 'font-normal text-[var(--ink)]'}`}>
                            {src.title}
                          </p>
                          <span className={`text-[11.5px] tabular-nums shrink-0 pt-0.5 ${isSelected ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-faint)]'}`}>
                            {sliceCount}
                          </span>
                        </div>
                      </button>
                      {src.hasBlob && onResliceSource && (
                        <button type="button" disabled={Boolean(reslicingSourceId)} onClick={() => onResliceSource(src.id)} aria-label={isEn ? `Re-extract ${src.title}` : `重新提取 ${src.title}`}
                          title={isReslicing ? (isEn ? 'Re-extracting document…' : '正在重新提取…') : (isEn ? 'Re-extract document' : '重新提取摘录')}
                          className={`${RESLICE_ICON_CLS} ${isSelected || isReslicing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`}>
                          <RefreshCw className={`w-3.5 h-3.5 ${isReslicing ? 'animate-spin text-[var(--accent-text)]' : ''}`} aria-hidden="true" />
                        </button>
                      )}
                      {onDeleteSource && (
                        <button
                          type="button"
                          data-testid={`delete-source-btn-${src.id}`}
                          disabled={Boolean(deletingSourceId)}
                          onClick={() => setConfirmDeleteSourceId(confirmingDelete ? null : src.id)}
                          aria-label={isEn ? `Delete ${src.title}` : `删除 ${src.title}`}
                          title={isEn ? 'Delete source (restorable from Trash)' : '移入回收站（可随时恢复）'}
                          className={`${DELETE_ICON_CLS} ${isSelected || confirmingDelete || isDeleting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    {confirmingDelete && onDeleteSource && (
                      <div
                        role="alertdialog"
                        aria-label={isEn ? `Confirm delete ${src.title}` : `确认删除 ${src.title}`}
                        data-testid={`delete-source-confirm-${src.id}`}
                        className="mx-1 rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-2.5 space-y-2"
                      >
                        <p className="text-[11.5px] leading-snug text-[var(--ink)]">
                          {isEn
                            ? `Removes this source and ${sliceCount} excerpt${sliceCount === 1 ? '' : 's'}. You can restore it anytime from Trash.`
                            : `将移除此资料及 ${sliceCount} 条摘录，可在回收站随时恢复`}
                        </p>
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => setConfirmDeleteSourceId(null)}
                            className="h-7 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink-secondary)] cursor-pointer"
                          >
                            {isEn ? 'Cancel' : '取消'}
                          </button>
                          <button
                            type="button"
                            data-testid={`delete-source-confirm-btn-${src.id}`}
                            disabled={isDeleting}
                            onClick={() => {
                              setConfirmDeleteSourceId(null);
                              void onDeleteSource(src.id);
                            }}
                            className="h-7 px-2.5 rounded-[6px] bg-[var(--danger)] hover:opacity-90 text-[#FFFFFF] text-[11.5px] font-semibold cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                          >
                            {isDeleting ? (isEn ? 'Removing…' : '移除中…') : (isEn ? 'Delete' : '移入回收站')}
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {(trashedSources.length > 0 || trashOpen) && (
              <div className="border-t border-[var(--border)] bg-[var(--rail-bg)] shrink-0">
                <button
                  type="button"
                  data-testid="source-trash-toggle"
                  aria-expanded={trashOpen}
                  onClick={() => {
                    setTrashOpen((v) => !v);
                    setConfirmPermanentDeleteId(null);
                    setConfirmEmptyTrash(false);
                  }}
                  className="w-full px-4 py-2.5 flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isEn ? 'Trash' : '回收站'}</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded-[4px] bg-[var(--subtle)] text-[11px] font-semibold text-[var(--ink-secondary)] tabular-nums">
                    {trashedSources.length}
                  </span>
                </button>
                {trashOpen && (
                  <div
                    data-testid="source-trash-panel"
                    className="max-h-[240px] overflow-y-auto fn-scroll border-t border-[var(--border-subtle)] p-2 space-y-2 bg-[var(--surface)]"
                  >
                    {trashedSources.length === 0 ? (
                      <p className="px-2 py-2 text-[11.5px] text-[var(--ink-secondary)]">
                        {isEn ? 'Trash is empty.' : '回收站为空'}
                      </p>
                    ) : (
                      <>
                        <ul className="space-y-1.5">
                          {trashedSources.map((item) => {
                            const isRestoring = restoringSourceId === item.id;
                            const isPermDeleting = deletingSourceId === item.id;
                            const confirmingPerm = confirmPermanentDeleteId === item.id;
                            return (
                              <li key={item.id} className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] p-2 space-y-1.5">
                                <div className="flex items-start justify-between gap-2">
                                  <p className="text-[12px] font-medium text-[var(--ink)] leading-snug break-words min-w-0 flex-1">
                                    {item.title}
                                  </p>
                                  <span className="text-[11px] text-[var(--ink-faint)] tabular-nums shrink-0">
                                    {isEn ? `${item.sliceCount}` : `${item.sliceCount} 条`}
                                  </span>
                                </div>
                                {confirmingPerm ? (
                                  <div
                                    data-testid={`trash-permanent-confirm-${item.id}`}
                                    className="rounded-[6px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-2 space-y-1.5"
                                  >
                                    <p className="text-[11px] text-[var(--danger-text)]">
                                      {isEn ? 'Permanently delete? This cannot be undone.' : '永久删除后无法恢复，确定继续？'}
                                    </p>
                                    <div className="flex items-center justify-end gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => setConfirmPermanentDeleteId(null)}
                                        className="h-6 px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[11px] text-[var(--ink-secondary)] cursor-pointer"
                                      >
                                        {isEn ? 'Cancel' : '取消'}
                                      </button>
                                      <button
                                        type="button"
                                        data-testid={`trash-permanent-confirm-btn-${item.id}`}
                                        disabled={isPermDeleting}
                                        onClick={() => {
                                          setConfirmPermanentDeleteId(null);
                                          void onPermanentDeleteSource?.(item.id);
                                        }}
                                        className="h-6 px-2 rounded-[6px] bg-[var(--danger)] text-[#FFFFFF] text-[11px] font-semibold cursor-pointer"
                                      >
                                        {isEn ? 'Delete permanently' : '永久删除'}
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-end gap-1.5">
                                    {onRestoreSource && (
                                      <button
                                        type="button"
                                        data-testid={`trash-restore-${item.id}`}
                                        disabled={Boolean(restoringSourceId) || emptyingTrash}
                                        onClick={() => void onRestoreSource(item.id)}
                                        className="h-6 px-2 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[11px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer hover:bg-[var(--accent-border)]/70 disabled:opacity-60"
                                      >
                                        <RotateCcw className="w-3 h-3" aria-hidden="true" />
                                        <span>{isRestoring ? (isEn ? 'Restoring…' : '恢复中…') : (isEn ? 'Restore' : '恢复')}</span>
                                      </button>
                                    )}
                                    {onPermanentDeleteSource && (
                                      <button
                                        type="button"
                                        data-testid={`trash-permanent-delete-${item.id}`}
                                        disabled={Boolean(deletingSourceId) || emptyingTrash}
                                        onClick={() => setConfirmPermanentDeleteId(item.id)}
                                        className="h-6 px-2 rounded-[6px] border border-[var(--danger-border)] bg-[var(--surface)] text-[11px] font-medium text-[var(--danger-text)] hover:bg-[var(--danger-tint)] cursor-pointer disabled:opacity-60"
                                      >
                                        {isEn ? 'Delete permanently' : '永久删除'}
                                      </button>
                                    )}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                        {onEmptyTrash && (
                          confirmEmptyTrash ? (
                            <div
                              data-testid="trash-empty-confirm"
                              className="rounded-[6px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-2 space-y-1.5"
                            >
                              <p className="text-[11px] text-[var(--danger-text)] tabular-nums">
                                {isEn
                                  ? `Permanently clear all ${trashedSources.length} item${trashedSources.length === 1 ? '' : 's'}?`
                                  : `确定永久清空全部 ${trashedSources.length} 份已删资料？`}
                              </p>
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setConfirmEmptyTrash(false)}
                                  className="h-6 px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[11px] text-[var(--ink-secondary)] cursor-pointer"
                                >
                                  {isEn ? 'Cancel' : '取消'}
                                </button>
                                <button
                                  type="button"
                                  data-testid="trash-empty-confirm-btn"
                                  disabled={emptyingTrash}
                                  onClick={() => {
                                    setConfirmEmptyTrash(false);
                                    void onEmptyTrash();
                                  }}
                                  className="h-6 px-2 rounded-[6px] bg-[var(--danger)] text-[#FFFFFF] text-[11px] font-semibold cursor-pointer"
                                >
                                  {emptyingTrash ? (isEn ? 'Clearing…' : '清空中…') : (isEn ? 'Empty trash' : '清空回收站')}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid="trash-empty-btn"
                              disabled={emptyingTrash}
                              onClick={() => setConfirmEmptyTrash(true)}
                              className="w-full h-7 rounded-[6px] border border-[var(--danger-border)] bg-[var(--surface)] hover:bg-[var(--danger-tint)] text-[11.5px] font-medium text-[var(--danger-text)] cursor-pointer transition-colors"
                            >
                              {isEn ? 'Empty trash' : '清空回收站'}
                            </button>
                          )
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
            <StageFooterBar testId="sources-left-rail-footer" className="px-4 py-3 bg-[var(--rail-bg)]"
              left={isEn ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'}` : `${sources.length} 份资料`}
              right={isEn ? `${slices.length} ${slices.length === 1 ? 'excerpt' : 'excerpts'}` : `${slices.length} 条摘录`} />
          </>
        )}
      </aside>

      <div aria-label={isEn ? 'Mobile source filter' : '移动端资料筛选'}
        className="lg:hidden flex items-center gap-1.5 overflow-x-auto fn-scroll p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] shrink-0">
        <button type="button" aria-pressed={sourceFilterId === null} onClick={() => onSelectSourceFilter(null)}
          className={`${MOB_CHIP_BASE} px-3 ${sourceFilterId === null ? `${SELECTED_CLS} border font-semibold` : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'}`}>
          {isEn ? `All (${sources.length})` : `全部 (${sources.length})`}
        </button>
        {sources.map((src) => {
          const isSelected = sourceFilterId === src.id;
          return (
            <button key={src.id} type="button" title={src.title} aria-pressed={isSelected} onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
              className={`${MOB_CHIP_BASE} px-2.5 inline-flex items-center gap-1.5 ${
                isSelected ? `${SELECTED_CLS} border font-semibold` : 'text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'
              }`}>
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">{formatShortSourceNameForLocale(src, locale)}</span>
              <span className={`text-[11px] tabular-nums ${isSelected ? 'text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'}`}>{countBySource(src.id)}</span>
            </button>);
        })}
      </div>
    </>);
}

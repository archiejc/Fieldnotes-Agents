import {
  CheckSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Square,
} from 'lucide-react';
import type {
  DataSlice,
  ProjectSource,
  SourceModality,
  SourcesSubPageId,
} from '../domain/data';
import { ModalityVisualIcon } from './ModalityVisualIcon';

interface EvidenceLockerProps {
  sources: ProjectSource[];
  slices: DataSlice[];
  sourcesSubPage: SourcesSubPageId;
  sourceFilterId: string | null;
  collapsed: boolean;
  onSelectSourceFilter: (sourceId: string | null) => void;
  onToggleSourceIncluded: (sourceId: string) => void;
  onToggleSelectAll: (focused: boolean) => void;
  onToggleCollapsed: () => void;
}

export const MODALITY_SHORT: Record<SourceModality, string> = {
  pdf: 'PDF',
  transcript: 'TXT',
  audio: 'MP3',
  image: 'IMG',
};

export function EvidenceLocker({
  sources,
  slices,
  sourcesSubPage,
  sourceFilterId,
  collapsed,
  onSelectSourceFilter,
  onToggleSourceIncluded,
  onToggleSelectAll,
  onToggleCollapsed,
}: EvidenceLockerProps) {
  const allSelected = slices.length > 0 && slices.every((sl) => sl.focused);

  return (
    <>
      {/* Desktop Source Materials Sidebar matching Variation 5 */}
      {collapsed ? (
        <aside
          aria-label="Source Materials"
          className="hidden lg:flex w-[56px] shrink-0 flex-col items-center gap-2.5 self-start pt-1"
        >
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label="Expand sources panel"
            title="Expand sources panel"
            className="h-9 w-9 rounded-xl bg-[var(--surface)] border border-[var(--border)] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] transition-colors cursor-pointer"
          >
            <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
          </button>

          {sources.map((src) => {
            const active = sourceFilterId === src.id;
            return (
              <button
                key={src.id}
                type="button"
                onClick={() => onSelectSourceFilter(active ? null : src.id)}
                aria-label={`Open curation page for ${src.title}`}
                title={src.title}
                className={`h-10 w-10 rounded-xl bg-[var(--surface)] border inline-flex items-center justify-center transition-all cursor-pointer ${
                  active
                    ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/25'
                    : 'border-[var(--border)] hover:border-[var(--ink-muted)]'
                } ${!src.included ? 'opacity-45' : ''}`}
              >
                <ModalityVisualIcon kind={src.modality} size="sm" decorative />
              </button>
            );
          })}
        </aside>
      ) : (
        <aside
          aria-label="Source Materials"
          className="hidden lg:flex lg:w-[280px] shrink-0 flex-col gap-3 lg:max-h-full lg:overflow-y-auto no-scrollbar pr-1"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
              Source Materials
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onToggleSelectAll(!allSelected)}
                className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] transition-colors cursor-pointer"
              >
                {allSelected ? (
                  <CheckSquare className="w-3.5 h-3.5 text-[var(--accent)]" aria-hidden="true" />
                ) : (
                  <Square className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Select all</span>
              </button>

              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label="Collapse sources panel"
                title="Collapse sources panel"
                className="h-7 w-7 rounded-lg inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer"
              >
                <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {sourcesSubPage !== 'curation' && (
            <button
              type="button"
              onClick={() => onSelectSourceFilter(null)}
              className="self-start text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
            >
              ← View all in Curation Stage
            </button>
          )}

          <ul className="space-y-2 pt-0.5">
            {sources.map((src) => {
              const isFiltered =
                sourceFilterId === src.id ||
                (sourceFilterId === null &&
                  sourcesSubPage === src.modality &&
                  sources.filter((s) => s.modality === src.modality).length === 1);
              const srcSlices = slices.filter((sl) => sl.sourceId === src.id);
              const focusedInSrc = srcSlices.filter((sl) => sl.focused).length;

              return (
                <li
                  key={src.id}
                  className={`rounded-xl bg-[var(--surface)] border p-3 flex items-center gap-3 transition-all duration-200 hover:-translate-y-0.5 ${
                    isFiltered
                      ? 'border-[var(--accent)] shadow-xs'
                      : 'border-[var(--border)] hover:border-[var(--ink-muted)]'
                  } ${!src.included ? 'opacity-45' : ''}`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectSourceFilter(sourceFilterId === src.id ? null : src.id)}
                    className="flex-1 min-w-0 text-left flex items-center gap-3 cursor-pointer"
                  >
                    <ModalityVisualIcon kind={src.modality} size="sm" decorative />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="text-[13px] font-semibold leading-snug text-[var(--ink)] truncate">
                        {src.title}
                      </p>
                      <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                        <span>
                          {focusedInSrc === srcSlices.length
                            ? `${srcSlices.length} slices`
                            : `${focusedInSrc}/${srcSlices.length} slices`}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{MODALITY_SHORT[src.modality]}</span>
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => onToggleSourceIncluded(src.id)}
                    aria-label={`${src.included ? 'Deselect' : 'Select'} ${src.title}`}
                    className="p-1 text-[var(--ink-muted)] hover:text-[var(--accent)] shrink-0 cursor-pointer"
                  >
                    {src.included ? (
                      <CheckSquare className="w-4 h-4 text-[var(--accent)]" aria-hidden="true" />
                    ) : (
                      <Square className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>
      )}

      {/* Mobile / Tablet Compact Source Filter Strip */}
      <div
        aria-label="Mobile Sources Filter"
        className="lg:hidden flex items-center gap-2 overflow-x-auto no-scrollbar pb-1"
      >
        <button
          type="button"
          onClick={() => onSelectSourceFilter(null)}
          className={`min-h-[38px] px-3.5 rounded-full border text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            sourcesSubPage === 'curation' && sourceFilterId === null
              ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold'
              : 'bg-[var(--surface)] text-[var(--ink-muted)] border-[var(--border)] font-medium'
          }`}
        >
          Curation Stage ({sources.length})
        </button>

        {sources.map((src) => {
          const isSelected = sourceFilterId === src.id;
          return (
            <button
              key={src.id}
              type="button"
              onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
              className={`min-h-[38px] px-3 rounded-full border inline-flex items-center gap-2 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold'
                  : 'bg-[var(--surface)] text-[var(--ink)] border-[var(--border)] font-medium'
              } ${!src.included ? 'opacity-45' : ''}`}
            >
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">{src.title}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

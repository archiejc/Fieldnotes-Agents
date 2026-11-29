import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import {
  formatShortSourceName,
  type DataSlice,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import { ModalityVisualIcon } from './ModalityVisualIcon';

interface EvidenceLockerProps {
  sources: ProjectSource[];
  slices: DataSlice[];
  sourceFilterId: string | null;
  collapsed: boolean;
  onSelectSourceFilter: (sourceId: string | null) => void;
  onToggleCollapsed: () => void;
}

export const MODALITY_SHORT: Record<SourceModality, string> = {
  document: 'Doc',
  audio: 'Audio',
  image: 'Photo',
  video: 'Video',
};

export function EvidenceLocker({
  sources,
  slices,
  sourceFilterId,
  collapsed,
  onSelectSourceFilter,
  onToggleCollapsed,
}: EvidenceLockerProps) {
  return (
    <>
      {/* Desktop Source Materials Filter Sidebar */}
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
            const inScope = slices.some((sl) => sl.sourceId === src.id && sl.focused);
            return (
              <button
                key={src.id}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectSourceFilter(active ? null : src.id)}
                aria-label={`Filter by ${src.title}`}
                title={src.title}
                className={`h-10 w-10 rounded-xl bg-[var(--surface)] border inline-flex items-center justify-center transition-all cursor-pointer ${
                  active
                    ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/25'
                    : 'border-[var(--border)] hover:border-[var(--ink-muted)]'
                } ${!inScope && !active ? 'opacity-45 hover:opacity-100' : ''}`}
              >
                <ModalityVisualIcon kind={src.modality} size="sm" decorative />
              </button>
            );
          })}
        </aside>
      ) : (
        <aside
          aria-label="Source Materials"
          className="hidden lg:flex lg:w-[272px] shrink-0 flex-col gap-3 lg:max-h-full lg:overflow-y-auto no-scrollbar pr-1"
        >
          <div className="rounded-xl bg-[var(--subtle)] border border-[var(--border)] px-3 py-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                Sources
              </span>
              <span className="font-mono text-[11.5px] font-semibold text-[var(--ink)] tabular-nums">
                {sources.length}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {sourceFilterId && (
                <button
                  type="button"
                  onClick={() => onSelectSourceFilter(null)}
                  className="text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                >
                  All
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label="Collapse sources panel"
                title="Collapse sources panel"
                className="h-7 w-7 rounded-lg inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--surface)] transition-colors cursor-pointer"
              >
                <PanelLeftClose className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <ul className="space-y-2 pt-0.5">
            {sources.map((src) => {
              const isSelected = sourceFilterId === src.id;
              const srcSlices = slices.filter((sl) => sl.sourceId === src.id);
              const inScopeCount = srcSlices.filter((sl) => sl.focused).length;
              const dimmed = inScopeCount === 0 && !isSelected;

              return (
                <li key={src.id}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    title={src.title}
                    onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
                    className={`w-full rounded-xl bg-[var(--surface)] border p-3 text-left flex items-center gap-3 transition-all duration-150 cursor-pointer ${
                      isSelected
                        ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]/30 shadow-xs'
                        : 'border-[var(--border)] hover:border-[var(--ink-muted)]'
                    } ${dimmed ? 'opacity-45 hover:opacity-100' : ''}`}
                  >
                    <ModalityVisualIcon kind={src.modality} size="sm" decorative />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="text-[13px] font-semibold leading-snug text-[var(--ink)] truncate">
                        {formatShortSourceName(src.title)}
                      </p>
                      <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                        <span>{MODALITY_SHORT[src.modality]}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {inScopeCount === srcSlices.length
                            ? `${srcSlices.length} ${srcSlices.length === 1 ? 'slice' : 'slices'}`
                            : `${inScopeCount}/${srcSlices.length} in scope`}
                        </span>
                      </div>
                    </div>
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
          aria-pressed={sourceFilterId === null}
          onClick={() => onSelectSourceFilter(null)}
          className={`min-h-[36px] px-3.5 rounded-full border text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
            sourceFilterId === null
              ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold'
              : 'bg-[var(--surface)] text-[var(--ink-muted)] border-[var(--border)] font-medium'
          }`}
        >
          All files ({sources.length})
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
              className={`min-h-[36px] px-3 rounded-full border inline-flex items-center gap-2 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold'
                  : 'bg-[var(--surface)] text-[var(--ink)] border-[var(--border)] font-medium'
              } ${!inScope && !isSelected ? 'opacity-45' : ''}`}
            >
              <ModalityVisualIcon kind={src.modality} size="xs" decorative />
              <span className="max-w-[140px] truncate">{formatShortSourceName(src.title)}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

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
      {/* Desktop Liquid Glass Sources Sheet */}
      {collapsed ? (
        <aside
          aria-label="Source Materials"
          className="hidden lg:flex shrink-0 flex-col items-center gap-1.5 self-start lg-card rounded-[22px] p-2"
        >
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label="Expand sources panel"
            title="Expand sources"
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
                aria-label={`Filter by ${src.title}`}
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
          aria-label="Source Materials"
          className="hidden lg:flex lg:w-[248px] shrink-0 flex-col gap-2 self-start lg:max-h-full lg:overflow-y-auto no-scrollbar lg-card rounded-[24px] p-3"
        >
          <div className="px-2 py-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="lg-eyebrow">Sources</span>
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
                  All
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCollapsed}
                aria-label="Collapse sources panel"
                title="Collapse sources"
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

              return (
                <li key={src.id}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    title={src.title}
                    onClick={() => onSelectSourceFilter(isSelected ? null : src.id)}
                    className={`w-full rounded-2xl px-2.5 py-2 text-left flex items-center justify-between gap-2.5 transition-all duration-150 cursor-pointer ${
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
                        {formatShortSourceName(src.title)}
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
                </li>
              );
            })}
          </ul>
        </aside>
      )}

      {/* Mobile / Tablet Compact Liquid Glass Source Strip */}
      <div
        aria-label="Mobile Sources Filter"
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
          All ({sources.length})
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
              <span className="max-w-[136px] truncate">{formatShortSourceName(src.title)}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

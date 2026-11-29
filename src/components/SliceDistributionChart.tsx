import {
  MODALITY_CURATION_META,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import type {
  DistributionClusterItem,
  DistributionMode,
  SliceDistributionResult,
} from '../domain/distribution';
import { ModalityVisualIcon } from './ModalityVisualIcon';

interface SliceDistributionChartProps {
  distribution: SliceDistributionResult;
  mode: DistributionMode;
  modalityScope?: SourceModality | null;
  selectedEntityId: string | null;
  activeViewTheme: SliceFocusThemeId;
  onChangeMode: (mode: DistributionMode) => void;
  onSelectEntityCluster: (entityId: string | null) => void;
  onSelectThemeCluster: (themeId: SliceFocusThemeId) => void;
}

const MODALITY_BAR_STYLE: Record<
  SourceModality,
  { label: string; shortLabel: string; fillClass: string }
> = {
  pdf: {
    label: 'PDF',
    shortLabel: 'PDF',
    fillClass: 'bg-[#007AFF] dark:bg-[#0A84FF]',
  },
  transcript: {
    label: 'Transcript',
    shortLabel: 'TXT',
    fillClass: 'bg-[#30B0C7] dark:bg-[#5AC8FA]',
  },
  audio: {
    label: 'MP3 Audio',
    shortLabel: 'MP3',
    fillClass: 'bg-[#FF9500] dark:bg-[#FF9F0A]',
  },
  image: {
    label: 'Photo',
    shortLabel: 'IMG',
    fillClass: 'bg-[#34C759] dark:bg-[#30D158]',
  },
};

const LEGEND_MODALITIES: ReadonlyArray<SourceModality> = [
  'pdf',
  'transcript',
  'audio',
  'image',
];

export function SliceDistributionChart({
  distribution,
  mode,
  modalityScope = null,
  selectedEntityId,
  activeViewTheme,
  onChangeMode,
  onSelectEntityCluster,
  onSelectThemeCluster,
}: SliceDistributionChartProps) {
  const { items, poolSize, peakCluster } = distribution;

  const isItemSelected = (item: DistributionClusterItem): boolean => {
    if (mode === 'entities') {
      return selectedEntityId === item.id;
    }
    return item.themeId !== undefined && activeViewTheme === item.themeId;
  };

  const activeItem = items.find((item) => isItemSelected(item)) ?? null;

  const handleRowClick = (item: DistributionClusterItem) => {
    if (mode === 'entities') {
      onSelectEntityCluster(selectedEntityId === item.id ? null : item.id);
    } else if (item.themeId) {
      onSelectThemeCluster(activeViewTheme === item.themeId ? 'all' : item.themeId);
    }
  };

  const formatBreakdownSummary = (item: DistributionClusterItem): string => {
    return item.byModality
      .map((b) => `${b.count} ${MODALITY_BAR_STYLE[b.modality].label}`)
      .join(' · ');
  };

  const visibleLegendModalities = modalityScope
    ? [modalityScope]
    : LEGEND_MODALITIES;

  return (
    <section
      aria-label="Information Cluster Distribution"
      data-testid="slice-distribution-chart"
      className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-4 sm:p-5 space-y-3.5"
    >
      {/* Header & Dimension Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <h3 className="text-[14.5px] font-semibold text-[var(--ink)]">
            Information Cluster Distribution
          </h3>
          <p className="text-[12px] text-[var(--ink-muted)] tabular-nums">
            {peakCluster ? (
              <>
                Peak cluster:{' '}
                <strong className="font-medium text-[var(--ink)]">
                  {peakCluster.label}
                </strong>{' '}
                · {peakCluster.totalCount} of {poolSize}{' '}
                {modalityScope
                  ? `${MODALITY_CURATION_META[modalityScope].tabLabel} slices`
                  : `slices · ${peakCluster.modalityCount} ${
                      peakCluster.modalityCount === 1 ? 'modality' : 'modalities'
                    }`}
              </>
            ) : (
              'No curated slices in current source scope.'
            )}
          </p>
        </div>

        <div
          role="group"
          aria-label="Distribution chart dimension"
          className="self-start sm:self-auto inline-flex items-center gap-1 p-1 rounded-full bg-[var(--subtle)] border border-[var(--border)] shrink-0"
        >
          <button
            type="button"
            aria-pressed={mode === 'entities'}
            onClick={() => onChangeMode('entities')}
            className={`min-h-[30px] px-3 rounded-full text-[12px] whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'entities'
                ? 'bg-[var(--surface-solid)] text-[var(--ink)] font-semibold shadow-xs'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            Entity Mentions
          </button>
          <button
            type="button"
            aria-pressed={mode === 'themes'}
            onClick={() => onChangeMode('themes')}
            className={`min-h-[30px] px-3 rounded-full text-[12px] whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'themes'
                ? 'bg-[var(--surface-solid)] text-[var(--ink)] font-semibold shadow-xs'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            Source Themes
          </button>
        </div>
      </div>

      {/* Distribution Bars */}
      {items.length === 0 || poolSize === 0 ? (
        <div className="py-6 text-center text-[13px] text-[var(--ink-muted)]">
          No {mode === 'entities' ? 'entity mentions' : 'theme clusters'} detected in this source scope.
        </div>
      ) : (
        <div className="space-y-1" role="list" aria-label="Information density clusters">
          {items.map((item) => {
            const selected = isItemSelected(item);
            const dimmed = activeItem !== null && !selected;
            const sharePct = Math.round(item.shareOfPool * 100);

            return (
              <div key={item.id} role="listitem">
                <button
                  type="button"
                  aria-pressed={selected}
                  aria-label={`Filter slices by ${item.label}: ${item.totalCount} of ${poolSize} slices`}
                  onClick={() => handleRowClick(item)}
                  className={`w-full min-h-[44px] sm:min-h-[36px] px-2.5 py-1.5 rounded-xl text-left transition-colors cursor-pointer sm:grid sm:grid-cols-[208px_1fr_118px] sm:items-center sm:gap-3.5 ${
                    selected
                      ? 'bg-[var(--accent)]/10'
                      : 'hover:bg-[var(--subtle)]'
                  } ${dimmed ? 'opacity-55 hover:opacity-100' : ''}`}
                >
                  {/* Row Label + Mobile Count */}
                  <div className="flex items-baseline justify-between gap-2 min-w-0">
                    <div className="flex items-baseline gap-1.5 min-w-0">
                      <span
                        className={`text-[13px] truncate ${
                          selected
                            ? 'font-semibold text-[var(--accent)]'
                            : 'font-medium text-[var(--ink)]'
                        }`}
                      >
                        {item.label}
                      </span>
                      {item.isHighDensity && (
                        <span className="font-mono text-[10.5px] text-[var(--accent)] whitespace-nowrap shrink-0">
                          · High
                        </span>
                      )}
                    </div>

                    <span className="sm:hidden font-mono text-[11px] tabular-nums text-[var(--ink-muted)] whitespace-nowrap shrink-0">
                      <strong className="font-semibold text-[var(--ink)]">
                        {item.totalCount}/{poolSize}
                      </strong>{' '}
                      · {modalityScope ? `${sharePct}%` : `${item.modalityCount}m`}
                    </span>
                  </div>

                  {/* Proportional Cross-Modal Stacked Bar */}
                  <div
                    aria-hidden="true"
                    className="mt-1.5 sm:mt-0 h-2.5 w-full rounded-full bg-[var(--subtle)] overflow-hidden flex items-stretch p-[1px] gap-[2px]"
                  >
                    {item.byModality.map((seg) => {
                      const style = MODALITY_BAR_STYLE[seg.modality];
                      const focusedWidthPct =
                        seg.focusedCount > 0 ? (seg.focusedCount / poolSize) * 100 : 0;
                      const unfocusedCount = seg.count - seg.focusedCount;
                      const unfocusedWidthPct =
                        unfocusedCount > 0 ? (unfocusedCount / poolSize) * 100 : 0;

                      return (
                        <span key={seg.modality} className="contents">
                          {focusedWidthPct > 0 && (
                            <span
                              style={{ width: `${focusedWidthPct}%` }}
                              className={`h-full rounded-full ${style.fillClass}`}
                            />
                          )}
                          {unfocusedWidthPct > 0 && (
                            <span
                              style={{ width: `${unfocusedWidthPct}%` }}
                              className={`h-full rounded-full opacity-30 ${style.fillClass}`}
                            />
                          )}
                        </span>
                      );
                    })}
                  </div>

                  {/* Desktop Tabular Density Readout */}
                  <div className="hidden sm:flex items-center justify-end gap-1.5 font-mono text-[11.5px] tabular-nums whitespace-nowrap">
                    <span
                      className={`font-semibold ${
                        selected
                          ? 'text-[var(--accent)]'
                          : 'text-[var(--ink)]'
                      }`}
                    >
                      {item.totalCount}/{poolSize}
                    </span>
                    <span aria-hidden="true" className="text-[var(--ink-muted)]">
                      ·
                    </span>
                    <span className="text-[var(--ink-muted)]">
                      {modalityScope ? `${sharePct}%` : `${item.modalityCount} mod.`}
                    </span>
                  </div>
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Modality Legend (with Generated Visualization Icons) & Active Cluster Breakdown */}
      <div className="pt-2.5 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[11.5px] text-[var(--ink-muted)]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {visibleLegendModalities.map((modality) => {
            const meta = MODALITY_BAR_STYLE[modality];
            return (
              <span key={modality} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <ModalityVisualIcon kind={modality} size="xs" decorative />
                <span>{meta.label}</span>
              </span>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 tabular-nums">
          {activeItem ? (
            <>
              <span className="text-[var(--ink)]">
                {activeItem.label}: {formatBreakdownSummary(activeItem)}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (mode === 'entities') {
                    onSelectEntityCluster(null);
                  } else {
                    onSelectThemeCluster('all');
                  }
                }}
                className="font-medium text-[var(--accent)] hover:underline whitespace-nowrap cursor-pointer"
              >
                Clear cluster filter
              </button>
            </>
          ) : (
            <span>Click any bar to isolate matching slices below</span>
          )}
        </div>
      </div>
    </section>
  );
}

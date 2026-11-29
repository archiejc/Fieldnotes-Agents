import {
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import type {
  DistributionClusterItem,
  SliceDistributionResult,
} from '../domain/distribution';

interface SliceDistributionChartProps {
  signalDistribution: SliceDistributionResult;
  themeDistribution: SliceDistributionResult;
  selectedSignalId: string | null;
  activeViewTheme: SliceFocusThemeId;
  activeModalityFilter: SourceModality | null;
  modalityCounts: Record<SourceModality, number>;
  activeFilterCount: number;
  onSelectSignalCluster: (signalId: string | null) => void;
  onSelectThemeCluster: (themeId: SliceFocusThemeId) => void;
  onSelectModalityFilter: (modality: SourceModality | null) => void;
  onClearFilters: () => void;
}

export const MODALITY_BAR_STYLE: Record<
  SourceModality,
  { label: string; shortLabel: string; fillClass: string }
> = {
  document: {
    label: 'Documents',
    shortLabel: 'DOC',
    fillClass: 'bg-[#007AFF] dark:bg-[#0A84FF]',
  },
  audio: {
    label: 'Audio',
    shortLabel: 'MP3',
    fillClass: 'bg-[#FF9500] dark:bg-[#FF9F0A]',
  },
  image: {
    label: 'Photos',
    shortLabel: 'IMG',
    fillClass: 'bg-[#34C759] dark:bg-[#30D158]',
  },
  video: {
    label: 'Video',
    shortLabel: 'VID',
    fillClass: 'bg-[#30B0C7] dark:bg-[#5AC8FA]',
  },
};

const THEME_TAKEAWAY: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'June 12 fix claim vs. June 16–18 night outage',
  mobility: 'Pedestrian avoidance & South Street detours',
  hardware: 'Lamp #07 & Wall Relay R-04 physical state',
};

const LEGEND_MODALITIES: ReadonlyArray<SourceModality> = [
  'document',
  'audio',
  'image',
  'video',
];

function ModalityStackedBar({
  item,
  poolSize,
}: {
  item: DistributionClusterItem;
  poolSize: number;
}) {
  return (
    <div
      aria-hidden="true"
      className="h-2.5 w-full rounded-full bg-[var(--subtle)] overflow-hidden flex items-stretch p-[1px] gap-[2px]"
    >
      {item.byModality.map((seg) => {
        const style = MODALITY_BAR_STYLE[seg.modality];
        const focusedWidthPct =
          seg.focusedCount > 0 && poolSize > 0 ? (seg.focusedCount / poolSize) * 100 : 0;
        const unfocusedCount = seg.count - seg.focusedCount;
        const unfocusedWidthPct =
          unfocusedCount > 0 && poolSize > 0 ? (unfocusedCount / poolSize) * 100 : 0;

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
  );
}

export function SliceDistributionChart({
  signalDistribution,
  themeDistribution,
  selectedSignalId,
  activeViewTheme,
  activeModalityFilter,
  modalityCounts,
  activeFilterCount,
  onSelectSignalCluster,
  onSelectThemeCluster,
  onSelectModalityFilter,
  onClearFilters,
}: SliceDistributionChartProps) {
  return (
    <div className="space-y-2.5" data-testid="slice-distribution-chart">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5 items-stretch">
        {/* Left Visual Filter Card: Cues (Observed across modalities) */}
        <section
          aria-label="Filter by Cues across modalities"
          className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden flex flex-col"
        >
          <div className="px-4 py-2.5 bg-[var(--subtle)]/75 border-b border-[var(--border)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] shrink-0">
                Cues
              </span>
              <span className="text-[12px] text-[var(--ink-muted)] truncate">
                Across modalities
              </span>
            </div>
            {selectedSignalId ? (
              <button
                type="button"
                onClick={() => onSelectSignalCluster(null)}
                className="text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer shrink-0"
              >
                Clear
              </button>
            ) : (
              <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-[var(--ink-muted)] shrink-0">
                Filter
              </span>
            )}
          </div>

          <div className="p-3.5 space-y-1 flex-1" role="list" aria-label="Cue filters">
            {signalDistribution.items.length === 0 || signalDistribution.poolSize === 0 ? (
              <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
                No cues in scope.
              </div>
            ) : (
              signalDistribution.items.map((item) => {
                const selected = selectedSignalId === item.id;
                const dimmed = selectedSignalId !== null && !selected;
                return (
                  <div key={item.id} role="listitem">
                    <button
                      type="button"
                      aria-pressed={selected}
                      aria-label={`Filter by cue ${item.label}: ${item.totalCount} of ${signalDistribution.poolSize} slices`}
                      onClick={() => onSelectSignalCluster(selected ? null : item.id)}
                      className={`w-full min-h-[34px] px-2.5 py-1.5 rounded-xl text-left transition-all cursor-pointer grid grid-cols-[minmax(108px,142px)_1fr_54px] items-center gap-2.5 ${
                        selected
                          ? 'bg-[var(--ink)]/8 ring-1 ring-[var(--ink)]/45'
                          : 'hover:bg-[var(--subtle)]'
                      } ${dimmed ? 'opacity-45 hover:opacity-100' : ''}`}
                    >
                      <span
                        className={`text-[12.5px] truncate ${
                          selected
                            ? 'font-semibold text-[var(--ink)]'
                            : 'font-medium text-[var(--ink)]'
                        }`}
                      >
                        {item.label}
                      </span>
                      <ModalityStackedBar item={item} poolSize={signalDistribution.poolSize} />
                      <span
                        className={`text-right text-[11.5px] tabular-nums whitespace-nowrap ${
                          selected
                            ? 'font-semibold text-[var(--ink)]'
                            : 'text-[var(--ink-muted)]'
                        }`}
                      >
                        {item.totalCount} {item.totalCount === 1 ? 'slice' : 'slices'}
                      </span>
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Right Visual Filter Card: Themes (Thematic analysis results) */}
        <section
          aria-label="Filter by Thematic Analysis"
          className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden flex flex-col"
        >
          <div className="px-4 py-2.5 bg-[var(--subtle)]/75 border-b border-[var(--border)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--accent)] text-white font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] shrink-0">
                Themes
              </span>
              <span className="text-[12px] text-[var(--ink-muted)] truncate">
                Thematic analysis
              </span>
            </div>
            {activeViewTheme !== 'all' ? (
              <button
                type="button"
                onClick={() => onSelectThemeCluster('all')}
                className="text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer shrink-0"
              >
                Clear
              </button>
            ) : (
              <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-[var(--ink-muted)] shrink-0">
                Filter
              </span>
            )}
          </div>

          <div className="p-3.5 space-y-2 flex-1" role="list" aria-label="Theme filters">
            {themeDistribution.items.length === 0 || themeDistribution.poolSize === 0 ? (
              <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
                No themes in scope.
              </div>
            ) : (
              themeDistribution.items.map((item) => {
                const themeId = item.themeId;
                const selected = themeId !== undefined && activeViewTheme === themeId;
                const dimmed = activeViewTheme !== 'all' && !selected;
                const takeaway = themeId ? THEME_TAKEAWAY[themeId] : '';

                return (
                  <div key={item.id} role="listitem">
                    <button
                      type="button"
                      aria-pressed={selected}
                      aria-label={`Filter by theme ${item.label}: ${item.totalCount} of ${themeDistribution.poolSize} slices`}
                      onClick={() => {
                        if (!themeId) return;
                        onSelectThemeCluster(selected ? 'all' : themeId);
                      }}
                      className={`w-full px-3 py-2.5 rounded-xl border text-left transition-all cursor-pointer space-y-1.5 ${
                        selected
                          ? 'bg-[var(--accent)]/10 border-[var(--accent)]'
                          : 'bg-[var(--bg)] border-[var(--border)] hover:border-[var(--accent)]/50 hover:bg-[var(--subtle)]/50'
                      } ${dimmed ? 'opacity-45 hover:opacity-100' : ''}`}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span
                          className={`text-[13px] truncate ${
                            selected
                              ? 'font-semibold text-[var(--accent)]'
                              : 'font-semibold text-[var(--ink)]'
                          }`}
                        >
                          {item.label}
                        </span>
                        <span
                          className={`text-[11.5px] tabular-nums shrink-0 ${
                            selected
                              ? 'font-semibold text-[var(--accent)]'
                              : 'text-[var(--ink-muted)]'
                          }`}
                        >
                          {item.totalCount} {item.totalCount === 1 ? 'slice' : 'slices'}
                        </span>
                      </div>
                      {takeaway && (
                        <p className="text-[12px] text-[var(--ink-muted)] leading-snug truncate">
                          {takeaway}
                        </p>
                      )}
                      <ModalityStackedBar item={item} poolSize={themeDistribution.poolSize} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      {/* Unified Clickable Modality Filter + Color Key Strip */}
      <div
        role="group"
        aria-label="Filter by Modality"
        className="px-3 py-2 rounded-xl bg-[var(--subtle)]/75 border border-[var(--border)] flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--surface-solid)] border border-[var(--border)] font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--ink-muted)] mr-0.5">
            Modality
          </span>
          <button
            type="button"
            aria-pressed={activeModalityFilter === null}
            onClick={() => onSelectModalityFilter(null)}
            className={`min-h-[28px] px-2.5 rounded-full border text-[12px] transition-colors cursor-pointer ${
              activeModalityFilter === null
                ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold'
                : 'bg-[var(--surface-solid)] text-[var(--ink-muted)] border-[var(--border)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            All
          </button>
          {LEGEND_MODALITIES.map((modality) => {
            const active = activeModalityFilter === modality;
            const count = modalityCounts[modality] ?? 0;
            return (
              <button
                key={modality}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectModalityFilter(active ? null : modality)}
                className={`min-h-[28px] px-2.5 rounded-full border inline-flex items-center gap-1.5 text-[12px] whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold'
                    : 'bg-[var(--surface-solid)] text-[var(--ink)] border-[var(--border)] hover:border-[var(--ink-muted)] font-medium'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-2 h-2 rounded-full shrink-0 ${MODALITY_BAR_STYLE[modality].fillClass}`}
                />
                <span>{MODALITY_BAR_STYLE[modality].label}</span>
                <span
                  className={`font-mono text-[11px] tabular-nums ${
                    active ? 'opacity-80' : 'text-[var(--ink-muted)]'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {activeFilterCount > 0 ? (
          <button
            type="button"
            onClick={onClearFilters}
            className="text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer px-1"
          >
            Reset {activeFilterCount === 1 ? 'filter' : 'filters'}
          </button>
        ) : (
          <span className="text-[11.5px] text-[var(--ink-muted)] px-1">
            Filters directly scope Ontology &amp; Studio
          </span>
        )}
      </div>
    </div>
  );
}

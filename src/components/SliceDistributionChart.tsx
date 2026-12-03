import { useMemo } from 'react';
import {
  type ProjectThemeItem,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import type {
  DistributionClusterItem,
  SliceDistributionResult,
} from '../domain/distribution';

export interface SliceDistributionChartProps {
  signalDistribution: SliceDistributionResult;
  themeDistribution: SliceDistributionResult;
  selectedSignalId: string | null;
  activeViewTheme: SliceFocusThemeId | string;
  projectThemes?: ReadonlyArray<ProjectThemeItem>;
  onSelectSignalCluster: (signalId: string | null) => void;
  onSelectThemeCluster: (themeId: SliceFocusThemeId | string) => void;
}

export const MODALITY_BAR_STYLE: Record<
  SourceModality,
  { label: string; shortLabel: string; fillClass: string }
> = {
  document: {
    label: 'Docs',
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

const CASE04_THEME_TAKEAWAY: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'June 12 fix claim vs. June 16–18 night outage',
  mobility: 'Pedestrian avoidance & South Street detours',
  hardware: 'Lamp #07 & Wall Relay R-04 physical state',
};

const CASE04_THEME_DOT_CLASS: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'bg-[#FF9500] dark:bg-[#FF9F0A]',
  mobility: 'bg-[#007AFF] dark:bg-[#0A84FF]',
  hardware: 'bg-[#0F766E] dark:bg-[#2DD4BF]',
};

const DYNAMIC_THEME_DOT_PALETTE: ReadonlyArray<string> = [
  'bg-[#5E5CE6] dark:bg-[#7D7AFF]',
  'bg-[#30B0C7] dark:bg-[#5AC8FA]',
  'bg-[#34C759] dark:bg-[#30D158]',
  'bg-[#FF9500] dark:bg-[#FF9F0A]',
  'bg-[#AF52DE] dark:bg-[#BF5AF2]',
  'bg-[#FF2D55] dark:bg-[#FF375F]',
];

export function getThemeAccentDotClass(slug: string): string {
  if (slug === 'contradiction' || slug === 'mobility' || slug === 'hardware') {
    return CASE04_THEME_DOT_CLASS[slug];
  }
  let hash = 2166136261;
  for (let i = 0; i < slug.length; i++) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % DYNAMIC_THEME_DOT_PALETTE.length;
  return DYNAMIC_THEME_DOT_PALETTE[idx]!;
}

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
      className="h-1.5 w-full rounded-full bg-[var(--subtle)] overflow-hidden flex items-stretch gap-[2px]"
    >
      {item.byModality.map((seg) => {
        const style = MODALITY_BAR_STYLE[seg.modality];
        const focusedWidthPct =
          seg.focusedCount > 0 && poolSize > 0
            ? (seg.focusedCount / poolSize) * 100
            : 0;
        const unfocusedCount = seg.count - seg.focusedCount;
        const unfocusedWidthPct =
          unfocusedCount > 0 && poolSize > 0
            ? (unfocusedCount / poolSize) * 100
            : 0;

        return (
          <span key={seg.modality} className="contents">
            {focusedWidthPct > 0 && (
              <span
                style={{ width: `${focusedWidthPct}%` }}
                className={`h-full rounded-full opacity-85 ${style.fillClass}`}
              />
            )}
            {unfocusedWidthPct > 0 && (
              <span
                style={{ width: `${unfocusedWidthPct}%` }}
                className={`h-full rounded-full opacity-25 ${style.fillClass}`}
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
  projectThemes,
  onSelectSignalCluster,
  onSelectThemeCluster,
}: SliceDistributionChartProps) {
  const themeLookup = useMemo(() => {
    const map = new Map<string, ProjectThemeItem>();
    for (const theme of projectThemes ?? []) {
      if (theme.slug) map.set(theme.slug, theme);
      if (theme.id) map.set(theme.id, theme);
    }
    return map;
  }, [projectThemes]);

  return (
    <div
      className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch"
      data-testid="slice-distribution-chart"
    >
      {/* Left: High-Level Thematic Lenses */}
      <section
        aria-label="Filter by Themes"
        className="lg-card rounded-[24px] p-4 flex flex-col gap-2"
      >
        <div className="px-2 flex items-center justify-between gap-2">
          <span className="lg-eyebrow">Themes</span>
          {activeViewTheme !== 'all' && (
            <button
              type="button"
              onClick={() => onSelectThemeCluster('all')}
              className="text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>

        <div
          className="flex-1 flex flex-col gap-1"
          role="list"
          aria-label="Theme filters"
        >
          {themeDistribution.items.length === 0 ||
          themeDistribution.poolSize === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
              No themes in scope.
            </div>
          ) : (
            themeDistribution.items.map((item) => {
              const resolvedSlug = item.themeSlug ?? item.themeId ?? item.id;
              const themeMeta =
                (resolvedSlug ? themeLookup.get(resolvedSlug) : undefined) ??
                (item.themeId ? themeLookup.get(item.themeId) : undefined) ??
                themeLookup.get(item.id);
              const displayLabel = themeMeta?.label || item.label;
              const selected =
                activeViewTheme !== 'all' &&
                ((Boolean(resolvedSlug) && activeViewTheme === resolvedSlug) ||
                  (Boolean(item.themeId) && activeViewTheme === item.themeId) ||
                  activeViewTheme === item.id ||
                  (themeMeta !== undefined &&
                    (activeViewTheme === themeMeta.id ||
                      activeViewTheme === themeMeta.slug)));
              const dimmed = activeViewTheme !== 'all' && !selected;
              const fallbackCase04Takeaway =
                resolvedSlug === 'contradiction' ||
                resolvedSlug === 'mobility' ||
                resolvedSlug === 'hardware'
                  ? CASE04_THEME_TAKEAWAY[resolvedSlug]
                  : '';
              const takeaway =
                themeMeta?.takeaway ||
                item.takeaway ||
                fallbackCase04Takeaway ||
                themeMeta?.description ||
                item.description ||
                '';
              const dotClass = getThemeAccentDotClass(resolvedSlug || item.id);

              return (
                <div key={item.id} role="listitem" className="flex-1 flex flex-col">
                  <button
                    type="button"
                    aria-pressed={selected}
                    aria-label={`Filter by theme ${displayLabel}: ${item.totalCount} of ${themeDistribution.poolSize} slices`}
                    onClick={() => {
                      if (!resolvedSlug) return;
                      onSelectThemeCluster(selected ? 'all' : resolvedSlug);
                    }}
                    className={`w-full flex-1 flex flex-col justify-center px-3 py-2 rounded-2xl text-left transition-all duration-150 cursor-pointer space-y-1.5 ${
                      selected ? 'lg-pill-active' : 'hover:bg-[var(--subtle)]'
                    } ${dimmed ? 'opacity-40 hover:opacity-95' : ''}`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 inline-flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`}
                        />
                        <span
                          className={`text-[13.5px] truncate ${
                            selected
                              ? 'font-semibold text-[var(--accent)]'
                              : 'font-medium text-[var(--ink)]'
                          }`}
                        >
                          {displayLabel}
                        </span>
                      </span>
                      <span
                        className={`font-mono text-[11.5px] tabular-nums shrink-0 ${
                          selected
                            ? 'font-semibold text-[var(--accent)]'
                            : 'text-[var(--ink-muted)]'
                        }`}
                      >
                        {item.totalCount}
                      </span>
                    </div>
                    {takeaway && (
                      <p className="text-[12px] text-[var(--ink-muted)] leading-snug truncate">
                        {takeaway}
                      </p>
                    )}
                    <ModalityStackedBar
                      item={item}
                      poolSize={themeDistribution.poolSize}
                    />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Right: Concrete Multimodal Cues */}
      <section
        aria-label="Filter by Cues"
        className="lg-card rounded-[24px] p-4 flex flex-col gap-2"
      >
        <div className="px-2 flex items-center justify-between gap-2">
          <span className="lg-eyebrow">Cues</span>
          {selectedSignalId && (
            <button
              type="button"
              onClick={() => onSelectSignalCluster(null)}
              className="text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>

        <div className="flex-1 flex flex-col justify-between gap-0.5" role="list" aria-label="Cue filters">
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
                    className={`w-full min-h-[34px] px-3 py-1.5 rounded-xl text-left transition-all duration-150 cursor-pointer grid grid-cols-[minmax(112px,148px)_1fr_28px] items-center gap-3 ${
                      selected
                        ? 'lg-pill-active'
                        : 'hover:bg-[var(--subtle)]'
                    } ${dimmed ? 'opacity-40 hover:opacity-95' : ''}`}
                  >
                    <span
                      className={`text-[13px] truncate ${
                        selected
                          ? 'font-semibold text-[var(--accent)]'
                          : 'font-medium text-[var(--ink)]'
                      }`}
                    >
                      {item.label}
                    </span>
                    <ModalityStackedBar item={item} poolSize={signalDistribution.poolSize} />
                    <span
                      className={`font-mono text-right text-[11.5px] tabular-nums ${
                        selected
                          ? 'font-semibold text-[var(--accent)]'
                          : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      {item.totalCount}
                    </span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

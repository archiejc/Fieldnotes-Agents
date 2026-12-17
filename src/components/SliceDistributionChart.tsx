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
import { CASE_04_EN_THEMES } from '../domain/case04En';
import { useLocale } from '../domain/i18n';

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
    label: '文档',
    shortLabel: '文档',
    fillClass: 'bg-[#2457A6] dark:bg-[#60A5FA]',
  },
  audio: {
    label: '音频',
    shortLabel: '音频',
    fillClass: 'bg-[#9C6318] dark:bg-[#F59E0B]',
  },
  image: {
    label: '照片',
    shortLabel: '照片',
    fillClass: 'bg-[#1F6A64] dark:bg-[#2DD4BF]',
  },
  video: {
    label: '视频',
    shortLabel: '视频',
    fillClass: 'bg-[#B0482B] dark:bg-[#F08F42]',
  },
};

const CASE04_THEME_TAKEAWAY: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: '6 月 12 日维修结单声明 vs. 6 月 16–18 日夜间持续熄灯',
  mobility: '行人夜间避开东巷并绕行至南街商业路段',
  hardware: '#07 号路灯与 R-04 壁挂继电箱物理运行状态',
};

const CASE04_THEME_TAKEAWAY_EN: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'Jun 12 repair closure claim vs. Jun 16–18 persistent nighttime blackout',
  mobility: 'Pedestrians avoid East Alley after 21:00 and detour via South Street',
  hardware: 'Physical diagnostics across Streetlamp #07 and R-04 Relay Cabinet',
};

const CASE04_THEME_DOT_CLASS: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'bg-[#9C6318] dark:bg-[#F59E0B]',
  mobility: 'bg-[#2C5877] dark:bg-[#60A5FA]',
  hardware: 'bg-[#1F6A64] dark:bg-[#2DD4BF]',
};

const DYNAMIC_THEME_DOT_PALETTE: ReadonlyArray<string> = [
  'bg-[#2C5877] dark:bg-[#60A5FA]',
  'bg-[#1F6A64] dark:bg-[#2DD4BF]',
  'bg-[#9C6318] dark:bg-[#F59E0B]',
  'bg-[#B0482B] dark:bg-[#F08F42]',
  'bg-[#4B6935] dark:bg-[#84CC16]',
  'bg-[#64748B] dark:bg-[#CBD5E1]',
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
      className="h-1.5 w-full rounded-[3px] bg-[var(--subtle)] overflow-hidden flex items-stretch gap-[2px]"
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
                className={`h-full rounded-[3px] opacity-85 ${style.fillClass}`}
              />
            )}
            {unfocusedWidthPct > 0 && (
              <span
                style={{ width: `${unfocusedWidthPct}%` }}
                className={`h-full rounded-[3px] opacity-25 ${style.fillClass}`}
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
  const { locale } = useLocale();
  const isEn = locale === 'en';

  const themeLookup = useMemo(() => {
    const map = new Map<string, ProjectThemeItem>();
    const sourceList =
      projectThemes && projectThemes.length > 0
        ? projectThemes
        : isEn
          ? CASE_04_EN_THEMES
          : [];
    for (const theme of sourceList) {
      if (theme.slug) map.set(theme.slug, theme);
      if (theme.id) map.set(theme.id, theme);
    }
    return map;
  }, [projectThemes, isEn]);

  return (
    <div
      className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch"
      data-testid="slice-distribution-chart"
    >
      {/* Left: High-Level Thematic Lenses */}
      <section
        aria-label={isEn ? 'Filter by theme' : '按主题筛选'}
        className="lg-card rounded-[8px] p-4 flex flex-col gap-2"
      >
        <div className="px-2 flex items-center justify-between gap-2">
          <span className="lg-eyebrow">{isEn ? 'Themes' : '主题聚类'}</span>
          {activeViewTheme !== 'all' && (
            <button
              type="button"
              onClick={() => onSelectThemeCluster('all')}
              className="text-[11.5px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              {isEn ? 'Clear' : '清除'}
            </button>
          )}
        </div>

        <div
          className="flex flex-col justify-start gap-1.5 max-h-[276px] overflow-y-auto fn-scroll pr-0.5"
          role="list"
          aria-label={isEn ? 'Theme filter list' : '主题筛选列表'}
        >
          {themeDistribution.items.length === 0 ||
          themeDistribution.poolSize === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
              {isEn ? 'No themes in current scope.' : '当前范围内暂无主题。'}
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
                  ? isEn
                    ? CASE04_THEME_TAKEAWAY_EN[resolvedSlug]
                    : CASE04_THEME_TAKEAWAY[resolvedSlug]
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
                <div key={item.id} role="listitem">
                  <button
                    type="button"
                    aria-pressed={selected}
                    aria-label={
                      isEn
                        ? `Filter by theme "${displayLabel}": ${item.totalCount} of ${themeDistribution.poolSize} excerpts`
                        : `按主题“${displayLabel}”筛选：${item.totalCount} / ${themeDistribution.poolSize} 条摘录`
                    }
                    onClick={() => {
                      if (!resolvedSlug) return;
                      onSelectThemeCluster(selected ? 'all' : resolvedSlug);
                    }}
                    className={`w-full flex flex-col justify-start px-3 py-2.5 rounded-[6px] text-left transition-all duration-150 cursor-pointer space-y-1.5 ${
                      selected ? 'lg-pill-active' : 'hover:bg-[var(--subtle)]'
                    } ${dimmed ? 'opacity-85 hover:opacity-100' : ''}`}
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
                              ? 'font-semibold text-[var(--accent-text)]'
                              : 'font-medium text-[var(--ink)]'
                          }`}
                        >
                          {displayLabel}
                        </span>
                      </span>
                      <span
                        className={`text-[11.5px] tabular-nums shrink-0 ${
                          selected
                            ? 'font-semibold text-[var(--accent-text)]'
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
        aria-label={isEn ? 'Filter by high-frequency cues' : '按高频线索筛选'}
        className="lg-card rounded-[8px] p-4 flex flex-col gap-2"
      >
        <div className="px-2 flex items-center justify-between gap-2">
          <span className="lg-eyebrow">
            {isEn ? 'High-Frequency Cues' : '高频线索'}
          </span>
          {selectedSignalId && (
            <button
              type="button"
              onClick={() => onSelectSignalCluster(null)}
              className="text-[11.5px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              {isEn ? 'Clear' : '清除'}
            </button>
          )}
        </div>

        <div
          className="flex flex-col justify-start gap-0.5 max-h-[276px] overflow-y-auto fn-scroll pr-0.5"
          role="list"
          aria-label={isEn ? 'Cue filter list' : '线索筛选列表'}
        >
          {signalDistribution.items.length === 0 || signalDistribution.poolSize === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
              {isEn ? 'No cues in current scope.' : '当前范围内暂无线索。'}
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
                    aria-label={
                      isEn
                        ? `Filter by cue "${item.label}": ${item.totalCount} of ${signalDistribution.poolSize} excerpts`
                        : `按线索“${item.label}”筛选：${item.totalCount} / ${signalDistribution.poolSize} 条摘录`
                    }
                    onClick={() => onSelectSignalCluster(selected ? null : item.id)}
                    className={`w-full min-h-[34px] px-3 py-1.5 rounded-[6px] text-left transition-all duration-150 cursor-pointer grid grid-cols-[minmax(112px,148px)_1fr_28px] items-center gap-3 ${
                      selected
                        ? 'lg-pill-active'
                        : 'hover:bg-[var(--subtle)]'
                    } ${dimmed ? 'opacity-85 hover:opacity-100' : ''}`}
                  >
                    <span
                      className={`text-[13px] truncate ${
                        selected
                          ? 'font-semibold text-[var(--accent-text)]'
                          : 'font-medium text-[var(--ink)]'
                      }`}
                    >
                      {item.label}
                    </span>
                    <ModalityStackedBar item={item} poolSize={signalDistribution.poolSize} />
                    <span
                      className={`text-right text-[11.5px] tabular-nums ${
                        selected
                          ? 'font-semibold text-[var(--accent-text)]'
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

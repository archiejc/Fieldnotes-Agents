import { useMemo } from 'react';
import { type ProjectThemeItem, type SliceFocusThemeId, type SourceModality } from '../domain/data';
import type { DistributionClusterItem, SliceDistributionResult } from '../domain/distribution';
import { CASE_04_EN_THEMES } from '../domain/case04En';
import { useLocale } from '../domain/i18n';
import { isThemeKeySelected, resolveThemeTakeaway } from './stageSharedUi';

export interface SliceDistributionChartProps {
  signalDistribution: SliceDistributionResult;
  themeDistribution: SliceDistributionResult;
  selectedSignalId: string | null;
  activeViewTheme: SliceFocusThemeId | string;
  projectThemes?: ReadonlyArray<ProjectThemeItem>;
  onSelectSignalCluster: (signalId: string | null) => void;
  onSelectThemeCluster: (themeId: SliceFocusThemeId | string) => void;
}

export const MODALITY_BAR_STYLE: Record<SourceModality, { label: string; shortLabel: string; fillClass: string }> = {
  document: { label: '文档', shortLabel: '文档', fillClass: 'bg-[#2457A6] dark:bg-[#60A5FA]' },
  audio: { label: '音频', shortLabel: '音频', fillClass: 'bg-[#9C6318] dark:bg-[#F59E0B]' },
  image: { label: '照片', shortLabel: '照片', fillClass: 'bg-[#1F6A64] dark:bg-[#2DD4BF]' },
  video: { label: '视频', shortLabel: '视频', fillClass: 'bg-[#B0482B] dark:bg-[#F08F42]' },
};

const CASE04_THEME_DOT_CLASS: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'bg-[#9C6318] dark:bg-[#F59E0B]',
  mobility: 'bg-[#2C5877] dark:bg-[#60A5FA]',
  hardware: 'bg-[#1F6A64] dark:bg-[#2DD4BF]',
};

const DYNAMIC_THEME_DOT_PALETTE = [
  'bg-[#2C5877] dark:bg-[#60A5FA]',
  'bg-[#1F6A64] dark:bg-[#2DD4BF]',
  'bg-[#9C6318] dark:bg-[#F59E0B]',
  'bg-[#B0482B] dark:bg-[#F08F42]',
  'bg-[#4B6935] dark:bg-[#84CC16]',
  'bg-[#64748B] dark:bg-[#CBD5E1]',
];

export function getThemeAccentDotClass(slug: string): string {
  if (slug === 'contradiction' || slug === 'mobility' || slug === 'hardware') return CASE04_THEME_DOT_CLASS[slug];
  let hash = 2166136261;
  for (let i = 0; i < slug.length; i++) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return DYNAMIC_THEME_DOT_PALETTE[(hash >>> 0) % DYNAMIC_THEME_DOT_PALETTE.length]!;
}

function ModalityStackedBar({ item, poolSize }: { item: DistributionClusterItem; poolSize: number }) {
  return (
    <div aria-hidden="true" className="h-1.5 w-full rounded-[3px] bg-[var(--subtle)] overflow-hidden flex items-stretch gap-[2px]">
      {item.byModality.map((seg) => {
        const cls = MODALITY_BAR_STYLE[seg.modality].fillClass;
        const focusedPct = seg.focusedCount > 0 && poolSize > 0 ? (seg.focusedCount / poolSize) * 100 : 0;
        const unfocusedPct = seg.count - seg.focusedCount > 0 && poolSize > 0 ? ((seg.count - seg.focusedCount) / poolSize) * 100 : 0;
        return (
          <span key={seg.modality} className="contents">
            {focusedPct > 0 && <span style={{ width: `${focusedPct}%` }} className={`h-full rounded-[3px] opacity-85 ${cls}`} />}
            {unfocusedPct > 0 && <span style={{ width: `${unfocusedPct}%` }} className={`h-full rounded-[3px] opacity-25 ${cls}`} />}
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
  const isEn = useLocale().locale === 'en';
  const themeLookup = useMemo(() => {
    const map = new Map<string, ProjectThemeItem>();
    const list = projectThemes && projectThemes.length > 0 ? projectThemes : isEn ? CASE_04_EN_THEMES : [];
    for (const t of list) {
      if (t.slug) map.set(t.slug, t);
      if (t.id) map.set(t.id, t);
    }
    return map;
  }, [projectThemes, isEn]);

  const sectionHeader = (title: string, showClear: boolean, onClear: () => void) => (
    <div className="px-2 flex items-center justify-between gap-2">
      <span className="lg-eyebrow">{title}</span>
      {showClear && (
        <button type="button" onClick={onClear} className="text-[11.5px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer">
          {isEn ? 'Clear' : '清除'}
        </button>
      )}
    </div>
  );

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch" data-testid="slice-distribution-chart">
      <section aria-label={isEn ? 'Filter by theme' : '按主题筛选'} className="lg-card rounded-[8px] p-4 flex flex-col gap-2">
        {sectionHeader(isEn ? 'Themes' : '主题聚类', activeViewTheme !== 'all', () => onSelectThemeCluster('all'))}
        <div className="flex flex-col justify-start gap-1.5 max-h-[276px] overflow-y-auto fn-scroll pr-0.5" role="list" aria-label={isEn ? 'Theme filter list' : '主题筛选列表'}>
          {themeDistribution.items.length === 0 || themeDistribution.poolSize === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">{isEn ? 'No themes in current scope.' : '当前范围内暂无主题。'}</div>
          ) : (
            themeDistribution.items.map((item) => {
              const slug = item.themeSlug ?? item.themeId ?? item.id;
              const meta = (slug ? themeLookup.get(slug) : undefined) ?? (item.themeId ? themeLookup.get(item.themeId) : undefined) ?? themeLookup.get(item.id);
              const label = meta?.label || item.label;
              const selected = isThemeKeySelected(activeViewTheme, slug, item.id, item.themeId, meta);
              const takeaway = resolveThemeTakeaway(slug, meta, item, isEn);
              return (
                <div key={item.id} role="listitem">
                  <button
                    type="button"
                    aria-pressed={selected}
                    aria-label={isEn ? `Filter by theme "${label}": ${item.totalCount} of ${themeDistribution.poolSize} excerpts` : `按主题“${label}”筛选：${item.totalCount} / ${themeDistribution.poolSize} 条摘录`}
                    onClick={() => slug && onSelectThemeCluster(selected ? 'all' : slug)}
                    className={`w-full flex flex-col justify-start px-3 py-2.5 rounded-[6px] text-left transition-all duration-150 cursor-pointer space-y-1.5 ${selected ? 'lg-pill-active' : 'hover:bg-[var(--subtle)]'} ${activeViewTheme !== 'all' && !selected ? 'opacity-85 hover:opacity-100' : ''}`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 inline-flex items-center gap-2">
                        <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${getThemeAccentDotClass(slug || item.id)}`} />
                        <span className={`text-[13.5px] truncate ${selected ? 'font-semibold text-[var(--accent-text)]' : 'font-medium text-[var(--ink)]'}`}>{label}</span>
                      </span>
                      <span className={`text-[11.5px] tabular-nums shrink-0 ${selected ? 'font-semibold text-[var(--accent-text)]' : 'text-[var(--ink-muted)]'}`}>{item.totalCount}</span>
                    </div>
                    {takeaway && <p className="text-[12px] text-[var(--ink-muted)] leading-snug truncate">{takeaway}</p>}
                    <ModalityStackedBar item={item} poolSize={themeDistribution.poolSize} />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>

      <section aria-label={isEn ? 'Filter by high-frequency cues' : '按高频线索筛选'} className="lg-card rounded-[8px] p-4 flex flex-col gap-2">
        {sectionHeader(isEn ? 'High-Frequency Cues' : '高频线索', Boolean(selectedSignalId), () => onSelectSignalCluster(null))}
        <div className="flex flex-col justify-start gap-0.5 max-h-[276px] overflow-y-auto fn-scroll pr-0.5" role="list" aria-label={isEn ? 'Cue filter list' : '线索筛选列表'}>
          {signalDistribution.items.length === 0 || signalDistribution.poolSize === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--ink-muted)]">{isEn ? 'No cues in current scope.' : '当前范围内暂无线索。'}</div>
          ) : (
            signalDistribution.items.map((item) => {
              const selected = selectedSignalId === item.id;
              return (
                <div key={item.id} role="listitem">
                  <button
                    type="button"
                    aria-pressed={selected}
                    aria-label={isEn ? `Filter by cue "${item.label}": ${item.totalCount} of ${signalDistribution.poolSize} excerpts` : `按线索“${item.label}”筛选：${item.totalCount} / ${signalDistribution.poolSize} 条摘录`}
                    onClick={() => onSelectSignalCluster(selected ? null : item.id)}
                    className={[
                      'w-full min-h-[34px] px-3 py-1.5 rounded-[6px] text-left transition-all duration-150 cursor-pointer grid grid-cols-[minmax(112px,148px)_1fr_28px] items-center gap-3',
                      `${selected ? 'lg-pill-active' : 'hover:bg-[var(--subtle)]'} ${selectedSignalId !== null && !selected ? 'opacity-85 hover:opacity-100' : ''}`,
                    ].join(' ')}
                  >
                    <span className={`text-[13px] truncate ${selected ? 'font-semibold text-[var(--accent-text)]' : 'font-medium text-[var(--ink)]'}`}>{item.label}</span>
                    <ModalityStackedBar item={item} poolSize={signalDistribution.poolSize} />
                    <span className={`text-right text-[11.5px] tabular-nums ${selected ? 'font-semibold text-[var(--accent-text)]' : 'text-[var(--ink-muted)]'}`}>{item.totalCount}</span>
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

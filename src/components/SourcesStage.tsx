import { useEffect, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  CheckSquare,
  Square,
} from 'lucide-react';
import {
  MODALITY_CURATION_META,
  MODALITY_ORDER_LIST,
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type EntityMention,
  type ProjectSource,
  type SliceFocusThemeId,
  type SourceModality,
  type SourcesSubPageId,
} from '../domain/data';
import { computeSliceDistribution } from '../domain/distribution';
import { ModalityCurationSubPage } from './ModalityCurationSubPage';
import { ModalityVisualIcon } from './ModalityVisualIcon';

interface SourcesStageProps {
  sources: ProjectSource[];
  slices: DataSlice[];
  mentions: EntityMention[];
  sourcesSubPage: SourcesSubPageId;
  highlightedSliceId: string | null;
  sourceFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  onSelectSubPage: (subPage: SourcesSubPageId) => void;
  onJumpToSlice: (sliceId: string) => void;
  onSelectSourceFilter: (sourceId: string | null) => void;
  onToggleSliceFocus: (sliceId: string) => void;
  onApplyFocusCluster: (themeId: SliceFocusThemeId) => void;
  onApplySliceIdsFocus: (sliceIds: ReadonlyArray<string>, label: string) => void;
  onIncludeModalitySlices: (sliceIds: ReadonlyArray<string>) => void;
  onSelectAllSlices: () => void;
  onContinueToOntology: () => void;
}

export function SourcesStage({
  sources,
  slices,
  mentions,
  sourcesSubPage,
  highlightedSliceId,
  sourceFilterId,
  activeSliceTheme,
  onSelectSubPage,
  onJumpToSlice,
  onSelectSourceFilter,
  onToggleSliceFocus,
  onApplyFocusCluster,
  onApplySliceIdsFocus,
  onIncludeModalitySlices,
  onSelectAllSlices,
  onContinueToOntology,
}: SourcesStageProps) {
  const [curationThemeFilter, setCurationThemeFilter] =
    useState<SliceFocusThemeId>(activeSliceTheme);

  useEffect(() => {
    setCurationThemeFilter(activeSliceTheme);
  }, [activeSliceTheme]);

  const sourceMap = new Map(sources.map((s) => [s.id, s]));
  const totalFocusedCount = slices.filter((sl) => sl.focused).length;

  const countForModality = (modality: SourceModality) =>
    slices.filter((sl) => sourceMap.get(sl.sourceId)?.modality === modality).length;

  const focusedForModality = (modality: SourceModality) =>
    slices.filter(
      (sl) => sourceMap.get(sl.sourceId)?.modality === modality && sl.focused,
    ).length;

  const filteredCurationSlices = slices.filter((sl) =>
    curationThemeFilter === 'all' ? true : sl.themes.includes(curationThemeFilter),
  );

  const isExactThemeFocused =
    curationThemeFilter !== 'all' &&
    slices.every((sl) => sl.focused === sl.themes.includes(curationThemeFilter));

  const currentThemeObj =
    SLICE_FOCUS_THEMES.find((t) => t.id === curationThemeFilter) ?? SLICE_FOCUS_THEMES[0];

  const subNavTabs: ReadonlyArray<{
    id: SourcesSubPageId;
    label: string;
    count: number;
  }> = [
    { id: 'curation', label: 'Data Curation', count: slices.length },
    ...MODALITY_ORDER_LIST.map((mod) => ({
      id: mod,
      label: MODALITY_CURATION_META[mod].tabLabel,
      count: countForModality(mod),
    })),
  ];

  return (
    <div className="space-y-8 pb-4">
      {/* 1. Variation 5 Editorial Display Hero */}
      <div className="space-y-2">
        <h1 className="text-[36px] md:text-[48px] font-semibold tracking-[-0.04em] leading-none text-[var(--ink)]">
          Curation Stage
        </h1>
        <p className="text-[15px] md:text-[16px] text-[var(--ink-muted)] tabular-nums">
          {slices.length} curated slices across {sources.length} sources in East Alley ·{' '}
          <strong className="font-medium text-[var(--ink)]">
            {totalFocusedCount} in focus
          </strong>
        </p>
      </div>

      {/* 2. Sub-Page Navigation Bar (Data Curation Index Tab + Dedicated Modality Pages) */}
      <div
        role="tablist"
        aria-label="Data Curation and Source Type Pages"
        className="flex items-center gap-2 overflow-x-auto no-scrollbar border-b border-[var(--border)]"
      >
        {subNavTabs.map((tab) => {
          const active = sourcesSubPage === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSelectSubPage(tab.id)}
              className={`relative min-h-[42px] px-3 py-2 inline-flex items-center gap-2 text-[13.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                active
                  ? 'text-[var(--ink)] font-semibold'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              <ModalityVisualIcon kind={tab.id} size="xs" decorative />
              <span>{tab.label}</span>
              <span className="font-mono text-[11px] opacity-65 tabular-nums">
                {tab.count}
              </span>
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-0 inset-x-2 h-[2px] bg-[var(--accent)]"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* 3. Active View: Either the Data Curation Index Tab OR a Dedicated Source-Type Sub-Page */}
      {sourcesSubPage === 'curation' ? (
        <div className="space-y-8" data-testid="data-curation-tab">
          {/* A. Source-Type Curation Pipelines (Click any card to jump to its sub-page) */}
          <section aria-label="Data Source Type Curation Pages" className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <h2 className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
                Curation by Source Modality
              </h2>
              <span className="text-[12px] text-[var(--ink-muted)]">
                Select a source type to inspect its cluster chart and curation output
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              {MODALITY_ORDER_LIST.map((mod) => {
                const meta = MODALITY_CURATION_META[mod];
                const total = countForModality(mod);
                const focused = focusedForModality(mod);
                const fileCount = sources.filter((s) => s.modality === mod).length;
                const modPeak = computeSliceDistribution({
                  sources,
                  slices,
                  mentions,
                  sourceFilterId: null,
                  modalityFilter: mod,
                  mode: 'entities',
                }).peakCluster;

                return (
                  <button
                    key={mod}
                    type="button"
                    onClick={() => onSelectSubPage(mod)}
                    className="group rounded-2xl bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--ink-muted)] hover:-translate-y-0.5 p-4 text-left flex items-start gap-3.5 transition-all duration-200 cursor-pointer"
                  >
                    <ModalityVisualIcon kind={mod} size="md" decorative />

                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-[14.5px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent)] transition-colors truncate">
                          {meta.pageTitle}
                        </h3>
                        <ArrowUpRight
                          className="w-4 h-4 text-[var(--ink-muted)] group-hover:text-[var(--accent)] shrink-0 transition-colors"
                          aria-hidden="true"
                        />
                      </div>

                      <p className="text-[13px] leading-snug text-[var(--ink-muted)]">
                        {meta.curationSummary}
                      </p>

                      <p className="pt-1 text-[11.5px] font-mono text-[var(--ink-muted)] tabular-nums">
                        {fileCount} {fileCount === 1 ? 'file' : 'files'} ·{' '}
                        <strong className="font-medium text-[var(--ink)]">
                          {focused}/{total} slices
                        </strong>
                        {modPeak ? ` · Top: ${modPeak.label}` : ''}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* B. Complete Data Curation Index List (.slice-grid / .slice-row from Variation 5) */}
          <section aria-label="Curated Data Slices Directory" className="space-y-3.5">
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
                  Data Curation List
                </h2>

                <div
                  role="group"
                  aria-label="Suggested slice focus clusters"
                  className="inline-flex flex-wrap items-center gap-1 p-1 rounded-full bg-[var(--subtle)] border border-[var(--border)]"
                >
                  {SLICE_FOCUS_THEMES.map((theme) => {
                    const active = curationThemeFilter === theme.id;
                    const tid = theme.id;
                    const count =
                      tid === 'all'
                        ? slices.length
                        : slices.filter((sl) => sl.themes.includes(tid)).length;
                    return (
                      <button
                        key={theme.id}
                        type="button"
                        onClick={() => setCurationThemeFilter(theme.id)}
                        className={`min-h-[30px] px-3 rounded-full text-[12px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--surface-solid)] text-[var(--ink)] font-semibold shadow-xs'
                            : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                        }`}
                      >
                        <span>{theme.label}</span>
                        <span className="ml-1.5 font-mono text-[11px] opacity-70 tabular-nums">
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-[var(--ink-muted)]">
                <span>
                  {currentThemeObj.description} Click any curated row to open its source-type page.
                </span>

                <div className="flex items-center gap-3 shrink-0">
                  {curationThemeFilter !== 'all' &&
                    !isExactThemeFocused &&
                    filteredCurationSlices.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onApplyFocusCluster(curationThemeFilter)}
                        className="font-medium text-[var(--accent)] hover:underline whitespace-nowrap cursor-pointer"
                      >
                        Focus only these {filteredCurationSlices.length} slices
                      </button>
                    )}
                  {totalFocusedCount < slices.length && (
                    <button
                      type="button"
                      onClick={onSelectAllSlices}
                      className="font-medium text-[var(--ink)] hover:underline whitespace-nowrap cursor-pointer"
                    >
                      Select all {slices.length}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-px bg-[var(--border)] border border-[var(--border)] rounded-2xl overflow-hidden">
              {filteredCurationSlices.map((sl) => {
                const src = sourceMap.get(sl.sourceId);
                const mod: SourceModality = src?.modality ?? 'pdf';
                const modMeta = MODALITY_CURATION_META[mod];

                return (
                  <div
                    key={sl.id}
                    className={`bg-[var(--bg)] hover:bg-[var(--surface)] px-4 sm:px-6 py-5 flex items-center gap-4 md:gap-5 transition-colors ${
                      !sl.focused ? 'opacity-45' : ''
                    }`}
                  >
                    {/* Focus Checkbox */}
                    <button
                      type="button"
                      onClick={() => onToggleSliceFocus(sl.id)}
                      aria-label={`${sl.focused ? 'Remove from focus:' : 'Add to focus:'} ${sl.headline}`}
                      className="p-0.5 text-[var(--ink-muted)] hover:text-[var(--accent)] shrink-0 cursor-pointer"
                    >
                      {sl.focused ? (
                        <CheckSquare
                          className="w-[17px] h-[17px] text-[var(--accent)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <Square className="w-[17px] h-[17px]" aria-hidden="true" />
                      )}
                    </button>

                    {/* Clickable Curation Item -> Jumps to Modality Sub-Page */}
                    <button
                      type="button"
                      onClick={() => onJumpToSlice(sl.id)}
                      className="flex-1 min-w-0 text-left flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-5 cursor-pointer group"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-5 min-w-0">
                        <span className="font-mono text-[11.5px] text-[var(--ink-muted)] sm:min-w-[68px] tabular-nums shrink-0">
                          {sl.id}
                        </span>

                        <div className="min-w-0 space-y-1">
                          <h3 className="text-[15px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent)] transition-colors">
                            {sl.headline}
                          </h3>
                          <p className="text-[14px] text-[var(--ink-muted)] line-clamp-1">
                            {sl.summary}
                          </p>
                        </div>
                      </div>

                      <span className="self-start sm:self-center inline-flex items-center gap-1 text-[12px] font-medium text-[var(--ink-muted)] group-hover:text-[var(--accent)] whitespace-nowrap shrink-0 transition-colors">
                        <span>{modMeta.tabLabel}</span>
                        <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      ) : (
        <ModalityCurationSubPage
          modality={sourcesSubPage}
          sources={sources}
          slices={slices}
          mentions={mentions}
          sourceFilterId={sourceFilterId}
          highlightedSliceId={highlightedSliceId}
          onBackToCuration={() => onSelectSubPage('curation')}
          onSelectSourceFilter={onSelectSourceFilter}
          onToggleSliceFocus={onToggleSliceFocus}
          onApplySliceIdsFocus={onApplySliceIdsFocus}
          onSelectAllInModality={onIncludeModalitySlices}
        />
      )}

      {/* 4. Variation 5 Primary Accent Action Bar */}
      <div className="pt-2 flex items-center justify-end">
        <button
          type="button"
          disabled={totalFocusedCount === 0}
          onClick={onContinueToOntology}
          className="min-h-[42px] px-5 py-2.5 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[13.5px] font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0 transition-opacity cursor-pointer"
        >
          <span>Continue Investigation ({totalFocusedCount})</span>
          <ArrowRight className="w-4 h-4 shrink-0" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

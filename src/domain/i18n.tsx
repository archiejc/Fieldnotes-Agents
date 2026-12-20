import React, { createContext, useContext, useMemo } from 'react';
import { CASE_04_EN_PROJECT_TITLE } from './case04En';
import {
  CASE_DOSSIER_TITLE,
  ENTITY_COLOR_STYLES,
  MODALITY_CURATION_META,
  MODALITY_READABLE,
  SLICE_CONTENT_CATEGORY_LABELS_ZH,
  STAGES,
  formatShortSourceName,
  formatSliceSpot,
  shortSourceName,
  type DataSlice,
  type EntityColorKey,
  type ModalityCurationMeta,
  type ProjectSource,
  type SliceContentCategory,
  type SourceModality,
  type StageMeta,
} from './data';

export type AppLocale = 'zh' | 'en';
export const LOCALE_STORAGE_KEY = 'fieldnotes-locale';

export function resolveInitialLocale(): AppLocale {
  if (typeof window === 'undefined') return 'zh';
  try {
    const q = new URLSearchParams(window.location.search).get('lang')?.trim().toLowerCase();
    if (q === 'en' || q === 'en-us' || q === 'en-gb') return 'en';
    if (q === 'zh' || q === 'zh-cn') return 'zh';
  } catch { /* ignore */ }
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY)?.trim().toLowerCase();
    if (stored === 'en' || stored === 'zh') return stored;
  } catch { /* ignore */ }
  return 'zh';
}

export interface LocaleContextValue {
  locale: AppLocale;
  setLocale: (next: AppLocale) => void;
  toggleLocale: () => void;
}

const defaultSetLocale = () => {};

export const LocaleContext = createContext<LocaleContextValue>({
  locale: 'zh',
  setLocale: defaultSetLocale,
  toggleLocale: defaultSetLocale,
});

export function LocaleProvider({
  locale,
  setLocale,
  children,
}: {
  locale: AppLocale;
  setLocale?: (next: AppLocale) => void;
  children?: React.ReactNode;
}) {
  const value = useMemo<LocaleContextValue>(() => {
    const apply = setLocale ?? defaultSetLocale;
    return { locale, setLocale: apply, toggleLocale: () => apply(locale === 'zh' ? 'en' : 'zh') };
  }, [locale, setLocale]);
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export const useLocale = (): LocaleContextValue => useContext(LocaleContext);

export const STAGES_EN: ReadonlyArray<StageMeta> = [
  { id: 'sources', step: '01', label: 'Data Curation', tagline: 'Review multimodal sources and scope high-signal research excerpts' },
  { id: 'ontology', step: '02', label: 'Ontology', tagline: 'Compose or switch analytical lenses defining entity and relation schemas' },
  { id: 'studio', step: '03', label: 'Knowledge Graph', tagline: 'Explore grounded entity-relation networks and core tensions with provenance' },
  { id: 'synthesis', step: '04', label: 'Synthesis', tagline: 'Author traceable cross-source synthesis reports and research deliverables' },
];

export function formatEditorialProjectTitle(
  rawTitle: string,
  isEn = false,
  isCase04Seed?: boolean,
): string {
  const title = rawTitle?.trim();
  if (!title) return isEn ? 'Untitled Research Project' : '未命名研究项目';
  if (isCase04Seed !== false && (title === CASE_DOSSIER_TITLE || title === CASE_04_EN_PROJECT_TITLE)) {
    return title.slice(title.indexOf(' · ') + 3);
  }
  return title;
}

export function formatEditorialProjectDescription(
  rawDesc?: string | null,
  isCase04Seed?: boolean,
): string {
  const description = rawDesc?.trim() ?? '';
  if (isCase04Seed === false) return description;
  return description.replace(/^FieldNotes · (?:案例 #04：(?=东巷)|Case #04: (?=East Alley))/, '');
}

export function formatExcerptChipLabel(sliceId: string, isEn = false): string {
  const trimmed = (sliceId ?? '').trim();
  const suffix = (/^(?:SLC|SL)[-_]?(.+)$/i.exec(trimmed)?.[1] ?? trimmed).trim();
  if (!suffix) return isEn ? 'Excerpt' : '摘录';
  return isEn ? `Excerpt ${suffix}` : `摘录 ${suffix}`;
}

const CURATION_NOTICE_EXACT_EN: Record<string, string> = {
  '已恢复全部预处理切片进入聚焦范围。': 'All excerpts are back in scope.',
  '已清空当前切片聚焦范围。': 'No excerpts are in scope.',
};

const CURATION_NOTICE_PATTERNS_EN: Array<[RegExp, (...g: string[]) => string]> = [
  [/^已按当前筛选聚焦 (\d+) \/ (\d+) 条切片。$/, (a, b) => `${a} of ${b} ${b === '1' ? 'excerpt' : 'excerpts'} in scope.`],
  [/^当前范围已包含全部 (\d+) 条切片。$/, (n) => `All excerpts are in scope (${n}).`],
  [/^切片 (\S+) 已(纳入|移出)聚焦范围。$/, (id, act) => `${formatExcerptChipLabel(id, true)} is now ${act === '纳入' ? 'in' : 'out of'} scope.`],
  [/^(.+)已(纳入|移出)当前聚焦范围。$/, (src, act) => `“${src}” is now ${act === '纳入' ? 'in' : 'out of'} scope.`],
  [/^已定位切片 (\S+) 的原始素材溯源。$/, (id) => `Located the source for ${formatExcerptChipLabel(id, true)}.`],
  [/^已聚焦(?:主题|匹配)“(.+)”下?的 (\d+) 条切片。$/, (lbl, n) => `${n} ${n === '1' ? 'excerpt' : 'excerpts'} in scope for “${lbl}”.`],
  [/^已将 (\d+) 条切片纳入聚焦范围。$/, (n) => `Added ${n} ${n === '1' ? 'excerpt' : 'excerpts'} to scope.`],
  [/^已将“(.+)”整理为切片 (\S+)。$/, (title, id) => `Added “${title}” as ${formatExcerptChipLabel(id, true)}.`],
];

export function formatCurationNotice(notice: string, locale: AppLocale): string {
  if (!notice || locale === 'zh') return notice;
  if (CURATION_NOTICE_EXACT_EN[notice]) return CURATION_NOTICE_EXACT_EN[notice]!;
  for (const [re, fmt] of CURATION_NOTICE_PATTERNS_EN) {
    const m = re.exec(notice);
    if (m) return fmt(...m.slice(1));
  }
  return notice;
}

export const formatSourceSpanCount = (count: number, isEn = false): string =>
  isEn ? `${count} ${count === 1 ? 'source' : 'sources'}` : `${count} 篇`;

const AGENT_TEXT_RULES_EN: Array<[RegExp, string]> = [
  [/\bCase\s*#\d+\b/gi, 'This sample project'],
  [/\[SLC-\*\]\s*evidence slices/gi, 'research excerpts'],
  [/\[SLC-\*\]/gi, 'excerpts'],
  [/\bmultimodal field sources\b/gi, 'multimodal sources'],
  [/\bevidence slices\b/gi, 'research excerpts'],
  [/\bcontradiction slices\b/gi, 'contradiction excerpts'],
  [/\bslices\b/gi, 'excerpts'],
];

const AGENT_TEXT_RULES_ZH: Array<[RegExp, string]> = [
  [/(?:当前案例|案例\s*#\d+|Case\s*#\d+)/gi, '当前示例项目'],
  [/\[SLC-\*\]\s*证据切片/g, '研究摘录'],
  [/\[SLC-\*\]/g, '研究摘录'],
  [/多模态原始素材/g, '多模态研究资料'],
  [/多模态素材/g, '多模态研究资料'],
  [/原始素材/g, '研究资料'],
  [/证据切片/g, '研究摘录'],
  [/聚焦切片/g, '聚焦摘录'],
  [/矛盾切片/g, '冲突摘录'],
  [/切片/g, '摘录'],
];

export function sanitizeAgentUiText(text: string, isEn = false): string {
  let out = text ?? '';
  for (const [re, rep] of isEn ? AGENT_TEXT_RULES_EN : AGENT_TEXT_RULES_ZH) {
    out = out.replace(re, rep);
  }
  return out;
}

export const getStagesForLocale = (locale: AppLocale): ReadonlyArray<StageMeta> =>
  locale === 'en' ? STAGES_EN : STAGES;

export const SIDEKICK_CLI_ORDER = ['codex', 'agy', 'pi', 'claude', 'dsh'] as const;
export type SidekickCliId = (typeof SIDEKICK_CLI_ORDER)[number];

export const isSupportedSidekickCliId = (id: unknown): id is SidekickCliId =>
  typeof id === 'string' && (SIDEKICK_CLI_ORDER as ReadonlyArray<string>).includes(id);

const CLI_DISPLAY_NAMES: Record<string, string> = {
  codex: 'Codex',
  agy: 'Antigravity',
  claude: 'Claude Code',
  dsh: 'DeepSeek Harness',
};

export function getCliHarnessDisplayName(id: string, locale: AppLocale): string {
  return CLI_DISPLAY_NAMES[id] ?? (locale === 'en' ? 'Local Deploy' : '本地部署');
}

export const getCliHarnessCompactLabel = getCliHarnessDisplayName;

export const MODALITY_READABLE_EN: Record<SourceModality, string> = {
  document: 'Docs',
  audio: 'Audio',
  image: 'Photos',
  video: 'Video',
};

export const MODALITY_SINGULAR_EN: Record<SourceModality, string> = {
  document: 'Document',
  audio: 'Audio',
  image: 'Photo',
  video: 'Video',
};

export const MODALITY_CURATION_META_EN: Record<SourceModality, ModalityCurationMeta> = {
  document: {
    modality: 'document', label: 'Document', pluralLabel: 'Docs',
    pageTitle: 'Document Sources', subPageTitle: 'Documents (PDF · TXT)',
    slicingStrategy: 'Extracted along clause and paragraph boundaries, preserving page numbers, footnotes, ticket IDs, and speaker anchors',
    unitNoun: 'text excerpt', formatBadge: 'PDF / TXT',
  },
  audio: {
    modality: 'audio', label: 'Audio', pluralLabel: 'Audio',
    pageTitle: 'Audio Sources', subPageTitle: 'Audio Recordings (MP3 · WAV)',
    slicingStrategy: 'Extracted by time windows and acoustic events, preserving timestamps, waveform anchors, and ambient audio notes',
    unitNoun: 'audio window', formatBadge: 'MP3 / WAV',
  },
  image: {
    modality: 'image', label: 'Photo', pluralLabel: 'Photos',
    pageTitle: 'Photo Sources', subPageTitle: 'Field Photos (JPG · PNG)',
    slicingStrategy: 'Extracted by spatial bounding regions, preserving box coordinates and visual inspection notes',
    unitNoun: 'image region', formatBadge: 'JPG / PNG',
  },
  video: {
    modality: 'video', label: 'Video', pluralLabel: 'Video',
    pageTitle: 'Video Sources', subPageTitle: 'Field Video (MP4 · MOV)',
    slicingStrategy: 'Extracted by keyframes and behavioral clips, aligning visual framing, trajectories, and spoken commentary',
    unitNoun: 'video clip', formatBadge: 'MP4 / MOV',
  },
};

export const getModalityLabel = (modality: SourceModality, locale: AppLocale): string =>
  locale === 'en' ? MODALITY_READABLE_EN[modality] : MODALITY_READABLE[modality];

export const getModalitySingularLabel = (modality: SourceModality, locale: AppLocale): string =>
  locale === 'en' ? MODALITY_SINGULAR_EN[modality] : MODALITY_READABLE[modality];

export const getModalityMeta = (modality: SourceModality, locale: AppLocale): ModalityCurationMeta =>
  locale === 'en' ? MODALITY_CURATION_META_EN[modality] : MODALITY_CURATION_META[modality];

export const SLICE_CONTENT_CATEGORY_LABELS_EN: Record<SliceContentCategory, string> = {
  text: 'Text', image: 'Images', table: 'Tables', formula: 'Formulas', audio: 'Audio', video: 'Video',
};

export const getSliceContentCategoryLabel = (category: SliceContentCategory, locale: AppLocale): string =>
  locale === 'en' ? SLICE_CONTENT_CATEGORY_LABELS_EN[category] : SLICE_CONTENT_CATEGORY_LABELS_ZH[category];

export const ENTITY_COLOR_LABELS_EN: Record<EntityColorKey, string> = {
  teal: 'Assets & Fixtures', lapis: 'Actors & Groups', amber: 'Faults & Hazards',
  crimson: 'Tensions & Conflicts', forest: 'Places & Corridors', plum: 'Records & Logs',
};

export const getEntityColorLabel = (color: EntityColorKey, locale: AppLocale): string =>
  locale === 'en' ? ENTITY_COLOR_LABELS_EN[color] : ENTITY_COLOR_STYLES[color].label;

export function shortSourceNameForLocale(sourceId: string, locale: AppLocale, fallbackTitle?: string): string {
  if (locale === 'zh') return shortSourceName(sourceId, fallbackTitle);
  if (fallbackTitle) return fallbackTitle.length > 28 ? `${fallbackTitle.slice(0, 27)}…` : fallbackTitle;
  return sourceId;
}

export function formatShortSourceNameForLocale(
  source: ProjectSource | string,
  locale: AppLocale,
  fallbackTitle?: string,
): string {
  const id = typeof source === 'string' ? source : source.id;
  const title = typeof source === 'string' ? fallbackTitle : source.shortTitle ?? source.title;
  if (locale === 'zh') return formatShortSourceName(id, title);
  const raw = (title || id || '').trim();
  return raw.length > 24 ? `${raw.slice(0, 23)}…` : raw;
}

export function formatSliceSpotForLocale(
  sliceOrLocator: DataSlice | string,
  sourceOrModality: ProjectSource | SourceModality | undefined,
  locale: AppLocale,
): string {
  if (locale === 'zh') return formatSliceSpot(sliceOrLocator, sourceOrModality);
  const locator = typeof sliceOrLocator === 'string' ? sliceOrLocator : sliceOrLocator.locator;
  const modality: SourceModality =
    typeof sourceOrModality === 'string' ? sourceOrModality : sourceOrModality?.modality ?? 'document';

  const pageMatch = /^(?:Page\s+|第\s*)(\d+)(?:\s*页)?/i.exec(locator);
  const boxMatch = /^(?:Box|区域)\s*#?(\d+)/i.exec(locator);
  const timeMatch = /(\d{2}:\d{2}(?:\s*[–-]\s*\d{2}:\d{2})?)/.exec(locator);
  const spot = pageMatch
    ? `Page ${pageMatch[1]}`
    : boxMatch
      ? `Box #${boxMatch[1]}`
      : timeMatch
        ? timeMatch[1]!
        : modality === 'document'
          ? locator.split('·')[0]!.trim()
          : locator.length > 20 ? `${locator.slice(0, 19)}…` : locator;

  if (sourceOrModality && typeof sourceOrModality !== 'string') {
    const shortSrc = shortSourceNameForLocale(
      sourceOrModality.id, locale, sourceOrModality.shortTitle ?? sourceOrModality.title,
    );
    return `${shortSrc} · ${spot}`;
  }
  return spot;
}

const PRESET_LENS_LABELS: Record<AppLocale, Record<string, string>> = {
  en: { balanced: 'Socio-Technical', safety: 'Safety & Perception', audit: 'Ops & Fault Chain' },
  zh: { balanced: '社会技术视角', safety: '安全与感知', audit: '运维故障链' },
};

export const getPresetLensShortLabel = (id: string | null | undefined, locale: AppLocale): string | null =>
  (id && PRESET_LENS_LABELS[locale][id]) || null;

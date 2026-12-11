import React, { createContext, useContext, useMemo } from 'react';
import {
  ENTITY_COLOR_STYLES,
  MODALITY_CURATION_META,
  MODALITY_READABLE,
  SHORT_SOURCE_NAMES,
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
  if (typeof window === 'undefined') {
    return 'zh';
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const queryLang = params.get('lang')?.trim().toLowerCase();
    if (queryLang === 'en' || queryLang === 'en-us' || queryLang === 'en-gb') {
      return 'en';
    }
    if (queryLang === 'zh' || queryLang === 'zh-cn') {
      return 'zh';
    }
  } catch {
    // Ignore URL parsing issues
  }
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY)?.trim().toLowerCase();
    if (stored === 'en') return 'en';
    if (stored === 'zh') return 'zh';
  } catch {
    // Ignore storage issues in restricted sandboxes
  }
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
    return {
      locale,
      setLocale: apply,
      toggleLocale: () => apply(locale === 'zh' ? 'en' : 'zh'),
    };
  }, [locale, setLocale]);

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleContextValue {
  return useContext(LocaleContext);
}

export const STAGES_EN: ReadonlyArray<StageMeta> = [
  {
    id: 'sources',
    step: '01',
    label: 'Data Curation',
    tagline: 'Review multimodal sources and scope high-signal research excerpts',
  },
  {
    id: 'ontology',
    step: '02',
    label: 'Ontology',
    tagline: 'Compose or switch analytical lenses defining entity and relation schemas',
  },
  {
    id: 'studio',
    step: '03',
    label: 'Knowledge Graph',
    tagline: 'Explore grounded entity-relation networks and core tensions with provenance',
  },
  {
    id: 'synthesis',
    step: '04',
    label: 'Synthesis',
    tagline: 'Author traceable cross-source synthesis reports and research deliverables',
  },
];

const EDITORIAL_CASE_PREFIX_RE =
  /^(?:FieldNotes\s*[·:：—–-]\s*)?(?:Case|案例)\s*#\d+\s*(?:[·:：—–-]\s*|\s+)?/i;
const EDITORIAL_CASE_INLINE_RE =
  /(?:FieldNotes\s*[·:：—–-]\s*)?(?:\bCase|案例)\s*#\d+\b\s*[·:：—–-]?\s*/gi;

export function formatEditorialProjectTitle(
  rawTitle: string,
  isEn = false,
): string {
  const cleaned = (rawTitle ?? '')
    .replace(EDITORIAL_CASE_PREFIX_RE, '')
    .replace(EDITORIAL_CASE_INLINE_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || (isEn ? 'Untitled Research Project' : '未命名研究项目');
}

export function formatEditorialProjectDescription(
  rawDesc?: string | null,
): string {
  if (!rawDesc) return '';
  return rawDesc
    .replace(EDITORIAL_CASE_PREFIX_RE, '')
    .replace(EDITORIAL_CASE_INLINE_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function formatExcerptChipLabel(
  sliceId: string,
  isEn = false,
): string {
  const trimmed = (sliceId ?? '').trim();
  const match = /^(?:SLC|SL)[-_]?(.+)$/i.exec(trimmed);
  const suffix = match?.[1] ? match[1].trim() : trimmed;
  if (!suffix) {
    return isEn ? 'Excerpt' : '摘录';
  }
  return isEn ? `Excerpt ${suffix}` : `摘录 ${suffix}`;
}

export function formatSourceSpanCount(count: number, isEn = false): string {
  if (isEn) {
    return `${count} ${count === 1 ? 'source' : 'sources'}`;
  }
  return `${count} 篇`;
}

export function sanitizeAgentUiText(text: string, isEn = false): string {
  let out = text ?? '';
  if (isEn) {
    out = out
      .replace(/\bCase\s*#\d+\b/gi, 'This sample project')
      .replace(/\[SLC-\*\]\s*evidence slices/gi, 'research excerpts')
      .replace(/\[SLC-\*\]/gi, 'excerpts')
      .replace(/\bmultimodal field sources\b/gi, 'multimodal sources')
      .replace(/\bevidence slices\b/gi, 'research excerpts')
      .replace(/\bcontradiction slices\b/gi, 'contradiction excerpts')
      .replace(/\bslices\b/gi, 'excerpts');
  } else {
    out = out
      .replace(/(?:当前案例|案例\s*#\d+|Case\s*#\d+)/gi, '当前示例项目')
      .replace(/\[SLC-\*\]\s*证据切片/g, '研究摘录')
      .replace(/\[SLC-\*\]/g, '研究摘录')
      .replace(/多模态原始素材/g, '多模态研究资料')
      .replace(/多模态素材/g, '多模态研究资料')
      .replace(/原始素材/g, '研究资料')
      .replace(/证据切片/g, '研究摘录')
      .replace(/聚焦切片/g, '聚焦摘录')
      .replace(/矛盾切片/g, '冲突摘录')
      .replace(/切片/g, '摘录');
  }
  return out;
}

export function getStagesForLocale(locale: AppLocale): ReadonlyArray<StageMeta> {
  return locale === 'en' ? STAGES_EN : STAGES;
}

export const SIDEKICK_CLI_ORDER = ['codex', 'agy', 'pi', 'claude', 'dsh'] as const;
export type SidekickCliId = (typeof SIDEKICK_CLI_ORDER)[number];

export function isSupportedSidekickCliId(id: unknown): id is SidekickCliId {
  return (
    typeof id === 'string' &&
    (SIDEKICK_CLI_ORDER as ReadonlyArray<string>).includes(id)
  );
}

/**
 * Productized user-facing labels for the exact 5 Sidekick CLI harnesses.
 * Never exposes internal `pi` technology name in UI text.
 */
export function getCliHarnessDisplayName(
  id: string,
  locale: AppLocale,
): string {
  switch (id) {
    case 'codex':
      return 'Codex';
    case 'agy':
      return 'Antigravity';
    case 'pi':
      return locale === 'en' ? 'Local Deploy' : '本地部署';
    case 'claude':
      return 'Claude Code';
    case 'dsh':
      return 'DeepSeek Harness';
    default:
      return locale === 'en' ? 'Local Deploy' : '本地部署';
  }
}

export function getCliHarnessCompactLabel(
  id: string,
  locale: AppLocale,
): string {
  switch (id) {
    case 'codex':
      return 'Codex';
    case 'agy':
      return 'Antigravity';
    case 'pi':
      return locale === 'en' ? 'Local Deploy' : '本地部署';
    case 'claude':
      return 'Claude Code';
    case 'dsh':
      return 'DeepSeek Harness';
    default:
      return locale === 'en' ? 'Local Deploy' : '本地部署';
  }
}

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
    modality: 'document',
    label: 'Document',
    pluralLabel: 'Docs',
    pageTitle: 'Document Sources',
    subPageTitle: 'Documents (PDF · TXT)',
    slicingStrategy: 'Extracted along clause and paragraph boundaries, preserving page numbers, footnotes, ticket IDs, and speaker anchors',
    unitNoun: 'text excerpt',
    formatBadge: 'PDF / TXT',
  },
  audio: {
    modality: 'audio',
    label: 'Audio',
    pluralLabel: 'Audio',
    pageTitle: 'Audio Sources',
    subPageTitle: 'Audio Recordings (MP3 · WAV)',
    slicingStrategy: 'Extracted by time windows and acoustic events, preserving timestamps, waveform anchors, and ambient audio notes',
    unitNoun: 'audio window',
    formatBadge: 'MP3 / WAV',
  },
  image: {
    modality: 'image',
    label: 'Photo',
    pluralLabel: 'Photos',
    pageTitle: 'Photo Sources',
    subPageTitle: 'Field Photos (JPG · PNG)',
    slicingStrategy: 'Extracted by spatial bounding regions, preserving box coordinates and visual inspection notes',
    unitNoun: 'image region',
    formatBadge: 'JPG / PNG',
  },
  video: {
    modality: 'video',
    label: 'Video',
    pluralLabel: 'Video',
    pageTitle: 'Video Sources',
    subPageTitle: 'Field Video (MP4 · MOV)',
    slicingStrategy: 'Extracted by keyframes and behavioral clips, aligning visual framing, trajectories, and spoken commentary',
    unitNoun: 'video clip',
    formatBadge: 'MP4 / MOV',
  },
};

export function getModalityLabel(modality: SourceModality, locale: AppLocale): string {
  return locale === 'en' ? MODALITY_READABLE_EN[modality] : MODALITY_READABLE[modality];
}

export function getModalitySingularLabel(modality: SourceModality, locale: AppLocale): string {
  return locale === 'en' ? MODALITY_SINGULAR_EN[modality] : MODALITY_READABLE[modality];
}

export function getModalityMeta(modality: SourceModality, locale: AppLocale): ModalityCurationMeta {
  return locale === 'en' ? MODALITY_CURATION_META_EN[modality] : MODALITY_CURATION_META[modality];
}

export const SLICE_CONTENT_CATEGORY_LABELS_EN: Record<SliceContentCategory, string> = {
  text: 'Text',
  image: 'Images',
  table: 'Tables',
  formula: 'Formulas',
  audio: 'Audio',
  video: 'Video',
};

export function getSliceContentCategoryLabel(
  category: SliceContentCategory,
  locale: AppLocale,
): string {
  return locale === 'en'
    ? SLICE_CONTENT_CATEGORY_LABELS_EN[category]
    : SLICE_CONTENT_CATEGORY_LABELS_ZH[category];
}

export const ENTITY_COLOR_LABELS_EN: Record<EntityColorKey, string> = {
  teal: 'Assets & Fixtures',
  lapis: 'Actors & Groups',
  amber: 'Faults & Hazards',
  crimson: 'Tensions & Conflicts',
  forest: 'Places & Corridors',
  plum: 'Records & Logs',
};

export function getEntityColorLabel(color: EntityColorKey, locale: AppLocale): string {
  return locale === 'en' ? ENTITY_COLOR_LABELS_EN[color] : ENTITY_COLOR_STYLES[color].label;
}

export const SHORT_SOURCE_NAMES_EN: Record<string, string> = {
  'SRC-01': 'Municipal Repair Log',
  'SRC-02': 'Ms. Lin Interview',
  'SRC-03': 'East Alley Night Audio',
  'SRC-04': 'East Alley Night Photo',
  'SRC-05': '21:30 Dusk Walk Video',
  'SRC-06': 'R-04 Cabinet Photo',
  'SRC-07': 'IR Footfall Report PDF',
};

export function shortSourceNameForLocale(
  sourceId: string,
  locale: AppLocale,
  fallbackTitle?: string,
): string {
  if (locale === 'zh') {
    return shortSourceName(sourceId, fallbackTitle);
  }
  if (SHORT_SOURCE_NAMES_EN[sourceId]) {
    return SHORT_SOURCE_NAMES_EN[sourceId];
  }
  if (fallbackTitle) {
    return fallbackTitle.length > 28 ? `${fallbackTitle.slice(0, 27)}…` : fallbackTitle;
  }
  return sourceId;
}

export function formatShortSourceNameForLocale(
  titleOrId: string,
  locale: AppLocale,
  fallbackTitle?: string,
): string {
  if (locale === 'zh') {
    return formatShortSourceName(titleOrId, fallbackTitle);
  }
  if (SHORT_SOURCE_NAMES_EN[titleOrId]) {
    return SHORT_SOURCE_NAMES_EN[titleOrId];
  }
  const raw = (fallbackTitle || titleOrId || '').trim();
  return raw.length > 24 ? `${raw.slice(0, 23)}…` : raw;
}

export function formatSliceSpotForLocale(
  sliceOrLocator: DataSlice | string,
  sourceOrModality: ProjectSource | SourceModality | undefined,
  locale: AppLocale,
): string {
  if (locale === 'zh') {
    return formatSliceSpot(sliceOrLocator, sourceOrModality);
  }

  const locator =
    typeof sliceOrLocator === 'string' ? sliceOrLocator : sliceOrLocator.locator;
  const modality: SourceModality =
    typeof sourceOrModality === 'string'
      ? sourceOrModality
      : sourceOrModality?.modality ?? 'document';

  let spot: string;
  const pageMatch = /^(?:Page\s+|第\s*)(\d+)(?:\s*页)?/i.exec(locator);
  if (pageMatch) {
    spot = `Page ${pageMatch[1]}`;
  } else {
    const boxMatch = /^(?:Box|区域)\s*#?(\d+)/i.exec(locator);
    if (boxMatch) {
      spot = `Box #${boxMatch[1]}`;
    } else {
      const timeMatch = /(\d{2}:\d{2}(?:\s*[–-]\s*\d{2}:\d{2})?)/.exec(locator);
      if (timeMatch) {
        spot = timeMatch[1];
      } else if (modality === 'document') {
        spot = locator.split('·')[0].trim();
      } else {
        spot = locator.length > 20 ? `${locator.slice(0, 19)}…` : locator;
      }
    }
  }

  if (sourceOrModality && typeof sourceOrModality !== 'string') {
    const shortSrc = shortSourceNameForLocale(
      sourceOrModality.id,
      locale,
      sourceOrModality.title,
    );
    return `${shortSrc} · ${spot}`;
  }
  return spot;
}

export function getPresetLensShortLabel(
  id: string | null | undefined,
  locale: AppLocale,
): string | null {
  if (locale === 'en') {
    if (id === 'balanced') return 'Socio-Technical';
    if (id === 'safety') return 'Safety & Perception';
    if (id === 'audit') return 'Ops & Fault Chain';
    return null;
  }
  if (id === 'balanced') return '社会技术视角';
  if (id === 'safety') return '安全与感知';
  if (id === 'audit') return '运维故障链';
  return null;
}

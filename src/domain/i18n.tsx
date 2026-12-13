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

// Only the bundled sample has a presentation prefix. A case number in a
// researcher's title or description is part of the project's identity.
export function formatEditorialProjectTitle(
  rawTitle: string,
  isEn = false,
  isCase04Seed?: boolean,
): string {
  const title = rawTitle?.trim();
  if (!title) return isEn ? 'Untitled Research Project' : '未命名研究项目';
  if (
    isCase04Seed !== false &&
    (title === CASE_DOSSIER_TITLE || title === CASE_04_EN_PROJECT_TITLE)
  ) {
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

// These curation notices also arrive from persisted workspaces. Translate only
// the system templates at render time, leaving source titles and free text intact.
export function formatCurationNotice(notice: string, locale: AppLocale): string {
  if (!notice || locale === 'zh') return notice;
  if (notice === '已恢复全部预处理切片进入聚焦范围。') return 'All excerpts are back in scope.';
  if (notice === '已清空当前切片聚焦范围。') return 'No excerpts are in scope.';

  const filtered = /^已按当前筛选聚焦 (\d+) \/ (\d+) 条切片。$/.exec(notice);
  if (filtered) {
    const total = filtered[2];
    return `${filtered[1]} of ${total} ${total === '1' ? 'excerpt' : 'excerpts'} in scope.`;
  }
  const all = /^当前范围已包含全部 (\d+) 条切片。$/.exec(notice);
  if (all) return `All excerpts are in scope (${all[1]}).`;
  const excerpt = /^切片 (\S+) 已(纳入|移出)聚焦范围。$/.exec(notice);
  if (excerpt) {
    const label = formatExcerptChipLabel(excerpt[1], true);
    return `${label} is now ${excerpt[2] === '纳入' ? 'in' : 'out of'} scope.`;
  }
  const source = /^(.+)已(纳入|移出)当前聚焦范围。$/.exec(notice);
  if (source) return `“${source[1]}” is now ${source[2] === '纳入' ? 'in' : 'out of'} scope.`;
  const located = /^已定位切片 (\S+) 的原始素材溯源。$/.exec(notice);
  if (located) return `Located the source for ${formatExcerptChipLabel(located[1], true)}.`;
  const cluster = /^已聚焦(?:主题|匹配)“(.+)”下?的 (\d+) 条切片。$/.exec(notice);
  if (cluster) return `${cluster[2]} ${cluster[2] === '1' ? 'excerpt' : 'excerpts'} in scope for “${cluster[1]}”.`;
  const added = /^已将 (\d+) 条切片纳入聚焦范围。$/.exec(notice);
  if (added) return `Added ${added[1]} ${added[1] === '1' ? 'excerpt' : 'excerpts'} to scope.`;
  const note = /^已将“(.+)”整理为切片 (\S+)。$/.exec(notice);
  if (note) return `Added “${note[1]}” as ${formatExcerptChipLabel(note[2], true)}.`;
  return notice;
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

export function shortSourceNameForLocale(
  sourceId: string,
  locale: AppLocale,
  fallbackTitle?: string,
): string {
  if (locale === 'zh') {
    return shortSourceName(sourceId, fallbackTitle);
  }
  if (fallbackTitle) {
    return fallbackTitle.length > 28 ? `${fallbackTitle.slice(0, 27)}…` : fallbackTitle;
  }
  return sourceId;
}

export function formatShortSourceNameForLocale(
  source: ProjectSource | string,
  locale: AppLocale,
  fallbackTitle?: string,
): string {
  const id = typeof source === 'string' ? source : source.id;
  const title = typeof source === 'string' ? fallbackTitle : source.shortTitle ?? source.title;
  if (locale === 'zh') {
    return formatShortSourceName(id, title);
  }
  const raw = (title || id || '').trim();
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
      sourceOrModality.shortTitle ?? sourceOrModality.title,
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

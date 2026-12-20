import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Code2,
  Image as ImageIcon,
  Pause,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Volume2,
  X,
} from 'lucide-react';
import {
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceContentCategory,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import {
  classifySliceForStage01,
  computeStage01CategoryCounts,
  filterStage01Slices,
} from '../domain/curationHelpers';
import { computeSliceDistribution } from '../domain/distribution';
import type { CurateFilterPatch } from '../domain/workspace';
import { CASE_04_EN_THEMES } from '../domain/case04En';
import {
  formatExcerptChipLabel,
  formatShortSourceNameForLocale,
  formatSliceSpotForLocale,
  getSliceContentCategoryLabel,
  useLocale,
} from '../domain/i18n';
import { useMediaSegmentPlayer } from '../hooks/useMediaSegmentPlayer';
import {
  AcademicMarkdownTable,
  FormulaBlock,
  InlineAcademicText,
  isValidLatex,
} from './AcademicContent';
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';
import { PdfAnchorPreview } from './PdfAnchorPreview';
import { getThemeAccentDotClass } from './SliceDistributionChart';

export interface SourcesStageProps {
  projectId?: string;
  sources: ProjectSource[];
  slices: DataSlice[];
  highlightedSliceId: string | null;
  sourceFilterId: string | null;
  modalityFilter: SourceModality | null;
  contentCategoryFilter?: SliceContentCategory | null;
  signalFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  activeThemeSlug?: string;
  projectThemes?: ReadonlyArray<ProjectThemeItem>;
  reslicingSourceId?: string | null;
  onResliceSource?: (sourceId: string) => void;
  onUpdateFilters: (patch: CurateFilterPatch) => void;
  onResetFilters: () => void;
  onToggleSliceFocus?: (sliceId: string) => void;
  onToggleSourceInclusion?: (sourceId: string) => void;
}

const CORE_ACADEMIC_CATEGORIES: ReadonlyArray<SliceContentCategory> = [
  'text',
  'formula',
  'table',
  'image',
];

const CASE04_THEME_TAKEAWAY_ZH: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: '6 月 12 日维修结单声明 vs. 6 月 16–18 日夜间持续熄灯',
  mobility: '行人夜间避开东巷并绕行至南街商业路段',
  hardware: '#07 号路灯与 R-04 壁挂继电箱物理运行状态',
};

const CASE04_THEME_TAKEAWAY_EN: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'Jun 12 repair closure claim vs. Jun 16–18 persistent nighttime blackout',
  mobility: 'Pedestrians avoid East Alley after 21:00 and detour via South Street',
  hardware: 'Physical diagnostics across Streetlamp #07 and R-04 Relay Cabinet',
};

function getParserProvenanceLabel(sl: DataSlice, isEn: boolean): string | null {
  const actual =
    typeof sl.structuredPayload?.actualParserSource === 'string' &&
    sl.structuredPayload.actualParserSource.trim().length > 0
      ? sl.structuredPayload.actualParserSource.trim()
      : '';
  const mode =
    typeof sl.structuredPayload?.parserMode === 'string' &&
    sl.structuredPayload.parserMode.trim().length > 0
      ? sl.structuredPayload.parserMode.trim()
      : '';
  const prov =
    typeof sl.structuredPayload?.parserProvenance === 'string' &&
    sl.structuredPayload.parserProvenance.trim().length > 0
      ? sl.structuredPayload.parserProvenance.trim()
      : '';
  const raw = actual || mode || prov;
  if (!raw) return null;
  if (raw === 'pp_structure_v3_docker') return 'PP-StructureV3 Docker';
  if (raw === 'pp_structure_v3_gpu') {
    return isEn ? 'PP-StructureV3 GPU' : 'PP-StructureV3 GPU 加速';
  }
  if (raw === 'pp_structure_v3_remote') {
    return isEn ? 'PP-StructureV3 Remote' : 'PP-StructureV3 远程 GPU';
  }
  if (raw === 'local_vlm_openai') {
    return isEn ? 'Local VLM' : '本机视觉模型';
  }
  if (raw === 'host_cli_vision') {
    return isEn ? 'Host CLI Vision' : '宿主机 CLI 视觉';
  }
  if (raw === 'builtin_local' || raw === 'builtin') {
    return isEn ? 'Local Parser' : '本地解析器';
  }
  if (raw === 'hybrid_vlm') {
    return isEn ? 'Hybrid VLM' : '混合视觉解析';
  }
  if (raw === 'gemini_multimodal') {
    return isEn ? 'Gemini Multimodal' : 'Gemini 多模态';
  }
  if (raw === 'openai_vlm' || raw === 'openai_compatible_vlm') {
    return isEn ? 'Vision Model' : '视觉模型';
  }
  return raw;
}

function getParserFallbackInfo(sl: DataSlice): {
  occurred: boolean;
  reason: string | null;
} {
  const occurred = Boolean(
    sl.structuredPayload?.fallbackOccurred || sl.structuredPayload?.fallbackUsed,
  );
  const reason =
    typeof sl.structuredPayload?.fallbackReason === 'string' &&
    sl.structuredPayload.fallbackReason.trim().length > 0
      ? sl.structuredPayload.fallbackReason.trim()
      : null;
  return { occurred, reason };
}

function getSliceTypeTag(
  category: SliceContentCategory,
  isEn: boolean,
): {
  label: string;
  colorClass: string;
} {
  switch (category) {
    case 'formula':
      return { label: isEn ? 'Formula' : '公式', colorClass: 'text-[var(--accent-text)]' };
    case 'table':
      return { label: isEn ? 'Table' : '表格', colorClass: 'text-[var(--tension-text)]' };
    case 'image':
      return { label: isEn ? 'Image' : '图片', colorClass: 'text-[#1F6A64] dark:text-[#2DD4BF]' };
    case 'audio':
      return { label: isEn ? 'Audio' : '录音', colorClass: 'text-[var(--tension-text)]' };
    case 'video':
      return { label: isEn ? 'Video' : '视频', colorClass: 'text-[#B0482B] dark:text-[#F08F42]' };
    case 'text':
    default:
      return { label: isEn ? 'Text' : '文本', colorClass: 'text-[var(--ink-secondary)]' };
  }
}

function getStage01TabLabel(
  category: SliceContentCategory,
  locale: 'zh' | 'en',
  isEn: boolean,
): string {
  if (isEn) return getSliceContentCategoryLabel(category, locale);
  switch (category) {
    case 'text':
      return '正文文本';
    case 'formula':
      return '公式';
    case 'table':
      return '表格';
    case 'image':
      return '图表';
    case 'audio':
      return '音频';
    case 'video':
      return '视频';
    default:
      return getSliceContentCategoryLabel(category, locale);
  }
}

function formatRowPageCode(
  sl: DataSlice,
  spotLabel: string,
  isEn: boolean,
): string {
  if (sl.pageNo && sl.pageNo >= 1) {
    return isEn ? `p. ${sl.pageNo}` : `第 ${sl.pageNo} 页`;
  }
  const pageMatch = /^(?:Page\s+|第\s*)(\d+)(?:\s*页)?/i.exec(sl.locator.trim());
  if (pageMatch) {
    const pageNum = Number(pageMatch[1]);
    return isEn ? `p. ${pageNum}` : `第 ${pageNum} 页`;
  }
  const timeMatch = /(\d{2}:\d{2}(?:\s*[–-]\s*\d{2}:\d{2})?)/.exec(sl.locator);
  if (timeMatch) {
    return timeMatch[1]!.replace(/\s+/g, '');
  }
  const boxMatch = /^(?:Box|区域)\s*#?(\d+)/i.exec(sl.locator.trim());
  if (boxMatch) {
    return `#${boxMatch[1]}`;
  }
  return spotLabel.split('·').pop()?.trim() || formatExcerptChipLabel(sl.id, isEn);
}

function stripMathDelimiters(expr: string): string {
  const trimmed = expr.trim();
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length >= 4) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith('\\[') && trimmed.endsWith('\\]') && trimmed.length >= 4) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith('\\(') && trimmed.endsWith('\\)') && trimmed.length >= 4) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith('$') && trimmed.endsWith('$') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function hasBalancedTeXBracesAndEnvs(expr: string): boolean {
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  if (depth !== 0) return false;
  const begins = Array.from(expr.matchAll(/\\begin\{([^}]+)\}/g), (m) => m[1] ?? '');
  const ends = Array.from(expr.matchAll(/\\end\{([^}]+)\}/g), (m) => m[1] ?? '');
  if (begins.length !== ends.length) return false;
  for (let i = 0; i < begins.length; i += 1) {
    if (ends.filter((e) => e === begins[i]).length !== begins.filter((b) => b === begins[i]).length) {
      return false;
    }
  }
  return true;
}

function formatPlainFormulaPreview(raw: string): string {
  return raw
    .replace(/\$\$|\\\[|\\\]|\\\(|\\\)|(?<!\\)\$/g, ' ')
    .replace(/\\begin\{[^}]+\}(?:\{[^}]*\})?/g, ' ')
    .replace(/\\end\{[^}]+\}/g, ' ')
    .replace(/\\\\/g, ' ; ')
    .replace(/\\(?:quad|qquad|hspace\{[^}]*\})/g, ' ')
    .replace(/\\[,;:!]/g, ' ')
    .replace(/\s*&\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatInlineMathCandidate(text: string): string {
  if (
    !text ||
    text.includes('$') ||
    text.includes('\\(') ||
    text.includes('\\[')
  ) {
    return text;
  }
  if (!/\\[a-zA-Z]{2,}/.test(text)) {
    return text;
  }
  if (text.includes(' · ')) {
    return text
      .split(' · ')
      .map((part) => {
        const trimmed = part.trim();
        if (
          /\\[a-zA-Z]{2,}/.test(trimmed) &&
          !/[\u4E00-\u9FFF]/.test(trimmed) &&
          !trimmed.includes('\n') &&
          hasBalancedTeXBracesAndEnvs(trimmed) &&
          isValidLatex(trimmed, false)
        ) {
          return `$${trimmed}$`;
        }
        return part;
      })
      .join(' · ');
  }
  const trimmed = text.trim();
  if (
    !/[\u4E00-\u9FFF]/.test(text) &&
    !trimmed.includes('\n') &&
    hasBalancedTeXBracesAndEnvs(trimmed) &&
    isValidLatex(trimmed, false)
  ) {
    return `$${trimmed}$`;
  }
  return text;
}

function localizeSliceTitleForLocale(text: string, isEn: boolean): string {
  const formatted = formatInlineMathCandidate(text);
  if (isEn) return formatted;
  return formatted
    .replace(/\bLocator\b/gi, '页码定位')
    .replace(/\bPage\s+(\d+)\s+Formula\b/gi, '第 $1 页公式')
    .replace(/\bEquation\s*(\([^)]+\)|[\d.]+)?/gi, (_m, num) =>
      num ? `公式 ${num}` : '公式',
    );
}

export function formatSliceRowHeadline(
  sl: DataSlice,
  sliceCategory: SliceContentCategory,
  isEn: boolean,
): string {
  if (sliceCategory !== 'formula') {
    return localizeSliceTitleForLocale(sl.headline, isEn);
  }

  const localizePrefix = (p: string): string =>
    isEn
      ? p
      : p
          .replace(/\bPage\s+(\d+)\s+Formula\b/gi, '第 $1 页公式')
          .replace(/\bEquation\s*(\([^)]+\)|[\d.]+)?/gi, (_m, num) =>
            num ? `公式 ${num}` : '公式',
          );

  const raw = sl.headline.trim();
  const sepIdx = raw.indexOf(' · ');
  let prefix = '';
  let body = raw;
  if (sepIdx !== -1) {
    prefix = localizePrefix(raw.slice(0, sepIdx).trim());
    body = raw.slice(sepIdx + 3).trim();
  } else {
    const inlinePrefixMatch =
      /^((?:Page\s+\d+\s+Formula|第\s*\d+\s*页公式|Equation(?:\s*\([^)]+\)|\s*[\d.]+)?|公式(?:\s*\([^)]+\)|\s*[\d.]+)?)(?:\s*[:：])?)\s+(.*)$/i.exec(
        raw,
      );
    if (inlinePrefixMatch) {
      prefix = localizePrefix(inlinePrefixMatch[1]!.replace(/[:：]\s*$/, '').trim());
      body = inlinePrefixMatch[2]!.trim();
    }
  }

  const unwrappedBody = stripMathDelimiters(body);
  const looksTruncated =
    unwrappedBody.endsWith('...') ||
    unwrappedBody.endsWith('…') ||
    /\\\s*$/.test(unwrappedBody) ||
    !hasBalancedTeXBracesAndEnvs(unwrappedBody);
  const hasTeXTokens =
    /\\[a-zA-Z]{2,}|\\begin\{|\$|\\\(|\\\[/.test(body);
  const bodyValidTeX =
    !looksTruncated &&
    hasTeXTokens &&
    !/[\u4E00-\u9FFF]/.test(unwrappedBody) &&
    isValidLatex(unwrappedBody, false);

  if (bodyValidTeX) {
    return prefix ? `${prefix} · $${unwrappedBody}$` : `$${unwrappedBody}$`;
  }

  if (hasTeXTokens) {
    const fieldLatex = sl.fields.find((f) =>
      /^(?:equation|formula)\b/i.test(f.label.trim()),
    )?.value;
    const rawCandidate =
      typeof sl.structuredPayload?.latex === 'string' && sl.structuredPayload.latex.trim()
        ? sl.structuredPayload.latex
        : typeof fieldLatex === 'string'
          ? fieldLatex
          : '';
    const candidateClean = stripMathDelimiters(rawCandidate.replace(/\s+/g, ' ').trim());
    const isShortSingleLine =
      candidateClean.length > 0 &&
      candidateClean.length <= 120 &&
      !candidateClean.includes('\n') &&
      !/\\begin\{(?:array|aligned|align|cases|gather|split|matrix|pmatrix|bmatrix)\}/.test(
        candidateClean,
      ) &&
      hasBalancedTeXBracesAndEnvs(candidateClean) &&
      isValidLatex(candidateClean, false);

    if (isShortSingleLine) {
      return prefix ? `${prefix} · $${candidateClean}$` : `$${candidateClean}$`;
    }

    const plainTail = formatPlainFormulaPreview(body) || formatPlainFormulaPreview(candidateClean);
    return prefix
      ? plainTail
        ? `${prefix} · ${plainTail}`
        : prefix
      : plainTail || localizeTitleFallback(raw, isEn);
  }

  return localizeSliceTitleForLocale(sl.headline, isEn);
}

function localizeTitleFallback(text: string, isEn: boolean): string {
  if (isEn) return text;
  return text
    .replace(/\bLocator\b/gi, '页码定位')
    .replace(/\bPage\s+(\d+)\s+Formula\b/gi, '第 $1 页公式')
    .replace(/\bEquation\s*(\([^)]+\)|[\d.]+)?/gi, (_m, num) =>
      num ? `公式 ${num}` : '公式',
    );
}

function localizeSliceFieldLabel(label: string, isEn: boolean): string {
  if (isEn) return label;
  const trimmed = label.trim();
  if (/^locator$/i.test(trimmed)) return '页码定位';
  if (/^equation(?:\b.*)?$/i.test(trimmed)) return '公式源码';
  if (/^formula(?:\b.*)?$/i.test(trimmed)) return '公式源码';
  if (/^anchor\s*kind$/i.test(trimmed)) return '摘录类型';
  if (/^speaker$/i.test(trimmed)) return '发言人';
  if (/^page$/i.test(trimmed)) return '页码';
  if (/^provenance$/i.test(trimmed)) return '溯源';
  return label;
}

const ANCHOR_KIND_ZH_MAP: Record<string, string> = {
  paragraph: '正文段落',
  heading: '章节标题',
  table: '结构化表格',
  formula: '数学公式',
  footnote: '脚注',
  figure: '论文图表',
  image_region: '图像区域',
  audio_segment: '音频片段',
  speaker_turn: '发言回合',
  audio_event: '声学事件',
  video_keyframe: '视频关键帧',
  raw_text: '原始文本',
};

function localizeSliceFieldValue(
  label: string,
  value: string,
  isEn: boolean,
): string {
  if (isEn) return formatInlineMathCandidate(value);
  const trimmedLabel = label.trim();
  const trimmedValue = value.trim();
  if (/^anchor\s*kind$/i.test(trimmedLabel)) {
    const mapped = ANCHOR_KIND_ZH_MAP[trimmedValue.toLowerCase()];
    if (mapped) return mapped;
  }
  if (/^locator$/i.test(trimmedLabel)) {
    return trimmedValue
      .replace(/^Page\s+(\d+)/i, '第 $1 页')
      .replace(/\bEquation\b/gi, '公式');
  }
  if (/^(?:equation|formula)\b/i.test(trimmedLabel)) {
    return formatInlineMathCandidate(trimmedValue);
  }
  return formatInlineMathCandidate(value);
}

const RAW_PIPE_TABLE_LINE_RE = /(?:^|\n)\s*\|.*\|/;
const RAW_PIPE_TABLE_SEP_RE = /\|\s*:?-{3,}:?\s*\|/;

function hasRawPipeTableText(text: string): boolean {
  const trimmed = text.trim();
  const unquoted = trimmed.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  return (
    RAW_PIPE_TABLE_LINE_RE.test(trimmed) ||
    RAW_PIPE_TABLE_LINE_RE.test(unquoted) ||
    RAW_PIPE_TABLE_SEP_RE.test(trimmed) ||
    RAW_PIPE_TABLE_SEP_RE.test(unquoted)
  );
}

function stripFormulaComparisonDelimiters(text: string): string {
  return text
    .replace(/\\\[|\\\]|\\\(|\\\)/g, '')
    .replace(/[$"'“”‘’\s]+/g, '');
}

export function shouldHideRedundantDetailRawQuote(
  rawQuote: string | null | undefined,
  markdownTable: string | null | undefined,
  latexFormula: string | null | undefined,
): boolean {
  if (!rawQuote || !rawQuote.trim()) return true;
  if (
    markdownTable &&
    markdownTable.trim().length > 0 &&
    hasRawPipeTableText(rawQuote)
  ) {
    return true;
  }
  if (latexFormula && latexFormula.trim().length > 0) {
    const normFormula = stripFormulaComparisonDelimiters(latexFormula);
    const quoteWithoutPrefix = rawQuote.replace(
      /^\s*(?:\[[^\]]+\]\s*)?(?:Equation|Eq\.?|Formula|公式)\s*(?:\([^)]+\)|[\d.]+)?\s*[:：]\s*/i,
      '',
    );
    const normQuote = stripFormulaComparisonDelimiters(rawQuote);
    const normStrippedQuote = stripFormulaComparisonDelimiters(quoteWithoutPrefix);
    if (
      normFormula.length > 0 &&
      (normFormula === normQuote || normFormula === normStrippedQuote)
    ) {
      return true;
    }
  }
  return false;
}

export function SourcesStage({
  projectId,
  sources,
  slices,
  highlightedSliceId,
  sourceFilterId,
  modalityFilter,
  contentCategoryFilter = null,
  signalFilterId,
  activeSliceTheme,
  activeThemeSlug,
  projectThemes,
  reslicingSourceId = null,
  onResliceSource,
  onUpdateFilters,
  onResetFilters,
  onToggleSliceFocus,
  onToggleSourceInclusion: _onToggleSourceInclusion,
}: SourcesStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [drilledSliceId, setDrilledSliceId] = useState<string | null>(
    highlightedSliceId,
  );
  const [showDetailLatex, setShowDetailLatex] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [themesDrawerOpen, setThemesDrawerOpen] = useState(false);
  const [failedImageIds, setFailedImageIds] = useState<Record<string, boolean>>(
    () => Object.create(null) as Record<string, boolean>,
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const hasFailedImage = (imageKey: string) =>
    Object.prototype.hasOwnProperty.call(failedImageIds, imageKey) &&
    Boolean(failedImageIds[imageKey]);

  const markFailedImage = (imageKey: string) => {
    setFailedImageIds((prev) => {
      const next: Record<string, boolean> = Object.assign(
        Object.create(null) as Record<string, boolean>,
        prev,
      );
      next[imageKey] = true;
      return next;
    });
  };

  const player = useMediaSegmentPlayer({ projectId });

  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );

  useEffect(() => {
    if (!highlightedSliceId) return;
    setDrilledSliceId(highlightedSliceId);
  }, [highlightedSliceId]);

  useEffect(() => {
    setShowDetailLatex(false);
  }, [drilledSliceId]);

  const effectiveProjectThemes = useMemo(() => {
    const baseThemes =
      projectThemes && projectThemes.length > 0
        ? projectThemes
        : isEn && slices.some((sl) => sl.id.startsWith('SLC-'))
          ? CASE_04_EN_THEMES
          : undefined;
    if (!baseThemes || baseThemes.length === 0) return undefined;
    const known = new Set<string>();
    for (const t of baseThemes) {
      known.add(t.slug);
      known.add(t.id);
    }
    const extras: ProjectThemeItem[] = [];
    for (const sl of slices) {
      for (const slug of sl.themes) {
        if (slug && slug !== 'all' && !known.has(slug)) {
          known.add(slug);
          extras.push({
            id: slug,
            slug,
            label: slug,
            takeaway: '',
            description: '',
            origin: 'agent',
          });
        }
      }
    }
    return extras.length > 0 ? [...baseThemes, ...extras] : baseThemes;
  }, [projectThemes, slices, isEn]);

  const themeLookup = useMemo(() => {
    const map = new Map<string, ProjectThemeItem>();
    for (const t of effectiveProjectThemes ?? projectThemes ?? []) {
      if (t.slug) map.set(t.slug, t);
      if (t.id) map.set(t.id, t);
    }
    return map;
  }, [effectiveProjectThemes, projectThemes]);

  const signalDistribution = useMemo(
    () =>
      computeSliceDistribution({
        sources,
        slices,
        sourceFilterId: null,
        modalityFilter: null,
        mode: 'signals',
      }),
    [sources, slices],
  );

  const themeDistribution = useMemo(
    () =>
      computeSliceDistribution({
        sources,
        slices,
        sourceFilterId: null,
        modalityFilter: null,
        mode: 'themes',
        projectThemes: effectiveProjectThemes,
      }),
    [sources, slices, effectiveProjectThemes],
  );

  const effectiveThemeSlug =
    activeThemeSlug !== undefined
      ? activeThemeSlug === 'all' && activeSliceTheme !== 'all'
        ? activeSliceTheme
        : activeThemeSlug
      : activeSliceTheme;

  const selectedSource = sourceFilterId
    ? (sourceMap.get(sourceFilterId) ?? null)
    : null;
  const selectedSignalCluster = signalFilterId
    ? (signalDistribution.items.find((item) => item.id === signalFilterId) ??
      null)
    : null;

  const selectedThemeMeta = useMemo(() => {
    if (!effectiveThemeSlug || effectiveThemeSlug === 'all') return null;
    const fromProject = (effectiveProjectThemes ?? projectThemes)?.find(
      (t) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug,
    );
    if (fromProject) {
      return { id: fromProject.slug, label: fromProject.label };
    }
    if (isEn) {
      const fromEn = CASE_04_EN_THEMES.find(
        (t) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug,
      );
      if (fromEn) {
        return { id: fromEn.slug, label: fromEn.label };
      }
    }
    const fromPreset = SLICE_FOCUS_THEMES.find(
      (t) => t.id === effectiveThemeSlug,
    );
    if (fromPreset) {
      return { id: fromPreset.id, label: fromPreset.label };
    }
    return { id: effectiveThemeSlug, label: effectiveThemeSlug };
  }, [effectiveThemeSlug, effectiveProjectThemes, projectThemes, isEn]);

  const categoryCounts = useMemo(
    () => computeStage01CategoryCounts(slices, sources, sourceFilterId),
    [slices, sources, sourceFilterId],
  );

  const visibleCategoryTabs = useMemo(() => {
    const tabs: SliceContentCategory[] = [...CORE_ACADEMIC_CATEGORIES];
    if (categoryCounts.audio > 0 || contentCategoryFilter === 'audio') {
      tabs.push('audio');
    }
    if (categoryCounts.video > 0 || contentCategoryFilter === 'video') {
      tabs.push('video');
    }
    return tabs;
  }, [categoryCounts.audio, categoryCounts.video, contentCategoryFilter]);

  const activeFilterCount =
    (selectedSource ? 1 : 0) +
    (modalityFilter ? 1 : 0) +
    (contentCategoryFilter ? 1 : 0) +
    (selectedSignalCluster ? 1 : 0) +
    (selectedThemeMeta ? 1 : 0) +
    (searchQuery.trim().length > 0 ? 1 : 0);

  const visibleSlices = useMemo(
    () =>
      filterStage01Slices(slices, sources, {
        sourceFilterId,
        modalityFilter,
        contentCategoryFilter,
        signalFilterId,
        activeThemeSlug: selectedThemeMeta?.id ?? effectiveThemeSlug,
        searchQuery,
      }),
    [
      slices,
      sources,
      sourceFilterId,
      modalityFilter,
      contentCategoryFilter,
      signalFilterId,
      selectedThemeMeta?.id,
      effectiveThemeSlug,
      searchQuery,
    ],
  );

  const drilledSlice = useMemo(
    () =>
      drilledSliceId
        ? (slices.find((s) => s.id === drilledSliceId) ?? null)
        : null,
    [drilledSliceId, slices],
  );

  const drilledSliceIdx = useMemo(
    () =>
      drilledSlice
        ? visibleSlices.findIndex((s) => s.id === drilledSlice.id)
        : -1,
    [drilledSlice, visibleSlices],
  );

  const inScopeCount = visibleSlices.length;
  const isScopedSubset = activeFilterCount > 0 || inScopeCount < slices.length;

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const renderHighlightedQuote = (quote: string, span?: string) => {
    if (!span) {
      return (
        <>
          “<InlineAcademicText text={quote} />”
        </>
      );
    }
    const idx = quote.indexOf(span);
    if (idx < 0) {
      return (
        <>
          “<InlineAcademicText text={quote} />”
        </>
      );
    }
    return (
      <>
        “<InlineAcademicText text={quote.slice(0, idx)} />
        <mark className="bg-[var(--accent-tint)] text-[var(--ink)] border-b border-[var(--accent)] px-1 rounded-[2px]">
          <InlineAcademicText text={span} />
        </mark>
        <InlineAcademicText text={quote.slice(idx + span.length)} />”
      </>
    );
  };

  const handleTrackClickSeek = (
    e: React.MouseEvent<HTMLElement>,
    sl: DataSlice,
    src: ProjectSource | undefined,
    range: [number, number],
  ) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const targetSec = range[0] + ratio * (range[1] - range[0]);
    player.seekSlice(sl, src, targetSec);
  };

  const getSliceCategoryMetaLabel = (
    sl: DataSlice,
    sliceCategory: SliceContentCategory,
  ) =>
    sl.anchorKind === 'footnote'
      ? isEn
        ? 'Footnote'
        : '脚注'
      : sliceCategory === 'image'
        ? isEn
          ? 'Image'
          : '图表'
        : sliceCategory === 'table'
          ? isEn
            ? 'Table'
            : '表格'
          : sliceCategory === 'formula'
            ? isEn
              ? 'Formula'
              : '公式'
            : sliceCategory === 'audio'
              ? isEn
                ? 'Audio'
                : '音频'
              : sliceCategory === 'video'
                ? isEn
                  ? 'Video'
                  : '视频'
                : isEn
                  ? 'Text'
                  : '正文';

  const resetAll = () => {
    player.stop();
    setDrilledSliceId(null);
    setSearchQuery('');
    onResetFilters();
  };

  // Strictly 2-level breadcrumb path (Layer 1: 线索整理 › 来源; Layer 2: 来源 › 切片标题)
  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    if (drilledSlice) {
      return [
        {
          id: selectedSource ? `src-${selectedSource.id}` : 'root',
          label: selectedSource
            ? formatShortSourceNameForLocale(selectedSource, locale)
            : isEn
              ? 'Data Curation'
              : '线索整理',
          onSelect: () => setDrilledSliceId(null),
        },
        {
          id: `slice-${drilledSlice.id}`,
          label: formatSliceRowHeadline(
            drilledSlice,
            classifySliceForStage01(
              drilledSlice,
              selectedSource ?? sourceMap.get(drilledSlice.sourceId),
            ),
            isEn,
          ),
        },
      ];
    }

    return [
      {
        id: 'root',
        label: isEn ? 'Data Curation' : '线索整理',
        onSelect: () => {
          player.stop();
          setDrilledSliceId(null);
          setSearchQuery('');
          onResetFilters();
        },
      },
      {
        id: selectedSource ? `src-${selectedSource.id}` : 'all-sources',
        label: selectedSource
          ? formatShortSourceNameForLocale(selectedSource, locale)
          : isEn
            ? 'All sources'
            : '全部资料',
      },
    ];
  }, [
    isEn,
    locale,
    selectedSource,
    drilledSlice,
    onResetFilters,
    player,
  ]);

  const drillViewKey = drilledSlice
    ? `detail-${drilledSlice.id}`
    : `list-${sourceFilterId ?? 'all'}-${contentCategoryFilter ?? modalityFilter ?? 'all'}-${selectedThemeMeta?.id ?? 'all'}`;

  const renderDrilledSliceDetail = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const sliceMediaUrl = player.getSliceMediaUrl(src);
    const isPlaying = player.isSlicePlaying(sl.id);
    const isActiveSlice = player.activeSliceId === sl.id;
    const spotTail = formatSliceSpotForLocale(sl, mod, locale);
    const shortSrcName = src
      ? formatShortSourceNameForLocale(src, locale)
      : null;
    const cleanSpotTail = isEn
      ? spotTail
      : spotTail
          .replace(/\bPage\s+(\d+)\b/gi, '第 $1 页')
          .replace(/\bEquation\b/gi, '公式')
          .replace(/\bLocator\b/gi, '页码定位');
    const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
    const displaySec = isActiveSlice
      ? player.currentTime
      : (clipRange?.[0] ?? 0);
    const progressPct = isActiveSlice ? player.progressPct : 0;

    const activeRegion =
      mod === 'image' && src && sl.regionId
        ? (src.regions?.find((r) => r.id === sl.regionId) ?? null)
        : null;
    const activeKeyframe =
      mod === 'video' && src && sl.keyframeId
        ? (src.keyframes?.find((k) => k.id === sl.keyframeId) ?? null)
        : null;
    const resolvedImgUrl = src
      ? src.imageUrl ||
        sliceMediaUrl ||
        (typeof sl.structuredPayload?.cropUri === 'string'
          ? sl.structuredPayload.cropUri
          : null)
      : null;
    const markdownTable =
      typeof sl.structuredPayload?.markdownTable === 'string'
        ? sl.structuredPayload.markdownTable
        : null;
    const latexFormula =
      typeof sl.structuredPayload?.latex === 'string'
        ? sl.structuredPayload.latex
        : null;
    const figureCaption =
      typeof sl.structuredPayload?.figureCaption === 'string'
        ? sl.structuredPayload.figureCaption
        : null;
    const parserProvenanceLabel = getParserProvenanceLabel(sl, isEn);
    const parserFallback = getParserFallbackInfo(sl);

    // Strictly only mount PdfAnchorPreview when backed by an actual uploaded PDF blob/key
    const isPdfBlobBacked = Boolean(
      mod === 'document' &&
        src &&
        projectId &&
        (Boolean(src.hasBlob) || Boolean(src.blobKey)) &&
        sl.pageNo &&
        sl.pageNo >= 1,
    );
    const sliceCategory = classifySliceForStage01(sl, src);
    const sliceCategoryMetaLabel = getSliceCategoryMetaLabel(sl, sliceCategory);
    const excerptHumanLabel = formatExcerptChipLabel(sl.id, isEn);
    const prevSlice =
      drilledSliceIdx > 0 ? visibleSlices[drilledSliceIdx - 1]! : null;
    const nextSlice =
      drilledSliceIdx >= 0 && drilledSliceIdx + 1 < visibleSlices.length
        ? visibleSlices[drilledSliceIdx + 1]!
        : null;

    return (
      <article
        id={`curated-slice-${sl.id}`}
        data-testid={`slice-detail-view-${sl.id}`}
        data-slice-category={sliceCategory}
        className="max-w-[780px] mx-auto px-3 md:px-6 py-4 space-y-6"
      >
        {/* Top Meta Row: Page/Type/Source (left, no duplicate page no.) + LaTeX Toggle & Unified Pager Pill (right) */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-[var(--ink-secondary)] leading-snug">
            {sl.pageNo ? (
              <span className="font-medium text-[var(--ink)] tabular-nums">
                {isEn ? `p. ${sl.pageNo}` : `第 ${sl.pageNo} 页`}
              </span>
            ) : (
              <span>{cleanSpotTail}</span>
            )}
            {' · '}
            {sliceCategoryMetaLabel}
            {' · '}
            <span className="font-medium text-[var(--ink)] tabular-nums">
              {excerptHumanLabel}
            </span>
            {shortSrcName ? ` · ${shortSrcName}` : ''}
          </p>

          <div className="flex items-center gap-2 shrink-0">
            {latexFormula && (
              <button
                type="button"
                data-testid={`toggle-latex-source-${sl.id}`}
                aria-pressed={showDetailLatex}
                onClick={() => setShowDetailLatex((v) => !v)}
                className="h-[30px] px-2.5 rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <Code2 className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                <span>
                  {showDetailLatex
                    ? isEn
                      ? 'Rendered Math'
                      : '查看渲染公式'
                    : isEn
                      ? 'Raw LaTeX'
                      : '查看 LaTeX'}
                </span>
              </button>
            )}

            <div className="inline-flex items-center h-[30px] px-1.5 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12px]">
              <button
                type="button"
                data-testid="slice-detail-prev-btn"
                disabled={!prevSlice}
                onClick={() => prevSlice && setDrilledSliceId(prevSlice.id)}
                aria-label={isEn ? 'Previous excerpt' : '上一条摘录'}
                className="h-full px-1.5 inline-flex items-center gap-0.5 font-medium text-[var(--ink)] hover:text-[var(--accent-text)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 cursor-pointer disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Prev' : '上一条'}</span>
              </button>

              <span className="px-1.5 text-[var(--ink-secondary)] tabular-nums select-none">
                · {Math.max(1, drilledSliceIdx + 1)} / {Math.max(1, visibleSlices.length)} ·
              </span>

              <button
                type="button"
                data-testid="slice-detail-next-btn"
                disabled={!nextSlice}
                onClick={() => nextSlice && setDrilledSliceId(nextSlice.id)}
                aria-label={isEn ? 'Next excerpt' : '下一条摘录'}
                className="h-full px-1.5 inline-flex items-center gap-0.5 font-medium text-[var(--ink)] hover:text-[var(--accent-text)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 cursor-pointer disabled:cursor-not-allowed transition-colors"
              >
                <span>{isEn ? 'Next' : '下一条'}</span>
                <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {/* Detail Headline */}
        <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.38]">
          <InlineAcademicText
            text={formatSliceRowHeadline(sl, sliceCategory, isEn)}
          />
        </h2>

        {/* Photo Inline Bounding Box Preview (Sheet & Biro #FAFAFB surface) */}
        {mod === 'image' && src && (
          <div className="rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] p-4 space-y-3 max-w-[680px]">
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="font-medium text-[var(--ink)] truncate">
                {src.title}
              </span>
              <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">
                {src.dateRecorded}
              </span>
            </div>
            {/* hq#19: shrink-wrap stage hugging the real rendered image box so
                object-contain never crops tall/wide photos and the percentage
                region marquees align exactly with the four image edges. */}
            <div className="w-full rounded-[6px] overflow-hidden bg-[#111318] flex items-center justify-center">
              {!hasFailedImage(`${src.id}::${resolvedImgUrl ?? ''}`) && resolvedImgUrl ? (
                <div
                  data-testid="image-preview-stage"
                  className="relative inline-block max-w-full leading-none overflow-hidden"
                >
                  <img
                    src={resolvedImgUrl}
                    alt={src.title}
                    referrerPolicy="no-referrer"
                    onError={() => markFailedImage(`${src.id}::${resolvedImgUrl ?? ''}`)}
                    className="block w-auto h-auto max-w-full max-h-[420px] object-contain"
                  />

                  {(src.regions ?? []).map((reg, idx) => {
                    const isThisRegion = reg.id === sl.regionId;
                    return (
                      <div
                        key={reg.id}
                        data-testid={
                          isThisRegion
                            ? 'image-region-marquee-active'
                            : 'image-region-marquee'
                        }
                        style={{
                          left: `${reg.x}%`,
                          top: `${reg.y}%`,
                          width: `${reg.w}%`,
                          height: `${reg.h}%`,
                          backgroundColor: 'transparent',
                        }}
                        className={`absolute box-border border-0 p-0 pointer-events-none bg-transparent ${
                          isThisRegion
                            ? 'shadow-[0_0_0_1px_#FFFFFF] dark:shadow-[0_0_0_1px_#0F1115]'
                            : 'shadow-[0_0_0_1px_#111318]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`absolute inset-0 rounded-[2px] pointer-events-none border-0 bg-transparent ${
                            isThisRegion
                              ? 'border-[#1072C3] shadow-[inset_0_0_0_1px_#1072C3]'
                              : 'border-[#FFFFFF] shadow-[inset_0_0_0_1px_#FFFFFF]'
                          }`}
                        />
                        <span
                          className={`absolute top-0 ${
                            reg.x > 85 ? 'right-0' : 'left-0'
                          } text-[10px] font-semibold leading-none px-1 py-0.5 rounded-[2px] bg-[#111318] text-[#FFFFFF] tabular-nums pointer-events-none whitespace-nowrap transform-gpu`}
                        >
                          #{idx + 1}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="aspect-video w-full flex items-center justify-center gap-2 text-[#FFFFFF] bg-[#111318] p-6">
                  <ImageIcon className="w-5 h-5" aria-hidden="true" />
                  <span className="text-xs">{src.title}</span>
                </div>
              )}
            </div>
            {activeRegion && (
              <p className="text-[14px] text-[var(--ink-secondary)] leading-[1.65]">
                <span className="font-semibold text-[var(--ink)]">
                  {activeRegion.label}:
                </span>{' '}
                {activeRegion.caption}
              </p>
            )}
          </div>
        )}

        {/* Video Inline Keyframe + HTTP 206 Range Scrubber Preview (Sheet & Biro #FAFAFB surface) */}
        {mod === 'video' && src && (
          <div className="rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] p-4 space-y-3 max-w-[680px]">
            <div className="relative aspect-[16/8] rounded-[6px] bg-[#111318] overflow-hidden">
              {sliceMediaUrl ? (
                <video
                  ref={player.getMediaRefCallback(sl.id)}
                  src={sliceMediaUrl}
                  poster={src.imageUrl ?? undefined}
                  playsInline
                  preload="metadata"
                  onError={() => player.markMediaElementError(src.id, sl, src)}
                  className="w-full h-full object-cover block"
                  data-testid={`slice-video-${sl.id}`}
                />
              ) : src.imageUrl && !hasFailedImage(`${src.id}::${src.imageUrl}`) ? (
                <img
                  src={src.imageUrl}
                  alt={activeKeyframe?.caption ?? sl.headline}
                  referrerPolicy="no-referrer"
                  onError={() => markFailedImage(`${src.id}::${src.imageUrl}`)}
                  className={`w-full h-full object-cover ${
                    activeKeyframe?.scene === 'pedestrian-detour'
                      ? 'scale-110 object-right'
                      : 'object-left'
                  }`}
                />
              ) : null}
              <span className="absolute top-2.5 left-2.5 text-[11px] font-medium px-2 py-0.5 rounded-[4px] bg-[#111318] text-[#FFFFFF] tabular-nums pointer-events-none">
                {isPlaying && clipRange
                  ? `${formatTime(displaySec)} / ${formatTime(clipRange[1])}`
                  : (activeKeyframe?.locator ?? sl.locator)}
              </span>
              <span className="absolute bottom-2 inset-x-2.5 px-2.5 py-1 rounded-[4px] bg-[#111318] text-[12px] font-medium text-[#FFFFFF] truncate pointer-events-none">
                {activeKeyframe?.caption ?? sl.headline}
              </span>
            </div>

            {clipRange && (
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => player.toggleSlice(sl, src)}
                  aria-label={
                    isEn
                      ? `${isPlaying ? 'Pause' : 'Play'} video clip`
                      : `${isPlaying ? '暂停' : '播放'}视频片段`
                  }
                  className="lg-btn-primary h-8 w-8 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer"
                >
                  {isPlaying ? (
                    <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <Play className="w-3.5 h-3.5 ml-0.5" aria-hidden="true" />
                  )}
                </button>
                <div
                  role="slider"
                  aria-label={
                    isEn ? 'Scrub video clip progress' : '拖动视频片段进度'
                  }
                  aria-valuemin={clipRange[0]}
                  aria-valuemax={clipRange[1]}
                  aria-valuenow={Math.round(displaySec)}
                  tabIndex={0}
                  onClick={(e) => handleTrackClickSeek(e, sl, src, clipRange)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowRight') {
                      player.seekSlice(sl, src, displaySec + 1);
                    } else if (e.key === 'ArrowLeft') {
                      player.seekSlice(sl, src, displaySec - 1);
                    }
                  }}
                  className="flex-1 h-1.5 rounded-[4px] bg-[var(--border)] overflow-hidden cursor-pointer"
                >
                  <div
                    style={{ width: `${progressPct}%` }}
                    className="h-full bg-[var(--accent)] transition-all duration-150"
                  />
                </div>
                <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">
                  {formatTime(displaySec)} / {formatTime(clipRange[1])}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Audio Inline Waveform + HTTP 206 Range Player (Sheet & Biro #FAFAFB surface) */}
        {mod === 'audio' && clipRange && (
          <div className="rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] px-4 py-3 flex items-center gap-3 max-w-[680px]">
            {sliceMediaUrl && (
              <audio
                ref={player.getMediaRefCallback(sl.id)}
                src={sliceMediaUrl}
                preload="metadata"
                onError={() => src && player.markMediaElementError(src.id, sl, src)}
                className="sr-only"
                data-testid={`slice-audio-${sl.id}`}
              />
            )}

            <button
              type="button"
              onClick={() => player.toggleSlice(sl, src)}
              aria-label={
                isEn
                  ? `${isPlaying ? 'Pause' : 'Play'} audio clip`
                  : `${isPlaying ? '暂停' : '播放'}音频片段`
              }
              className="lg-btn-primary h-8 w-8 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer"
            >
              {isPlaying ? (
                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 ml-0.5" aria-hidden="true" />
              )}
            </button>

            <div
              role="slider"
              aria-label={isEn ? 'Scrub audio clip progress' : '拖动音频片段进度'}
              aria-valuemin={clipRange[0]}
              aria-valuemax={clipRange[1]}
              aria-valuenow={Math.round(displaySec)}
              tabIndex={0}
              onClick={(e) => handleTrackClickSeek(e, sl, src, clipRange)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight') {
                  player.seekSlice(sl, src, displaySec + 1);
                } else if (e.key === 'ArrowLeft') {
                  player.seekSlice(sl, src, displaySec - 1);
                }
              }}
              className="flex-1 flex items-center gap-1 h-6 cursor-pointer"
            >
              {(
                src?.waveform ?? [
                  35, 60, 45, 78, 52, 68, 84, 42, 62, 74, 48, 58, 70, 40, 56, 46,
                ]
              ).map((amp, idx, arr) => {
                const barPct = ((idx + 1) / arr.length) * 100;
                const lit = isActiveSlice && barPct <= progressPct;
                return (
                  <span
                    key={idx}
                    style={{ height: `${Math.max(20, amp)}%` }}
                    className={`flex-1 rounded-[2px] transition-colors ${
                      lit ? 'bg-[var(--accent)]' : 'bg-[var(--border-hover)]'
                    }`}
                  />
                );
              })}
            </div>

            <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">
              {formatTime(displaySec)} / {formatTime(clipRange[1])}
            </span>
          </div>
        )}

        {/* PDF Figure / Formula / Page Region Preview (strictly blob-backed only) */}
        {isPdfBlobBacked && src && projectId && sl.pageNo && (
          <PdfAnchorPreview
            projectId={projectId}
            sourceId={src.id}
            sliceId={sl.id}
            sourceTitle={src.title}
            pageNo={sl.pageNo}
            locator={sl.locator}
            anchorKind={sl.anchorKind}
            bbox={sl.bbox}
            figureCaption={sl.anchorKind === 'figure' ? figureCaption : null}
            cacheKeySuffix={src.blobKey ?? null}
            defaultCollapsed={
              sl.anchorKind !== 'figure' &&
              !(sl.anchorKind === 'formula' && sl.bbox)
            }
            isEn={isEn}
          />
        )}

        {!isPdfBlobBacked && figureCaption && (
          <p
            data-testid={`slice-figure-caption-${sl.id}`}
            className="text-[14.5px] text-[var(--ink-secondary)] leading-[1.68]"
          >
            <InlineAcademicText text={formatInlineMathCandidate(figureCaption)} />
          </p>
        )}

        {/* KaTeX Rendered Formula (#F4F5F7 surface, toggle controlled by top meta row) */}
        {latexFormula && (
          <FormulaBlock
            id={sl.id}
            latex={latexFormula}
            displayMode={sl.structuredPayload?.displayMode !== false}
            testId={`slice-formula-${sl.id}`}
            showSource={showDetailLatex}
            onToggleSource={() => setShowDetailLatex((v) => !v)}
            hideInlineToggle
          />
        )}

        {/* Academic Three-Line Markdown Table directly on page */}
        {markdownTable && (
          <AcademicMarkdownTable
            markdown={markdownTable}
            testId={`slice-table-${sl.id}`}
          />
        )}

        {/* Prose Quote & Boundary directly on page (zero nested wrapper box) */}
        {sl.rawQuote &&
          !shouldHideRedundantDetailRawQuote(
            sl.rawQuote,
            markdownTable,
            latexFormula,
          ) && (
            <p
              data-testid={`slice-raw-quote-${sl.id}`}
              className="text-[15.5px] text-[var(--ink-body)] leading-[1.8]"
            >
              {renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}
            </p>
          )}

        {sl.boundary && (
          <p className="text-[15px] text-[var(--ink-secondary)] leading-[1.75]">
            <InlineAcademicText text={formatInlineMathCandidate(sl.boundary)} />
          </p>
        )}

        {/* Open Hairline Key-Value Rows for Extracted Fields & Provenance */}
        <dl className="border-t border-[var(--border-subtle)]">
          {sl.fields.map((field, idx) => (
            <div
              key={`${field.label}-${idx}`}
              className="py-3 flex flex-col sm:flex-row sm:items-baseline gap-1.5 sm:gap-6 border-b border-[var(--border-subtle)]"
            >
              <dt className="w-[132px] shrink-0 text-[12.5px] font-medium text-[var(--ink-secondary)]">
                {localizeSliceFieldLabel(field.label, isEn)}
              </dt>
              <dd className="flex-1 min-w-0 text-[14px] text-[var(--ink)] leading-[1.6]">
                <InlineAcademicText
                  text={localizeSliceFieldValue(field.label, field.value, isEn)}
                />
              </dd>
            </div>
          ))}

          <div className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-6 border-b border-[var(--border-subtle)]">
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-6 min-w-0">
              <dt className="w-[132px] shrink-0 text-[12.5px] font-medium text-[var(--ink-secondary)]">
                {isEn ? 'Provenance' : '溯源'}
              </dt>
              <dd className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--ink-secondary)]">
                <span className="text-[12px] font-medium text-[var(--ink)] tabular-nums">
                  {excerptHumanLabel}
                </span>
                {parserProvenanceLabel && (
                  <span
                    data-testid={`slice-parser-provenance-${sl.id}`}
                    className="inline-flex items-center px-2 py-0.5 rounded-[4px] bg-[var(--subtle)] border border-[var(--border)] text-[11.5px] text-[var(--ink-secondary)]"
                  >
                    {parserProvenanceLabel}
                  </span>
                )}
                {parserFallback.occurred && (
                  <span
                    data-testid={`slice-parser-fallback-${sl.id}`}
                    className="inline-flex items-center px-2 py-0.5 rounded-[4px] bg-[var(--tension-tint)] border border-[var(--border)] text-[11.5px] font-medium text-[var(--tension-text)]"
                  >
                    {isEn ? 'Fallback' : '已切换保底解析'}
                  </span>
                )}
                {parserFallback.occurred && parserFallback.reason && (
                  <span
                    data-testid={`slice-parser-fallback-reason-${sl.id}`}
                    className="text-[12px] text-[var(--ink-secondary)]"
                  >
                    {parserFallback.reason}
                  </span>
                )}
              </dd>
            </div>

            {onToggleSliceFocus && (
              <button
                type="button"
                onClick={() => onToggleSliceFocus(sl.id)}
                className="text-[12.5px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer shrink-0 self-start sm:self-auto"
              >
                {sl.focused
                  ? isEn
                    ? 'Exclude excerpt from current scope'
                    : '从当前范围中排除此摘录'
                  : isEn
                    ? 'Include excerpt in current scope'
                    : '将此摘录纳入当前范围'}
              </button>
            )}
          </div>
        </dl>
      </article>
    );
  };

  return (
    <div
      data-testid="data-curation-tab"
      className="flex-1 lg:h-full lg:min-h-0 fn-paper-card rounded-none bg-[var(--bg)] border-0 shadow-none flex flex-col overflow-hidden"
    >
      {/* Card Top Bar (shrink-0): Strictly 2-Level Breadcrumb + Layer-Specific Right Actions */}
      <BreadcrumbDrillBar
        stageStep="01"
        testId="sources-breadcrumb-bar"
        items={breadcrumbItems}
        rightSlot={
          drilledSlice ? (
            <>
              <button
                type="button"
                data-testid="slice-detail-back-btn"
                onClick={() => setDrilledSliceId(null)}
                className="h-[34px] px-3 rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                <ChevronLeft className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                <span>{isEn ? 'Back to excerpts' : '返回摘录列表'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setDrilledSliceId(null);
                  setTimeout(() => searchInputRef.current?.focus(), 0);
                }}
                aria-label={isEn ? 'Search excerpts' : '搜索摘录'}
                title={isEn ? 'Search excerpts' : '搜索摘录'}
                className="w-[34px] h-[34px] rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors"
              >
                <Search className="w-4 h-4" aria-hidden="true" />
              </button>
            </>
          ) : (
            <>
              {selectedSource?.hasBlob && onResliceSource && (
                <button
                  type="button"
                  data-testid="reslice-selected-source-btn"
                  disabled={Boolean(reslicingSourceId)}
                  onClick={() => onResliceSource(selectedSource.id)}
                  className="h-[34px] px-3 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 text-[12.5px] font-medium text-[var(--accent-text)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 shrink-0 ${
                      reslicingSourceId === selectedSource.id ? 'animate-spin' : ''
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {reslicingSourceId === selectedSource.id
                      ? isEn
                        ? 'Re-extracting…'
                        : '正在重新提取…'
                      : isEn
                        ? 'Re-extract'
                        : '重新提取'}
                  </span>
                </button>
              )}

              <div className="relative w-[170px] sm:w-[215px]">
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setDrilledSliceId(null);
                    setSearchQuery(e.target.value);
                  }}
                  data-testid="slice-keyword-search"
                  placeholder={
                    isEn ? 'Search excerpts, formulas…' : '搜索摘录标题、正文、公式…'
                  }
                  aria-label={isEn ? 'Search excerpts' : '关键词搜索摘录'}
                  className="w-full h-[34px] pl-3 pr-7 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none transition-colors"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label={isEn ? 'Clear search' : '清空搜索'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => searchInputRef.current?.focus()}
                aria-label={isEn ? 'Focus excerpt search' : '聚焦摘录搜索'}
                title={isEn ? 'Search excerpts' : '搜索摘录'}
                className="w-[34px] h-[34px] rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors"
              >
                <Search className="w-4 h-4" aria-hidden="true" />
              </button>

              {isScopedSubset && (
                <button
                  type="button"
                  onClick={resetAll}
                  className="h-[34px] px-2.5 rounded-[6px] text-[12.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-tint)] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  {isEn ? 'Reset' : '重置'}
                </button>
              )}
            </>
          )
        }
      />

      {/* Layer 1 Filter Pill Strip (hidden in Layer 2 while keeping SSR theme filters accessible in static markup) */}
      <div
        className={
          drilledSlice
            ? 'hidden'
            : 'px-5 py-2.5 border-b border-[var(--border-subtle)] shrink-0 bg-[var(--bg)] space-y-2'
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            data-testid="slice-content-category-track"
            aria-label={isEn ? 'Filter by data type' : '按数据类型筛选'}
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[6px] bg-[var(--subtle)]"
          >
            <button
              type="button"
              data-testid="slice-category-tab-all"
              aria-pressed={contentCategoryFilter === null && modalityFilter === null}
              onClick={() => {
                setDrilledSliceId(null);
                onUpdateFilters({
                  contentCategoryFilter: null,
                  modalityFilter: null,
                });
              }}
              className={`h-[28px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                contentCategoryFilter === null && modalityFilter === null
                  ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                  : 'bg-transparent border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'
              }`}
            >
              <span>{isEn ? 'All' : '全部'}</span>
              <span
                className={`text-[11px] tabular-nums ${
                  contentCategoryFilter === null && modalityFilter === null
                    ? 'text-[var(--accent-text)]'
                    : 'text-[var(--ink-faint)]'
                }`}
              >
                {categoryCounts.all}
              </span>
            </button>

            {visibleCategoryTabs.map((cat) => {
              const active = contentCategoryFilter === cat;
              const catLabel = getStage01TabLabel(cat, locale, isEn);
              const count = categoryCounts[cat];
              return (
                <button
                  key={cat}
                  type="button"
                  data-testid={`slice-category-tab-${cat}`}
                  aria-pressed={active}
                  onClick={() => {
                    setDrilledSliceId(null);
                    onUpdateFilters({
                      contentCategoryFilter: active ? null : cat,
                    });
                  }}
                  className={`h-[28px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                      : 'bg-transparent border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'
                  }`}
                >
                  <span>{catLabel}</span>
                  <span
                    className={`text-[11px] tabular-nums ${
                      active ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <span className="text-[12px] text-[var(--ink-faint)] hidden xl:inline">
              {isEn
                ? 'Page order · Click row for details'
                : '按原文页序 · 点击单条直达详情'}
            </span>
            <button
              type="button"
              data-testid="toggle-themes-cues-drawer"
              aria-expanded={themesDrawerOpen}
              onClick={() => setThemesDrawerOpen((prev) => !prev)}
              className={`h-[30px] px-2.5 rounded-[6px] border text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 ${
                themesDrawerOpen || selectedThemeMeta || selectedSignalCluster
                  ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                  : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)]'
              }`}
            >
              <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
              <span>
                {selectedThemeMeta
                  ? selectedThemeMeta.label
                  : selectedSignalCluster
                    ? selectedSignalCluster.label
                    : isEn
                      ? 'Themes & Cues'
                      : '主题与线索'}
              </span>
            </button>
          </div>
        </div>

        {/* Clean Borderless Inline Accordion for Themes & High-Frequency Cues */}
        <div
          className="fn-accordion"
          data-open={themesDrawerOpen ? 'true' : 'false'}
          aria-hidden={!themesDrawerOpen}
        >
          <div className="fn-accordion-inner">
            <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)] mr-1">
                  {isEn ? 'Themes' : '主题'}:
                </span>
                {themeDistribution.items.map((item) => {
                  const resolvedSlug = item.themeSlug ?? item.themeId ?? item.id;
                  const themeMeta =
                    (resolvedSlug ? themeLookup.get(resolvedSlug) : undefined) ??
                    (item.themeId ? themeLookup.get(item.themeId) : undefined) ??
                    themeLookup.get(item.id);
                  const displayLabel = themeMeta?.label || item.label;
                  const selected =
                    effectiveThemeSlug !== 'all' &&
                    ((Boolean(resolvedSlug) && effectiveThemeSlug === resolvedSlug) ||
                      (Boolean(item.themeId) && effectiveThemeSlug === item.themeId) ||
                      effectiveThemeSlug === item.id ||
                      (themeMeta !== undefined &&
                        (effectiveThemeSlug === themeMeta.id ||
                          effectiveThemeSlug === themeMeta.slug)));
                  const fallbackTakeaway =
                    resolvedSlug === 'contradiction' ||
                    resolvedSlug === 'mobility' ||
                    resolvedSlug === 'hardware'
                      ? isEn
                        ? CASE04_THEME_TAKEAWAY_EN[resolvedSlug]
                        : CASE04_THEME_TAKEAWAY_ZH[resolvedSlug]
                      : '';
                  const takeaway =
                    themeMeta?.takeaway ||
                    item.takeaway ||
                    fallbackTakeaway ||
                    themeMeta?.description ||
                    item.description ||
                    '';
                  const dotClass = getThemeAccentDotClass(resolvedSlug || item.id);

                  return (
                    <button
                      key={`theme-filter-${item.id}`}
                      type="button"
                      aria-pressed={selected}
                      aria-label={
                        isEn
                          ? `Filter by theme "${displayLabel}": ${item.totalCount} of ${themeDistribution.poolSize} excerpts`
                          : `按主题“${displayLabel}”筛选：${item.totalCount} / ${themeDistribution.poolSize} 条摘录`
                      }
                      title={takeaway || displayLabel}
                      onClick={() => {
                        if (!resolvedSlug) return;
                        setDrilledSliceId(null);
                        onUpdateFilters({
                          themeFilter: selected ? 'all' : resolvedSlug,
                        });
                      }}
                      className={`h-[28px] px-2.5 rounded-[6px] border inline-flex items-center gap-1.5 text-[12px] transition-colors cursor-pointer ${
                        selected
                          ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                          : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`}
                      />
                      <span>{displayLabel}</span>
                      <span
                        className={`text-[10.5px] tabular-nums ${
                          selected ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'
                        }`}
                      >
                        {item.focusedCount}/{item.totalCount}
                      </span>
                    </button>
                  );
                })}
              </div>

              {signalDistribution.items.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[12px] font-medium text-[var(--ink-secondary)] mr-1">
                    {isEn ? 'High-Frequency Cues' : '高频线索'}:
                  </span>
                  {signalDistribution.items.map((item) => {
                    const selected = signalFilterId === item.id;
                    return (
                      <button
                        key={`cue-filter-${item.id}`}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setDrilledSliceId(null);
                          onUpdateFilters({
                            signalFilterId: selected ? null : item.id,
                          });
                        }}
                        className={`h-[26px] px-2.5 rounded-[6px] border inline-flex items-center gap-1.5 text-[11.5px] transition-colors cursor-pointer ${
                          selected
                            ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                            : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)]'
                        }`}
                      >
                        <span>{item.label}</span>
                        <span
                          className={`text-[10.5px] tabular-nums ${
                            selected ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'
                          }`}
                        >
                          {item.totalCount}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Silent pool of <audio> elements for blob-backed audio sources when viewing list or another slice */}
      {visibleSlices.map((sl) => {
        if (drilledSlice?.id === sl.id) return null;
        const src = sourceMap.get(sl.sourceId);
        if (!src || src.modality !== 'audio') return null;
        const sliceMediaUrl = player.getSliceMediaUrl(src);
        if (!sliceMediaUrl) return null;
        return (
          <audio
            key={`audio-pool-${sl.id}`}
            ref={player.getMediaRefCallback(sl.id)}
            src={sliceMediaUrl}
            preload="none"
            className="sr-only"
            data-testid={`slice-audio-${sl.id}`}
          />
        );
      })}

      {/* Silent sr-only provenance pool for non-drilled slices */}
      {visibleSlices.map((sl) => {
        if (drilledSlice?.id === sl.id) return null;
        const provenanceLabel = getParserProvenanceLabel(sl, isEn);
        const parserFallback = getParserFallbackInfo(sl);
        if (!provenanceLabel && !parserFallback.occurred) return null;
        return (
          <React.Fragment key={`provenance-pool-${sl.id}`}>
            {provenanceLabel && (
              <span
                data-testid={`slice-parser-provenance-${sl.id}`}
                aria-hidden="true"
                className="sr-only"
              >
                {provenanceLabel}
              </span>
            )}
            {parserFallback.occurred && (
              <span
                data-testid={`slice-parser-fallback-${sl.id}`}
                aria-hidden="true"
                className="sr-only"
              >
                {parserFallback.reason
                  ? isEn
                    ? `Fallback: ${parserFallback.reason}`
                    : `已切换保底解析：${parserFallback.reason}`
                  : isEn
                    ? 'Fallback'
                    : '已切换保底解析'}
              </span>
            )}
          </React.Fragment>
        );
      })}

      {/* Scrollable Inner Area (flex-1 min-h-0 overflow-y-auto fn-scroll) */}
      <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3.5 py-2">
        <div key={drillViewKey} className="fn-drill-stage">
          {drilledSlice ? (
            renderDrilledSliceDetail(drilledSlice)
          ) : visibleSlices.length === 0 ? (
            <div
              data-testid="slices-empty-filter-state"
              className="px-5 py-12 text-center space-y-3"
            >
              <p className="text-[14px] text-[var(--ink-secondary)]">
                {slices.length > 0
                  ? isEn
                    ? `No excerpts match the current filter combination (${slices.length} total excerpts in project).`
                    : `当前筛选组合下暂无匹配摘录（项目内共有 ${slices.length} 条可用摘录）。`
                  : isEn
                    ? 'No research excerpts yet. Add a source to begin.'
                    : '当前项目暂无研究摘录，请先添加研究资料。'}
              </p>
              {slices.length > 0 && (
                <button
                  type="button"
                  data-testid="reset-empty-filter-btn"
                  onClick={resetAll}
                  className="lg-btn-primary h-[36px] px-4 rounded-[6px] text-[13px] font-medium cursor-pointer"
                >
                  {isEn
                    ? `Reset Filters & View All (${slices.length})`
                    : `一键重置筛选并查看全部（${slices.length} 条）`}
                </button>
              )}
            </div>
          ) : (
            <div
              role="list"
              aria-label={isEn ? 'Curated Excerpts' : '已整理摘录'}
            >
              {visibleSlices.map((sl) => {
                const src = sourceMap.get(sl.sourceId);
                const spotLabel = formatSliceSpotForLocale(sl, src?.modality, locale);
                const sliceCategory = classifySliceForStage01(sl, src);
                const typeBadge = getSliceTypeTag(sliceCategory, isEn);
                const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
                const isPlaying = player.isSlicePlaying(sl.id);
                const rowPageCode = formatRowPageCode(sl, spotLabel, isEn);

                return (
                  <div
                    key={sl.id}
                    id={`curated-slice-${sl.id}`}
                    role="listitem"
                    data-slice-category={sliceCategory}
                  >
                    <button
                      type="button"
                      data-testid={`slice-drill-row-${sl.id}`}
                      onClick={() => setDrilledSliceId(sl.id)}
                      className="w-full min-h-[46px] px-4 py-2.5 fn-drill-row border-b border-[var(--border-subtle)] rounded-none flex items-center justify-between gap-3.5 text-left cursor-pointer group"
                    >
                      <div className="min-w-0 flex items-center gap-3 flex-1">
                        <span
                          className={`w-[44px] shrink-0 text-[11px] font-semibold tabular-nums ${typeBadge.colorClass}`}
                        >
                          {typeBadge.label}
                        </span>
                        <span className="text-[13.5px] font-normal text-[var(--ink)] leading-[1.45] truncate">
                          <InlineAcademicText
                            text={formatSliceRowHeadline(sl, sliceCategory, isEn)}
                          />
                        </span>
                        {clipRange && isPlaying && (
                          <span className="text-[11.5px] text-[var(--accent-text)] inline-flex items-center gap-1 shrink-0 tabular-nums">
                            <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{isEn ? 'Playing' : '播放中'}</span>
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[11.5px] text-[var(--ink-faint)] tabular-nums whitespace-nowrap">
                          {rowPageCode}
                        </span>
                        <ChevronRight
                          className="w-3.5 h-3.5 text-[var(--ink-faint)] shrink-0"
                          aria-hidden="true"
                        />
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Quiet Statistical Footnote Bar (shrink-0) */}
      <div
        data-testid="sources-card-footer"
        className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg)] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-secondary)] shrink-0"
      >
        <span className="tabular-nums">
          {drilledSlice
            ? isEn
              ? `Inspecting ${formatExcerptChipLabel(drilledSlice.id, isEn)} (${Math.max(1, drilledSliceIdx + 1)} / ${Math.max(1, visibleSlices.length)})`
              : `正在查看${formatExcerptChipLabel(drilledSlice.id, isEn)}（第 ${Math.max(1, drilledSliceIdx + 1)} / ${Math.max(1, visibleSlices.length)} 条）`
            : isScopedSubset
              ? isEn
                ? `${inScopeCount} / ${slices.length} excerpts in view`
                : `当前视图 ${inScopeCount} / ${slices.length} 条摘录`
              : isEn
                ? `${slices.length} research excerpts`
                : `共 ${slices.length} 条研究摘录`}
        </span>
        <span className="tabular-nums">
          {isEn
            ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'} · Formula ${categoryCounts.formula} · Table ${categoryCounts.table} · Image ${categoryCounts.image}`
            : `${sources.length} 份资料 · 公式 ${categoryCounts.formula} · 表格 ${categoryCounts.table} · 图表 ${categoryCounts.image}`}
        </span>
      </div>
    </div>
  );
}


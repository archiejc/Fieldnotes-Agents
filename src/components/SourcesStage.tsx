import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Code2, Image as ImageIcon, RefreshCw, RotateCcw, Search, SlidersHorizontal, Trash2, UploadCloud, Volume2, X } from 'lucide-react';
import { SLICE_FOCUS_THEMES, type DataSlice, type ProjectSource, type ProjectThemeItem, type SliceContentCategory, type SliceFocusThemeId, type SourceModality } from '../domain/data';
import { classifySliceForStage01, computeStage01CategoryCounts, filterStage01Slices } from '../domain/curationHelpers';
import { computeSliceDistribution } from '../domain/distribution';
import type { CurateFilterPatch } from '../domain/workspace';
import { CASE_04_EN_THEMES } from '../domain/case04En';
import { formatExcerptChipLabel, formatShortSourceNameForLocale, formatSliceSpotForLocale, getSliceContentCategoryLabel, useLocale } from '../domain/i18n';
import { useMediaSegmentPlayer } from '../hooks/useMediaSegmentPlayer';
import { AcademicMarkdownTable, FormulaBlock, InlineAcademicText, isValidLatex } from './AcademicContent';
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';
import { PdfAnchorPreview } from './PdfAnchorPreview';
import { getThemeAccentDotClass } from './SliceDistributionChart';
import { BTN_ACCENT_CHIP, BTN_SUBTLE_CHIP, ClipPlayButton, StageFooterBar, formatClipTime, isThemeKeySelected, resolveThemeTakeaway } from './stageSharedUi';

export interface UndoDeleteBannerInfo {
  sourceId: string;
  title: string;
  sliceCount: number;
  orphanNodeCount: number;
  orphanEdgeCount: number;
}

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
  deletingSourceId?: string | null;
  undoDeleteBanner?: UndoDeleteBannerInfo | null;
  onResliceSource?: (sourceId: string) => void;
  onDeleteSource?: (sourceId: string) => void | Promise<void>;
  onUndoDelete?: (sourceId: string) => void | Promise<void>;
  onDismissUndoDelete?: () => void;
  onUpdateFilters: (patch: CurateFilterPatch) => void;
  onResetFilters: () => void;
  onToggleSliceFocus?: (sliceId: string) => void;
  onToggleSourceInclusion?: (sourceId: string) => void;
  onDropFiles?: (files: File[]) => void;
}

export function hasDraggedFiles(dataTransfer: Pick<DataTransfer, 'types'> | null | undefined): boolean {
  const types = dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

export function SourcesStageDropOverlay({ isEn }: { isEn: boolean }) {
  return (
    <div
      data-testid="sources-stage-drop-overlay"
      role="region"
      aria-label={isEn ? 'Drop files to enqueue for Stage 01 extraction' : '松开即可将研究资料加入阶段 01 提取队列'}
      className="pointer-events-none absolute inset-3 z-30 rounded-[8px] border-2 border-dashed border-[var(--accent)] bg-[var(--accent-tint)] flex flex-col items-center justify-center p-6 text-center space-y-2.5"
    >
      <div className="w-11 h-11 rounded-[8px] border border-[var(--accent-border)] bg-[var(--surface)] inline-flex items-center justify-center text-[var(--accent-text)]">
        <UploadCloud className="w-5 h-5" aria-hidden="true" />
      </div>
      <p className="text-[16px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
        {isEn ? 'Drop files to enqueue for Stage 01 extraction' : '松开即可将研究资料加入阶段 01 提取队列'}
      </p>
      <p className="text-[13px] text-[var(--ink-secondary)] max-w-md leading-relaxed">
        {isEn
          ? 'Extracts Stage 01 excerpts only — does not trigger Ontology or Graph synthesis.'
          : '仅提取阶段 01 摘录，不触发本体框架或知识图谱综合。'}
      </p>
      <p className="text-[12px] text-[var(--ink-faint)] tabular-nums">
        {isEn
          ? 'PDF, MP3, WAV, M4A, OGG, JPG, PNG, WEBP, MP4, MOV, WEBM, TXT, MD · up to 50 MB each'
          : '支持 PDF、MP3、WAV、M4A、OGG、JPG、PNG、WEBP、MP4、MOV、WEBM、TXT、MD（单个不超过 50 MB）'}
      </p>
    </div>
  );
}

const CORE_ACADEMIC_CATEGORIES: ReadonlyArray<SliceContentCategory> = ['text', 'formula', 'table', 'image'];
const PARSER_LABELS: Record<string, [string, string]> = {
  pp_structure_v3_docker: ['PP-StructureV3 Docker', 'PP-StructureV3 Docker'],
  pp_structure_v3_gpu: ['PP-StructureV3 GPU 加速', 'PP-StructureV3 GPU'],
  pp_structure_v3_remote: ['PP-StructureV3 远程 GPU', 'PP-StructureV3 Remote'],
  local_vlm_openai: ['本机视觉模型', 'Local VLM'],
  host_cli_vision: ['宿主机 CLI 视觉', 'Host CLI Vision'],
  builtin_local: ['本地解析器', 'Local Parser'],
  builtin: ['本地解析器', 'Local Parser'],
  hybrid_vlm: ['混合视觉解析', 'Hybrid VLM'],
  gemini_multimodal: ['Gemini 多模态', 'Gemini Multimodal'],
  openai_vlm: ['视觉模型', 'Vision Model'],
  openai_compatible_vlm: ['视觉模型', 'Vision Model'],
};
const SLICE_TYPE_TAG: Record<SliceContentCategory, { zh: string; en: string; color: string }> = {
  formula: { zh: '公式', en: 'Formula', color: 'text-[var(--accent-text)]' },
  table: { zh: '表格', en: 'Table', color: 'text-[var(--tension-text)]' },
  image: { zh: '图片', en: 'Image', color: 'text-[#1F6A64] dark:text-[#2DD4BF]' },
  audio: { zh: '录音', en: 'Audio', color: 'text-[var(--tension-text)]' },
  video: { zh: '视频', en: 'Video', color: 'text-[#B0482B] dark:text-[#F08F42]' },
  text: { zh: '文本', en: 'Text', color: 'text-[var(--ink-secondary)]' },
};
const ANCHOR_KIND_ZH_MAP: Record<string, string> = {
  paragraph: '正文段落', heading: '章节标题', table: '结构化表格', formula: '数学公式',
  footnote: '脚注', figure: '论文图表', image_region: '图像区域', audio_segment: '音频片段',
  speaker_turn: '发言回合', audio_event: '声学事件', video_keyframe: '视频关键帧', raw_text: '原始文本',
};
const TAB_LABEL_ZH: Partial<Record<SliceContentCategory, string>> = {
  text: '正文文本', formula: '公式', table: '表格', image: '图表', audio: '音频', video: '视频',
};
const BTN_ICON_SQ =
  'w-[34px] h-[34px] rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)]'
  + ' text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors';
const MEDIA_CARD_CLS = 'rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] p-4 space-y-3 max-w-[680px]';
const PAGER_BTN_CLS =
  'h-full px-1.5 inline-flex items-center gap-0.5 font-medium text-[var(--ink)] hover:text-[var(--accent-text)]'
  + ' disabled:text-[var(--disabled-ink)] disabled:opacity-100 cursor-pointer disabled:cursor-not-allowed transition-colors';
const TOOLBAR_CHIP_CLS = 'h-[34px] px-3 rounded-[6px] border text-[12.5px] inline-flex items-center cursor-pointer transition-colors whitespace-nowrap shrink-0';
const SLICE_TAG_CLS = 'inline-flex items-center px-2 py-0.5 rounded-[4px] border border-[var(--border)] text-[11.5px]';
const CAT_TAB_BASE = 'h-[28px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer';
const FILTER_PILL_BASE = 'rounded-[6px] border inline-flex items-center gap-1.5 transition-colors cursor-pointer';
const SEARCH_INPUT_CLS =
  'w-full h-[34px] pl-3 pr-7 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12.5px]'
  + ' text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none transition-colors';
const LATEX_BTN_CLS = 'h-[30px] px-2.5 rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)]'
  + ' text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer transition-colors';
const RESLICE_BTN_CLS = `${TOOLBAR_CHIP_CLS} ${BTN_ACCENT_CHIP} hover:bg-[var(--accent-border)]/70 disabled:bg-[var(--disabled-bg)]`
  + ' disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 gap-1.5 font-medium';
const DRILL_ROW_CLS = 'w-full min-h-[46px] px-4 py-2.5 fn-drill-row border-b border-[var(--border-subtle)] rounded-none'
  + ' flex items-center justify-between gap-3.5 text-left cursor-pointer group';
const DEFAULT_WAVEFORM = [35, 60, 45, 78, 52, 68, 84, 42, 62, 74, 48, 58, 70, 40, 56, 46];

function getParserProvenanceLabel(sl: DataSlice, isEn: boolean): string | null {
  const sp = sl.structuredPayload;
  const pick = (k: string) => (typeof sp?.[k] === 'string' ? sp[k].trim() : '');
  const raw = pick('actualParserSource') || pick('parserMode') || pick('parserProvenance');
  if (!raw) return null;
  const pair = PARSER_LABELS[raw];
  return pair ? pair[isEn ? 1 : 0] : raw;
}

function getParserFallbackInfo(sl: DataSlice) {
  const sp = sl.structuredPayload;
  return {
    occurred: Boolean(sp?.fallbackOccurred || sp?.fallbackUsed),
    reason: typeof sp?.fallbackReason === 'string' && sp.fallbackReason.trim() ? sp.fallbackReason.trim() : null,
  };
}

function formatRowPageCode(sl: DataSlice, spotLabel: string, isEn: boolean): string {
  if (sl.pageNo && sl.pageNo >= 1) return isEn ? `p. ${sl.pageNo}` : `第 ${sl.pageNo} 页`;
  const loc = sl.locator.trim();
  const pm = /^(?:Page\s+|第\s*)(\d+)(?:\s*页)?/i.exec(loc);
  if (pm) return isEn ? `p. ${Number(pm[1])}` : `第 ${Number(pm[1])} 页`;
  const tm = /(\d{2}:\d{2}(?:\s*[–-]\s*\d{2}:\d{2})?)/.exec(sl.locator);
  if (tm) return tm[1]!.replace(/\s+/g, '');
  const bm = /^(?:Box|区域)\s*#?(\d+)/i.exec(loc);
  return bm ? `#${bm[1]}` : spotLabel.split('·').pop()?.trim() || formatExcerptChipLabel(sl.id, isEn);
}

function stripMathDelimiters(expr: string): string {
  const t = expr.trim();
  for (const [o, c] of [['$$', '$$'], ['\\[', '\\]'], ['\\(', '\\)'], ['$', '$']] as const) {
    if (t.startsWith(o) && t.endsWith(c) && t.length >= o.length + c.length) return t.slice(o.length, -c.length).trim();
  }
  return t;
}

function hasBalancedTeXBracesAndEnvs(expr: string): boolean {
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    if (expr[i] === '\\') {
      i += 1;
      continue;
    }
    if (expr[i] === '{') depth += 1;
    else if (expr[i] === '}' && --depth < 0) return false;
  }
  if (depth !== 0) return false;
  const begins = Array.from(expr.matchAll(/\\begin\{([^}]+)\}/g), (m) => m[1] ?? '');
  const ends = Array.from(expr.matchAll(/\\end\{([^}]+)\}/g), (m) => m[1] ?? '');
  return begins.length === ends.length
    && begins.every((b) => ends.filter((e) => e === b).length === begins.filter((x) => x === b).length);
}

const formatPlainFormulaPreview = (raw: string) =>
  raw.replace(/\$\$|\\\[|\\\]|\\\(|\\\)|(?<!\\)\$/g, ' ')
    .replace(/\\begin\{[^}]+\}(?:\{[^}]*\})?|\\end\{[^}]+\}/g, ' ')
    .replace(/\\\\/g, ' ; ').replace(/\\(?:quad|qquad|hspace\{[^}]*\})/g, ' ')
    .replace(/\\[,;:!]/g, ' ').replace(/\s*&\s*/g, ' ').replace(/\s+/g, ' ').trim();

function formatInlineMathCandidate(text: string): string {
  if (!text || text.includes('$') || text.includes('\\(') || text.includes('\\[') || !/\\[a-zA-Z]{2,}/.test(text)) return text;
  const wrap = (part: string) => {
    const t = part.trim();
    return /\\[a-zA-Z]{2,}/.test(t) && !/[\u4E00-\u9FFF]/.test(t) && !t.includes('\n') && hasBalancedTeXBracesAndEnvs(t) && isValidLatex(t, false)
      ? `$${t}$` : part;
  };
  return text.includes(' · ') ? text.split(' · ').map(wrap).join(' · ') : wrap(text);
}

const localizeTitleZh = (text: string) =>
  text.replace(/\bLocator\b/gi, '页码定位')
    .replace(/\bPage\s+(\d+)\s+Formula\b/gi, '第 $1 页公式')
    .replace(/\bEquation\s*(\([^)]+\)|[\d.]+)?/gi, (_m, n) => (n ? `公式 ${n}` : '公式'));

const localizeSliceTitle = (text: string, isEn: boolean) => {
  const f = formatInlineMathCandidate(text);
  return isEn ? f : localizeTitleZh(f);
};

export function formatSliceRowHeadline(sl: DataSlice, sliceCategory: SliceContentCategory, isEn: boolean): string {
  if (sliceCategory !== 'formula') return localizeSliceTitle(sl.headline, isEn);
  const raw = sl.headline.trim();
  const sepIdx = raw.indexOf(' · ');
  let prefix = '', body = raw;
  if (sepIdx !== -1) {
    prefix = isEn ? raw.slice(0, sepIdx).trim() : localizeTitleZh(raw.slice(0, sepIdx).trim());
    body = raw.slice(sepIdx + 3).trim();
  } else {
    const m = /^((?:Page\s+\d+\s+Formula|第\s*\d+\s*页公式|Equation(?:\s*\([^)]+\)|\s*[\d.]+)?|公式(?:\s*\([^)]+\)|\s*[\d.]+)?)(?:\s*[:：])?)\s+(.*)$/i.exec(raw);
    if (m) {
      const p = m[1]!.replace(/[:：]\s*$/, '').trim();
      prefix = isEn ? p : localizeTitleZh(p);
      body = m[2]!.trim();
    }
  }
  const unwrapped = stripMathDelimiters(body);
  const hasTeX = /\\[a-zA-Z]{2,}|\\begin\{|\$|\\\(|\\\[/.test(body);
  const truncated = unwrapped.endsWith('...')
    || unwrapped.endsWith('…')
    || /\\\s*$/.test(unwrapped)
    || !hasBalancedTeXBracesAndEnvs(unwrapped);
  if (!truncated && hasTeX && !/[\u4E00-\u9FFF]/.test(unwrapped) && isValidLatex(unwrapped, false)) {
    return prefix ? `${prefix} · $${unwrapped}$` : `$${unwrapped}$`;
  }
  if (hasTeX) {
    const fieldLatex = sl.fields.find((f) => /^(?:equation|formula)\b/i.test(f.label.trim()))?.value;
    const spLatex = typeof sl.structuredPayload?.latex === 'string' ? sl.structuredPayload.latex.trim() : '';
    const clean = stripMathDelimiters((spLatex || (fieldLatex ?? '')).replace(/\s+/g, ' ').trim());
    const hasMultiEnv = /\\begin\{(?:array|aligned|align|cases|gather|split|matrix|pmatrix|bmatrix)\}/.test(clean);
    if (clean && clean.length <= 120 && !clean.includes('\n') && !hasMultiEnv && hasBalancedTeXBracesAndEnvs(clean) && isValidLatex(clean, false)) {
      return prefix ? `${prefix} · $${clean}$` : `$${clean}$`;
    }
    const tail = formatPlainFormulaPreview(body) || formatPlainFormulaPreview(clean);
    return prefix ? (tail ? `${prefix} · ${tail}` : prefix) : (tail || (isEn ? raw : localizeTitleZh(raw)));
  }
  return localizeSliceTitle(sl.headline, isEn);
}

function localizeSliceFieldLabel(label: string, isEn: boolean): string {
  if (isEn) return label;
  const t = label.trim();
  if (/^locator$/i.test(t)) return '页码定位';
  if (/^(?:equation|formula)\b/i.test(t)) return '公式源码';
  if (/^anchor\s*kind$/i.test(t)) return '摘录类型';
  if (/^speaker$/i.test(t)) return '发言人';
  if (/^page$/i.test(t)) return '页码';
  if (/^provenance$/i.test(t)) return '溯源';
  return label;
}

function localizeSliceFieldValue(label: string, value: string, isEn: boolean): string {
  if (isEn) return formatInlineMathCandidate(value);
  const tl = label.trim(), tv = value.trim();
  if (/^anchor\s*kind$/i.test(tl)) return ANCHOR_KIND_ZH_MAP[tv.toLowerCase()] ?? formatInlineMathCandidate(value);
  if (/^locator$/i.test(tl)) return tv.replace(/^Page\s+(\d+)/i, '第 $1 页').replace(/\bEquation\b/gi, '公式');
  return formatInlineMathCandidate(value);
}

const RAW_PIPE_TABLE_LINE_RE = /(?:^|\n)\s*\|.*\|/;
const RAW_PIPE_TABLE_SEP_RE = /\|\s*:?-{3,}:?\s*\|/;
const stripCmpDelims = (t: string) => t.replace(/\\\[|\\\]|\\\(|\\\)/g, '').replace(/[$"'“”‘’\s]+/g, '');

export function shouldHideRedundantDetailRawQuote(
  rawQuote: string | null | undefined,
  markdownTable: string | null | undefined,
  latexFormula: string | null | undefined,
): boolean {
  if (!rawQuote || !rawQuote.trim()) return true;
  if (markdownTable?.trim()) {
    const t = rawQuote.trim(), u = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
    if (RAW_PIPE_TABLE_LINE_RE.test(t) || RAW_PIPE_TABLE_LINE_RE.test(u) || RAW_PIPE_TABLE_SEP_RE.test(t) || RAW_PIPE_TABLE_SEP_RE.test(u)) return true;
  }
  if (latexFormula?.trim()) {
    const normF = stripCmpDelims(latexFormula);
    const noPrefix = rawQuote.replace(/^\s*(?:\[[^\]]+\]\s*)?(?:Equation|Eq\.?|Formula|公式)\s*(?:\([^)]+\)|[\d.]+)?\s*[:：]\s*/i, '');
    if (normF && (normF === stripCmpDelims(rawQuote) || normF === stripCmpDelims(noPrefix))) return true;
  }
  return false;
}

export function SourcesStage({
  projectId, sources, slices, highlightedSliceId, sourceFilterId, modalityFilter,
  contentCategoryFilter = null, signalFilterId, activeSliceTheme, activeThemeSlug,
  projectThemes, reslicingSourceId = null, deletingSourceId = null, undoDeleteBanner = null,
  onResliceSource, onDeleteSource, onUndoDelete, onDismissUndoDelete,
  onUpdateFilters, onResetFilters, onToggleSliceFocus, onDropFiles,
}: SourcesStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [drilledSliceId, setDrilledSliceId] = useState<string | null>(highlightedSliceId);
  const [showDetailLatex, setShowDetailLatex] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [themesDrawerOpen, setThemesDrawerOpen] = useState(false);
  const [confirmDeleteSourceId, setConfirmDeleteSourceId] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const [failedImageIds, setFailedImageIds] = useState<Record<string, boolean>>(() => Object.create(null) as Record<string, boolean>);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const player = useMediaSegmentPlayer({ projectId });

  const hasFailedImage = (k: string) => Object.prototype.hasOwnProperty.call(failedImageIds, k) && Boolean(failedImageIds[k]);
  const markFailedImage = (k: string) => setFailedImageIds((p) => Object.assign(Object.create(null) as Record<string, boolean>, p, { [k]: true }));

  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const countSlicesForSource = (srcId: string) => slices.filter((item) => item.sourceId === srcId).length;
  useEffect(() => { if (highlightedSliceId) setDrilledSliceId(highlightedSliceId); }, [highlightedSliceId]);
  useEffect(() => { setShowDetailLatex(false); setConfirmDeleteSourceId(null); }, [drilledSliceId]);
  useEffect(() => { setConfirmDeleteSourceId(null); }, [sourceFilterId]);

  const effectiveProjectThemes = useMemo(() => {
    const base = projectThemes?.length ? projectThemes : isEn && slices.some((sl) => sl.id.startsWith('SLC-')) ? CASE_04_EN_THEMES : undefined;
    if (!base?.length) return undefined;
    const known = new Set(base.flatMap((t) => [t.slug, t.id]));
    const extras: ProjectThemeItem[] = [];
    for (const sl of slices) {
      for (const slug of sl.themes) {
        if (slug && slug !== 'all' && !known.has(slug)) {
          known.add(slug);
          extras.push({ id: slug, slug, label: slug, takeaway: '', description: '', origin: 'agent' });
        }
      }
    }
    return extras.length ? [...base, ...extras] : base;
  }, [projectThemes, slices, isEn]);

  const themeLookup = useMemo(() => {
    const map = new Map<string, ProjectThemeItem>();
    for (const t of effectiveProjectThemes ?? projectThemes ?? []) {
      if (t.slug) map.set(t.slug, t);
      if (t.id) map.set(t.id, t);
    }
    return map;
  }, [effectiveProjectThemes, projectThemes]);

  const signalDistribution = useMemo(() => computeSliceDistribution({ sources, slices, sourceFilterId: null, modalityFilter: null, mode: 'signals' }), [sources, slices]);
  const themeDistribution = useMemo(
    () => computeSliceDistribution({ sources, slices, sourceFilterId: null, modalityFilter: null, mode: 'themes', projectThemes: effectiveProjectThemes }),
    [sources, slices, effectiveProjectThemes],
  );

  const effectiveThemeSlug = activeThemeSlug !== undefined
    ? (activeThemeSlug === 'all' && activeSliceTheme !== 'all' ? activeSliceTheme : activeThemeSlug)
    : activeSliceTheme;
  const selectedSource = sourceFilterId ? (sourceMap.get(sourceFilterId) ?? null) : null;
  const selectedSignalCluster = signalFilterId ? (signalDistribution.items.find((i) => i.id === signalFilterId) ?? null) : null;
  const selectedThemeMeta = useMemo(() => {
    if (!effectiveThemeSlug || effectiveThemeSlug === 'all') return null;
    const match = (t: { slug?: string; id: string }) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug;
    const fromProject = (effectiveProjectThemes ?? projectThemes)?.find(match);
    if (fromProject) return { id: fromProject.slug, label: fromProject.label };
    const fromEn = isEn ? CASE_04_EN_THEMES.find(match) : undefined;
    if (fromEn) return { id: fromEn.slug, label: fromEn.label };
    const fromPreset = SLICE_FOCUS_THEMES.find((t) => t.id === effectiveThemeSlug);
    return fromPreset ? { id: fromPreset.id, label: fromPreset.label } : { id: effectiveThemeSlug, label: effectiveThemeSlug };
  }, [effectiveThemeSlug, effectiveProjectThemes, projectThemes, isEn]);

  const categoryCounts = useMemo(() => computeStage01CategoryCounts(slices, sources, sourceFilterId), [slices, sources, sourceFilterId]);
  const visibleCategoryTabs = useMemo(() => [
    ...CORE_ACADEMIC_CATEGORIES,
    ...(categoryCounts.audio > 0 || contentCategoryFilter === 'audio' ? (['audio'] as const) : []),
    ...(categoryCounts.video > 0 || contentCategoryFilter === 'video' ? (['video'] as const) : []),
  ], [categoryCounts.audio, categoryCounts.video, contentCategoryFilter]);

  const activeFilterCount = (selectedSource ? 1 : 0)
    + (modalityFilter ? 1 : 0)
    + (contentCategoryFilter ? 1 : 0)
    + (selectedSignalCluster ? 1 : 0)
    + (selectedThemeMeta ? 1 : 0)
    + (searchQuery.trim() ? 1 : 0);
  const visibleSlices = useMemo(
    () => filterStage01Slices(slices, sources, {
      sourceFilterId, modalityFilter, contentCategoryFilter, signalFilterId,
      activeThemeSlug: selectedThemeMeta?.id ?? effectiveThemeSlug, searchQuery,
    }),
    [slices, sources, sourceFilterId, modalityFilter, contentCategoryFilter, signalFilterId, selectedThemeMeta?.id, effectiveThemeSlug, searchQuery],
  );
  const drilledSlice = useMemo(() => (drilledSliceId ? (slices.find((s) => s.id === drilledSliceId) ?? null) : null), [drilledSliceId, slices]);
  const drilledSliceIdx = useMemo(() => (drilledSlice ? visibleSlices.findIndex((s) => s.id === drilledSlice.id) : -1), [drilledSlice, visibleSlices]);
  const isScopedSubset = activeFilterCount > 0 || visibleSlices.length < slices.length;

  const applyFilter = (patch: CurateFilterPatch) => {
    setDrilledSliceId(null);
    onUpdateFilters(patch);
  };
  const focusSearchSoon = () => {
    setDrilledSliceId(null);
    setTimeout(() => searchInputRef.current?.focus(), 0);
  };
  const resetAll = () => {
    player.stop();
    setDrilledSliceId(null);
    setSearchQuery('');
    onResetFilters();
  };
  const handleTrackSeek = (
    e: React.MouseEvent<HTMLElement>, sl: DataSlice,
    src: ProjectSource | undefined, range: [number, number],
  ) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0) {
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      player.seekSlice(sl, src, range[0] + ratio * (range[1] - range[0]));
    }
  };
  const renderHighlightedQuote = (quote: string, span?: string) => {
    const idx = span ? quote.indexOf(span) : -1;
    if (!span || idx < 0) return <>“<InlineAcademicText text={quote} />”</>;
    return (
      <>
        “<InlineAcademicText text={quote.slice(0, idx)} />
        <mark className="bg-[var(--accent-tint)] text-[var(--ink)] border-b border-[var(--accent)] px-1 rounded-[2px]"><InlineAcademicText text={span} /></mark>
        <InlineAcademicText text={quote.slice(idx + span.length)} />”
      </>
    );
  };

  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    const srcLabel = selectedSource ? formatShortSourceNameForLocale(selectedSource, locale) : null;
    if (drilledSlice) {
      return [
        { id: selectedSource ? `src-${selectedSource.id}` : 'root', label: srcLabel ?? (isEn ? 'Data Curation' : '线索整理'), onSelect: () => setDrilledSliceId(null) },
        { id: `slice-${drilledSlice.id}`, label: formatSliceRowHeadline(drilledSlice, classifySliceForStage01(drilledSlice, selectedSource ?? sourceMap.get(drilledSlice.sourceId)), isEn) },
      ];
    }
    return [
      { id: 'root', label: isEn ? 'Data Curation' : '线索整理', onSelect: resetAll },
      { id: selectedSource ? `src-${selectedSource.id}` : 'all-sources', label: srcLabel ?? (isEn ? 'All sources' : '全部资料') },
    ];
  }, [isEn, locale, selectedSource, drilledSlice, sourceMap]);

  const drillViewKey = drilledSlice
    ? `detail-${drilledSlice.id}`
    : `list-${sourceFilterId ?? 'all'}-${contentCategoryFilter ?? modalityFilter ?? 'all'}-${selectedThemeMeta?.id ?? 'all'}`;
  const catTabCls = (active: boolean) => `${CAT_TAB_BASE} ${
    active
      ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
      : 'bg-transparent border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'
  }`;

  const renderDrilledSliceDetail = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const sliceMediaUrl = player.getSliceMediaUrl(src);
    const isPlaying = player.isSlicePlaying(sl.id);
    const isActiveSlice = player.activeSliceId === sl.id;
    const spotTail = formatSliceSpotForLocale(sl, mod, locale);
    const cleanSpotTail = isEn
      ? spotTail
      : spotTail.replace(/\bPage\s+(\d+)\b/gi, '第 $1 页').replace(/\bEquation\b/gi, '公式').replace(/\bLocator\b/gi, '页码定位');
    const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
    const displaySec = isActiveSlice ? player.currentTime : (clipRange?.[0] ?? 0);
    const progressPct = isActiveSlice ? player.progressPct : 0;
    const sp = sl.structuredPayload;
    const activeRegion = mod === 'image' && src && sl.regionId ? (src.regions?.find((r) => r.id === sl.regionId) ?? null) : null;
    const activeKeyframe = mod === 'video' && src && sl.keyframeId ? (src.keyframes?.find((k) => k.id === sl.keyframeId) ?? null) : null;
    const resolvedImgUrl = src ? src.imageUrl || sliceMediaUrl || (typeof sp?.cropUri === 'string' ? sp.cropUri : null) : null;
    const markdownTable = typeof sp?.markdownTable === 'string' ? sp.markdownTable : null;
    const latexFormula = typeof sp?.latex === 'string' ? sp.latex : null;
    const figureCaption = typeof sp?.figureCaption === 'string' ? sp.figureCaption : null;
    const parserLabel = getParserProvenanceLabel(sl, isEn);
    const parserFallback = getParserFallbackInfo(sl);
    const isPdfBlobBacked = Boolean(mod === 'document' && src && projectId && (src.hasBlob || src.blobKey) && sl.pageNo && sl.pageNo >= 1);
    const sliceCategory = classifySliceForStage01(sl, src);
    const catMeta = sl.anchorKind === 'footnote'
      ? (isEn ? 'Footnote' : '脚注')
      : (TAB_LABEL_ZH[sliceCategory] && !isEn ? TAB_LABEL_ZH[sliceCategory]! : SLICE_TYPE_TAG[sliceCategory].en);
    const excerptLabel = formatExcerptChipLabel(sl.id, isEn);
    const prevSlice = drilledSliceIdx > 0 ? visibleSlices[drilledSliceIdx - 1]! : null;
    const nextSlice = drilledSliceIdx >= 0 && drilledSliceIdx + 1 < visibleSlices.length ? visibleSlices[drilledSliceIdx + 1]! : null;

    const handleScrubKey = (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === 'ArrowRight') player.seekSlice(sl, src, displaySec + 1);
      else if (e.key === 'ArrowLeft') player.seekSlice(sl, src, displaySec - 1);
    };

    return (
      <article id={`curated-slice-${sl.id}`} data-testid={`slice-detail-view-${sl.id}`} data-slice-category={sliceCategory} className="max-w-[780px] mx-auto px-3 md:px-6 py-4 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-[var(--ink-secondary)] leading-snug">{sl.pageNo
              ? <span className="font-medium text-[var(--ink)] tabular-nums">{isEn ? `p. ${sl.pageNo}` : `第 ${sl.pageNo} 页`}</span>
              : <span>{cleanSpotTail}</span>}
            {' · '}{catMeta}{' · '}
            <span className="font-medium text-[var(--ink)] tabular-nums">{excerptLabel}</span>
            {src ? ` · ${formatShortSourceNameForLocale(src, locale)}` : ''}</p>
          <div className="flex items-center gap-2 shrink-0">{latexFormula && (
              <button type="button" data-testid={`toggle-latex-source-${sl.id}`} aria-pressed={showDetailLatex} onClick={() => setShowDetailLatex((v) => !v)} className={LATEX_BTN_CLS}>
                <Code2 className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                <span>{showDetailLatex ? (isEn ? 'Rendered Math' : '查看渲染公式') : (isEn ? 'Raw LaTeX' : '查看 LaTeX')}</span></button>
            )}
            <div className="inline-flex items-center h-[30px] px-1.5 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12px]">
              <button type="button" data-testid="slice-detail-prev-btn" disabled={!prevSlice}
                onClick={() => prevSlice && setDrilledSliceId(prevSlice.id)} aria-label={isEn ? 'Previous excerpt' : '上一条摘录'} className={PAGER_BTN_CLS}>
                <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" /><span>{isEn ? 'Prev' : '上一条'}</span></button>
              <span className="px-1.5 text-[var(--ink-secondary)] tabular-nums select-none">· {Math.max(1, drilledSliceIdx + 1)} / {Math.max(1, visibleSlices.length)} ·</span>
              <button type="button" data-testid="slice-detail-next-btn" disabled={!nextSlice}
                onClick={() => nextSlice && setDrilledSliceId(nextSlice.id)} aria-label={isEn ? 'Next excerpt' : '下一条摘录'} className={PAGER_BTN_CLS}>
                <span>{isEn ? 'Next' : '下一条'}</span><ChevronRight className="w-3.5 h-3.5" aria-hidden="true" /></button>
            </div>
          </div>
        </div>

        <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.38]"><InlineAcademicText text={formatSliceRowHeadline(sl, sliceCategory, isEn)} /></h2>

        {mod === 'image' && src && (
          <div className={MEDIA_CARD_CLS}>
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="font-medium text-[var(--ink)] truncate">{src.title}</span>
              <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">{src.dateRecorded}</span>
            </div>
            <div className="w-full rounded-[6px] overflow-hidden bg-[#111318] flex items-center justify-center">{!hasFailedImage(`${src.id}::${resolvedImgUrl ?? ''}`) && resolvedImgUrl ? (
                <div data-testid="image-preview-stage" className="relative inline-block max-w-full leading-none overflow-hidden">
                  <img src={resolvedImgUrl} alt={src.title} referrerPolicy="no-referrer" onError={() => markFailedImage(`${src.id}::${resolvedImgUrl ?? ''}`)}
                    className="block w-auto h-auto max-w-full max-h-[420px] object-contain" />
                  {(src.regions ?? []).map((reg, idx) => {
                    const active = reg.id === sl.regionId;
                    const outerShadow = active ? 'shadow-[0_0_0_1px_#FFFFFF] dark:shadow-[0_0_0_1px_#0F1115]' : 'shadow-[0_0_0_1px_#111318]';
                    const innerRing = active ? 'border-[#1072C3] shadow-[inset_0_0_0_1px_#1072C3]' : 'border-[#FFFFFF] shadow-[inset_0_0_0_1px_#FFFFFF]';
                    return (
                      <div key={reg.id} data-testid={active ? 'image-region-marquee-active' : 'image-region-marquee'}
                        style={{ left: `${reg.x}%`, top: `${reg.y}%`, width: `${reg.w}%`, height: `${reg.h}%`, backgroundColor: 'transparent' }}
                        className={`absolute box-border border-0 p-0 pointer-events-none bg-transparent ${outerShadow}`}>
                        <span aria-hidden="true" className={`absolute inset-0 rounded-[2px] pointer-events-none border-0 bg-transparent ${innerRing}`} />
                        <span className={`absolute top-0 ${reg.x > 85 ? 'right-0' : 'left-0'} text-[10px] font-semibold leading-none`
                          + ' px-1 py-0.5 rounded-[2px] bg-[#111318] text-[#FFFFFF] tabular-nums pointer-events-none whitespace-nowrap transform-gpu'}>
                          #{idx + 1}</span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="aspect-video w-full flex items-center justify-center gap-2 text-[#FFFFFF] bg-[#111318] p-6">
                  <ImageIcon className="w-5 h-5" aria-hidden="true" /><span className="text-xs">{src.title}</span>
                </div>
              )}
            </div>
            {activeRegion && (
              <p className="text-[14px] text-[var(--ink-secondary)] leading-[1.65]"><span className="font-semibold text-[var(--ink)]">{activeRegion.label}:</span> {activeRegion.caption}</p>
            )}
          </div>
        )}

        {mod === 'video' && src && (
          <div className={MEDIA_CARD_CLS}>
            <div className="relative aspect-[16/8] rounded-[6px] bg-[#111318] overflow-hidden">{sliceMediaUrl ? (
                <video ref={player.getMediaRefCallback(sl.id)} src={sliceMediaUrl} poster={src.imageUrl ?? undefined} playsInline preload="metadata"
                  onError={() => player.markMediaElementError(src.id, sl, src)} className="w-full h-full object-cover block" data-testid={`slice-video-${sl.id}`} />
              ) : src.imageUrl && !hasFailedImage(`${src.id}::${src.imageUrl}`) ? (
                <img src={src.imageUrl} alt={activeKeyframe?.caption ?? sl.headline} referrerPolicy="no-referrer" onError={() => markFailedImage(`${src.id}::${src.imageUrl}`)}
                  className={`w-full h-full object-cover ${activeKeyframe?.scene === 'pedestrian-detour' ? 'scale-110 object-right' : 'object-left'}`} />
              ) : null}
              <span className="absolute top-2.5 left-2.5 text-[11px] font-medium px-2 py-0.5 rounded-[4px] bg-[#111318] text-[#FFFFFF] tabular-nums pointer-events-none">
                {isPlaying && clipRange ? `${formatClipTime(displaySec)} / ${formatClipTime(clipRange[1])}` : (activeKeyframe?.locator ?? sl.locator)}</span>
              <span className="absolute bottom-2 inset-x-2.5 px-2.5 py-1 rounded-[4px] bg-[#111318] text-[12px] font-medium text-[#FFFFFF] truncate pointer-events-none">
                {activeKeyframe?.caption ?? sl.headline}</span>
            </div>
            {clipRange && (
              <div className="flex items-center gap-3">
                <ClipPlayButton isPlaying={isPlaying} onClick={() => player.toggleSlice(sl, src)}
                  ariaLabel={isEn ? `${isPlaying ? 'Pause' : 'Play'} video clip` : `${isPlaying ? '暂停' : '播放'}视频片段`} />
                <div role="slider" aria-label={isEn ? 'Scrub video clip progress' : '拖动视频片段进度'}
                  aria-valuemin={clipRange[0]} aria-valuemax={clipRange[1]} aria-valuenow={Math.round(displaySec)} tabIndex={0}
                  onClick={(e) => handleTrackSeek(e, sl, src, clipRange)} onKeyDown={handleScrubKey} className="flex-1 h-1.5 rounded-[4px] bg-[var(--border)] overflow-hidden cursor-pointer">
                  <div style={{ width: `${progressPct}%` }} className="h-full bg-[var(--accent)] transition-all duration-150" /></div>
                <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">{formatClipTime(displaySec)} / {formatClipTime(clipRange[1])}</span>
              </div>
            )}
          </div>
        )}

        {mod === 'audio' && clipRange && (
          <div className="rounded-[8px] bg-[var(--rail-bg)] border border-[var(--border)] px-4 py-3 flex items-center gap-3 max-w-[680px]">{sliceMediaUrl && (
              <audio ref={player.getMediaRefCallback(sl.id)} src={sliceMediaUrl} preload="metadata"
                onError={() => src && player.markMediaElementError(src.id, sl, src)} className="sr-only" data-testid={`slice-audio-${sl.id}`} />
            )}
            <ClipPlayButton isPlaying={isPlaying} onClick={() => player.toggleSlice(sl, src)}
              ariaLabel={isEn ? `${isPlaying ? 'Pause' : 'Play'} audio clip` : `${isPlaying ? '暂停' : '播放'}音频片段`} />
            <div role="slider" aria-label={isEn ? 'Scrub audio clip progress' : '拖动音频片段进度'}
              aria-valuemin={clipRange[0]} aria-valuemax={clipRange[1]} aria-valuenow={Math.round(displaySec)} tabIndex={0}
              onClick={(e) => handleTrackSeek(e, sl, src, clipRange)} onKeyDown={handleScrubKey} className="flex-1 flex items-center gap-1 h-6 cursor-pointer">
              {(src?.waveform ?? DEFAULT_WAVEFORM).map((amp, idx, arr) => {
                const filled = isActiveSlice && ((idx + 1) / arr.length) * 100 <= progressPct;
                return (
                  <span key={idx} style={{ height: `${Math.max(20, amp)}%` }}
                    className={`flex-1 rounded-[2px] transition-colors ${filled ? 'bg-[var(--accent)]' : 'bg-[var(--border-hover)]'}`} />
                );
              })}
            </div>
            <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">{formatClipTime(displaySec)} / {formatClipTime(clipRange[1])}</span>
          </div>
        )}

        {isPdfBlobBacked && src && projectId && sl.pageNo && (
          <PdfAnchorPreview projectId={projectId} sourceId={src.id} sliceId={sl.id} sourceTitle={src.title} pageNo={sl.pageNo} locator={sl.locator} anchorKind={sl.anchorKind} bbox={sl.bbox}
            figureCaption={sl.anchorKind === 'figure' ? figureCaption : null} cacheKeySuffix={src.blobKey ?? null}
            defaultCollapsed={sl.anchorKind !== 'figure' && !(sl.anchorKind === 'formula' && sl.bbox)} isEn={isEn} />
        )}
        {!isPdfBlobBacked && figureCaption && (
          <p data-testid={`slice-figure-caption-${sl.id}`} className="text-[14.5px] text-[var(--ink-secondary)] leading-[1.68]">
            <InlineAcademicText text={formatInlineMathCandidate(figureCaption)} /></p>
        )}
        {latexFormula && (
          <FormulaBlock id={sl.id} latex={latexFormula} displayMode={sp?.displayMode !== false} testId={`slice-formula-${sl.id}`}
            showSource={showDetailLatex} onToggleSource={() => setShowDetailLatex((v) => !v)} hideInlineToggle />
        )}
        {markdownTable && <AcademicMarkdownTable markdown={markdownTable} testId={`slice-table-${sl.id}`} />}
        {sl.rawQuote && !shouldHideRedundantDetailRawQuote(sl.rawQuote, markdownTable, latexFormula) && (
          <p data-testid={`slice-raw-quote-${sl.id}`} className="text-[15.5px] text-[var(--ink-body)] leading-[1.8]">{renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}</p>
        )}
        {sl.boundary && (
          <p className="text-[15px] text-[var(--ink-secondary)] leading-[1.75]"><InlineAcademicText text={formatInlineMathCandidate(sl.boundary)} /></p>
        )}

        <dl className="border-t border-[var(--border-subtle)]">
          {sl.fields.map((field, idx) => (
            <div key={`${field.label}-${idx}`} className="py-3 flex flex-col sm:flex-row sm:items-baseline gap-1.5 sm:gap-6 border-b border-[var(--border-subtle)]">
              <dt className="w-[132px] shrink-0 text-[12.5px] font-medium text-[var(--ink-secondary)]">{localizeSliceFieldLabel(field.label, isEn)}</dt>
              <dd className="flex-1 min-w-0 text-[14px] text-[var(--ink)] leading-[1.6]"><InlineAcademicText text={localizeSliceFieldValue(field.label, field.value, isEn)} /></dd>
            </div>
          ))}
          <div className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-6 border-b border-[var(--border-subtle)]">
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-6 min-w-0">
              <dt className="w-[132px] shrink-0 text-[12.5px] font-medium text-[var(--ink-secondary)]">{isEn ? 'Provenance' : '溯源'}</dt>
              <dd className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--ink-secondary)]">
                <span className="text-[12px] font-medium text-[var(--ink)] tabular-nums">{excerptLabel}</span>
                {parserLabel && (
                  <span data-testid={`slice-parser-provenance-${sl.id}`} className={`${SLICE_TAG_CLS} bg-[var(--subtle)] text-[var(--ink-secondary)]`}>{parserLabel}</span>
                )}
                {parserFallback.occurred && (
                  <span data-testid={`slice-parser-fallback-${sl.id}`} className={`${SLICE_TAG_CLS} bg-[var(--tension-tint)] font-medium text-[var(--tension-text)]`}>
                    {isEn ? 'Fallback' : '已切换保底解析'}</span>
                )}
                {parserFallback.occurred && parserFallback.reason && (
                  <span data-testid={`slice-parser-fallback-reason-${sl.id}`} className="text-[12px] text-[var(--ink-secondary)]">{parserFallback.reason}</span>
                )}</dd>
            </div>
            {onToggleSliceFocus && (
              <button type="button" onClick={() => onToggleSliceFocus(sl.id)}
                className="text-[12.5px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer shrink-0 self-start sm:self-auto">
                {sl.focused
                  ? (isEn ? 'Exclude excerpt from current scope' : '从当前范围中排除此摘录')
                  : (isEn ? 'Include excerpt in current scope' : '将此摘录纳入当前范围')}</button>
            )}
          </div>
          {src && onDeleteSource && (
            <div className="py-3 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)]">
              <span className="text-[12.5px] text-[var(--ink-secondary)]">
                {isEn ? `Parent source: ${src.title}` : `所属资料：${src.title}`}
              </span>
              {confirmDeleteSourceId === src.id ? (
                <div
                  role="alertdialog"
                  data-testid="stage-delete-source-confirm"
                  className="w-full rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-3 flex flex-wrap items-center justify-between gap-2"
                >
                  <p className="text-[12.5px] text-[var(--ink)] tabular-nums">
                    {isEn
                      ? `Removes this source and ${countSlicesForSource(src.id)} excerpt${countSlicesForSource(src.id) === 1 ? '' : 's'}. You can restore it anytime from Trash.`
                      : `将移除此资料及 ${countSlicesForSource(src.id)} 条摘录，可在回收站随时恢复`}
                  </p>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteSourceId(null)}
                      className="h-7 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-secondary)] cursor-pointer"
                    >
                      {isEn ? 'Cancel' : '取消'}
                    </button>
                    <button
                      type="button"
                      data-testid="stage-delete-source-confirm-btn"
                      disabled={deletingSourceId === src.id}
                      onClick={() => {
                        setConfirmDeleteSourceId(null);
                        setDrilledSliceId(null);
                        void onDeleteSource(src.id);
                      }}
                      className="h-7 px-2.5 rounded-[6px] bg-[var(--danger)] hover:opacity-90 text-[#FFFFFF] text-[12px] font-semibold cursor-pointer disabled:opacity-60"
                    >
                      {deletingSourceId === src.id ? (isEn ? 'Removing…' : '移除中…') : (isEn ? 'Delete source' : '移入回收站')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid={`detail-delete-source-btn-${src.id}`}
                  disabled={Boolean(deletingSourceId)}
                  onClick={() => setConfirmDeleteSourceId(src.id)}
                  className="h-[30px] px-2.5 rounded-[6px] border border-[var(--danger-border)] bg-[var(--surface)] hover:bg-[var(--danger-tint)] text-[12px] font-medium text-[var(--danger-text)] inline-flex items-center gap-1.5 cursor-pointer shrink-0 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{isEn ? 'Delete source' : '删除资料'}</span>
                </button>
              )}
            </div>
          )}
        </dl>
      </article>
    );
  };

  const handleStageDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };
  const handleStageDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!isDragOver) setIsDragOver(true);
  };
  const handleStageDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragOver(false);
  };
  const handleStageDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length > 0) onDropFiles(dropped);
  };

  return (
    <div
      data-testid="data-curation-tab"
      onDragEnter={handleStageDragEnter}
      onDragOver={handleStageDragOver}
      onDragLeave={handleStageDragLeave}
      onDrop={handleStageDrop}
      className="relative flex-1 lg:h-full lg:min-h-0 fn-paper-card rounded-none bg-[var(--bg)] border-0 shadow-none flex flex-col overflow-hidden"
    >
      {isDragOver && <SourcesStageDropOverlay isEn={isEn} />}
      <BreadcrumbDrillBar
        stageStep="01"
        testId="sources-breadcrumb-bar"
        items={breadcrumbItems}
        rightSlot={drilledSlice ? (
          <>
            <button type="button" data-testid="slice-detail-back-btn" onClick={() => setDrilledSliceId(null)}
              className={`${TOOLBAR_CHIP_CLS} bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border-[var(--border)] font-medium text-[var(--ink)] gap-1`}>
              <ChevronLeft className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
              <span>{isEn ? 'Back to excerpts' : '返回摘录列表'}</span></button>
            <button type="button" onClick={focusSearchSoon} aria-label={isEn ? 'Search excerpts' : '搜索摘录'} title={isEn ? 'Search excerpts' : '搜索摘录'} className={BTN_ICON_SQ}>
              <Search className="w-4 h-4" aria-hidden="true" /></button>
          </>
        ) : (
          <>
            {selectedSource?.hasBlob && onResliceSource && (
              <button type="button" data-testid="reslice-selected-source-btn" disabled={Boolean(reslicingSourceId)} onClick={() => onResliceSource(selectedSource.id)}
                className={RESLICE_BTN_CLS}>
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${reslicingSourceId === selectedSource.id ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>{reslicingSourceId === selectedSource.id ? (isEn ? 'Re-extracting…' : '正在重新提取…') : (isEn ? 'Re-extract' : '重新提取')}</span></button>
            )}
            {selectedSource && onDeleteSource && (
              <button
                type="button"
                data-testid="delete-selected-source-btn"
                disabled={Boolean(deletingSourceId)}
                onClick={() => setConfirmDeleteSourceId(confirmDeleteSourceId === selectedSource.id ? null : selectedSource.id)}
                className={`${TOOLBAR_CHIP_CLS} border-[var(--danger-border)] bg-[var(--surface)] hover:bg-[var(--danger-tint)] text-[var(--danger-text)] gap-1.5 font-medium`}
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{isEn ? 'Delete' : '删除'}</span>
              </button>
            )}
            <div className="relative w-[170px] sm:w-[215px]">
              <input
                ref={searchInputRef} type="search" value={searchQuery}
                onChange={(e) => {
                  setDrilledSliceId(null);
                  setSearchQuery(e.target.value);
                }}
                data-testid="slice-keyword-search" placeholder={isEn ? 'Search excerpts, formulas…' : '搜索摘录标题、正文、公式…'}
                aria-label={isEn ? 'Search excerpts' : '关键词搜索摘录'} className={SEARCH_INPUT_CLS} />
              {searchQuery && (
                <button type="button" onClick={() => setSearchQuery('')} aria-label={isEn ? 'Clear search' : '清空搜索'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer">
                  <X className="w-3.5 h-3.5" aria-hidden="true" /></button>
              )}
            </div>
            <button type="button" onClick={() => searchInputRef.current?.focus()}
              aria-label={isEn ? 'Focus excerpt search' : '聚焦摘录搜索'} title={isEn ? 'Search excerpts' : '搜索摘录'} className={BTN_ICON_SQ}>
              <Search className="w-4 h-4" aria-hidden="true" /></button>
            {isScopedSubset && (
              <button
                type="button" onClick={resetAll}
                className="h-[34px] px-2.5 rounded-[6px] text-[12.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-tint)] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                {isEn ? 'Reset' : '重置'}</button>
            )}
          </>
        )} />

      {undoDeleteBanner && (
        <div
          role="status"
          aria-live="polite"
          data-testid="source-undo-delete-banner"
          className="px-5 py-2.5 border-b border-[var(--accent-border)] bg-[var(--accent-tint)] flex flex-wrap items-center justify-between gap-2 shrink-0"
        >
          <p className="text-[12.5px] text-[var(--ink)] tabular-nums min-w-0 flex-1">
            {isEn
              ? `Removed "${undoDeleteBanner.title}" (${undoDeleteBanner.sliceCount} excerpt${undoDeleteBanner.sliceCount === 1 ? '' : 's'}) to Trash.`
              : `已将「${undoDeleteBanner.title}」（${undoDeleteBanner.sliceCount} 条摘录）移入回收站。`}
          </p>
          <div className="flex items-center gap-2 shrink-0">
            {onUndoDelete && (
              <button
                type="button"
                data-testid="source-undo-delete-btn"
                onClick={() => void onUndoDelete(undoDeleteBanner.sourceId)}
                className="h-7 px-2.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-semibold text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Undo' : '撤销删除'}</span>
              </button>
            )}
            {onDismissUndoDelete && (
              <button
                type="button"
                data-testid="source-undo-delete-dismiss"
                aria-label={isEn ? 'Dismiss undo banner' : '关闭撤销提示'}
                onClick={onDismissUndoDelete}
                className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--surface)] cursor-pointer transition-colors"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {!drilledSlice && selectedSource && confirmDeleteSourceId === selectedSource.id && onDeleteSource && (
        <div
          role="alertdialog"
          data-testid="stage-delete-source-confirm"
          className="px-5 py-2.5 border-b border-[var(--danger-border)] bg-[var(--danger-tint)] flex flex-wrap items-center justify-between gap-2 shrink-0"
        >
          <p className="text-[12.5px] text-[var(--ink)] tabular-nums min-w-0 flex-1">
            {isEn
              ? `Removes "${selectedSource.title}" and ${countSlicesForSource(selectedSource.id)} excerpt${countSlicesForSource(selectedSource.id) === 1 ? '' : 's'}. You can restore it anytime from Trash.`
              : `将移除「${selectedSource.title}」及 ${countSlicesForSource(selectedSource.id)} 条摘录，可在回收站随时恢复`}
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmDeleteSourceId(null)}
              className="h-7 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-secondary)] cursor-pointer"
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              data-testid="stage-delete-source-confirm-btn"
              disabled={deletingSourceId === selectedSource.id}
              onClick={() => {
                setConfirmDeleteSourceId(null);
                void onDeleteSource(selectedSource.id);
              }}
              className="h-7 px-2.5 rounded-[6px] bg-[var(--danger)] hover:opacity-90 text-[#FFFFFF] text-[12px] font-semibold cursor-pointer disabled:opacity-60"
            >
              {deletingSourceId === selectedSource.id ? (isEn ? 'Removing…' : '移除中…') : (isEn ? 'Delete' : '移入回收站')}
            </button>
          </div>
        </div>
      )}

      <div className={drilledSlice ? 'hidden' : 'px-5 py-2.5 border-b border-[var(--border-subtle)] shrink-0 bg-[var(--bg)] space-y-2'}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="group" data-testid="slice-content-category-track" aria-label={isEn ? 'Filter by data type' : '按数据类型筛选'}
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[6px] bg-[var(--subtle)]">
            <button type="button" data-testid="slice-category-tab-all" aria-pressed={contentCategoryFilter === null && modalityFilter === null}
              onClick={() => applyFilter({ contentCategoryFilter: null, modalityFilter: null })} className={catTabCls(contentCategoryFilter === null && modalityFilter === null)}>
              <span>{isEn ? 'All' : '全部'}</span>
              <span className={`text-[11px] tabular-nums ${contentCategoryFilter === null && modalityFilter === null ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'}`}>
                {categoryCounts.all}</span></button>
            {visibleCategoryTabs.map((cat) => {
              const active = contentCategoryFilter === cat;
              return (
                <button key={cat} type="button" data-testid={`slice-category-tab-${cat}`} aria-pressed={active} onClick={() => applyFilter({ contentCategoryFilter: active ? null : cat })}
                  className={catTabCls(active)}>
                  <span>{isEn ? getSliceContentCategoryLabel(cat, locale) : (TAB_LABEL_ZH[cat] ?? getSliceContentCategoryLabel(cat, locale))}</span>
                  <span className={`text-[11px] tabular-nums ${active ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'}`}>{categoryCounts[cat]}</span></button>
              );
            })}
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <span className="text-[12px] text-[var(--ink-faint)] hidden xl:inline">{isEn ? 'Page order · Click row for details' : '按原文页序 · 点击单条直达详情'}</span>
            <button type="button" data-testid="toggle-themes-cues-drawer" aria-expanded={themesDrawerOpen} onClick={() => setThemesDrawerOpen((p) => !p)}
              className={`h-[30px] px-2.5 ${FILTER_PILL_BASE} text-[12px] shrink-0 ${themesDrawerOpen || selectedThemeMeta || selectedSignalCluster ? BTN_ACCENT_CHIP : BTN_SUBTLE_CHIP}`}>
              <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
              <span>{selectedThemeMeta?.label ?? selectedSignalCluster?.label ?? (isEn ? 'Themes & Cues' : '主题与线索')}</span></button>
          </div>
        </div>

        <div className="fn-accordion" data-open={themesDrawerOpen ? 'true' : 'false'} aria-hidden={!themesDrawerOpen}>
          <div className="fn-accordion-inner">
            <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)] mr-1">{isEn ? 'Themes' : '主题'}:</span>
                {themeDistribution.items.map((item) => {
                  const slug = item.themeSlug ?? item.themeId ?? item.id;
                  const meta = (slug ? themeLookup.get(slug) : undefined)
                    ?? (item.themeId ? themeLookup.get(item.themeId) : undefined)
                    ?? themeLookup.get(item.id);
                  const label = meta?.label || item.label;
                  const selected = isThemeKeySelected(effectiveThemeSlug, slug, item.id, item.themeId, meta);
                  const ariaLabel = isEn
                    ? `Filter by theme "${label}": ${item.totalCount} of ${themeDistribution.poolSize} excerpts`
                    : `按主题“${label}”筛选：${item.totalCount} / ${themeDistribution.poolSize} 条摘录`;
                  return (
                    <button key={`theme-filter-${item.id}`} type="button" aria-pressed={selected} aria-label={ariaLabel} title={resolveThemeTakeaway(slug, meta, item, isEn) || label}
                      onClick={() => slug && applyFilter({ themeFilter: selected ? 'all' : slug })}
                      className={`h-[28px] px-2.5 ${FILTER_PILL_BASE} text-[12px] ${selected ? BTN_ACCENT_CHIP : BTN_SUBTLE_CHIP}`}>
                      <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${getThemeAccentDotClass(slug || item.id)}`} />
                      <span>{label}</span>
                      <span className={`text-[10.5px] tabular-nums ${selected ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'}`}>{item.focusedCount}/{item.totalCount}</span></button>
                  );
                })}
              </div>
              {signalDistribution.items.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[12px] font-medium text-[var(--ink-secondary)] mr-1">{isEn ? 'High-Frequency Cues' : '高频线索'}:</span>
                  {signalDistribution.items.map((item) => {
                    const selected = signalFilterId === item.id;
                    return (
                      <button key={`cue-filter-${item.id}`} type="button" aria-pressed={selected} onClick={() => applyFilter({ signalFilterId: selected ? null : item.id })}
                        className={`h-[26px] px-2.5 ${FILTER_PILL_BASE} text-[11.5px] ${selected ? BTN_ACCENT_CHIP : BTN_SUBTLE_CHIP}`}>
                        <span>{item.label}</span>
                        <span className={`text-[10.5px] tabular-nums ${selected ? 'text-[var(--accent-text)]' : 'text-[var(--ink-faint)]'}`}>{item.totalCount}</span></button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Silent pools for audio elements and parser provenance on non-drilled slices */}
      {visibleSlices.map((sl) => {
        if (drilledSlice?.id === sl.id) return null;
        const src = sourceMap.get(sl.sourceId);
        const mediaUrl = src?.modality === 'audio' ? player.getSliceMediaUrl(src) : null;
        const prov = getParserProvenanceLabel(sl, isEn);
        const fb = getParserFallbackInfo(sl);
        const fbLabel = fb.reason
          ? (isEn ? `Fallback: ${fb.reason}` : `已切换保底解析：${fb.reason}`)
          : (isEn ? 'Fallback' : '已切换保底解析');
        return (
          <React.Fragment key={`pool-${sl.id}`}>
            {mediaUrl && <audio ref={player.getMediaRefCallback(sl.id)} src={mediaUrl} preload="none" className="sr-only" data-testid={`slice-audio-${sl.id}`} />}
            {prov && <span data-testid={`slice-parser-provenance-${sl.id}`} aria-hidden="true" className="sr-only">{prov}</span>}
            {fb.occurred && <span data-testid={`slice-parser-fallback-${sl.id}`} aria-hidden="true" className="sr-only">{fbLabel}</span>}
          </React.Fragment>
        );
      })}

      <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3.5 py-2">
        <div key={drillViewKey} className="fn-drill-stage">{drilledSlice ? renderDrilledSliceDetail(drilledSlice) : visibleSlices.length === 0 ? (
            <div data-testid="slices-empty-filter-state" className="px-5 py-12 text-center space-y-3">
              <p className="text-[14px] text-[var(--ink-secondary)]">{slices.length > 0
                  ? (isEn
                    ? `No excerpts match the current filter combination (${slices.length} total excerpts in project).`
                    : `当前筛选组合下暂无匹配摘录（项目内共有 ${slices.length} 条可用摘录）。`)
                  : (isEn ? 'No research excerpts yet. Add a source to begin.' : '当前项目暂无研究摘录，请先添加研究资料。')}</p>
              {slices.length > 0 && (
                <button type="button" data-testid="reset-empty-filter-btn" onClick={resetAll} className="lg-btn-primary h-[36px] px-4 rounded-[6px] text-[13px] font-medium cursor-pointer">
                  {isEn ? `Reset Filters & View All (${slices.length})` : `一键重置筛选并查看全部（${slices.length} 条）`}</button>
              )}
            </div>
          ) : (
            <div role="list" aria-label={isEn ? 'Curated Excerpts' : '已整理摘录'}>{visibleSlices.map((sl) => {
                const src = sourceMap.get(sl.sourceId);
                const spot = formatSliceSpotForLocale(sl, src?.modality, locale);
                const cat = classifySliceForStage01(sl, src);
                const tag = SLICE_TYPE_TAG[cat];
                return (
                  <div key={sl.id} id={`curated-slice-${sl.id}`} role="listitem" data-slice-category={cat}>
                    <button type="button" data-testid={`slice-drill-row-${sl.id}`} onClick={() => setDrilledSliceId(sl.id)} className={DRILL_ROW_CLS}>
                      <div className="min-w-0 flex items-center gap-3 flex-1">
                        <span className={`w-[44px] shrink-0 text-[11px] font-semibold tabular-nums ${tag.color}`}>{isEn ? tag.en : tag.zh}</span>
                        <span className="text-[13.5px] font-normal text-[var(--ink)] leading-[1.45] truncate"><InlineAcademicText text={formatSliceRowHeadline(sl, cat, isEn)} /></span>
                        {(sl.audioRangeSec ?? sl.videoRangeSec) && player.isSlicePlaying(sl.id) && (
                          <span className="text-[11.5px] text-[var(--accent-text)] inline-flex items-center gap-1 shrink-0 tabular-nums">
                            <Volume2 className="w-3.5 h-3.5" aria-hidden="true" /><span>{isEn ? 'Playing' : '播放中'}</span></span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[11.5px] text-[var(--ink-faint)] tabular-nums whitespace-nowrap">{formatRowPageCode(sl, spot, isEn)}</span>
                        <ChevronRight className="w-3.5 h-3.5 text-[var(--ink-faint)] shrink-0" aria-hidden="true" />
                      </div></button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <StageFooterBar testId="sources-card-footer" left={drilledSlice ? (isEn
        ? `Inspecting ${formatExcerptChipLabel(drilledSlice.id, isEn)} (${Math.max(1, drilledSliceIdx + 1)} / ${Math.max(1, visibleSlices.length)})`
        : `正在查看${formatExcerptChipLabel(drilledSlice.id, isEn)}（第 ${Math.max(1, drilledSliceIdx + 1)} / ${Math.max(1, visibleSlices.length)} 条）`) : isScopedSubset
        ? (isEn ? `${visibleSlices.length} / ${slices.length} excerpts in view` : `当前视图 ${visibleSlices.length} / ${slices.length} 条摘录`)
        : (isEn ? `${slices.length} research excerpts` : `共 ${slices.length} 条研究摘录`)} right={isEn
        ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'} · Formula ${categoryCounts.formula} · Table ${categoryCounts.table} · Image ${categoryCounts.image}`
        : `${sources.length} 份资料 · 公式 ${categoryCounts.formula} · 表格 ${categoryCounts.table} · 图表 ${categoryCounts.image}`} />
    </div>
  );
}

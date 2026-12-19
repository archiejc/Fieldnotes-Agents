import http from 'node:http';
import https from 'node:https';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { SourceAnchorKind } from '../../src/domain/data';
import type {
  AnchorBBoxJson,
  AnchorStructuredPayloadJson,
  CliHarnessId,
  CliHarnessStatus,
  HealthResponse,
  ParserAcceleratorMode,
  ParserServiceChannels,
  ParserServiceStatus,
} from '../../src/domain/apiTypes';
import {
  harnessIdForProviderKind,
  isCliProviderKind,
  type CliHarnessOptions,
} from '../providers/cliHarnessRegistry';
import { ModelNotConfiguredError } from '../skills/types';
import {
  deriveHostCliVisionStatus,
  parsePdfWithHostCliVision,
  probeHostCliVisionRaw,
  type HostCliVisionParseOptions,
  type HostCliVisionRawProbe,
  type HostCliVisionStatus,
} from './hostCliVisionParser';
import {
  getLocalVlmStatus,
  parsePdfWithLocalVlm,
  type LocalVlmParseOptions,
} from './localVlmParser';
import {
  GeminiModalityParseSchema,
  GeminiNativeModalityParser,
  inferSourceModality,
  normalizeBBox0To100,
  type GeminiModalityParsePayload,
  type ModalityParseInput,
  type ModalityParseResult,
  type ModalityParserAdapter,
  type ModalityParserContext,
  type ModalityParserDescriptor,
  type ParsedAnchorDraft,
} from './modalityParser';
import { detectAvailablePdfRenderers } from './pdfPageRenderer';

/**
 * Positioned text run extracted from a PDF page viewport (`[0..100]` percentages).
 */
export interface PositionedPdfSpan {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
}

/**
 * Assembled horizontal visual line on a PDF page (`[0..100]` percentages).
 */
export interface PositionedPdfLine {
  pageNo: number;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
  spans: PositionedPdfSpan[];
}

/**
 * Structural block emitted by the PP-StructureV3 layout & reading-order engine.
 */
export interface PPStructureLayoutBlock {
  pageNo: number;
  kind: SourceAnchorKind;
  sectionTitle: string | null;
  locator: string;
  bbox: AnchorBBoxJson | null;
  rawText: string;
  structuredPayload: AnchorStructuredPayloadJson | null;
}

const MAX_PP_ANCHORS_PER_DOCUMENT = 42;
const TARGET_PROSE_MIN_CHARS = 480;
const TARGET_PROSE_MAX_CHARS = 1120;

const BOILERPLATE_HEADER_FOOTER_RE =
  /^(?:contents\s+lists\s+available\s+at\s+sciencedirect|journal\s+homepage\s*:|preprint\s+submitted\s+to|https?:\/\/doi\.org\/|©\s*\d{4}|all\s+rights\s+reserved|received\s+\d+\s+[a-z]+|revised\s+\d+\s+[a-z]+|accepted\s+\d+\s+[a-z]+|available\s+online\s+\d+|article\s+info\b|article\s+history\b|corresponding\s+authors?\b|e-?mail\s+address(?:es)?\s*:|\d{1,3}$|page\s+\d+(?:\s+of\s+\d+)?$)/i;

const SECTION_HEADING_RE =
  /^(?:abstract|introduction|background|related\s+works?|methodology|methods?|materials?\s+and\s+methods?|preliminar(?:y|ies)|framework|model(?:ing)?|architecture|study\s+area(?:\s+and\s+data)?|datasets?|data(?:\s+collection|\s+preprocessing)?|experiments?(?:\s+and\s+results?)?|results?(?:\s+and\s+discussion)?|evaluation|ablation\s+stud(?:y|ies)|case\s+stud(?:y|ies)|discussion|limitations?|conclusions?(?:\s+and\s+future\s+work)?|appendix(?:\s+[a-z0-9]+)?|摘\s*要|引\s*言|研究方法|实验(?:结果|与分析)?|讨论|结论)$/i;

const NUMBERED_HEADING_RE =
  /^(?:(?:section\s+)?(\d{1,2}(?:\.\d{1,2}){0,3})\.?|[IVX]{1,4}\.)\s+([A-Z\u4E00-\u9FFF][^\n]{1,88})$/;

const REFERENCES_HEADING_RE =
  /^(?:(?:\d{1,2}\.?\s+)?(?:references|bibliography|works\s+cited)|参考文献)$/i;

const TABLE_CAPTION_RE =
  /^(?:Table|TABLE|Tab\.|表)\s*([0-9IVX]+[a-zA-Z]?)(.*)$/;

const FIGURE_CAPTION_RE =
  /^(?:Fig(?:ure)?\.?|FIG(?:URE)?\.?|Chart|Scheme|Plate|图)\s*([0-9IVX]+[a-zA-Z]?)(.*)$/;

const PROSE_CAPTION_REF_VERB_RE =
  /^(?:summarizes|summarise[sd]?|shows?|presents?|lists?|compares?|reports?|illustrates?|depicts?|demonstrates?|describes?|provides?|gives?|contains?|displays?|indicates?|reveals?|outlines?|details?|evaluates?|is|are|was|were|has|have|can|may|will|in|on|of|for|from|with|and|or|to|at|by)\b/i;

function matchAcademicCaptionLine(
  kind: 'table' | 'figure',
  line: PositionedPdfLine,
  nextLine: PositionedPdfLine | undefined,
): { num: string; consumesNextLineAsTitle: boolean } | null {
  const trimmed = line.text.trim();
  const re = kind === 'table' ? TABLE_CAPTION_RE : FIGURE_CAPTION_RE;
  const m = re.exec(trimmed);
  if (!m) return null;
  const num = m[1]!;
  const rawRest = (m[2] ?? '').trim();

  // Case 1: Standalone "Table 1" / "Fig. 2." / "图1：" header line (ScienceDirect / Elsevier / Springer / CNKI)
  if (rawRest === '' || rawRest === '.' || rawRest === ':' || rawRest === '：') {
    if (!nextLine) return null;
    const nxtText = nextLine.text.trim();
    const yGap = nextLine.y - (line.y + line.h);
    if (
      yGap > 3.6 ||
      nxtText.length < 6 ||
      TABLE_CAPTION_RE.test(nxtText) ||
      FIGURE_CAPTION_RE.test(nxtText) ||
      !/^[A-Z0-9\u4E00-\u9FFF“"‘'（(]/.test(nxtText) ||
      PROSE_CAPTION_REF_VERB_RE.test(nxtText)
    ) {
      return null;
    }
    return { num, consumesNextLineAsTitle: true };
  }

  // Case 2: Explicit punctuation separator ("Table 1: ...", "图1：...", "Table 1. ...", "Figure 2 - ...")
  if (/^[:：.。、\-–—]\s*\S+/.test(rawRest)) {
    const afterSep = rawRest.replace(/^[:：.。、\-–—]\s*/, '');
    if (PROSE_CAPTION_REF_VERB_RE.test(afterSep)) return null;
    return { num, consumesNextLineAsTitle: false };
  }

  // Case 3: Space-separated or glued title ("Table 1 Quantitative...", "Table 4Distribution...")
  const afterSpace = rawRest.trim();
  if (
    afterSpace.length >= 4 &&
    /^[A-Z\u4E00-\u9FFF]/.test(afterSpace) &&
    !PROSE_CAPTION_REF_VERB_RE.test(afterSpace)
  ) {
    return { num, consumesNextLineAsTitle: false };
  }

  return null;
}

const EQUATION_TRAILER_RE = /\((\d{1,2}[a-z]?)\)\s*$/;

const MATH_SYMBOL_RE =
  /[=∑∏∫√±×÷∈∉⊂⊆∪∩≈≠≤≥∞∂∇⊕⊗⊤⊥⟨⟩α-ωΑ-Ω]|\\[a-zA-Z]{2,}/g;

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v * 100) / 100));
}

/**
 * Strips NUL (`\u0000`) and C0 control bytes frequently emitted by embedded PDF Type1/CID math fonts
 * before PostgreSQL/PGlite UTF-8 persistence, and repairs lone UTF-16 surrogates.
 */
export function sanitizePdfTextSpan(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

function unionBBox(boxes: ReadonlyArray<AnchorBBoxJson | null | undefined>): AnchorBBoxJson | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    if (!b || b.w <= 0 || b.h <= 0) continue;
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return normalizeBBox0To100({
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY,
  });
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/**
 * Converts HTML `<table>...</table>` emitted by PaddleX `PP-TableMagic` (`SLANeXt` / `SLANet_plus`)
 * into a clean Markdown pipe table so `SourcesStage.tsx` renders it natively.
 */
export function convertHtmlTableToMarkdown(htmlOrMd: string): string {
  const trimmed = htmlOrMd.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('|') && trimmed.includes('|')) {
    return trimmed;
  }
  if (!/<table[\s>]/i.test(trimmed)) {
    return trimmed;
  }

  const rowMatches = Array.from(trimmed.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi));
  if (rowMatches.length === 0) return trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const parsedRows: string[][] = [];
  let maxCols = 0;

  for (const rm of rowMatches) {
    const rowHtml = rm[1] ?? '';
    const cellMatches = Array.from(
      rowHtml.matchAll(/<(?:td|th)([^>]*)>([\s\S]*?)<\/(?:td|th)>/gi),
    );
    if (cellMatches.length === 0) continue;
    const cells: string[] = [];
    for (const cm of cellMatches) {
      const attrs = cm[1] ?? '';
      const rawCell = (cm[2] ?? '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\|/g, '\\|')
        .replace(/\s+/g, ' ')
        .trim();
      const colspanMatch = /colspan=["']?(\d+)/i.exec(attrs);
      const colspan = colspanMatch ? Math.min(8, Math.max(1, Number(colspanMatch[1]))) : 1;
      cells.push(rawCell || '—');
      for (let c = 1; c < colspan; c++) {
        cells.push('');
      }
    }
    maxCols = Math.max(maxCols, cells.length);
    parsedRows.push(cells);
  }

  if (parsedRows.length === 0 || maxCols === 0) {
    return trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  const normalized = parsedRows.map((row) => {
    const copy = [...row];
    while (copy.length < maxCols) copy.push('');
    return copy.slice(0, maxCols);
  });

  const header = `| ${normalized[0]!.map((c, idx) => c || `Col ${idx + 1}`).join(' | ')} |`;
  const sep = `| ${new Array<string>(maxCols).fill('---').join(' | ')} |`;
  const body = normalized
    .slice(1)
    .map((r) => `| ${r.join(' | ')} |`)
    .join('\n');

  return body ? `${header}\n${sep}\n${body}` : `${header}\n${sep}`;
}

/**
 * Stage 1 (`PP-DocLayout_plus-L` Line Assembler):
 * Groups positioned PDF glyph spans on a page into clean horizontal lines with `[0..100]` bounding boxes.
 */
export function assemblePositionedLines(
  pageNo: number,
  spans: ReadonlyArray<PositionedPdfSpan>,
): PositionedPdfLine[] {
  const clean = spans
    .map((s) => ({ ...s, text: sanitizePdfTextSpan(s.text) }))
    .filter((s) => s.text.trim().length > 0 && s.w >= 0 && s.h >= 0);
  if (clean.length === 0) return [];

  const sorted = [...clean].sort((a, b) => {
    if (Math.abs(a.y - b.y) <= Math.max(0.45, Math.min(a.h, b.h) * 0.5)) {
      return a.x - b.x;
    }
    return a.y - b.y;
  });

  const rawBuckets: PositionedPdfSpan[][] = [];
  for (const span of sorted) {
    let placed = false;
    for (let i = rawBuckets.length - 1; i >= Math.max(0, rawBuckets.length - 4); i--) {
      const bucket = rawBuckets[i]!;
      const ref = bucket[0]!;
      const yTol = Math.max(0.48, Math.min(ref.h, span.h) * 0.58);
      if (Math.abs(span.y - ref.y) <= yTol) {
        // Avoid merging across a wide two-column gutter!
        const lastInBucket = [...bucket].sort((a, b) => a.x - b.x).at(-1)!;
        const rightEdge = lastInBucket.x + lastInBucket.w;
        const crossesColumnGutter =
          rightEdge <= 49.8 && span.x >= 50.2 && span.x - rightEdge > 1.2;
        if (!crossesColumnGutter) {
          bucket.push(span);
          placed = true;
          break;
        }
      }
    }
    if (!placed) {
      rawBuckets.push([span]);
    }
  }

  const lines: PositionedPdfLine[] = [];
  for (const bucket of rawBuckets) {
    const ordered = [...bucket].sort((a, b) => a.x - b.x);
    let text = '';
    for (let i = 0; i < ordered.length; i++) {
      const cur = ordered[i]!;
      if (i > 0) {
        const prev = ordered[i - 1]!;
        const gap = cur.x - (prev.x + prev.w);
        const cjkBoundary =
          /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]$/.test(text) &&
          /^[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(cur.text);
        const spaceThreshold = cjkBoundary
          ? Math.max(1.85, cur.h * 0.95)
          : Math.max(0.22, cur.h * 0.16);
        if (gap > spaceThreshold && !text.endsWith(' ') && !cur.text.startsWith(' ')) {
          text += ' ';
        }
      }
      text += cur.text;
    }
    const normalizedText = text.replace(/\s+/g, ' ').trim();
    if (!normalizedText) continue;

    const minX = Math.min(...ordered.map((s) => s.x));
    const minY = Math.min(...ordered.map((s) => s.y));
    const maxX = Math.max(...ordered.map((s) => s.x + Math.max(0.4, s.w)));
    const maxY = Math.max(...ordered.map((s) => s.y + Math.max(0.6, s.h)));
    const avgFont =
      ordered.reduce((acc, s) => acc + s.fontSize, 0) / Math.max(1, ordered.length);

    lines.push({
      pageNo,
      text: normalizedText,
      x: clampPct(minX),
      y: clampPct(minY),
      w: clampPct(maxX - minX),
      h: clampPct(maxY - minY),
      fontSize: avgFont,
      spans: ordered,
    });
  }

  return lines.sort((a, b) => (Math.abs(a.y - b.y) <= 0.4 ? a.x - b.x : a.y - b.y));
}

/**
 * Stage 2 (`PP-DocBlockLayout` Recursive XY-Cut Reading Order):
 * Orders a single page's lines so full-width headers/abstracts/tables/figures split vertical zones,
 * and two-column zones read strictly Left Column (top->bottom) followed by Right Column (top->bottom).
 */
export function orderPageLinesByXYCut(
  lines: ReadonlyArray<PositionedPdfLine>,
): Array<{ zone: 'full' | 'left' | 'right'; lines: PositionedPdfLine[] }> {
  const filtered = lines.filter((ln) => {
    const isTopOrBottomMargin = ln.y < 4.5 || ln.y + ln.h > 94.5;
    if (isTopOrBottomMargin && (ln.text.length < 95 || BOILERPLATE_HEADER_FOOTER_RE.test(ln.text))) {
      return false;
    }
    if (BOILERPLATE_HEADER_FOOTER_RE.test(ln.text) && ln.y < 14) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) return [];

  const isSpanningFullWidth = (ln: PositionedPdfLine): boolean => {
    const right = ln.x + ln.w;
    if (ln.w >= 54) return true;
    // Crosses central gutter [46, 54] with meaningful width
    if (ln.x < 44 && right > 56 && ln.w >= 26) return true;
    return false;
  };

  const segments: Array<{ zone: 'full' | 'left' | 'right'; lines: PositionedPdfLine[] }> = [];
  let pendingBand: PositionedPdfLine[] = [];

  const flushBand = () => {
    if (pendingBand.length === 0) return;
    const leftCol = pendingBand.filter((ln) => ln.x + ln.w <= 53.5 && ln.x < 46);
    const rightCol = pendingBand.filter((ln) => ln.x >= 46.5);
    const ambiguous = pendingBand.filter(
      (ln) => !leftCol.includes(ln) && !rightCol.includes(ln),
    );

    if (leftCol.length >= 2 && rightCol.length >= 2) {
      for (const amb of ambiguous) {
        const center = amb.x + amb.w / 2;
        if (center < 50) leftCol.push(amb);
        else rightCol.push(amb);
      }
      leftCol.sort((a, b) => a.y - b.y);
      rightCol.sort((a, b) => a.y - b.y);
      segments.push({ zone: 'left', lines: leftCol });
      segments.push({ zone: 'right', lines: rightCol });
    } else {
      const merged = [...pendingBand].sort((a, b) =>
        Math.abs(a.y - b.y) <= 0.4 ? a.x - b.x : a.y - b.y,
      );
      segments.push({ zone: 'full', lines: merged });
    }
    pendingBand = [];
  };

  for (const ln of filtered) {
    if (isSpanningFullWidth(ln)) {
      flushBand();
      if (segments.length > 0 && segments.at(-1)!.zone === 'full') {
        segments.at(-1)!.lines.push(ln);
      } else {
        segments.push({ zone: 'full', lines: [ln] });
      }
    } else {
      pendingBand.push(ln);
    }
  }
  flushBand();

  return segments;
}

const PAGE1_PUBLISHER_LOGO_RE =
  /\b(?:elsevier|sciencedirect|springer|ieee|acm|wiley|nature\s+portfolio|taylor\s*&\s*francis|sage\s+publications|oxford\s+university\s+press|cambridge\s+university\s+press|mdpi|frontiers\s+in|crossmark|check\s+for\s+updates|open\s+access|creative\s+commons|cc\s+by|orcid|journal\s+cover|journal\s+logo|publisher\s+logo|contents\s+lists\s+available|journal\s+homepage)\b/i;

const EXPLICIT_FIGURE_NUM_RE =
  /^(?:fig(?:ure)?\.?|chart|scheme|plate|图)\s*[0-9IVX]+/i;

/**
 * Filters Page 1 journal cover thumbnails, publisher logos (Elsevier/ScienceDirect/Springer/IEEE/ACM),
 * small header/footer badges, and tiny icons while preserving captioned figures and substantial
 * mid-page diagrams (e.g. `{ x: 64, y: 60, w: 28, h: 18 }`).
 */
export function isPage1CoverOrLogoFigure(
  pageNo: number,
  bbox: AnchorBBoxJson | null | undefined,
  captionText?: string | null,
  hasExplicitCaption = false,
): boolean {
  if (pageNo !== 1) return false;

  const caption = (captionText ?? '').trim();
  const hasExplicitNum = EXPLICIT_FIGURE_NUM_RE.test(caption);
  if (caption && PAGE1_PUBLISHER_LOGO_RE.test(caption) && !hasExplicitNum) {
    return true;
  }

  if (hasExplicitCaption || hasExplicitNum) {
    if (bbox && bbox.w * bbox.h < 150) {
      return true;
    }
    return false;
  }

  if (!bbox) return false;

  // Top-band header / cover thumbnail strip
  if (bbox.y < 26) return true;
  // Footer badge / open-access icon strip
  if (bbox.y >= 88 && bbox.h < 12) return true;
  // Narrow corner badge (publisher logo or journal cover thumbnail)
  if (bbox.w < 24 && bbox.h < 24 && (bbox.x < 18 || bbox.x + bbox.w > 82)) {
    return true;
  }
  // Tiny icon (< 3.2% of page area = 320 in 100x100 percentage space)
  if (bbox.w * bbox.h < 320) return true;

  return false;
}

const STRONG_LATEX_CMD_RE =
  /\\(?:frac|dfrac|tfrac|sum|prod|int|iint|oint|sqrt|alpha|beta|gamma|delta|epsilon|varepsilon|theta|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|psi|omega|Gamma|Delta|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|cdot|times|div|pm|mp|leq|geq|neq|approx|equiv|sim|propto|in|notin|subset|subseteq|cup|cap|partial|nabla|infty|lim|arg|min|max|mathbf|mathcal|mathbb|mathrm|boldsymbol|hat|bar|tilde|vec|overline|underline|left|right|begin|end|to|rightarrow|leftarrow|forall|exists)\b/;

const MATH_IDENT_WORDS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'min', 'max', 'arg',
  'argmin', 'argmax', 'sup', 'inf', 'det', 'dim', 'mod', 'var', 'cov', 'std',
  'sum', 'prod', 'erf', 'sgn', 'abs', 'ndvi', 'nir', 'rgb', 'iou', 'mse',
  'mae', 'rmse', 'relu', 'softmax', 'sigmoid', 'theta', 'alpha', 'beta',
  'gamma', 'delta', 'sigma', 'lambda', 'omega', 'phi', 'psi', 'eps',
  'where', 'and', 'for', 'with', 'subject', 'otherwise', 'if', 'else', 'let',
]);

/**
 * Validates whether a candidate string is a genuine mathematical / LaTeX formula
 * rather than a regular English or Chinese prose sentence.
 */
export function isValidFormulaExpression(raw: string): boolean {
  let cleaned = (raw ?? '').trim();
  cleaned = cleaned
    .replace(/^(?:\$\$|\$|\\\[|\\\()\s*/, '')
    .replace(/\s*(?:\$\$|\$|\\\]|\\\))$/, '')
    .replace(EQUATION_TRAILER_RE, '')
    .trim();

  if (cleaned.length < 2 || cleaned.length > 600) return false;
  if (/(?:https?:\/\/|doi\.org|mailto:|\bdoi:)/i.test(cleaned)) return false;
  if (TABLE_CAPTION_RE.test(cleaned) || FIGURE_CAPTION_RE.test(cleaned)) return false;

  const hasStrongLatex = STRONG_LATEX_CMD_RE.test(cleaned);
  const latexCmds = cleaned.match(/\\[a-zA-Z]{2,}/g) ?? [];
  const hasAnyLatex = latexCmds.length > 0;
  const unicodeMathHits = (cleaned.match(/[∑∏∫√±×÷∈∉⊂⊆∪∩≈≠≤≥∞∂∇⊕⊗⊤⊥⟨⟩α-ωΑ-Ω→←↔∀∃]/g) ?? []).length;
  const hasRelation = /[=≈≠≤≥<>∈∉⊂⊆∝≡∼]/.test(cleaned);
  const hasSubOrSup = /(?:[_^]\{|[A-Za-z0-9)][_^][A-Za-z0-9(])/.test(cleaned);
  const hasMathArith =
    /(?:[A-Za-z0-9)\]}]\s*[+*/÷×±]\s*[A-Za-z0-9(\[{])|(?:[A-Za-z0-9)\]}]\s+-\s+[A-Za-z0-9(\[{])/.test(
      cleaned,
    );

  const withoutLatex = cleaned.replace(/\\[a-zA-Z]{2,}/g, ' ');
  const rawWords = withoutLatex.match(/\b[A-Za-z]{3,}\b/g) ?? [];
  const proseWords = rawWords.filter((w) => !MATH_IDENT_WORDS.has(w.toLowerCase()));
  const cjkChars = (withoutLatex.match(/[\u4E00-\u9FFF]/g) ?? []).length;

  // Reject Chinese prose sentences falsely tagged as formulas
  if (cjkChars >= 6 && !hasStrongLatex && !hasRelation) return false;
  if (cjkChars >= 12 && !hasStrongLatex) return false;

  // Reject English prose sentences falsely tagged as formulas
  const endsWithSentencePunct = /[.!?。！？]$/.test(cleaned);
  if (endsWithSentencePunct && proseWords.length >= 4 && !hasStrongLatex) return false;
  if (proseWords.length >= 6 && !hasStrongLatex) return false;
  if (proseWords.length >= 4 && !(hasRelation || hasAnyLatex || unicodeMathHits >= 2)) {
    return false;
  }

  if (hasStrongLatex || hasRelation || unicodeMathHits >= 1 || hasSubOrSup || hasMathArith) {
    return true;
  }
  if (hasAnyLatex && proseWords.length <= 2) {
    return true;
  }

  return false;
}

/**
 * Reconstructs a Markdown pipe table (`PP-TableMagic` coordinate column alignment)
 * from positioned lines inside a table region. Never emits `"Extracted Table Region"` stubs.
 */
function reconstructMarkdownTableFromLines(
  captionLine: string,
  gridLines: ReadonlyArray<PositionedPdfLine>,
): string {
  const nonCaptionLines = gridLines.filter(
    (ln) => ln.text.trim().length > 0 && !TABLE_CAPTION_RE.test(ln.text.trim()),
  );
  if (nonCaptionLines.length === 0) {
    return '';
  }

  // First try whitespace/tab-delimited rows when spans were merged into single runs
  const multiSpanLines = nonCaptionLines.filter((ln) => ln.spans.length >= 2);
  const delimitedRows = nonCaptionLines
    .map((ln) =>
      ln.text
        .trim()
        .split(/\t+|\s{2,}/)
        .map((c) => c.trim().replace(/\|/g, '\\|'))
        .filter(Boolean),
    )
    .filter((cells) => cells.length >= 2);

  if (multiSpanLines.length === 0 && delimitedRows.length >= 1) {
    const colCount = Math.min(8, Math.max(...delimitedRows.map((r) => r.length)));
    const normalized = delimitedRows.slice(0, 38).map((r) => {
      const padded = [...r.slice(0, colCount)];
      while (padded.length < colCount) padded.push('—');
      return padded;
    });
    const headerCells = normalized[0]!.map((c, i) => (c && c !== '—' ? c : `Col ${i + 1}`));
    const headerLine = `| ${headerCells.join(' | ')} |`;
    const sepLine = `| ${new Array<string>(colCount).fill('---').join(' | ')} |`;
    const bodyLines = normalized.slice(1).map((r) => `| ${r.join(' | ')} |`);
    return [headerLine, sepLine, ...bodyLines].join('\n');
  }

  if (multiSpanLines.length === 0) {
    // Try key-value pairs (e.g. "Metric_Name 14.2" or "Key: Value")
    const kvRows: Array<[string, string]> = [];
    for (const ln of nonCaptionLines.slice(0, 32)) {
      const txt = ln.text.trim();
      const colonMatch = /^([^:：]{2,48})[:：]\s*(.+)$/.exec(txt);
      if (colonMatch) {
        kvRows.push([
          colonMatch[1]!.trim().replace(/\|/g, '\\|'),
          colonMatch[2]!.trim().replace(/\|/g, '\\|'),
        ]);
        continue;
      }
      const trailingNumMatch = /^(.{2,48}?)\s+([+-]?\d[\d.,%\s/]*)$/.exec(txt);
      if (trailingNumMatch) {
        kvRows.push([
          trailingNumMatch[1]!.trim().replace(/\|/g, '\\|'),
          trailingNumMatch[2]!.trim().replace(/\|/g, '\\|'),
        ]);
      }
    }
    if (kvRows.length >= 2) {
      return [
        '| Item | Value |',
        '| --- | --- |',
        ...kvRows.map(([k, v]) => `| ${k} | ${v} |`),
      ].join('\n');
    }
    if (nonCaptionLines.length >= 2) {
      const rows = nonCaptionLines.slice(0, 32).map((l) => l.text.trim().replace(/\|/g, '\\|'));
      return [
        `| ${captionLine.replace(/\|/g, '\\|').slice(0, 90) || 'Table Row'} |`,
        '| --- |',
        ...rows.map((r) => `| ${r} |`),
      ].join('\n');
    }
    return '';
  }

  // Cluster span X-starts across rows to infer column boundaries
  const xStarts: number[] = [];
  for (const ln of multiSpanLines) {
    for (const sp of ln.spans) {
      if (sp.text.trim()) xStarts.push(sp.x);
    }
  }
  xStarts.sort((a, b) => a - b);

  const colAnchors: number[] = [];
  for (const x of xStarts) {
    if (colAnchors.length === 0 || x - colAnchors[colAnchors.length - 1]! > 5.5) {
      colAnchors.push(x);
    }
  }
  const effectiveCols = colAnchors.slice(0, 8);
  if (effectiveCols.length < 2) {
    if (delimitedRows.length >= 1) {
      const colCount = Math.min(8, Math.max(...delimitedRows.map((r) => r.length)));
      const normalized = delimitedRows.slice(0, 38).map((r) => {
        const padded = [...r.slice(0, colCount)];
        while (padded.length < colCount) padded.push('—');
        return padded;
      });
      const headerCells = normalized[0]!.map((c, i) => (c && c !== '—' ? c : `Col ${i + 1}`));
      return [
        `| ${headerCells.join(' | ')} |`,
        `| ${new Array<string>(colCount).fill('---').join(' | ')} |`,
        ...normalized.slice(1).map((r) => `| ${r.join(' | ')} |`),
      ].join('\n');
    }
    const rows = nonCaptionLines.slice(0, 32).map((l) => l.text.trim().replace(/\|/g, '\\|'));
    if (rows.length === 0) return '';
    return [
      `| ${captionLine.replace(/\|/g, '\\|').slice(0, 90) || 'Table Row'} |`,
      '| --- |',
      ...rows.map((r) => `| ${r} |`),
    ].join('\n');
  }

  const tableRows: string[][] = [];
  for (const ln of nonCaptionLines.slice(0, 38)) {
    const row = new Array<string>(effectiveCols.length).fill('');
    for (const sp of ln.spans) {
      const txt = sp.text.trim().replace(/\|/g, '\\|');
      if (!txt) continue;
      let bestCol = 0;
      let bestDist = Infinity;
      for (let c = 0; c < effectiveCols.length; c++) {
        const d = Math.abs(sp.x - effectiveCols[c]!);
        if (d < bestDist) {
          bestDist = d;
          bestCol = c;
        }
      }
      row[bestCol] = row[bestCol] ? `${row[bestCol]} ${txt}` : txt;
    }
    if (row.some((c) => c.length > 0)) {
      tableRows.push(row.map((c) => c || '—'));
    }
  }

  if (tableRows.length === 0) {
    return '';
  }

  const colCount = effectiveCols.length;
  const headerCells = tableRows[0]!.map((c, i) => (c && c !== '—' ? c : `Col ${i + 1}`));
  const headerLine = `| ${headerCells.join(' | ')} |`;
  const sepLine = `| ${new Array<string>(colCount).fill('---').join(' | ')} |`;
  const bodyLines = tableRows.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function isLikelyHeadingLine(
  ln: PositionedPdfLine,
  bodyFontMedian: number,
): { heading: string } | null {
  const t = ln.text.trim();
  if (t.length < 3 || t.length > 105) return null;
  if (/[.;:,]$/.test(t)) return null;
  if (TABLE_CAPTION_RE.test(t) || FIGURE_CAPTION_RE.test(t)) return null;

  if (SECTION_HEADING_RE.test(t)) {
    return { heading: t };
  }
  const numMatch = NUMBERED_HEADING_RE.exec(t);
  if (numMatch) {
    const titlePart = numMatch[2]!.trim();
    // Exclude bare numeric measurements like "1.8 lux in alley"
    if (!/^\d/.test(titlePart) && titlePart.split(/\s+/).length <= 14) {
      return { heading: `${numMatch[1]} ${titlePart}` };
    }
  }
  if (
    bodyFontMedian > 0 &&
    ln.fontSize >= bodyFontMedian * 1.16 &&
    t.split(/\s+/).length <= 14 &&
    /^[A-Z0-9\u4E00-\u9FFF]/.test(t)
  ) {
    return { heading: t };
  }
  return null;
}

function isLikelyDisplayFormulaLine(ln: PositionedPdfLine): { eqNo: string | null } | null {
  const t = ln.text.trim();
  if (t.length < 4 || t.length > 180) return null;
  if (TABLE_CAPTION_RE.test(t) || FIGURE_CAPTION_RE.test(t)) return null;

  if (!isValidFormulaExpression(t)) return null;

  const eqMatch = EQUATION_TRAILER_RE.exec(t);
  const mathHits = (t.match(MATH_SYMBOL_RE) ?? []).length;

  if (eqMatch && t.length <= 150) {
    const body = t.slice(0, -eqMatch[0].length).trim();
    const hasFormulaOperator =
      mathHits >= 1 ||
      /[=≈≠≤≥^_]/.test(body) ||
      /(?:[A-Za-z0-9)]\s*[+*/]\s*[A-Za-z0-9(])/.test(body);
    if (hasFormulaOperator) {
      return { eqNo: eqMatch[1]! };
    }
  }
  if (mathHits >= 3 && t.split(/\s+/).length <= 24 && !/\b(?:https?:|doi:|fig\.|table)\b/i.test(t)) {
    return { eqNo: null };
  }
  return null;
}

/**
 * Stage 3 (`PP-StructureV3` Multi-Subpipeline Extractor):
 * Converts per-page positioned lines into reading-order-faithful structural blocks:
 * - `table` (`PP-TableMagic` caption + coordinate pipe-grid reconstruction)
 * - `formula` (`PP-FormulaNet_plus-L` display equation blocks)
 * - `figure` (`PP-Chart2Table` / `Figure` / `Chart` caption & visual blocks)
 * - `footnote` (bottom-of-page footnote markers)
 * - `paragraph` (section-grouped analytical prose chunks, stopping before bibliography lists)
 */
function joinPdfProseStrings(parts: ReadonlyArray<string>): string {
  let acc = '';
  for (const raw of parts) {
    const seg = raw.trim();
    if (!seg) continue;
    if (!acc) {
      acc = seg;
      continue;
    }
    if (acc.endsWith('-') && /^[a-z]/.test(seg)) {
      acc = `${acc.slice(0, -1)}${seg}`;
      continue;
    }
    const cjkBoundary =
      /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]$/.test(acc) &&
      /^[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(seg);
    acc = cjkBoundary ? `${acc}${seg}` : `${acc} ${seg}`;
  }
  return acc.replace(/\s+/g, ' ').trim();
}

const ACADEMIC_NOISE_FRAGMENT_RE =
  /^(?:(?:[A-Z]\.\s*){1,5}|©\s*\d{4}.*|\(c\)\s*\d{4}.*|all\s+rights\s+reserved\.?|corresponding\s+authors?\b.*|e-?mail\s+address(?:es)?\s*:.*|available\s+online\b.*|contents\s+lists\s+available\b.*|journal\s+homepage\b.*)$/i;

function formatCoalescedProseLocator(
  startPage: number,
  endPage: number,
  sectionTitle: string | null,
  fallbackLocator: string,
): string {
  const cleanSection = sectionTitle?.trim() || '';
  if (!cleanSection && startPage === endPage) {
    return fallbackLocator;
  }
  const pagePart =
    startPage === endPage ? `Page ${startPage}` : `Pages ${startPage}–${endPage}`;
  return cleanSection ? `${pagePart} · ${cleanSection.slice(0, 52)}` : pagePart;
}

/**
 * Coalesces fragmented academic PDF prose blocks into cohesive, section-level paragraphs
 * and prunes isolated front-matter / header / initial fragments (e.g. "J.").
 */
export function coalesceAcademicProseBlocks(
  blocks: ReadonlyArray<PPStructureLayoutBlock>,
): PPStructureLayoutBlock[] {
  if (blocks.length === 0) return [];

  const cleaned: Array<PPStructureLayoutBlock & { endPageNo: number }> = [];
  for (const b of blocks) {
    if (b.kind !== 'paragraph') {
      cleaned.push({ ...b, endPageNo: b.pageNo });
      continue;
    }
    const text = b.rawText.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const hasCjk = /[\u4E00-\u9FFF]/.test(text);
    if (ACADEMIC_NOISE_FRAGMENT_RE.test(text)) {
      continue;
    }
    if (!hasCjk && blocks.length > 1 && text.length < 48 && !/[.!?]$/.test(text)) {
      continue;
    }
    cleaned.push({
      ...b,
      rawText: text,
      endPageNo: b.pageNo,
    });
  }

  if (cleaned.length <= 1) {
    return cleaned.map(({ endPageNo: _end, ...rest }) => rest);
  }

  // Pass 1: Merge mid-sentence continuations and adjacent same-section paragraphs up to ~1550 chars
  const merged: Array<PPStructureLayoutBlock & { endPageNo: number }> = [];
  for (const block of cleaned) {
    const prev = merged.at(-1);
    if (!prev || prev.kind !== 'paragraph' || block.kind !== 'paragraph') {
      merged.push({ ...block });
      continue;
    }

    const pageGap = Math.abs(block.pageNo - prev.endPageNo);
    const combinedLen = prev.rawText.length + 1 + block.rawText.length;
    const nextStartsContinuation = /^[a-z,;)\]]/.test(block.rawText);
    const prevEndsIncomplete = !/[.!?。！？"”)\]]$/.test(prev.rawText);
    const sameSection =
      Boolean(prev.sectionTitle && block.sectionTitle) &&
      prev.sectionTitle === block.sectionTitle;
    const bothUnsectionedSamePage =
      !prev.sectionTitle && !block.sectionTitle && prev.endPageNo === block.pageNo;

    const shouldMergeContinuation =
      pageGap <= 1 &&
      (nextStartsContinuation || prevEndsIncomplete) &&
      combinedLen <= 1780;

    const shouldMergeSameSection =
      pageGap <= 1 &&
      (sameSection || bothUnsectionedSamePage) &&
      combinedLen <= 1560 &&
      (prev.rawText.length < 560 ||
        block.rawText.length < 440 ||
        combinedLen <= 1360);

    if (shouldMergeContinuation || shouldMergeSameSection) {
      const nextEndPage = Math.max(prev.endPageNo, block.pageNo);
      const nextSection = prev.sectionTitle || block.sectionTitle;
      prev.rawText = joinPdfProseStrings([prev.rawText, block.rawText]);
      prev.bbox =
        prev.pageNo === block.pageNo
          ? unionBBox([prev.bbox, block.bbox])
          : prev.bbox;
      prev.endPageNo = nextEndPage;
      prev.sectionTitle = nextSection;
      prev.locator = formatCoalescedProseLocator(
        prev.pageNo,
        nextEndPage,
        nextSection,
        prev.locator,
      );
    } else {
      merged.push({ ...block });
    }
  }

  // Pass 2: Absorb any remaining short paragraph fragments (< 220 Latin / < 75 CJK chars) into an adjacent neighbor
  const absorbed: Array<PPStructureLayoutBlock & { endPageNo: number }> = [];
  for (let i = 0; i < merged.length; i++) {
    const curr = merged[i]!;
    if (curr.kind !== 'paragraph') {
      absorbed.push(curr);
      continue;
    }
    const hasCjk = /[\u4E00-\u9FFF]/.test(curr.rawText);
    const isShortFragment = hasCjk
      ? curr.rawText.length < 75
      : curr.rawText.length < 220;

    if (!isShortFragment) {
      absorbed.push(curr);
      continue;
    }

    const prev = absorbed.at(-1);
    const next = merged[i + 1];
    const canAttachPrev =
      prev &&
      prev.kind === 'paragraph' &&
      Math.abs(curr.pageNo - prev.endPageNo) <= 1 &&
      (prev.sectionTitle === curr.sectionTitle || prev.endPageNo === curr.pageNo) &&
      prev.rawText.length + 1 + curr.rawText.length <= 1900;

    const canAttachNext =
      next &&
      next.kind === 'paragraph' &&
      Math.abs(next.pageNo - curr.endPageNo) <= 1 &&
      (next.sectionTitle === curr.sectionTitle || next.pageNo === curr.endPageNo) &&
      curr.rawText.length + 1 + next.rawText.length <= 1900;

    if (canAttachPrev && prev) {
      const nextEndPage = Math.max(prev.endPageNo, curr.endPageNo);
      const nextSection = prev.sectionTitle || curr.sectionTitle;
      prev.rawText = joinPdfProseStrings([prev.rawText, curr.rawText]);
      if (prev.pageNo === curr.pageNo) {
        prev.bbox = unionBBox([prev.bbox, curr.bbox]);
      }
      prev.endPageNo = nextEndPage;
      prev.sectionTitle = nextSection;
      prev.locator = formatCoalescedProseLocator(
        prev.pageNo,
        nextEndPage,
        nextSection,
        prev.locator,
      );
    } else if (canAttachNext && next) {
      const nextEndPage = Math.max(curr.endPageNo, next.endPageNo);
      const nextSection = curr.sectionTitle || next.sectionTitle;
      merged[i + 1] = {
        ...next,
        pageNo: curr.pageNo,
        endPageNo: nextEndPage,
        sectionTitle: nextSection,
        bbox:
          curr.pageNo === next.pageNo
            ? unionBBox([curr.bbox, next.bbox])
            : curr.bbox,
        rawText: joinPdfProseStrings([curr.rawText, next.rawText]),
        locator: formatCoalescedProseLocator(
          curr.pageNo,
          nextEndPage,
          nextSection,
          curr.locator,
        ),
      };
    } else if (!hasCjk && curr.rawText.length < 65 && (absorbed.length > 0 || i + 1 < merged.length)) {
      // Drop isolated sub-65-char noise stub when other substantive blocks exist
      continue;
    } else {
      absorbed.push(curr);
    }
  }

  return absorbed.map(({ endPageNo: _end, ...rest }) => rest);
}

export function extractPPStructureBlocksFromPages(
  pagesLines: ReadonlyArray<ReadonlyArray<PositionedPdfLine>>,
  pagesImageBoxes?: ReadonlyArray<ReadonlyArray<AnchorBBoxJson>>,
): PPStructureLayoutBlock[] {
  const allFontSizes = pagesLines.flatMap((pl) => pl.map((l) => l.fontSize)).filter((f) => f > 0);
  const bodyFontMedian = median(allFontSizes) || 9.5;

  const structuralBlocks: PPStructureLayoutBlock[] = [];
  const proseBlocks: PPStructureLayoutBlock[] = [];

  let activeSection: string | null = 'Overview & Abstract';
  let reachedReferences = false;
  let tableSeq = 0;
  let formulaSeq = 0;
  let figureSeq = 0;
  let footnoteSeq = 0;
  let sectionParaSeq = 0;

  for (let pageIdx = 0; pageIdx < pagesLines.length; pageIdx++) {
    const rawPageLines = pagesLines[pageIdx]!;
    const pageNo = rawPageLines[0]?.pageNo ?? pageIdx + 1;
    const rawImgBoxes = pagesImageBoxes?.[pageIdx] ?? [];
    const claimedImgIndices = new Set<number>();

    const findMatchingImageBox = (captionBox: AnchorBBoxJson | null): AnchorBBoxJson | null => {
      if (!captionBox || rawImgBoxes.length === 0) return null;
      let bestIdx = -1;
      let bestScore = Infinity;
      for (let i = 0; i < rawImgBoxes.length; i++) {
        if (claimedImgIndices.has(i)) continue;
        const ib = rawImgBoxes[i]!;
        const horizOverlap =
          Math.min(captionBox.x + captionBox.w, ib.x + ib.w) -
          Math.max(captionBox.x, ib.x);
        const gapAbove = captionBox.y - (ib.y + ib.h);
        const gapBelow = ib.y - (captionBox.y + captionBox.h);
        const vDist =
          gapAbove >= -4 && gapAbove <= 28
            ? Math.max(0, gapAbove)
            : gapBelow >= -4 && gapBelow <= 20
              ? Math.max(0, gapBelow) + 3
              : Infinity;
        if (vDist === Infinity) continue;
        const penalty = horizOverlap >= -6 ? 0 : 12;
        const score = vDist + penalty;
        if (score < bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        claimedImgIndices.add(bestIdx);
        return rawImgBoxes[bestIdx]!;
      }
      return null;
    };

    if (rawPageLines.length === 0 && rawImgBoxes.length === 0) continue;
    const zones = orderPageLinesByXYCut(rawPageLines);

    for (const zone of zones) {
      const zLines = zone.lines;
      let proseBuf: PositionedPdfLine[] = [];

      const flushProse = () => {
        if (proseBuf.length === 0) return;
        const joined = joinPdfProseStrings(proseBuf.map((l) => l.text));
        const box = unionBBox(
          proseBuf.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
        );
        proseBuf = [];
        const hasCjk = /[\u4E00-\u9FFF]/.test(joined);
        const minLen = hasCjk ? 24 : 50;
        if (joined.length < minLen || reachedReferences) return;
        sectionParaSeq += 1;
        const secLabel = activeSection ? ` · ${activeSection.slice(0, 48)}` : '';
        proseBlocks.push({
          pageNo,
          kind: 'paragraph',
          sectionTitle: activeSection,
          locator: `Page ${pageNo}${secLabel} (§${sectionParaSeq})`,
          bbox: box,
          rawText: joined,
          structuredPayload: null,
        });
      };

      let idx = 0;
      while (idx < zLines.length) {
        const ln = zLines[idx]!;
        const trimmed = ln.text.trim();

        // Check References / Bibliography cutoff
        if (REFERENCES_HEADING_RE.test(trimmed)) {
          flushProse();
          reachedReferences = true;
          idx += 1;
          continue;
        }

        // 1. `PP-TableMagic`: Table caption + subsequent tabular coordinate rows
        const tableHit = matchAcademicCaptionLine('table', ln, zLines[idx + 1]);
        if (tableHit) {
          flushProse();
          tableSeq += 1;
          const tableNum = tableHit.num || String(tableSeq);
          const captionLines: PositionedPdfLine[] = [ln];
          idx += 1;
          if (tableHit.consumesNextLineAsTitle && idx < zLines.length) {
            captionLines.push(zLines[idx]!);
            idx += 1;
          }
          // Absorb multi-line caption continuation if next line is tight and prose-like
          if (
            idx < zLines.length &&
            zLines[idx]!.y - (captionLines.at(-1)!.y + captionLines.at(-1)!.h) < 1.6 &&
            zLines[idx]!.spans.length <= 2 &&
            !matchAcademicCaptionLine('table', zLines[idx]!, zLines[idx + 1])
          ) {
            captionLines.push(zLines[idx]!);
            idx += 1;
          }
          const gridLines: PositionedPdfLine[] = [];
          while (idx < zLines.length && gridLines.length < 44) {
            const cand = zLines[idx]!;
            const prevY =
              gridLines.length > 0
                ? gridLines.at(-1)!.y + gridLines.at(-1)!.h
                : captionLines.at(-1)!.y + captionLines.at(-1)!.h;
            if (cand.y - prevY > 7.5) break;
            const nextCand = zLines[idx + 1];
            const isStackedNumeratorBeforeFormula =
              cand.spans.length === 1 &&
              Boolean(
                nextCand &&
                  isLikelyDisplayFormulaLine(nextCand) &&
                  nextCand.y - (cand.y + cand.h) < 2.3,
              );
            if (
              matchAcademicCaptionLine('figure', cand, nextCand) ||
              matchAcademicCaptionLine('table', cand, nextCand) ||
              isLikelyHeadingLine(cand, bodyFontMedian) ||
              Boolean(isLikelyDisplayFormulaLine(cand)) ||
              isStackedNumeratorBeforeFormula
            ) {
              break;
            }
            // Stop once regular full-width body prose clearly resumes after grid rows
            const isConsecutiveFullProse =
              cand.spans.length === 1 &&
              cand.w > 38 &&
              cand.text.length > 78 &&
              Boolean(
                nextCand &&
                  nextCand.spans.length === 1 &&
                  nextCand.w > 36 &&
                  nextCand.text.length > 65 &&
                  nextCand.y - (cand.y + cand.h) < 2.2,
              );
            const isLongCompletedSentence =
              cand.spans.length === 1 &&
              cand.w > 44 &&
              cand.text.length > 105 &&
              /[.!?]$/.test(cand.text.trim());
            if (gridLines.length >= 2 && (isConsecutiveFullProse || isLongCompletedSentence)) {
              break;
            }
            gridLines.push(cand);
            idx += 1;
          }
          const fullCaption = captionLines.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
          const mdTable = reconstructMarkdownTableFromLines(fullCaption, gridLines);
          const box = unionBBox(
            [...captionLines, ...gridLines].map((l) => ({
              x: l.x,
              y: l.y,
              w: l.w,
              h: l.h,
            })),
          );
          structuralBlocks.push({
            pageNo,
            kind: 'table',
            sectionTitle: activeSection,
            locator: `Page ${pageNo} · Table ${tableNum}`,
            bbox: box,
            rawText: mdTable ? `${fullCaption}\n${mdTable}` : fullCaption,
            structuredPayload: mdTable ? { markdownTable: mdTable } : null,
          });
          continue;
        }

        // 2. `PP-Chart2Table` & Figure/Chart caption extractor
        const figHit = matchAcademicCaptionLine('figure', ln, zLines[idx + 1]);
        if (figHit && (figHit.consumesNextLineAsTitle || trimmed.length >= 12)) {
          flushProse();
          figureSeq += 1;
          const figNum = figHit.num || String(figureSeq);
          const figLines: PositionedPdfLine[] = [ln];
          idx += 1;
          if (figHit.consumesNextLineAsTitle && idx < zLines.length) {
            figLines.push(zLines[idx]!);
            idx += 1;
          }
          while (idx < zLines.length && figLines.length < 5) {
            const nxt = zLines[idx]!;
            const prev = figLines.at(-1)!;
            if (nxt.y - (prev.y + prev.h) > 1.8) break;
            if (
              matchAcademicCaptionLine('table', nxt, zLines[idx + 1]) ||
              matchAcademicCaptionLine('figure', nxt, zLines[idx + 1]) ||
              isLikelyHeadingLine(nxt, bodyFontMedian)
            ) {
              break;
            }
            figLines.push(nxt);
            idx += 1;
            if (/[.!?。！？]$/.test(nxt.text.trim())) break;
          }
          const caption = joinPdfProseStrings(figLines.map((l) => l.text));
          const captionBox = unionBBox(
            figLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
          );
          const pairedImgBox = findMatchingImageBox(captionBox);
          let box = pairedImgBox ? unionBBox([pairedImgBox, captionBox]) : captionBox;
          if (!pairedImgBox && captionBox && captionBox.h < 6 && captionBox.y >= 20) {
            const estTop = Math.max(8, captionBox.y - 24);
            const estLeft = captionBox.x > 18 && captionBox.x + captionBox.w < 82 ? 8 : captionBox.x;
            const estWidth = captionBox.x > 18 && captionBox.x + captionBox.w < 82 ? 84 : Math.max(captionBox.w, 42);
            box = normalizeBBox0To100({
              x: estLeft,
              y: estTop,
              w: Math.min(100 - estLeft, estWidth),
              h: captionBox.y + captionBox.h - estTop,
            });
          }
          if (!isPage1CoverOrLogoFigure(pageNo, box, caption, true)) {
            structuralBlocks.push({
              pageNo,
              kind: 'figure',
              sectionTitle: activeSection,
              locator: `Page ${pageNo} · Figure ${figNum}`,
              bbox: box,
              rawText: caption,
              structuredPayload: {
                figureCaption: caption,
              },
            });
          }
          continue;
        }

        // 3. `PP-FormulaNet_plus-L`: Display Equation Block (absorbs stacked fraction numerators & denominators)
        const formulaHit = !reachedReferences ? isLikelyDisplayFormulaLine(ln) : null;
        if (formulaHit) {
          const isStackedEquationPart = (
            partLine: PositionedPdfLine,
            yGap: number,
          ): boolean => {
            const partTrim = partLine.text.trim();
            if (yGap < -0.9 || yGap >= 2.3) return false;
            if (partTrim.length < 2 || partTrim.length > 48) return false;
            if (/[.!?。！？:：]$/.test(partTrim)) return false;
            if (
              TABLE_CAPTION_RE.test(partTrim) ||
              FIGURE_CAPTION_RE.test(partTrim) ||
              Boolean(isLikelyHeadingLine(partLine, bodyFontMedian)) ||
              /^(?:where|here|with|in\s+which|and\s+where|let|denotes?|is\s+the|are\s+the)\b/i.test(
                partTrim,
              )
            ) {
              return false;
            }
            return (
              (partTrim.match(MATH_SYMBOL_RE) ?? []).length >= 1 ||
              /[=+\-*/^_()]/.test(partTrim) ||
              /^[A-Z0-9()+\-*/\s.,_]{2,36}$/.test(partTrim)
            );
          };

          const preFormulaLines: PositionedPdfLine[] = [];
          while (proseBuf.length > 0 && preFormulaLines.length < 2) {
            const tail = proseBuf.at(-1)!;
            const refTopY =
              preFormulaLines.length > 0 ? preFormulaLines[0]!.y : ln.y;
            const yGap = refTopY - (tail.y + tail.h);
            if (!isStackedEquationPart(tail, yGap)) break;
            preFormulaLines.unshift(proseBuf.pop()!);
          }

          flushProse();
          formulaSeq += 1;
          const eqLines: PositionedPdfLine[] = [...preFormulaLines, ln];
          idx += 1;
          while (idx < zLines.length && eqLines.length < 5) {
            const nextEqCand = zLines[idx]!;
            const prevEqLine = eqLines.at(-1)!;
            const yGapBelow = nextEqCand.y - (prevEqLine.y + prevEqLine.h);
            if (
              isLikelyDisplayFormulaLine(nextEqCand) ||
              isStackedEquationPart(nextEqCand, yGapBelow)
            ) {
              eqLines.push(nextEqCand);
              idx += 1;
              continue;
            }
            break;
          }
          const latexRaw = eqLines
            .map((l) => l.text)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          const eqLabel = formulaHit.eqNo ? `(${formulaHit.eqNo})` : `#${formulaSeq}`;
          const rawEqBox = unionBBox(
            eqLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
          );
          const box =
            rawEqBox && rawEqBox.h < 3.6
              ? normalizeBBox0To100({
                  x: Math.max(0, rawEqBox.x - 1),
                  y: Math.max(0, rawEqBox.y - 1.6),
                  w: Math.min(100, rawEqBox.w + 2),
                  h: rawEqBox.h + 3.2,
                })
              : rawEqBox;
          structuralBlocks.push({
            pageNo,
            kind: 'formula',
            sectionTitle: activeSection,
            locator: `Page ${pageNo} · Formula ${eqLabel}`,
            bbox: box,
            rawText: activeSection
              ? `[${activeSection}] Equation ${eqLabel}: ${latexRaw}`
              : `Equation ${eqLabel}: ${latexRaw}`,
            structuredPayload: {
              latex: latexRaw,
              displayMode: true,
            },
          });
          continue;
        }

        // 4. Bottom-of-page Footnote Block
        if (
          !reachedReferences &&
          ln.y >= 82 &&
          ln.fontSize <= bodyFontMedian * 0.92 &&
          /^(?:\d{1,2}|[*†‡§])\s+[A-Z\u4E00-\u9FFFh]/.test(trimmed)
        ) {
          flushProse();
          footnoteSeq += 1;
          const markerMatch = /^(\d{1,2}|[*†‡§])\s+(.+)$/.exec(trimmed);
          const marker = markerMatch?.[1] ?? String(footnoteSeq);
          const fnLines: PositionedPdfLine[] = [ln];
          idx += 1;
          while (
            idx < zLines.length &&
            fnLines.length < 4 &&
            zLines[idx]!.y >= 82 &&
            zLines[idx]!.fontSize <= bodyFontMedian * 0.94
          ) {
            fnLines.push(zLines[idx]!);
            idx += 1;
          }
          const fnText = fnLines.map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim();
          structuralBlocks.push({
            pageNo,
            kind: 'footnote',
            sectionTitle: activeSection,
            locator: `Page ${pageNo} · Footnote ${marker}`,
            bbox: unionBBox(fnLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }))),
            rawText: fnText,
            structuredPayload: {
              footnoteMarker: marker,
            },
          });
          continue;
        }

        // 5. Section Heading Detection
        const headingHit = isLikelyHeadingLine(ln, bodyFontMedian);
        if (headingHit) {
          flushProse();
          activeSection = headingHit.heading;
          // If an Appendix heading appears after References, re-enable prose capture
          if (/^appendix/i.test(headingHit.heading)) {
            reachedReferences = false;
          }
          idx += 1;
          continue;
        }

        // 6. Prose Accumulation with Section & Length Budgeting
        if (!reachedReferences) {
          const prevLine = proseBuf.at(-1);
          const currentLen = proseBuf.reduce((acc, l) => acc + l.text.length + 1, 0);
          const verticalBreak =
            prevLine && ln.y - (prevLine.y + prevLine.h) > Math.max(1.5, prevLine.h * 0.95);

          if (
            currentLen >= TARGET_PROSE_MAX_CHARS ||
            (verticalBreak && currentLen >= TARGET_PROSE_MIN_CHARS)
          ) {
            flushProse();
          }
          proseBuf.push(ln);
        }
        idx += 1;
      }

      flushProse();
    }

    // Emit standalone embedded figure/diagram blocks on pages where an image XObject has no matched caption
    if (!reachedReferences && rawImgBoxes.length > 0) {
      for (let i = 0; i < rawImgBoxes.length; i++) {
        if (claimedImgIndices.has(i)) continue;
        const ib = rawImgBoxes[i]!;
        if (ib.w < 12 || ib.h < 7) continue;
        if (isPage1CoverOrLogoFigure(pageNo, ib, '', false)) continue;
        figureSeq += 1;
        const secHint = activeSection ? ` (${activeSection})` : '';
        const fallbackCaption = `Embedded Visual Figure #${figureSeq} on Page ${pageNo}${secHint}`;
        structuralBlocks.push({
          pageNo,
          kind: 'figure',
          sectionTitle: activeSection,
          locator: `Page ${pageNo} · Figure #${figureSeq}`,
          bbox: ib,
          rawText: fallbackCaption,
          structuredPayload: {
            figureCaption: fallbackCaption,
          },
        });
      }
    }
  }

  // Budget total blocks so multi-page papers (e.g. 26 pages) emit a rich, balanced 24..42 anchor set
  // preserving ALL tables, key formulas/figures, and evenly covering every section's prose.
  const tables = structuralBlocks.filter((b) => b.kind === 'table');
  const formulas = structuralBlocks.filter((b) => b.kind === 'formula').slice(0, 8);
  const figures = structuralBlocks.filter((b) => b.kind === 'figure').slice(0, 10);
  const footnotes = structuralBlocks.filter((b) => b.kind === 'footnote').slice(0, 4);
  const keptStructural = [...tables, ...formulas, ...figures, ...footnotes];

  const remainingProseBudget = Math.max(
    12,
    MAX_PP_ANCHORS_PER_DOCUMENT - keptStructural.length,
  );

  const coalescedProseBlocks = coalesceAcademicProseBlocks(proseBlocks);
  let keptProse = coalescedProseBlocks;
  if (coalescedProseBlocks.length > remainingProseBudget) {
    // Coalesce or stride-sample evenly across pages/sections so early, middle, and conclusion sections all stay represented
    keptProse = [];
    for (let i = 0; i < remainingProseBudget; i++) {
      const startIdx = Math.floor(
        (i * coalescedProseBlocks.length) / remainingProseBudget,
      );
      const endIdx = Math.max(
        startIdx + 1,
        Math.floor(
          ((i + 1) * coalescedProseBlocks.length) / remainingProseBudget,
        ),
      );
      const group = coalescedProseBlocks.slice(startIdx, endIdx);
      const primary = group[0]!;
      const sameSectionOrPage = group.filter(
        (g) =>
          g.pageNo === primary.pageNo ||
          (Boolean(primary.sectionTitle) &&
            g.sectionTitle === primary.sectionTitle),
      );
      const mergedText = joinPdfProseStrings(
        sameSectionOrPage.map((g) => g.rawText),
      ).slice(0, 1550);
      keptProse.push({
        ...primary,
        bbox:
          sameSectionOrPage.every((g) => g.pageNo === primary.pageNo)
            ? unionBBox(sameSectionOrPage.map((g) => g.bbox))
            : primary.bbox,
        rawText: mergedText,
      });
    }
  }

  // Re-sort all selected blocks in natural `(pageNo, yTop, xLeft)` reading order
  const combined = [...keptStructural, ...keptProse].sort((a, b) => {
    if (a.pageNo !== b.pageNo) return a.pageNo - b.pageNo;
    const ay = a.bbox?.y ?? 50;
    const by = b.bbox?.y ?? 50;
    const ax = a.bbox?.x ?? 0;
    const bx = b.bbox?.x ?? 0;
    const aCol = ax >= 47 ? 1 : 0;
    const bCol = bx >= 47 ? 1 : 0;
    const aSpan = (a.bbox?.w ?? 0) >= 54;
    const bSpan = (b.bbox?.w ?? 0) >= 54;
    if (!aSpan && !bSpan && aCol !== bCol) {
      return aCol - bCol;
    }
    return ay - by;
  });

  return combined;
}

type Matrix2D = [number, number, number, number, number, number];

function multiplyMatrix2D(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

async function extractPageEmbeddedImageBoxes(
  page: pdfjsLib.PDFPageProxy,
  pageW: number,
  pageH: number,
): Promise<AnchorBBoxJson[]> {
  try {
    const opList = await page.getOperatorList();
    const OPS = pdfjsLib.OPS;
    const rawBoxes: AnchorBBoxJson[] = [];
    const stack: Matrix2D[] = [];
    let ctm: Matrix2D = [1, 0, 0, 1, 0, 0];

    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];
      if (fn === OPS.save) {
        stack.push([...ctm]);
      } else if (fn === OPS.restore) {
        ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
      } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
        const m: Matrix2D = [
          Number(args[0] ?? 1),
          Number(args[1] ?? 0),
          Number(args[2] ?? 0),
          Number(args[3] ?? 1),
          Number(args[4] ?? 0),
          Number(args[5] ?? 0),
        ];
        ctm = multiplyMatrix2D(ctm, m);
      } else if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject ||
        fn === OPS.paintImageMaskXObject ||
        fn === OPS.paintImageXObjectRepeat
      ) {
        // Unit square [0,0]-[1,1] transformed by CTM in PDF bottom-left coordinates
        const corners: Array<[number, number]> = [
          [ctm[4], ctm[5]],
          [ctm[0] + ctm[4], ctm[1] + ctm[5]],
          [ctm[2] + ctm[4], ctm[3] + ctm[5]],
          [ctm[0] + ctm[2] + ctm[4], ctm[1] + ctm[3] + ctm[5]],
        ];
        const xs = corners.map((c) => c[0]);
        const ys = corners.map((c) => c[1]);
        const minPdfX = Math.min(...xs);
        const maxPdfX = Math.max(...xs);
        const minPdfY = Math.min(...ys);
        const maxPdfY = Math.max(...ys);

        const xPct = (minPdfX / pageW) * 100;
        const yTopPct = ((pageH - maxPdfY) / pageH) * 100;
        const wPct = ((maxPdfX - minPdfX) / pageW) * 100;
        const hPct = ((maxPdfY - minPdfY) / pageH) * 100;

        const norm = normalizeBBox0To100({ x: xPct, y: yTopPct, w: wPct, h: hPct });
        if (!norm) continue;
        // Skip tiny icons/lines and full-page background scans
        if (norm.w < 5 || norm.h < 4) continue;
        if (norm.w >= 96 && norm.h >= 96) continue;
        rawBoxes.push(norm);
      }
    }

    // Merge overlapping or tightly adjacent sub-image tiles (common when PDFs slice figures into strips)
    const sorted = rawBoxes.sort((a, b) => (Math.abs(a.y - b.y) <= 2 ? a.x - b.x : a.y - b.y));
    const merged: AnchorBBoxJson[] = [];
    for (const box of sorted) {
      let absorbed = false;
      for (let i = 0; i < merged.length; i++) {
        const m = merged[i]!;
        const xOverlap = Math.min(m.x + m.w, box.x + box.w) - Math.max(m.x, box.x);
        const yOverlap = Math.min(m.y + m.h, box.y + box.h) - Math.max(m.y, box.y);
        if (xOverlap >= -1.5 && yOverlap >= -1.5) {
          const u = unionBBox([m, box]);
          if (u && !(u.w >= 96 && u.h >= 96)) {
            merged[i] = u;
            absorbed = true;
            break;
          }
        }
      }
      if (!absorbed) {
        merged.push(box);
      }
    }
    return merged.slice(0, 8);
  } catch {
    return [];
  }
}

/**
 * Extracts positioned glyph spans and embedded image XObject bounding boxes from a PDF buffer using `pdfjs-dist`.
 */
async function extractPdfPositionedPages(buffer: Buffer): Promise<{
  numPages: number;
  totalChars: number;
  pagesLines: PositionedPdfLine[][];
  pagesImageBoxes: AnchorBBoxJson[][];
} | null> {
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      disableFontFace: true,
      useSystemFonts: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const numPages = pdfDoc.numPages;
    const pagesLines: PositionedPdfLine[][] = [];
    const pagesImageBoxes: AnchorBBoxJson[][] = [];
    let totalChars = 0;

    try {
      for (let p = 1; p <= numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const viewport = page.getViewport({ scale: 1.0 });
        const pageW = Math.max(1, viewport.width);
        const pageH = Math.max(1, viewport.height);
        const [textContent, imageBoxes] = await Promise.all([
          page.getTextContent(),
          extractPageEmbeddedImageBoxes(page, pageW, pageH),
        ]);

        const spans: PositionedPdfSpan[] = [];
        for (const rawItem of textContent.items) {
          if (!rawItem || typeof rawItem !== 'object' || !('str' in rawItem)) continue;
          const str = sanitizePdfTextSpan(String(rawItem.str ?? ''));
          if (!str.trim()) continue;
          totalChars += str.trim().length;

          const transform = Array.isArray(rawItem.transform)
            ? (rawItem.transform as number[])
            : [1, 0, 0, 1, 0, 0];
          const pdfX = Number(transform[4] ?? 0);
          const pdfY = Number(transform[5] ?? 0);
          const fontH = Math.max(
            4,
            Math.hypot(Number(transform[2] ?? 0), Number(transform[3] ?? 10)) ||
              Number(rawItem.height ?? 10),
          );
          const itemW = Math.max(1, Number(rawItem.width ?? str.length * fontH * 0.45));

          // Convert PDF bottom-left origin `(pdfX, pdfY)` to top-left `[0..100]` percentages
          const xPct = (pdfX / pageW) * 100;
          const yTopPct = ((pageH - pdfY - fontH * 0.85) / pageH) * 100;
          const wPct = (itemW / pageW) * 100;
          const hPct = (fontH / pageH) * 100;

          spans.push({
            text: str,
            x: clampPct(xPct),
            y: clampPct(yTopPct),
            w: clampPct(wPct),
            h: clampPct(Math.max(0.6, hPct)),
            fontSize: fontH,
          });
        }

        pagesLines.push(assemblePositionedLines(p, spans));
        pagesImageBoxes.push(imageBoxes);
      }
    } finally {
      await pdfDoc.cleanup().catch(() => undefined);
      await loadingTask.destroy().catch(() => undefined);
    }

    return { numPages, totalChars, pagesLines, pagesImageBoxes };
  } catch {
    return null;
  }
}

const DEFAULT_LOCAL_PP_STRUCTURE_URL = 'http://127.0.0.1:8080';
const PP_STRUCTURE_HEALTH_TIMEOUT_MS = 2_500;
export const DEFAULT_PP_STRUCTURE_TIMEOUT_MS = 600_000;
export const DEFAULT_PP_STRUCTURE_BATCH_SIZE = 2;
const DISABLED_ENDPOINT_VALUES = new Set(['disabled', 'off', 'false', 'none', '0']);

export interface NodeHttpJsonPostOptions {
  url: string;
  headers?: Record<string, string>;
  body: string;
  timeoutMs: number;
  socketTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface NodeHttpJsonPostResponse {
  ok: boolean;
  status: number;
  bodyText: string;
}

function createHttpAbortError(fallbackMessage: string, reason?: unknown): Error {
  if (reason instanceof Error) {
    const err = new Error(reason.message || fallbackMessage, {
      cause: (reason as { cause?: unknown }).cause,
    });
    err.name = 'AbortError';
    const code = (reason as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.length > 0) {
      (err as NodeJS.ErrnoException).code = code;
    }
    return err;
  }
  const err = new Error(
    typeof reason === 'string' && reason.trim().length > 0 ? reason : fallbackMessage,
  );
  err.name = 'AbortError';
  return err;
}

function formatNetworkErrorDiagnostic(err: unknown): string {
  const describe = (item: unknown): string => {
    if (!(item instanceof Error)) {
      return String(item);
    }
    const code =
      typeof (item as NodeJS.ErrnoException).code === 'string'
        ? (item as NodeJS.ErrnoException).code
        : undefined;
    return `${item.name}${code ? `[${code}]` : ''}: ${item.message}`;
  };
  const parts = [describe(err)];
  const cause =
    err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  if (cause !== undefined) {
    parts.push(`cause=${describe(cause)}`);
  }
  return parts.join(' | ').slice(0, 320);
}

/**
 * Direct `node:http` / `node:https` JSON POST helper for long-running local Docker PP-StructureV3 batches.
 * Bypasses `undici`'s 300s default `headersTimeout` ceiling cleanly while honoring `AbortSignal` and socket timeouts.
 */
export async function postJsonWithNodeHttp(
  opts: NodeHttpJsonPostOptions,
): Promise<NodeHttpJsonPostResponse> {
  if (opts.signal?.aborted) {
    throw createHttpAbortError('PP-StructureV3 HTTP request aborted.', opts.signal.reason);
  }

  const parsed = new URL(opts.url);
  const transport = parsed.protocol === 'https:' ? https : http;
  const bodyBuf = Buffer.from(opts.body, 'utf8');
  const effectiveSocketTimeoutMs = Math.max(
    opts.socketTimeoutMs ?? opts.timeoutMs,
    opts.timeoutMs,
    1_000,
  );

  return new Promise<NodeHttpJsonPostResponse>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;

    const onAbort = () => {
      const abortErr = createHttpAbortError(
        'PP-StructureV3 HTTP request aborted.',
        opts.signal?.reason,
      );
      req?.destroy(abortErr);
      fail(abortErr);
    };

    const cleanup = () => {
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const succeed = (res: NodeHttpJsonPostResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req = transport.request(
      parsed,
      {
        method: 'POST',
        agent: false,
        timeout: effectiveSocketTimeoutMs,
        headers: {
          ...(opts.headers ?? {}),
          'Content-Length': String(bodyBuf.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('error', (err) => {
          fail(err instanceof Error ? err : new Error(String(err)));
        });
        res.on('aborted', () => {
          fail(createHttpAbortError('PP-StructureV3 HTTP response stream aborted.'));
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          succeed({
            ok: status >= 200 && status < 300,
            status,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.setTimeout(effectiveSocketTimeoutMs, () => {
      const timeoutErr = Object.assign(
        new Error(
          `PP-StructureV3 HTTP request timed out after ${effectiveSocketTimeoutMs}ms.`,
        ),
        { code: 'ETIMEDOUT' },
      );
      req?.destroy(timeoutErr);
      fail(timeoutErr);
    });

    req.on('error', (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    req.end(bodyBuf);
  });
}

function isSafeParserHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === '169.254.169.254' || host === 'metadata.google.internal') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function resolveConfiguredPPStructureUrls(
  env: Record<string, string | undefined> = process.env,
): { disabled: boolean; explicit: boolean; baseUrl: string; healthUrl: string; parseUrl: string } {
  const rawPrimary = (env.FIELDNOTES_PP_STRUCTURE_URL ?? '').trim();
  const rawLegacy = (env.PP_STRUCTURE_V3_URL ?? '').trim();
  const raw = rawPrimary || rawLegacy;
  const explicit = raw.length > 0;

  if (explicit && DISABLED_ENDPOINT_VALUES.has(raw.toLowerCase())) {
    return {
      disabled: true,
      explicit: true,
      baseUrl: '',
      healthUrl: '',
      parseUrl: '',
    };
  }

  const candidate = explicit ? raw : DEFAULT_LOCAL_PP_STRUCTURE_URL;
  const parsed = isSafeParserHttpUrl(candidate);
  if (!parsed) {
    return {
      disabled: true,
      explicit,
      baseUrl: '',
      healthUrl: '',
      parseUrl: '',
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const hasParseSuffix = /\/(?:layout-parsing|parse)$/i.test(cleanPath);
  const basePath = hasParseSuffix
    ? cleanPath.replace(/\/(?:layout-parsing|parse)$/i, '')
    : cleanPath;
  const baseUrl = `${parsed.origin}${basePath}`;
  const healthUrl = `${baseUrl}/health`;
  const parseUrl = hasParseSuffix ? `${parsed.origin}${cleanPath}` : `${baseUrl}/layout-parsing`;

  return {
    disabled: false,
    explicit,
    baseUrl,
    healthUrl,
    parseUrl,
  };
}

const LOCAL_PP_HOSTNAMES = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  '0.0.0.0',
  'pp-structure',
  'host.docker.internal',
]);

const DEFAULT_BUILTIN_CAPABILITIES: ParserServiceStatus['capabilities'] = {
  layout: true,
  tableMarkdown: true,
  formulaLatex: true,
  figureCrop: false,
  page1CoverFilter: true,
};

function isRemotePPStructureUrl(baseUrl: string): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    return !LOCAL_PP_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolvePPStructureAuth(
  env: Record<string, string | undefined> = process.env,
): { hasToken: boolean; authHeader: string | null } {
  const raw = (env.PP_STRUCTURE_V3_TOKEN ?? env.FIELDNOTES_PP_STRUCTURE_TOKEN ?? '').trim();
  if (!raw) {
    return { hasToken: false, authHeader: null };
  }
  const authHeader = /^(?:Bearer|token)\s+/i.test(raw) ? raw : `Bearer ${raw}`;
  return { hasToken: true, authHeader };
}

/**
 * Redacts configured parser authentication tokens (`PP_STRUCTURE_V3_TOKEN`,
 * `FIELDNOTES_PP_STRUCTURE_TOKEN`, `FIELDNOTES_LOCAL_VLM_API_KEY`) from logs,
 * error diagnostics, status texts, and fallback reasons.
 */
export function redactParserSecrets(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!text) return text;
  const candidates = new Set<string>();
  const addSecret = (raw: string | undefined) => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return;
    if (trimmed.length >= 3) candidates.add(trimmed);
    const stripped = trimmed.replace(/^(?:Bearer|token)\s+/i, '').trim();
    if (stripped.length >= 3) {
      candidates.add(stripped);
      try {
        const encoded = encodeURIComponent(stripped);
        if (encoded.length >= 3) candidates.add(encoded);
      } catch {
        // ignore URI encoding errors
      }
    }
  };

  addSecret(env.PP_STRUCTURE_V3_TOKEN);
  addSecret(env.FIELDNOTES_PP_STRUCTURE_TOKEN);
  addSecret(env.FIELDNOTES_LOCAL_VLM_API_KEY);
  if (env !== process.env) {
    addSecret(process.env.PP_STRUCTURE_V3_TOKEN);
    addSecret(process.env.FIELDNOTES_PP_STRUCTURE_TOKEN);
    addSecret(process.env.FIELDNOTES_LOCAL_VLM_API_KEY);
  }

  let safe = text;
  const ordered = Array.from(candidates).sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    if (safe.includes(secret)) {
      safe = safe.split(secret).join('[REDACTED]');
    }
  }
  return safe;
}

/**
 * Resolves `FIELDNOTES_PARSER_ACCELERATOR` into a canonical `ParserAcceleratorMode` (defaults to `'auto'`).
 */
export function resolveParserAcceleratorMode(
  env: Record<string, string | undefined> = process.env,
): ParserAcceleratorMode {
  const raw = (env.FIELDNOTES_PARSER_ACCELERATOR ?? '').trim().toLowerCase();
  switch (raw) {
    case '':
    case 'auto':
      return 'auto';
    case 'pp_structure_gpu':
    case 'gpu':
    case 'docker_gpu':
      return 'pp_structure_gpu';
    case 'pp_structure_remote':
    case 'remote':
    case 'colab':
      return 'pp_structure_remote';
    case 'local_vlm':
    case 'local_vlm_openai':
    case 'vlm':
    case 'mlx_vlm':
      return 'local_vlm';
    case 'host_cli_vision':
    case 'cli_vision':
    case 'cli':
      return 'host_cli_vision';
    case 'pp_structure_cpu':
    case 'pp_structure_docker':
    case 'pp_structure_v3_docker':
    case 'cpu':
    case 'docker':
      return 'pp_structure_cpu';
    case 'builtin':
    case 'builtin_local':
    case 'local':
      return 'builtin';
    default:
      return 'auto';
  }
}

/**
 * Synchronous, zero-subprocess, zero-network summary of parser accelerator configuration for `GET /api/health`.
 */
export function getParserAcceleratorHealthSummary(
  env: Record<string, string | undefined> = process.env,
): NonNullable<HealthResponse['parserAccelerator']> {
  const requestedMode = resolveParserAcceleratorMode(env);
  const ppUrls = resolveConfiguredPPStructureUrls(env);
  const rawLocalVlm = (env.FIELDNOTES_LOCAL_VLM_URL ?? '').trim();
  const localVlmConfigured =
    rawLocalVlm.length > 0 && !DISABLED_ENDPOINT_VALUES.has(rawLocalVlm.toLowerCase());
  const rawVisionCli = (
    env.FIELDNOTES_VISION_CLI_HARNESS ??
    env.FIELDNOTES_CLI_HARNESS ??
    ''
  ).trim();
  const visionCliHint =
    rawVisionCli.length > 0 && !DISABLED_ENDPOINT_VALUES.has(rawVisionCli.toLowerCase())
      ? rawVisionCli
      : null;

  return {
    requestedMode,
    ppStructureConfigured: !ppUrls.disabled,
    ppStructureEndpoint: ppUrls.disabled ? null : ppUrls.parseUrl,
    localVlmConfigured,
    visionCliHint,
  };
}

export interface PPStructureProbeResult {
  configured: boolean;
  explicit: boolean;
  healthy: boolean;
  reachable: boolean;
  httpStatus: number | null;
  authError: boolean;
  endpoint: string | null;
  baseUrl: string | null;
  isRemote: boolean;
  device: 'gpu' | 'cpu';
  gpuAvailable: boolean;
  gpuName: string | null;
  recommendedBatchSize: number;
  maxConcurrency: number;
  authRequired: boolean;
  serviceVersion?: string;
  capabilities: ParserServiceStatus['capabilities'];
  statusText: string;
}

export async function probePPStructureHealth(
  env: Record<string, string | undefined> = process.env,
): Promise<PPStructureProbeResult> {
  const urls = resolveConfiguredPPStructureUrls(env);
  const auth = resolvePPStructureAuth(env);

  if (urls.disabled) {
    return {
      configured: false,
      explicit: urls.explicit,
      healthy: false,
      reachable: false,
      httpStatus: null,
      authError: false,
      endpoint: null,
      baseUrl: null,
      isRemote: false,
      device: 'cpu',
      gpuAvailable: false,
      gpuName: null,
      recommendedBatchSize: DEFAULT_PP_STRUCTURE_BATCH_SIZE,
      maxConcurrency: 1,
      authRequired: auth.hasToken,
      capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
      statusText: 'Built-in local PDF parser active (Docker PP-StructureV3 disabled).',
    };
  }

  const isRemote = isRemotePPStructureUrl(urls.baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (auth.authHeader) {
    headers.Authorization = auth.authHeader;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PP_STRUCTURE_HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(urls.healthUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      return {
        configured: true,
        explicit: urls.explicit,
        healthy: false,
        reachable: true,
        httpStatus: res.status,
        authError: true,
        endpoint: urls.parseUrl,
        baseUrl: urls.baseUrl,
        isRemote,
        device: 'cpu',
        gpuAvailable: false,
        gpuName: null,
        recommendedBatchSize: DEFAULT_PP_STRUCTURE_BATCH_SIZE,
        maxConcurrency: 1,
        authRequired: true,
        capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
        statusText: `PP-StructureV3 at ${urls.baseUrl} rejected authentication (HTTP ${res.status}); verify PP_STRUCTURE_V3_TOKEN.`,
      };
    }

    if (!res.ok) {
      return {
        configured: true,
        explicit: urls.explicit,
        healthy: false,
        reachable: true,
        httpStatus: res.status,
        authError: false,
        endpoint: urls.parseUrl,
        baseUrl: urls.baseUrl,
        isRemote,
        device: 'cpu',
        gpuAvailable: false,
        gpuName: null,
        recommendedBatchSize: DEFAULT_PP_STRUCTURE_BATCH_SIZE,
        maxConcurrency: 1,
        authRequired: auth.hasToken,
        capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
        statusText: `Docker PP-StructureV3 responded HTTP ${res.status}; using built-in local parser.`,
      };
    }

    interface HealthResponseBody {
      ok?: boolean;
      ready?: boolean;
      status?: string;
      version?: string;
      serviceVersion?: string;
      device?: string;
      gpuAvailable?: boolean;
      gpuName?: string | null;
      recommendedBatchSize?: number;
      maxConcurrency?: number;
      authRequired?: boolean;
      capabilities?: Partial<ParserServiceStatus['capabilities']>;
    }
    let body: HealthResponseBody | null = null;
    try {
      body = (await res.json()) as HealthResponseBody;
    } catch {
      body = null;
    }

    const rawDevice = typeof body?.device === 'string' ? body.device.trim().toLowerCase() : '';
    const isGpuDevice = rawDevice
      ? rawDevice.startsWith('gpu') || rawDevice.startsWith('cuda')
      : body?.gpuAvailable === true;
    const effectiveDevice: 'gpu' | 'cpu' = isGpuDevice ? 'gpu' : 'cpu';
    const gpuAvailable =
      typeof body?.gpuAvailable === 'boolean' ? body.gpuAvailable : isGpuDevice;
    const gpuName =
      typeof body?.gpuName === 'string' && body.gpuName.trim().length > 0
        ? redactParserSecrets(body.gpuName.trim(), env)
        : null;
    const recommendedBatchSize =
      typeof body?.recommendedBatchSize === 'number' &&
      Number.isFinite(body.recommendedBatchSize) &&
      body.recommendedBatchSize >= 1
        ? Math.min(24, Math.floor(body.recommendedBatchSize))
        : effectiveDevice === 'gpu'
          ? 6
          : DEFAULT_PP_STRUCTURE_BATCH_SIZE;
    const maxConcurrency =
      typeof body?.maxConcurrency === 'number' &&
      Number.isFinite(body.maxConcurrency) &&
      body.maxConcurrency >= 1
        ? Math.min(16, Math.floor(body.maxConcurrency))
        : effectiveDevice === 'gpu'
          ? 2
          : 1;
    const authRequired =
      typeof body?.authRequired === 'boolean' ? body.authRequired : auth.hasToken;
    const serviceVersion = body?.serviceVersion ?? body?.version;

    const isReady = body ? body.ok !== false && body.ready !== false : true;
    if (!isReady) {
      return {
        configured: true,
        explicit: urls.explicit,
        healthy: false,
        reachable: true,
        httpStatus: res.status,
        authError: false,
        endpoint: urls.parseUrl,
        baseUrl: urls.baseUrl,
        isRemote,
        device: effectiveDevice,
        gpuAvailable,
        gpuName,
        recommendedBatchSize,
        maxConcurrency,
        authRequired,
        serviceVersion,
        capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
        statusText: `Docker PP-StructureV3 at ${urls.baseUrl} is starting up; using built-in local parser.`,
      };
    }

    const gpuSuffix = gpuName ? ` (${gpuName})` : effectiveDevice === 'gpu' ? ' (GPU)' : '';
    const statusText = isRemote
      ? `Remote PP-StructureV3 ready at ${urls.baseUrl}${gpuSuffix}`
      : effectiveDevice === 'gpu'
        ? `Docker PP-StructureV3 GPU ready at ${urls.baseUrl}${gpuSuffix}`
        : `Docker PP-StructureV3 ready at ${urls.baseUrl}`;

    return {
      configured: true,
      explicit: urls.explicit,
      healthy: true,
      reachable: true,
      httpStatus: res.status,
      authError: false,
      endpoint: urls.parseUrl,
      baseUrl: urls.baseUrl,
      isRemote,
      device: effectiveDevice,
      gpuAvailable,
      gpuName,
      recommendedBatchSize,
      maxConcurrency,
      authRequired,
      serviceVersion: serviceVersion ?? '3.0.0-docker',
      capabilities: {
        layout: body?.capabilities?.layout ?? true,
        tableMarkdown: body?.capabilities?.tableMarkdown ?? true,
        formulaLatex: body?.capabilities?.formulaLatex ?? true,
        figureCrop: body?.capabilities?.figureCrop ?? true,
        page1CoverFilter: body?.capabilities?.page1CoverFilter ?? true,
      },
      statusText,
    };
  } catch {
    return {
      configured: true,
      explicit: urls.explicit,
      healthy: false,
      reachable: false,
      httpStatus: null,
      authError: false,
      endpoint: null,
      baseUrl: urls.baseUrl,
      isRemote,
      device: 'cpu',
      gpuAvailable: false,
      gpuName: null,
      recommendedBatchSize: DEFAULT_PP_STRUCTURE_BATCH_SIZE,
      maxConcurrency: 1,
      authRequired: auth.hasToken,
      capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
      statusText: 'Built-in local PDF parser active (Docker PP-StructureV3 container not running).',
    };
  } finally {
    clearTimeout(timer);
  }
}

function isGlobalHostCliVisionDisabled(env: Record<string, string | undefined>): boolean {
  const hostVisionFlag = (env.FIELDNOTES_HOST_CLI_VISION ?? '').trim().toLowerCase();
  return DISABLED_ENDPOINT_VALUES.has(hostVisionFlag);
}

/**
 * Whether the host CLI vision channel is switched off.
 *
 * - `FIELDNOTES_HOST_CLI_VISION=disabled` is the GLOBAL channel switch: it disables the
 *   channel for everyone, including callers with an explicit `harnessId`.
 * - `FIELDNOTES_VISION_CLI_HARNESS=disabled` is only the priority-2 environment lock: an
 *   explicit `harnessId` hard pin (priority 1) pierces it.
 */
function isHostCliVisionDisabled(
  env: Record<string, string | undefined>,
  explicitHarnessId?: CliHarnessId | null,
): boolean {
  if (isGlobalHostCliVisionDisabled(env)) return true;
  if (explicitHarnessId) return false;
  const visionHarnessFlag = (env.FIELDNOTES_VISION_CLI_HARNESS ?? '').trim().toLowerCase();
  return DISABLED_ENDPOINT_VALUES.has(visionHarnessFlag);
}

function buildDisabledHostCliVisionStatus(): HostCliVisionStatus {
  return {
    available: false,
    ready: false,
    disabled: true,
    selectedHarness: null,
    selectedProtocol: null,
    pinnedHarness: null,
    harnesses: [],
    renderers: {
      pdftoppm: null,
      pymupdf: false,
      gs: null,
      preferredBackend: 'pure_js_fallback',
    },
    statusText: 'Host CLI vision disabled.',
  };
}

function buildEffectiveEnvForHostCliProbe(
  env: Record<string, string | undefined>,
  cliOpts?: CliHarnessOptions,
): Record<string, string | undefined> {
  const hasExplicitPath = Object.prototype.hasOwnProperty.call(env, 'PATH');
  const hasExplicitCliPaths = Boolean(
    cliOpts?.codexPath ||
      cliOpts?.agyPath ||
      cliOpts?.piPath ||
      cliOpts?.claudePath ||
      cliOpts?.dshPath ||
      env.FIELDNOTES_VISION_CLI_HARNESS ||
      env.FIELDNOTES_CLI_HARNESS,
  );
  if (env !== process.env && !hasExplicitPath && !hasExplicitCliPaths) {
    return { ...env, PATH: '' };
  }
  return env;
}

const HOST_CLI_VISION_CACHE_TTL_MS = 10_000;

interface HostCliVisionRawCacheEntry {
  epoch: number;
  expiresAt: number;
  /**
   * When the PDF rasterizer availability inside `value` was actually probed. It has its
   * own lifetime: reusing the renderers for a newer CLI list must never extend it.
   */
  renderersExpiresAt?: number;
  /**
   * hq#18 R3 P1-2/P1-3: the REAL sampling moment of `value.harnesses`. `expiresAt`
   * always counts from this timestamp (never renewed by a consumer reading an old
   * list), and a late-finishing older probe round may never replace an entry whose
   * list was sampled NEWER.
   */
  harnessesCapturedAtMs?: number;
  value?: HostCliVisionRawProbe;
  inflight?: Promise<HostCliVisionRawProbe>;
}

// The cache holds the RAW probe (installed/ready harnesses + rasterizers) only. The
// selection policy (explicit pin > env pin > Sidekick-selected CLI > ...) is applied
// per request on top of it, so the preference is never part of a stale cached verdict.
const hostCliVisionStatusCache = new Map<string, HostCliVisionRawCacheEntry>();
let hostCliVisionCacheEpoch = 0;

/**
 * Drops every cached host-CLI-vision probe and bumps the cache epoch so that probes
 * still in flight can never write their (now outdated) result back. Call on binding
 * / preference changes and whenever a fresh probe round is known to differ.
 */
export function invalidateHostCliVisionStatusCache(): void {
  hostCliVisionCacheEpoch += 1;
  hostCliVisionStatusCache.clear();
}

/** Current cache generation (bumped by every invalidation); see `precomputedGeneration`. */
export function getHostCliVisionCacheGeneration(): number {
  return hostCliVisionCacheEpoch;
}

function hostCliVisionRawCacheKey(
  effectiveEnv: Record<string, string | undefined>,
  cliOpts?: CliHarnessOptions,
): string {
  return [
    effectiveEnv.PATH ?? '',
    effectiveEnv.HOME ?? '',
    effectiveEnv.FIELDNOTES_CLI_HARNESS ?? '',
    effectiveEnv.FIELDNOTES_VISION_CLI_HARNESS ?? '',
    effectiveEnv.FIELDNOTES_HOST_CLI_VISION ?? '',
    effectiveEnv.FIELDNOTES_VISION_BATCH_PAGES ?? '',
    effectiveEnv.FIELDNOTES_VISION_CONCURRENCY ?? '',
    cliOpts?.codexPath ?? '',
    cliOpts?.agyPath ?? '',
    cliOpts?.piPath ?? '',
    cliOpts?.claudePath ?? '',
    cliOpts?.dshPath ?? '',
  ].join('||');
}

async function getHostCliVisionRaw(
  effectiveEnv: Record<string, string | undefined>,
  cliOpts?: CliHarnessOptions,
  precomputed?: {
    harnesses: ReadonlyArray<CliHarnessStatus>;
    /** Cache generation the list was captured under (see `invalidateHostCliVisionStatusCache`). */
    generation?: number;
    /** hq#18 R3 P1-2: the REAL sampling moment of `harnesses` (model-router probe). */
    capturedAtMs?: number;
  },
): Promise<HostCliVisionRawProbe> {
  const cacheKey = hostCliVisionRawCacheKey(effectiveEnv, cliOpts);
  const epoch = hostCliVisionCacheEpoch;
  const now = Date.now();
  const cached = hostCliVisionStatusCache.get(cacheKey);
  const reusable = cached && cached.epoch === epoch ? cached : undefined;

  // A list captured before the latest invalidation (a binding changed in between) must
  // neither be published into the newer cache nor answer for it: probe afresh instead.
  const captured =
    precomputed &&
    (precomputed.generation === undefined || precomputed.generation === epoch)
      ? precomputed
      : undefined;
  // hq#18 R3 P1-2: a list from the (up to 15s old) model-router cache is NOT a fresh
  // vision probe. Once it is older than the vision TTL it must never answer for a new
  // round: a real probe runs instead.
  const capturedAtMs = captured?.capturedAtMs;
  const withinVisionTtl =
    capturedAtMs === undefined || now - capturedAtMs < HOST_CLI_VISION_CACHE_TTL_MS;
  // hq#18 R3 P1-3: a late-finishing OLDER probe round (same config epoch) may never
  // replace - or overwrite - the vision cache entry published by a NEWER round.
  const notOlderThanCached =
    capturedAtMs === undefined ||
    reusable?.harnessesCapturedAtMs === undefined ||
    capturedAtMs >= reusable.harnessesCapturedAtMs;
  const usablePrecomputed =
    captured && withinVisionTtl && notOlderThanCached ? captured : undefined;

  if (!usablePrecomputed) {
    if (reusable?.value && reusable.expiresAt > now) {
      // hq#18 R3 P2-2: the CLI list may still be fresh while the rasterizer
      // availability already expired: re-probe ONLY the renderers and keep the fresh
      // CLI list instead of silently reusing the expired renderers.
      const renderersExpiry = reusable.renderersExpiresAt ?? reusable.expiresAt;
      const cachedValue = reusable.value;
      if (reusable.inflight) return reusable.inflight;
      if (renderersExpiry > now) return cachedValue;
      return refreshHostCliVisionRenderers(
        cacheKey,
        epoch,
        reusable,
        cachedValue.harnesses,
        effectiveEnv,
      );
    }
    if (reusable?.inflight) return reusable.inflight;
  }

  // A same-round harness list (model router probe) replaces whatever was cached. The
  // rasterizer availability is reused only inside ITS OWN original lifetime.
  const reuseRenderers =
    usablePrecomputed !== undefined &&
    reusable?.value !== undefined &&
    (reusable.renderersExpiresAt ?? reusable.expiresAt) > now;
  const probe = probeHostCliVisionRaw(effectiveEnv, cliOpts, {
    ...(usablePrecomputed ? { precomputedHarnesses: usablePrecomputed.harnesses } : {}),
    ...(reuseRenderers ? { precomputedRenderers: reusable!.value!.renderers } : {}),
  });
  // hq#18 R3 P1-2: the cache lifetime ALWAYS counts from the moment the harness list
  // was sampled - never renewed by `now` when an old list is consumed.
  const harnessesCapturedAtMs = usablePrecomputed
    ? (usablePrecomputed.capturedAtMs ?? now)
    : now;
  const expiresAt = harnessesCapturedAtMs + HOST_CLI_VISION_CACHE_TTL_MS;
  const renderersExpiresAt = reuseRenderers
    ? (reusable!.renderersExpiresAt ?? reusable!.expiresAt)
    : now + HOST_CLI_VISION_CACHE_TTL_MS;
  const entry: HostCliVisionRawCacheEntry = {
    epoch,
    expiresAt,
    renderersExpiresAt,
    harnessesCapturedAtMs,
    inflight: probe,
  };
  hostCliVisionStatusCache.set(cacheKey, entry);
  try {
    const value = await probe;
    // Only the newest entry of the current epoch may publish its result.
    if (
      hostCliVisionCacheEpoch === epoch &&
      hostCliVisionStatusCache.get(cacheKey) === entry
    ) {
      hostCliVisionStatusCache.set(cacheKey, {
        epoch,
        expiresAt,
        renderersExpiresAt,
        harnessesCapturedAtMs,
        value,
      });
    }
    return value;
  } catch (err) {
    if (hostCliVisionStatusCache.get(cacheKey) === entry) {
      hostCliVisionStatusCache.delete(cacheKey);
    }
    throw err;
  }
}

/**
 * hq#18 R3 P2-2: re-probes ONLY the PDF rasterizer availability while the cached CLI
 * harness list is still inside its own lifetime. The CLI list keeps its ORIGINAL
 * sampled expiry; only `renderers` and `renderersExpiresAt` are refreshed.
 */
async function refreshHostCliVisionRenderers(
  cacheKey: string,
  epoch: number,
  base: HostCliVisionRawCacheEntry,
  baseHarnesses: HostCliVisionRawProbe['harnesses'],
  effectiveEnv: Record<string, string | undefined>,
): Promise<HostCliVisionRawProbe> {
  const refresh = (async (): Promise<HostCliVisionRawProbe> => {
    const renderers = await detectAvailablePdfRenderers(effectiveEnv);
    const value: HostCliVisionRawProbe = { harnesses: baseHarnesses, renderers };
    if (
      hostCliVisionCacheEpoch === epoch &&
      hostCliVisionStatusCache.get(cacheKey) === base
    ) {
      hostCliVisionStatusCache.set(cacheKey, {
        epoch,
        // The CLI list keeps its original sampled lifetime; only the renderer
        // availability gets a fresh one.
        expiresAt: base.expiresAt,
        renderersExpiresAt: Date.now() + HOST_CLI_VISION_CACHE_TTL_MS,
        harnessesCapturedAtMs: base.harnessesCapturedAtMs,
        value,
      });
    }
    return value;
  })();
  // Coalesce concurrent callers onto this renderer re-probe.
  if (hostCliVisionStatusCache.get(cacheKey) === base) {
    base.inflight = refresh;
  }
  return refresh;
}

interface HostCliVisionStatusRequest {
  /** Soft preference (usually the Sidekick-selected CLI). `undefined` = none provided. */
  preferredCliHarnessId?: CliHarnessId | null;
  /** Explicit hard pin; pierces `FIELDNOTES_VISION_CLI_HARNESS` (but not the global switch). */
  explicitHarnessId?: CliHarnessId | null;
  /** Already-probed harness statuses of the same probe round: no CLI is probed again. */
  precomputedHarnesses?: ReadonlyArray<CliHarnessStatus>;
  /** Cache generation `precomputedHarnesses` was captured under. */
  precomputedGeneration?: number;
  /** hq#18 R3 P1-2: the REAL sampling moment of `precomputedHarnesses`. */
  precomputedHarnessesCheckedAtMs?: number;
}

async function getCachedHostCliVisionStatus(
  env: Record<string, string | undefined>,
  cliOpts?: CliHarnessOptions,
  request?: HostCliVisionStatusRequest,
): Promise<HostCliVisionStatus> {
  const explicitHarnessId = request?.explicitHarnessId ?? undefined;
  if (isHostCliVisionDisabled(env, explicitHarnessId)) {
    return buildDisabledHostCliVisionStatus();
  }
  const effectiveEnv = buildEffectiveEnvForHostCliProbe(env, cliOpts);
  const raw = await getHostCliVisionRaw(
    effectiveEnv,
    cliOpts,
    request?.precomputedHarnesses
      ? {
          harnesses: request.precomputedHarnesses,
          ...(request.precomputedGeneration !== undefined
            ? { generation: request.precomputedGeneration }
            : {}),
          ...(request.precomputedHarnessesCheckedAtMs !== undefined
            ? { capturedAtMs: request.precomputedHarnessesCheckedAtMs }
            : {}),
        }
      : undefined,
  );
  return deriveHostCliVisionStatus(
    raw,
    effectiveEnv,
    request?.preferredCliHarnessId,
    explicitHarnessId,
  );
}

export interface UnifiedParserStatusOptions {
  cliHarnessOptions?: CliHarnessOptions;
  localVlmFetchFn?: typeof fetch;
  multimodalConfigured?: boolean;
  multimodalProviderLabel?: string | null;
  multimodalIsRemote?: boolean;
  /**
   * hq#18: soft host-CLI-vision preference (usually the CLI currently selected
   * in Sidekick). Applied below hard pins (`FIELDNOTES_VISION_CLI_HARNESS` /
   * explicit harnessId) but above `FIELDNOTES_CLI_HARNESS` and the static
   * priority list; also invalidates the 10s status cache per value.
   */
  preferredCliHarnessId?: CliHarnessId | null;
  /**
   * hq#18: CLI harness statuses already probed in the SAME round (model router).
   * Host CLI vision then reuses them instead of probing every CLI again.
   */
  precomputedCliHarnesses?: ReadonlyArray<CliHarnessStatus>;
  /** Cache generation `precomputedCliHarnesses` was captured under. */
  precomputedGeneration?: number;
  /** hq#18 R3 P1-2: the REAL sampling moment of `precomputedCliHarnesses`. */
  precomputedCliHarnessesCheckedAtMs?: number;
}

const LOOPBACK_ENDPOINT_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/**
 * The ONE definition of the multimodal_ingest plan metadata. `/api/models/status`,
 * `/api/parsers/status` and the model router all derive `plannedRoute` from it, so
 * `isGuaranteedOffline` / `mayUseRemoteModel` / the provider label can never disagree.
 */
export function buildMultimodalPlanContext(slot: {
  configured: boolean;
  providerLabel?: string | null;
  baseUrl?: string | null;
}): { configured: boolean; providerLabel: string | null; isRemote: boolean } {
  const endpoint = slot.baseUrl?.trim() || null;
  const isLocal = endpoint ? LOOPBACK_ENDPOINT_RE.test(endpoint) : false;
  return {
    configured: slot.configured,
    providerLabel: slot.providerLabel ?? null,
    isRemote: slot.configured ? !isLocal : false,
  };
}

export function computePlannedParserRoute(
  status: Pick<
    ParserServiceStatus,
    'mode' | 'endpoint' | 'requestedAccelerator' | 'activeAccelerator' | 'channels'
  >,
  multimodal?: {
    configured?: boolean;
    providerLabel?: string | null;
    isRemote?: boolean;
  },
): NonNullable<ParserServiceStatus['plannedRoute']> {
  const acc = status.activeAccelerator;
  if (acc === 'pp_structure_remote' || status.mode === 'pp_structure_v3_remote') {
    return {
      mode: 'pp_structure_v3_remote',
      isGuaranteedOffline: false,
      mayUseRemoteModel: true,
      label: 'PP-StructureV3 Remote',
      reason: 'Documents are routed to the configured remote PP-StructureV3 server.',
    };
  }
  if (acc === 'pp_structure_gpu' || status.mode === 'pp_structure_v3_gpu') {
    return {
      mode: 'pp_structure_v3_gpu',
      isGuaranteedOffline: true,
      mayUseRemoteModel: false,
      label: 'PP-StructureV3 Local (GPU)',
      reason: 'Runs locally via Docker PP-StructureV3 GPU acceleration.',
    };
  }
  if (acc === 'pp_structure_cpu') {
    return {
      mode: 'pp_structure_v3_docker',
      isGuaranteedOffline: true,
      mayUseRemoteModel: false,
      label: 'PP-StructureV3 Local (Docker CPU)',
      reason: 'Runs locally via Docker PP-StructureV3 CPU service.',
    };
  }
  if (acc === 'local_vlm' || status.mode === 'local_vlm_openai') {
    const endpoint = status.channels?.localVlm?.endpoint ?? status.endpoint ?? '';
    const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
      endpoint.trim(),
    );
    return {
      mode: 'local_vlm_openai',
      isGuaranteedOffline: isLoopback,
      mayUseRemoteModel: !isLoopback,
      label: isLoopback ? 'Local VLM (Offline)' : 'OpenAI-Compatible VLM',
      reason: isLoopback
        ? 'Runs locally via loopback OpenAI-compatible vision endpoint.'
        : 'Uses configured non-loopback OpenAI-compatible vision endpoint.',
    };
  }
  if (acc === 'host_cli_vision' || status.mode === 'host_cli_vision') {
    return {
      mode: 'host_cli_vision',
      isGuaranteedOffline: false,
      mayUseRemoteModel: true,
      label: 'Host CLI Vision',
      reason: 'Uses the selected host CLI assistant for visual PDF extraction.',
    };
  }

  const usesMultimodalFallback =
    Boolean(multimodal?.configured) && status.requestedAccelerator !== 'builtin';
  if (usesMultimodalFallback) {
    const isRemote = multimodal?.isRemote !== false;
    return {
      mode: 'builtin_local',
      isGuaranteedOffline: !isRemote,
      mayUseRemoteModel: isRemote,
      label: multimodal?.providerLabel
        ? `Local Layout + ${multimodal.providerLabel}`
        : 'Local Layout + Multimodal VLM',
      reason:
        'Built-in PDF layout will be enriched with the configured multimodal model when needed.',
    };
  }

  return {
    mode: 'builtin_local',
    isGuaranteedOffline: true,
    mayUseRemoteModel: false,
    label: 'Built-in Local Parser (Offline)',
    reason: 'Uses local pdfjs-dist layout extraction with zero remote API calls.',
  };
}

/**
 * Returns the unified `ParserServiceStatus` across all 4 acceleration channels
 * (`PP-StructureV3` CPU/GPU/Remote, `Local VLM`, `Host CLI Vision`, and `Built-in Local`)
 * while preserving 100% backward compatibility with existing `mode` assertions.
 */
export async function getUnifiedParserServiceStatus(
  env: Record<string, string | undefined> = process.env,
  opts?: UnifiedParserStatusOptions,
): Promise<ParserServiceStatus> {
  const requestedAccelerator = resolveParserAcceleratorMode(env);
  const probeErrors: string[] = [];

  const [ppSettled, vlmSettled, cliSettled] = await Promise.allSettled([
    probePPStructureHealth(env),
    getLocalVlmStatus(env, opts?.localVlmFetchFn),
    getCachedHostCliVisionStatus(env, opts?.cliHarnessOptions, {
      preferredCliHarnessId: opts?.preferredCliHarnessId,
      ...(opts?.precomputedCliHarnesses
        ? {
            precomputedHarnesses: opts.precomputedCliHarnesses,
            ...(opts.precomputedGeneration !== undefined
              ? { precomputedGeneration: opts.precomputedGeneration }
              : {}),
            ...(opts.precomputedCliHarnessesCheckedAtMs !== undefined
              ? { precomputedHarnessesCheckedAtMs: opts.precomputedCliHarnessesCheckedAtMs }
              : {}),
          }
        : {}),
    }),
  ]);

  const ppUrls = resolveConfiguredPPStructureUrls(env);
  const ppProbe: PPStructureProbeResult =
    ppSettled.status === 'fulfilled'
      ? ppSettled.value
      : (() => {
          const msg = redactParserSecrets(
            ppSettled.reason instanceof Error
              ? ppSettled.reason.message
              : String(ppSettled.reason),
            env,
          );
          probeErrors.push(`PP-StructureV3 probe failed: ${msg}`);
          return {
            configured: !ppUrls.disabled,
            explicit: ppUrls.explicit,
            healthy: false,
            reachable: false,
            httpStatus: null,
            authError: false,
            endpoint: null,
            baseUrl: ppUrls.baseUrl,
            isRemote: false,
            device: 'cpu',
            gpuAvailable: false,
            gpuName: null,
            recommendedBatchSize: DEFAULT_PP_STRUCTURE_BATCH_SIZE,
            maxConcurrency: 1,
            authRequired: false,
            capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
            statusText: `PP-StructureV3 probe failed: ${msg}`,
          };
        })();

  const localVlm: Awaited<ReturnType<typeof getLocalVlmStatus>> =
    vlmSettled.status === 'fulfilled'
      ? vlmSettled.value
      : (() => {
          const msg = redactParserSecrets(
            vlmSettled.reason instanceof Error
              ? vlmSettled.reason.message
              : String(vlmSettled.reason),
            env,
          );
          probeErrors.push(`Local VLM probe failed: ${msg}`);
          return {
            configured: Boolean((env.FIELDNOTES_LOCAL_VLM_URL ?? '').trim()),
            healthy: false,
            reachable: false,
            endpoint: (env.FIELDNOTES_LOCAL_VLM_URL ?? '').trim() || null,
            model: null,
            availableModels: [],
            statusText: `Local VLM probe failed: ${msg}`,
          };
        })();

  const hostCliDisabled = isHostCliVisionDisabled(env);
  const hostCli: HostCliVisionStatus =
    cliSettled.status === 'fulfilled'
      ? cliSettled.value
      : (() => {
          const msg = redactParserSecrets(
            cliSettled.reason instanceof Error
              ? cliSettled.reason.message
              : String(cliSettled.reason),
            env,
          );
          probeErrors.push(`Host CLI vision probe failed: ${msg}`);
          return {
            available: false,
            disabled: hostCliDisabled,
            pinnedHarness: null,
            ready: false,
            selectedHarness: null,
            selectedProtocol: null,
            harnesses: [],
            renderers: {
              pdftoppm: null,
              pymupdf: false,
              gs: null,
              preferredBackend: 'pure_js_fallback',
            },
            statusText: `Host CLI vision probe failed: ${msg}`,
          };
        })();

  if (ppProbe.authError || (ppProbe.explicit && !ppProbe.healthy)) {
    probeErrors.push(ppProbe.statusText);
  }
  if (localVlm.configured && !localVlm.healthy) {
    probeErrors.push(localVlm.statusText);
  }
  const probeError =
    probeErrors.length > 0 ? Array.from(new Set(probeErrors)).join(' | ') : null;

  const hostCliReady = !hostCliDisabled && hostCli.ready;

  const channels: ParserServiceChannels = {
    ppStructure: {
      configured: ppProbe.configured,
      healthy: ppProbe.healthy,
      reachable: ppProbe.reachable,
      endpoint: ppProbe.endpoint,
      isRemote: ppProbe.isRemote,
      device: ppProbe.device,
      gpuAvailable: ppProbe.gpuAvailable,
      gpuName: ppProbe.gpuName,
      recommendedBatchSize: ppProbe.recommendedBatchSize,
      maxConcurrency: ppProbe.maxConcurrency,
      authRequired: ppProbe.authRequired,
      statusText: ppProbe.statusText,
    },
    localVlm: {
      configured: localVlm.configured,
      healthy: localVlm.healthy,
      reachable: localVlm.reachable,
      endpoint: localVlm.endpoint,
      model: localVlm.model,
      availableModels: localVlm.availableModels,
      statusText: localVlm.statusText,
    },
    hostCliVision: {
      ready: hostCliReady,
      // The soft preference this snapshot was derived from (`null` = none selected,
      // absent = not provided). Callers compare it with the live Sidekick CLI to
      // decide whether the snapshot is current - never `selectedHarness`, which may
      // legitimately differ (hard pin, offline soft fallback).
      ...(opts !== undefined &&
      Object.prototype.hasOwnProperty.call(opts, 'preferredCliHarnessId') &&
      opts.preferredCliHarnessId !== undefined
        ? { preferredHarness: opts.preferredCliHarnessId }
        : {}),
      selectedHarness: hostCliDisabled ? null : hostCli.selectedHarness,
      protocol: hostCliDisabled ? null : hostCli.selectedProtocol,
      rasterizerBackend: hostCli.renderers.preferredBackend,
      availableHarnesses: hostCliDisabled
        ? []
        : hostCli.harnesses.filter((h) => h.ready).map((h) => h.id),
      ...(!hostCliDisabled && hostCli.defaultBatchPages !== undefined
        ? { defaultBatchPages: hostCli.defaultBatchPages }
        : {}),
      ...(!hostCliDisabled && hostCli.defaultConcurrency !== undefined
        ? { defaultConcurrency: hostCli.defaultConcurrency }
        : {}),
      statusText: hostCliDisabled ? 'Host CLI vision disabled.' : hostCli.statusText,
    },
    builtin: {
      ready: true,
      statusText: 'Built-in local pdfjs-dist XY-cut layout parser ready.',
    },
  };

  const ppActiveKind: Exclude<ParserAcceleratorMode, 'auto'> = ppProbe.isRemote
    ? 'pp_structure_remote'
    : ppProbe.device === 'gpu' || ppProbe.gpuAvailable
      ? 'pp_structure_gpu'
      : 'pp_structure_cpu';

  const availableAccelerators: Array<Exclude<ParserAcceleratorMode, 'auto'>> = [];
  if (ppProbe.healthy) {
    availableAccelerators.push(ppActiveKind);
  }
  if (localVlm.configured && localVlm.healthy) {
    availableAccelerators.push('local_vlm');
  }
  if (hostCliReady) {
    availableAccelerators.push('host_cli_vision');
  }
  availableAccelerators.push('builtin');

  let activeAccelerator: Exclude<ParserAcceleratorMode, 'auto'> = 'builtin';
  switch (requestedAccelerator) {
    case 'builtin':
      activeAccelerator = 'builtin';
      break;
    case 'pp_structure_gpu':
      activeAccelerator = ppProbe.healthy ? ppActiveKind : 'builtin';
      break;
    case 'pp_structure_remote':
      activeAccelerator = ppProbe.healthy ? 'pp_structure_remote' : 'builtin';
      break;
    case 'pp_structure_cpu':
      activeAccelerator = ppProbe.healthy ? ppActiveKind : 'builtin';
      break;
    case 'local_vlm':
      activeAccelerator =
        localVlm.configured && localVlm.healthy
          ? 'local_vlm'
          : ppProbe.healthy
            ? ppActiveKind
            : 'builtin';
      break;
    case 'host_cli_vision':
      activeAccelerator = hostCliReady
        ? 'host_cli_vision'
        : ppProbe.healthy
          ? ppActiveKind
          : 'builtin';
      break;
    case 'auto':
    default:
      if (ppProbe.healthy && (ppProbe.device === 'gpu' || ppProbe.gpuAvailable)) {
        activeAccelerator = ppActiveKind;
      } else if (localVlm.configured && localVlm.healthy) {
        activeAccelerator = 'local_vlm';
      } else if (ppProbe.healthy) {
        activeAccelerator = ppActiveKind;
      } else if (hostCliReady && !opts?.multimodalConfigured) {
        // parse() skips host CLI vision in auto mode once a multimodal_ingest slot is
        // configured (the built-in layout + hybrid VLM path takes over), so the plan
        // must not announce the CLI channel in that case. Its readiness stays visible
        // in `channels.hostCliVision` / `availableAccelerators`.
        activeAccelerator = 'host_cli_vision';
      } else {
        activeAccelerator = 'builtin';
      }
      break;
  }

  const multimodalCtx = {
    configured: opts?.multimodalConfigured,
    providerLabel: opts?.multimodalProviderLabel,
    isRemote: opts?.multimodalIsRemote,
  };

  if (
    activeAccelerator === 'pp_structure_gpu' ||
    activeAccelerator === 'pp_structure_remote' ||
    activeAccelerator === 'pp_structure_cpu'
  ) {
    const statusObj: ParserServiceStatus = {
      mode: 'pp_structure_v3_docker',
      endpoint: ppProbe.endpoint,
      healthy: true,
      reachable: true,
      serviceVersion: ppProbe.serviceVersion,
      capabilities: ppProbe.capabilities,
      statusText: ppProbe.statusText,
      requestedAccelerator,
      activeAccelerator,
      device: ppProbe.device,
      gpuAvailable: ppProbe.gpuAvailable,
      gpuName: ppProbe.gpuName,
      recommendedBatchSize: ppProbe.recommendedBatchSize,
      maxConcurrency: ppProbe.maxConcurrency,
      authRequired: ppProbe.authRequired,
      channels,
      availableAccelerators,
      probeError,
    };
    statusObj.plannedRoute = computePlannedParserRoute(statusObj, multimodalCtx);
    return statusObj;
  }

  if (activeAccelerator === 'local_vlm') {
    const statusObj: ParserServiceStatus = {
      mode: 'local_vlm_openai',
      endpoint: localVlm.endpoint,
      healthy: true,
      reachable: true,
      capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
      statusText: localVlm.statusText,
      requestedAccelerator,
      activeAccelerator: 'local_vlm',
      device: 'vlm',
      gpuAvailable: false,
      gpuName: null,
      authRequired: Boolean((env.FIELDNOTES_LOCAL_VLM_API_KEY ?? '').trim()),
      channels,
      availableAccelerators,
      probeError,
    };
    statusObj.plannedRoute = computePlannedParserRoute(statusObj, multimodalCtx);
    return statusObj;
  }

  if (activeAccelerator === 'host_cli_vision') {
    const statusObj: ParserServiceStatus = {
      mode: 'host_cli_vision',
      endpoint: null,
      healthy: true,
      reachable: true,
      capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
      statusText: channels.hostCliVision!.statusText,
      requestedAccelerator,
      activeAccelerator: 'host_cli_vision',
      device: 'cli_vision',
      gpuAvailable: false,
      gpuName: null,
      ...(hostCli.defaultBatchPages !== undefined
        ? { recommendedBatchSize: hostCli.defaultBatchPages }
        : {}),
      ...(hostCli.defaultConcurrency !== undefined
        ? { maxConcurrency: hostCli.defaultConcurrency }
        : {}),
      authRequired: false,
      channels,
      availableAccelerators,
      probeError,
    };
    statusObj.plannedRoute = computePlannedParserRoute(statusObj, multimodalCtx);
    return statusObj;
  }

  const builtinStatus: ParserServiceStatus = {
    mode: 'builtin_local',
    endpoint: ppProbe.reachable ? ppProbe.endpoint : null,
    healthy: false,
    reachable: ppProbe.reachable,
    ...(ppProbe.serviceVersion ? { serviceVersion: ppProbe.serviceVersion } : {}),
    capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES },
    statusText: ppProbe.statusText,
    requestedAccelerator,
    activeAccelerator: 'builtin',
    device: 'builtin',
    gpuAvailable: ppProbe.gpuAvailable,
    gpuName: ppProbe.gpuName,
    recommendedBatchSize: ppProbe.recommendedBatchSize,
    maxConcurrency: ppProbe.maxConcurrency,
    authRequired: ppProbe.authRequired,
    channels,
    availableAccelerators,
    probeError,
  };
  builtinStatus.plannedRoute = computePlannedParserRoute(builtinStatus, multimodalCtx);
  return builtinStatus;
}

/**
 * Probes the configured or local turnkey Docker `PP-StructureV3` service `/health` endpoint
 * and returns the enriched unified `ParserServiceStatus` (2_500ms timeout; skips network probe when disabled via env).
 */
export async function getPPStructureServiceStatus(
  env: Record<string, string | undefined> = process.env,
  opts?: UnifiedParserStatusOptions,
): Promise<ParserServiceStatus> {
  return getUnifiedParserServiceStatus(env, opts);
}

export interface RemotePPStructureResult {
  blocks: PPStructureLayoutBlock[];
  numPages: number | null;
  provenance: 'pp_structure_v3_docker';
  device: 'gpu' | 'cpu';
  isRemote: boolean;
  batchSizeUsed: number;
  concurrencyUsed: number;
  elapsedMs: number;
}

export interface RemotePPStructureCallOptions {
  preProbedHealth?: PPStructureProbeResult;
  onFailure?: (reason: string) => void;
}

interface RemoteLayoutBlockItem {
  block_label?: string;
  block_content?: string;
  block_bbox?: number[];
  block_order?: number | null;
  crop_uri?: string;
  cropUri?: string;
  markdown_table?: string;
  markdownTable?: string;
  latex?: string;
  figure_caption?: string;
  figureCaption?: string;
}

interface RemoteLayoutPageEntry {
  pageNo?: number;
  prunedResult?: {
    width?: number;
    height?: number;
    parsing_res_list?: RemoteLayoutBlockItem[];
  };
}

interface RemoteLayoutParsingResponse {
  ok?: boolean;
  totalPages?: number;
  parsedPages?: number[];
  provenance?: string;
  result?: {
    layoutParsingResults?: RemoteLayoutPageEntry[];
  };
}

function parseOptionalPositiveInt(raw: string | undefined): number | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 1) return null;
  return Math.floor(num);
}

/**
 * Tier-1 Local Docker or Remote PaddleX 3.0 `PP-StructureV3` HTTP Client.
 * Auto-probes `/health` (with optional Bearer Token authentication), upgrades batch size & bounded
 * worker-pool concurrency when GPU telemetry is detected, preserves exact ascending page order,
 * maps figure crops, Markdown tables, and LaTeX formulas, filters Page 1 cover/logo thumbnails
 * and prose formulas, and redacts authentication tokens from all logs and diagnostics.
 */
export async function tryRemotePaddleXPStructureV3(
  input: ModalityParseInput,
  ctx: ModalityParserContext,
  env: Record<string, string | undefined> = process.env,
  opts?: RemotePPStructureCallOptions,
): Promise<RemotePPStructureResult | null> {
  const startedAt = Date.now();
  if (!input.buffer || input.buffer.byteLength === 0) return null;

  const urls = resolveConfiguredPPStructureUrls(env);
  if (urls.disabled) {
    opts?.onFailure?.('PP-StructureV3 endpoint disabled.');
    return null;
  }

  const health = opts?.preProbedHealth ?? (await probePPStructureHealth(env));
  if (health.authError) {
    opts?.onFailure?.(redactParserSecrets(health.statusText, env));
    return null;
  }
  if (!health.reachable) {
    opts?.onFailure?.(redactParserSecrets(health.statusText, env));
    return null;
  }
  const allowExplicitLegacyNoHealth = urls.explicit && health.httpStatus === 404;
  if (!health.healthy && !allowExplicitLegacyNoHealth) {
    opts?.onFailure?.(redactParserSecrets(health.statusText, env));
    return null;
  }

  const targetUrl = health.endpoint ?? urls.parseUrl;
  if (!targetUrl) {
    opts?.onFailure?.('PP-StructureV3 endpoint unavailable.');
    return null;
  }

  const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
  const isImage = modality === 'image';
  const fileType = isImage ? 1 : 0;

  const timeoutRaw = Number(env.FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 1_000
      ? Math.floor(timeoutRaw)
      : DEFAULT_PP_STRUCTURE_TIMEOUT_MS;

  const isGpu = health.healthy && (health.device === 'gpu' || health.gpuAvailable === true);

  const explicitBatchSize = parseOptionalPositiveInt(env.FIELDNOTES_PP_STRUCTURE_BATCH_SIZE);
  const batchSize =
    explicitBatchSize !== null
      ? Math.min(24, explicitBatchSize)
      : isGpu
        ? Math.min(24, Math.max(6, health.recommendedBatchSize ?? 6))
        : DEFAULT_PP_STRUCTURE_BATCH_SIZE;

  const explicitConcurrency = parseOptionalPositiveInt(env.FIELDNOTES_PP_STRUCTURE_CONCURRENCY);
  const concurrency =
    explicitConcurrency !== null
      ? Math.min(6, Math.max(1, explicitConcurrency))
      : isGpu
        ? Math.min(4, Math.max(2, health.maxConcurrency ?? 2))
        : 1;

  const serviceLabel = health.isRemote
    ? 'remote PP-StructureV3'
    : isGpu
      ? 'GPU PP-StructureV3'
      : 'local PP-StructureV3';
  ctx.emitStep?.(`Calling ${serviceLabel} service for "${input.filename}"…`);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const auth = resolvePPStructureAuth(env);
  if (auth.authHeader) {
    headers.Authorization = auth.authHeader;
  }

  const fileBase64 = input.buffer.toString('base64');
  let lastBatchFailureReason: string | null = null;

  const fetchBatch = async (
    startPage?: number,
    endPage?: number,
  ): Promise<RemoteLayoutParsingResponse | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(
        Object.assign(
          new Error(`PP-StructureV3 batch timed out after ${timeoutMs}ms.`),
          { name: 'AbortError', code: 'ETIMEDOUT' },
        ),
      );
    }, timeoutMs);
    const pageRangeLabel =
      startPage !== undefined && endPage !== undefined
        ? `pages ${startPage}-${endPage}`
        : startPage !== undefined
          ? `page ${startPage}+`
          : 'full-document';
    try {
      const res = await postJsonWithNodeHttp({
        url: targetUrl,
        headers,
        body: JSON.stringify({
          file: fileBase64,
          fileType,
          ...(startPage !== undefined ? { startPage } : {}),
          ...(endPage !== undefined ? { endPage } : {}),
          useDocOrientationClassify: true,
          useDocUnwarping: false,
          useTextlineOrientation: true,
          useTableRecognition: true,
          useFormulaRecognition: true,
          useChartRecognition: true,
          useSealRecognition: true,
        }),
        timeoutMs,
        socketTimeoutMs: Math.max(timeoutMs, DEFAULT_PP_STRUCTURE_TIMEOUT_MS),
        signal: controller.signal,
      });
      if (!res.ok) {
        const rawSnippet = res.bodyText.replace(/\s+/g, ' ').trim().slice(0, 240);
        const safeSnippet = redactParserSecrets(rawSnippet, env);
        const detail = safeSnippet ? ` (${safeSnippet})` : '';
        const safeMsg = `PP-StructureV3 HTTP ${res.status} on ${pageRangeLabel}${detail}`;
        lastBatchFailureReason = safeMsg;
        console.warn(
          `[PP-StructureV3] HTTP ${res.status} from ${targetUrl} for "${input.filename}" [${pageRangeLabel}]${detail}`,
        );
        ctx.emitStep?.(
          `PP-StructureV3 returned HTTP ${res.status} for "${input.filename}" (${pageRangeLabel})${detail}; falling back cleanly…`,
        );
        return null;
      }
      return JSON.parse(res.bodyText) as RemoteLayoutParsingResponse;
    } catch (err) {
      const errMsg = redactParserSecrets(formatNetworkErrorDiagnostic(err), env);
      lastBatchFailureReason = `PP-StructureV3 request failed on ${pageRangeLabel}: ${errMsg}`;
      console.warn(
        `[PP-StructureV3] Request failed for ${targetUrl} on "${input.filename}" [${pageRangeLabel}]: ${errMsg}`,
      );
      ctx.emitStep?.(
        `PP-StructureV3 request failed for "${input.filename}" (${pageRangeLabel}): ${errMsg}; falling back cleanly…`,
      );
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  try {
    const allPages: Array<{ pageNo: number; entry: RemoteLayoutPageEntry; seq: number }> = [];
    let pageSeq = 0;
    let reportedTotalPages: number | null = null;

    const firstStart = isImage ? undefined : 1;
    const firstEnd = isImage ? undefined : batchSize;
    const firstJson = await fetchBatch(firstStart, firstEnd);
    const firstResults = firstJson?.result?.layoutParsingResults;
    if (!firstJson || !Array.isArray(firstResults) || firstResults.length === 0) {
      opts?.onFailure?.(
        lastBatchFailureReason ?? 'PP-StructureV3 returned empty layoutParsingResults.',
      );
      return null;
    }

    const extractBatchPageEntries = (
      json: RemoteLayoutParsingResponse,
      fallbackStartPage: number,
    ): { entries: Array<{ pageNo: number; entry: RemoteLayoutPageEntry }>; maxPageNo: number } => {
      const entries = json.result?.layoutParsingResults ?? [];
      const parsedPages = Array.isArray(json.parsedPages) ? json.parsedPages : null;
      let maxPageNo = fallbackStartPage - 1;
      const mapped: Array<{ pageNo: number; entry: RemoteLayoutPageEntry }> = [];
      entries.forEach((entry, idx) => {
        const pageNo =
          typeof entry.pageNo === 'number' && entry.pageNo >= 1
            ? entry.pageNo
            : parsedPages && typeof parsedPages[idx] === 'number' && parsedPages[idx]! >= 1
              ? parsedPages[idx]!
              : fallbackStartPage + idx;
        mapped.push({ pageNo, entry });
        if (pageNo > maxPageNo) maxPageNo = pageNo;
      });
      return { entries: mapped, maxPageNo };
    };

    if (typeof firstJson.totalPages === 'number' && firstJson.totalPages >= 1) {
      reportedTotalPages = firstJson.totalPages;
    }
    const firstExtracted = extractBatchPageEntries(firstJson, 1);
    for (const item of firstExtracted.entries) {
      allPages.push({ ...item, seq: pageSeq++ });
    }
    const lastPageCollected = firstExtracted.maxPageNo;

    // Continue fetching remaining page batches (with bounded worker-pool concurrency when concurrency >= 2)
    if (!isImage && reportedTotalPages !== null && reportedTotalPages > lastPageCollected) {
      const maxBatches = 80;
      const remainingRanges: Array<{ start: number; end: number }> = [];
      for (
        let s = lastPageCollected + 1;
        s <= reportedTotalPages && remainingRanges.length < maxBatches - 1;
        s += batchSize
      ) {
        remainingRanges.push({
          start: s,
          end: Math.min(reportedTotalPages, s + batchSize - 1),
        });
      }

      if (concurrency <= 1 || remainingRanges.length <= 1) {
        for (const range of remainingRanges) {
          ctx.emitStep?.(
            `Parsing pages ${range.start}–${range.end} of ${reportedTotalPages} via PP-StructureV3…`,
          );
          const batchJson = await fetchBatch(range.start, range.end);
          const batchResults = batchJson?.result?.layoutParsingResults;
          if (!batchJson || !Array.isArray(batchResults) || batchResults.length === 0) {
            break;
          }
          const batchExtracted = extractBatchPageEntries(batchJson, range.start);
          for (const item of batchExtracted.entries) {
            allPages.push({ ...item, seq: pageSeq++ });
          }
          if (batchExtracted.maxPageNo < range.start) {
            break;
          }
        }
      } else {
        const rangeOutputs = new Array<
          Array<{ pageNo: number; entry: RemoteLayoutPageEntry }> | null
        >(remainingRanges.length).fill(null);
        let nextRangeIdx = 0;
        const workerCount = Math.min(concurrency, remainingRanges.length);

        const runWorker = async () => {
          while (true) {
            const idx = nextRangeIdx;
            nextRangeIdx += 1;
            if (idx >= remainingRanges.length) break;
            const range = remainingRanges[idx]!;
            ctx.emitStep?.(
              `Parsing pages ${range.start}–${range.end} of ${reportedTotalPages} via PP-StructureV3…`,
            );
            const batchJson = await fetchBatch(range.start, range.end);
            const batchResults = batchJson?.result?.layoutParsingResults;
            if (!batchJson || !Array.isArray(batchResults) || batchResults.length === 0) {
              continue;
            }
            const batchExtracted = extractBatchPageEntries(batchJson, range.start);
            rangeOutputs[idx] = batchExtracted.entries;
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        for (const entries of rangeOutputs) {
          if (!entries) continue;
          for (const item of entries) {
            allPages.push({ ...item, seq: pageSeq++ });
          }
        }
      }
    }

    // Guarantee strict ascending page order across parallel batches
    allPages.sort((a, b) => a.pageNo - b.pageNo || a.seq - b.seq);

    const blocks: PPStructureLayoutBlock[] = [];
    let currentSection: string | null = 'Overview';
    let proseAcc = '';
    let proseBoxes: Array<AnchorBBoxJson | null> = [];
    let prosePage = 1;

    const flushRemoteProse = () => {
      const clean = proseAcc.trim();
      proseAcc = '';
      const box = unionBBox(proseBoxes);
      proseBoxes = [];
      if (clean.length < 24) return;
      blocks.push({
        pageNo: prosePage,
        kind: 'paragraph',
        sectionTitle: currentSection,
        locator: `Page ${prosePage}${currentSection ? ` · ${currentSection.slice(0, 44)}` : ''}`,
        bbox: box,
        rawText: clean,
        structuredPayload: {
          parserProvenance: 'pp_structure_v3_docker',
        },
      });
    };

    for (const { pageNo, entry: pageEntry } of allPages) {
      const pruned = pageEntry.prunedResult;
      const pageW = Math.max(1, Number(pruned?.width ?? 1000));
      const pageH = Math.max(1, Number(pruned?.height ?? 1400));
      const list = Array.isArray(pruned?.parsing_res_list) ? [...pruned.parsing_res_list] : [];
      list.sort((a, b) => (a.block_order ?? 9999) - (b.block_order ?? 9999));

      for (const blk of list) {
        const label = (blk.block_label ?? 'text').toLowerCase();
        const content = sanitizePdfTextSpan(blk.block_content ?? '').trim();
        const cropUri = (blk.crop_uri ?? blk.cropUri ?? '').trim() || undefined;
        const explicitMdTable = (blk.markdown_table ?? blk.markdownTable ?? '').trim();
        const explicitLatex = (blk.latex ?? '').trim();
        const explicitFigCaption = sanitizePdfTextSpan(
          blk.figure_caption ?? blk.figureCaption ?? '',
        ).trim();

        if (!content && !explicitMdTable && !explicitLatex && !explicitFigCaption && !cropUri) {
          continue;
        }
        if (label === 'header' || label === 'footer' || label === 'number' || label === 'page_number') {
          continue;
        }

        const rawBox = Array.isArray(blk.block_bbox) && blk.block_bbox.length >= 4 ? blk.block_bbox : null;
        const bbox = rawBox
          ? normalizeBBox0To100({
              x: (Number(rawBox[0]) / pageW) * 100,
              y: (Number(rawBox[1]) / pageH) * 100,
              w: ((Number(rawBox[2]) - Number(rawBox[0])) / pageW) * 100,
              h: ((Number(rawBox[3]) - Number(rawBox[1])) / pageH) * 100,
            })
          : null;

        if (label === 'doc_title' || label === 'paragraph_title') {
          flushRemoteProse();
          if (content) {
            currentSection = content.replace(/^#+\s*/, '').slice(0, 80);
          }
          continue;
        }

        if (label === 'reference') {
          flushRemoteProse();
          continue;
        }

        if (
          label === 'table' ||
          Boolean(explicitMdTable) ||
          (label === 'chart' && (content.includes('<table') || content.includes('|')))
        ) {
          flushRemoteProse();
          const mdTable = convertHtmlTableToMarkdown(explicitMdTable || content);
          if (!mdTable || /Extracted Table Region/i.test(mdTable)) continue;
          blocks.push({
            pageNo,
            kind: 'table',
            sectionTitle: currentSection,
            locator: `Page ${pageNo} · ${label === 'chart' ? 'Chart Table' : 'Table'}`,
            bbox,
            rawText: mdTable,
            structuredPayload: {
              markdownTable: mdTable,
              parserProvenance: 'pp_structure_v3_docker',
            },
          });
          continue;
        }

        if (label.includes('formula')) {
          const cleanLatex = (explicitLatex || content).replace(/^\$\$|\$\$$/g, '').trim();
          if (!isValidFormulaExpression(cleanLatex)) {
            // Downgrade false-positive prose sentences back to regular paragraph prose
            if (content.length >= 24) {
              if (prosePage !== pageNo || proseAcc.length + content.length > TARGET_PROSE_MAX_CHARS) {
                flushRemoteProse();
              }
              prosePage = pageNo;
              proseAcc = proseAcc ? `${proseAcc} ${content}` : content;
              proseBoxes.push(bbox);
            }
            continue;
          }
          flushRemoteProse();
          blocks.push({
            pageNo,
            kind: 'formula',
            sectionTitle: currentSection,
            locator: `Page ${pageNo} · Formula`,
            bbox,
            rawText: cleanLatex,
            structuredPayload: {
              latex: cleanLatex,
              displayMode: true,
              parserProvenance: 'pp_structure_v3_docker',
            },
          });
          continue;
        }

        if (
          label === 'image' ||
          label === 'figure' ||
          label === 'chart' ||
          label === 'seal' ||
          label.endsWith('_title')
        ) {
          flushRemoteProse();
          const caption = explicitFigCaption || content || `Figure on Page ${pageNo}`;
          const hasExplicitCaption =
            EXPLICIT_FIGURE_NUM_RE.test(caption) || label.endsWith('_title');
          if (!isImage && isPage1CoverOrLogoFigure(pageNo, bbox, caption, hasExplicitCaption)) {
            continue;
          }
          const figPayload: AnchorStructuredPayloadJson = {
            figureCaption: caption,
            parserProvenance: 'pp_structure_v3_docker',
          };
          if (cropUri) {
            figPayload.cropUri = cropUri;
          }
          blocks.push({
            pageNo,
            kind: 'figure',
            sectionTitle: currentSection,
            locator: `Page ${pageNo} · ${label === 'seal' ? 'Seal' : 'Figure'}`,
            bbox,
            rawText: caption,
            structuredPayload: figPayload,
          });
          continue;
        }

        if (label.includes('footnote')) {
          flushRemoteProse();
          blocks.push({
            pageNo,
            kind: 'footnote',
            sectionTitle: currentSection,
            locator: `Page ${pageNo} · Footnote`,
            bbox,
            rawText: content,
            structuredPayload: {
              footnoteMarker: '*',
              parserProvenance: 'pp_structure_v3_docker',
            },
          });
          continue;
        }

        if (prosePage !== pageNo || proseAcc.length + content.length > TARGET_PROSE_MAX_CHARS) {
          flushRemoteProse();
        }
        prosePage = pageNo;
        proseAcc = proseAcc ? `${proseAcc} ${content}` : content;
        proseBoxes.push(bbox);
      }
      flushRemoteProse();
    }

    if (blocks.length === 0) {
      opts?.onFailure?.('PP-StructureV3 returned 0 extractable document blocks.');
      return null;
    }

    return {
      blocks: blocks.slice(0, MAX_PP_ANCHORS_PER_DOCUMENT),
      numPages: reportedTotalPages ?? allPages.length,
      provenance: 'pp_structure_v3_docker',
      device: isGpu ? 'gpu' : 'cpu',
      isRemote: health.isRemote,
      batchSizeUsed: batchSize,
      concurrencyUsed: concurrency,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (err) {
    opts?.onFailure?.(redactParserSecrets(formatNetworkErrorDiagnostic(err), env));
    return null;
  }
}

/**
 * PaddlePaddle `PP-StructureV3` Document Layout & Sub-Pipeline Parser (`id: 'pp-structure-v3'`).
 *
 * Implements the multi-stage PP-StructureV3 document curation workflow
 * (`https://huggingface.co/collections/PaddlePaddle/pp-structurev3`):
 * 1. `PP-DocLayout_plus-L` + `PP-DocBlockLayout` XY-Cut multi-column reading order & margin pruning
 * 2. `PP-TableMagic` tabular structure & Markdown pipe-grid reconstruction (`table`)
 * 3. `PP-FormulaNet_plus-L` display equation isolation (`formula`)
 * 4. `PP-Chart2Table` / Figure / Seal caption & visual anchor extraction (`figure`)
 * 5. Section-grouped prose paragraphs (`paragraph`) & footnotes (`footnote`),
 *    running seamlessly with zero API keys via local Docker PP-StructureV3 or built-in local layout extraction,
 *    and optionally enriching via Hybrid VLM when `multimodal_ingest` is configured.
 */
function sortPPStructureBlocks(
  blocks: ReadonlyArray<PPStructureLayoutBlock>,
): PPStructureLayoutBlock[] {
  return [...blocks].sort((a, b) => {
    if (a.pageNo !== b.pageNo) return a.pageNo - b.pageNo;
    const ay = a.bbox?.y ?? 50;
    const by = b.bbox?.y ?? 50;
    const ax = a.bbox?.x ?? 0;
    const bx = b.bbox?.x ?? 0;
    const aCol = ax >= 47 ? 1 : 0;
    const bCol = bx >= 47 ? 1 : 0;
    const aSpan = (a.bbox?.w ?? 0) >= 54;
    const bSpan = (b.bbox?.w ?? 0) >= 54;
    if (!aSpan && !bSpan && aCol !== bCol) {
      return aCol - bCol;
    }
    return ay - by;
  });
}

function buildLayoutScaffoldSummary(
  extracted: {
    numPages: number;
    pagesLines: PositionedPdfLine[][];
    pagesImageBoxes: AnchorBBoxJson[][];
  },
  heuristicBlocks: ReadonlyArray<PPStructureLayoutBlock>,
): string {
  const lines: string[] = [];
  lines.push(`PDF Page Count: ${extracted.numPages}`);

  const imgDescriptions: string[] = [];
  extracted.pagesImageBoxes.forEach((boxes, idx) => {
    const pageNo = idx + 1;
    boxes.forEach((b, bIdx) => {
      imgDescriptions.push(
        `Page ${pageNo} ImageBox#${bIdx + 1}: bbox={x:${b.x}, y:${b.y}, w:${b.w}, h:${b.h}}`,
      );
    });
  });
  if (imgDescriptions.length > 0) {
    lines.push(`Detected Embedded PDF Image Regions (${imgDescriptions.length}):`);
    lines.push(...imgDescriptions.slice(0, 24));
  }

  const structHints = heuristicBlocks
    .filter((b) => b.kind !== 'paragraph')
    .slice(0, 20)
    .map(
      (b) =>
        `- [${b.kind}] ${b.locator}${b.bbox ? ` bbox={x:${b.bbox.x},y:${b.bbox.y},w:${b.bbox.w},h:${b.bbox.h}}` : ''}: ${b.rawText.replace(/\s+/g, ' ').slice(0, 140)}`,
    );
  if (structHints.length > 0) {
    lines.push('Coordinate-Detected Structural Candidates (refine with visual inspection):');
    lines.push(...structHints);
  }

  // Provide clean XY-cut ordered page text scaffold (helpful especially for text/VL OpenAI-compatible models like Qwen)
  let charBudget = 0;
  const MAX_SCAFFOLD_TEXT = 18_000;
  const pageSnippets: string[] = [];
  for (let p = 0; p < extracted.pagesLines.length; p++) {
    const pNo = p + 1;
    const orderedZones = orderPageLinesByXYCut(extracted.pagesLines[p]!);
    const zoneText = orderedZones
      .flatMap((z) => z.lines.map((l) => l.text))
      .join('\n')
      .trim();
    if (!zoneText) continue;
    const perPageCap = Math.max(900, Math.floor(MAX_SCAFFOLD_TEXT / Math.max(1, extracted.numPages)));
    const clipped = zoneText.slice(0, perPageCap);
    pageSnippets.push(`[Page ${pNo} XY-Cut Text]:\n${clipped}`);
    charBudget += clipped.length;
    if (charBudget >= MAX_SCAFFOLD_TEXT) break;
  }
  if (pageSnippets.length > 0) {
    lines.push('XY-Cut Reading-Order Text Scaffold:');
    lines.push(...pageSnippets);
  }

  return lines.join('\n');
}

async function runHybridVlmPdfCuration(
  input: ModalityParseInput,
  ctx: ModalityParserContext,
  extracted: {
    numPages: number;
    totalChars: number;
    pagesLines: PositionedPdfLine[][];
    pagesImageBoxes: AnchorBBoxJson[][];
  },
  heuristicBlocks: ReadonlyArray<PPStructureLayoutBlock>,
  onFailure?: (reason: string) => void,
): Promise<{
  blocks: PPStructureLayoutBlock[];
  providerId: string | null;
  modelId: string | null;
  summaryOverride: string | null;
} | null> {
  if (!input.buffer || input.buffer.byteLength > 50 * 1024 * 1024) {
    return null;
  }

  ctx.emitStep?.(
    `Running PP-StructureV3 + VLM multimodal layout & formula/figure curation on "${input.filename}"…`,
  );

  const systemInstruction = [
    'You are the PP-StructureV3 + Vision-Language Document Curation Engine for qualitative & scientific research.',
    'Inspect BOTH the attached PDF pages visually AND the XY-Cut layout coordinate scaffold to decompose the PDF into clean, high-precision structural anchors in natural reading order.',
    'STRICT EXTRACTION RULES BY ANCHOR KIND:',
    '1. `paragraph` (Section Prose / 段落文字): Group body text by logical section/argument into substantial, self-contained section blocks (typically 350–1100 characters each) in the document\'s ORIGINAL language (preserve Chinese without spaces between characters; preserve exact numbers and citations; exclude running headers/footers, author initials/affiliations, table rows, and bibliography lists). NEVER emit fragmented 1-line snippets, broken half-sentences, or isolated initials! Set `pageNo` (1-based), `locator` (e.g. "Page 2 · 3.1 Methodology" or "Page 1 · 研究背景"), and `[0..100]` `bbox`.',
    '2. `figure` (Figures, Charts, Diagrams & Photos / 图片与图表): Identify EVERY visual figure, chart, architecture diagram, plot, or embedded image—even if uncaptioned! Set `bbox` (`[0..100]` percentages) covering the FULL visual graphic + caption on `pageNo`, set `figureCaption` to the figure number & title, and write `rawText` with the caption PLUS concrete visual findings (axes, legends, trends, structural components, key values).',
    '3. `formula` (Mathematical Equations / 公式): Identify EVERY standalone display equation or key mathematical formula. Transcribe clean, standard LaTeX into `latex` (NO surrounding `$$` delimiters; repair broken PDF glyph fragments into proper `\\frac`, subscripts `_`, superscripts `^`, `\\sum`, Greek commands), set `pageNo` and `bbox`, and write `rawText` with the equation label + variable meanings.',
    '4. `table` (Tables / 表格): Reconstruct EVERY data table into a complete Markdown pipe table in `markdownTable` (`| Col A | Col B |\\n| --- | --- |...`), set `pageNo` and `bbox`, and include the table title + key takeaways in `rawText`.',
    '5. `footnote`: Capture substantive bottom-of-page explanatory footnotes (`footnoteMarker`, `pageNo`, `rawText`).',
    'TOKEN BUDGET RULE: Emit at most 20 anchors total so JSON output never truncates. On multi-page papers (>4 pages), prioritize 100% of `figure`, `formula` (complete LaTeX), and `table` blocks across all pages FIRST, then use remaining slots for core `paragraph` blocks (uncovered pages automatically receive XY-Cut paragraphs). Never invent content absent from the PDF.',
  ].join('\n');

  const scaffold = buildLayoutScaffoldSummary(extracted, heuristicBlocks);
  const userPrompt = [
    `Document Title: ${input.title}`,
    `Filename: ${input.filename}`,
    scaffold,
    '',
    'Return structured JSON matching the schema with `summary`, `meta`, `dateRecorded`, `durationSec: null`, and `anchors`.',
  ].join('\n');

  const rawVlmTimeout = Number(process.env.FIELDNOTES_VLM_PDF_TIMEOUT_MS);
  const VLM_TIMEOUT_MS =
    Number.isFinite(rawVlmTimeout) && rawVlmTimeout >= 10_000
      ? Math.floor(rawVlmTimeout)
      : extracted.numPages > 5
        ? 180_000
        : 120_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const vlmPromise = ctx.modelRouter.generateStructured({
      slot: 'multimodal_ingest',
      schemaName: 'gemini_modality_parse',
      outputSchema: GeminiModalityParseSchema,
      systemInstruction,
      userPrompt,
      attachments: [
        {
          buffer: input.buffer,
          mimeType: input.mimeType || 'application/pdf',
          filename: input.filename,
          ...(input.localPath ? { localPath: input.localPath } : {}),
        },
      ],
    });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Hybrid VLM PDF curation timed out')),
        VLM_TIMEOUT_MS,
      );
    });

    const generated = await Promise.race([vlmPromise, timeoutPromise]);
    const payload: GeminiModalityParsePayload = generated.data;
    const allowedKinds = new Set<SourceAnchorKind>([
      'paragraph',
      'speaker_turn',
      'table',
      'formula',
      'figure',
      'footnote',
    ]);

    const vlmBlocks: PPStructureLayoutBlock[] = [];
    const usedImgBoxPerPage = new Map<number, Set<number>>();

    for (const rawAnc of payload.anchors) {
      if (!allowedKinds.has(rawAnc.anchorKind)) continue;
      const pageNo =
        rawAnc.pageNo !== null && rawAnc.pageNo >= 1 && rawAnc.pageNo <= extracted.numPages
          ? rawAnc.pageNo
          : 1;
      let bbox = normalizeBBox0To100(rawAnc.bbox);
      const kind = rawAnc.anchorKind;

      // Backfill or expand `figure` bbox using pdfjs embedded image XObject coordinates on the same page
      if (kind === 'figure') {
        const pageImgs = extracted.pagesImageBoxes[pageNo - 1] ?? [];
        const usedSet = usedImgBoxPerPage.get(pageNo) ?? new Set<number>();
        if ((!bbox || bbox.h < 6) && pageImgs.length > 0) {
          const nextUnusedIdx = pageImgs.findIndex((_, idx) => !usedSet.has(idx));
          if (nextUnusedIdx >= 0) {
            usedSet.add(nextUnusedIdx);
            usedImgBoxPerPage.set(pageNo, usedSet);
            bbox = bbox ? unionBBox([pageImgs[nextUnusedIdx]!, bbox]) : pageImgs[nextUnusedIdx]!;
          }
        } else if (bbox && pageImgs.length > 0) {
          // If VLM bbox overlaps an embedded image box, mark that image box as covered
          pageImgs.forEach((ib, idx) => {
            const xOv = Math.min(bbox!.x + bbox!.w, ib.x + ib.w) - Math.max(bbox!.x, ib.x);
            const yOv = Math.min(bbox!.y + bbox!.h, ib.y + ib.h) - Math.max(bbox!.y, ib.y);
            if (xOv > 0 && yOv > 0) {
              usedSet.add(idx);
              usedImgBoxPerPage.set(pageNo, usedSet);
            }
          });
        }
      }

      const structured: AnchorStructuredPayloadJson = {};
      if (rawAnc.markdownTable?.trim()) {
        structured.markdownTable = convertHtmlTableToMarkdown(rawAnc.markdownTable);
      }
      if (rawAnc.latex?.trim()) {
        structured.latex = rawAnc.latex.replace(/^\$\$|\$\$$/g, '').trim();
        structured.displayMode = true;
      }
      if (rawAnc.figureCaption?.trim()) {
        structured.figureCaption = sanitizePdfTextSpan(rawAnc.figureCaption).trim();
      }
      if (rawAnc.footnoteMarker?.trim()) {
        structured.footnoteMarker = sanitizePdfTextSpan(rawAnc.footnoteMarker).trim();
      }

      const cleanRawText = sanitizePdfTextSpan(
        String(
          rawAnc.rawText?.trim() ||
            structured.figureCaption ||
            structured.latex ||
            structured.markdownTable ||
            '',
        ),
      ).trim();
      if (!cleanRawText) continue;

      if (kind === 'figure') {
        const figCaptionForCheck = structured.figureCaption || cleanRawText;
        const hasExplicitCap = Boolean(
          structured.figureCaption && EXPLICIT_FIGURE_NUM_RE.test(structured.figureCaption),
        );
        if (isPage1CoverOrLogoFigure(pageNo, bbox, figCaptionForCheck, hasExplicitCap)) {
          continue;
        }
      }

      const idx1 = vlmBlocks.length + 1;
      const defaultLocMap: Record<string, string> = {
        paragraph: `Page ${pageNo} · Section ${idx1}`,
        figure: `Page ${pageNo} · Figure ${idx1}`,
        formula: `Page ${pageNo} · Formula ${idx1}`,
        table: `Page ${pageNo} · Table ${idx1}`,
        footnote: `Page ${pageNo} · Footnote ${idx1}`,
        speaker_turn: `Page ${pageNo} · Turn ${idx1}`,
      };
      const locator = sanitizePdfTextSpan(rawAnc.locator ?? '').trim() || defaultLocMap[kind]!;

      vlmBlocks.push({
        pageNo,
        kind,
        sectionTitle: null,
        locator,
        bbox,
        rawText: cleanRawText,
        structuredPayload: Object.keys(structured).length > 0 ? structured : null,
      });
    }

    const vlmNonProse = vlmBlocks.filter((b) => b.kind !== 'paragraph');
    const rawVlmProse = vlmBlocks.filter((b) => {
      if (b.kind !== 'paragraph') return false;
      const hasCjk = /[\u4E00-\u9FFF]/.test(b.rawText);
      if (ACADEMIC_NOISE_FRAGMENT_RE.test(b.rawText)) return false;
      if (!hasCjk && b.rawText.length < 55 && heuristicBlocks.length > 0) {
        return false;
      }
      return true;
    });
    const coalescedVlmBlocks = [
      ...vlmNonProse,
      ...coalesceAcademicProseBlocks(rawVlmProse),
    ];

    if (coalescedVlmBlocks.length === 0) {
      onFailure?.('Hybrid VLM returned 0 extractable blocks; fell back to built-in local parser.');
      return null;
    }

    // Hybrid Guarantee:
    // 1) Backfill heuristic figures on pages where PDF has embedded image XObjects or figure captions that VLM missed
    // 2) Backfill heuristic paragraphs/tables/formulas on pages completely uncovered by VLM prose (e.g. long multi-page papers)
    const vlmFigurePages = new Set(
      coalescedVlmBlocks.filter((b) => b.kind === 'figure').map((b) => b.pageNo),
    );
    const vlmTablePages = new Set(
      coalescedVlmBlocks.filter((b) => b.kind === 'table').map((b) => b.pageNo),
    );
    const vlmFormulaPages = new Set(
      coalescedVlmBlocks.filter((b) => b.kind === 'formula').map((b) => b.pageNo),
    );
    const vlmProsePages = new Set(
      coalescedVlmBlocks
        .filter((b) => b.kind === 'paragraph' || b.kind === 'speaker_turn')
        .map((b) => b.pageNo),
    );

    const supplemented = [...coalescedVlmBlocks];
    for (const hb of heuristicBlocks) {
      if (supplemented.length >= MAX_PP_ANCHORS_PER_DOCUMENT) break;
      if (hb.kind === 'figure' && !vlmFigurePages.has(hb.pageNo)) {
        supplemented.push(hb);
      } else if (hb.kind === 'table' && !vlmTablePages.has(hb.pageNo)) {
        supplemented.push(hb);
      } else if (hb.kind === 'formula' && !vlmFormulaPages.has(hb.pageNo)) {
        supplemented.push(hb);
      } else if (hb.kind === 'paragraph' && !vlmProsePages.has(hb.pageNo)) {
        supplemented.push(hb);
      }
    }

    return {
      blocks: sortPPStructureBlocks(supplemented).slice(0, MAX_PP_ANCHORS_PER_DOCUMENT),
      providerId: generated.providerId ?? null,
      modelId: generated.modelId ?? null,
      summaryOverride: sanitizePdfTextSpan(payload.summary ?? '').trim() || null,
    };
  } catch (err) {
    if (err instanceof ModelNotConfiguredError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    onFailure?.(`Hybrid VLM PDF curation failed (${msg}); fell back to built-in local parser.`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildMinimalLocalPdfBlocks(
  input: ModalityParseInput,
  extracted: {
    numPages: number;
    pagesLines: PositionedPdfLine[][];
    pagesImageBoxes: AnchorBBoxJson[][];
  } | null,
): PPStructureLayoutBlock[] {
  const blocks: PPStructureLayoutBlock[] = [];
  if (extracted) {
    for (let i = 0; i < extracted.pagesLines.length; i++) {
      const pageNo = i + 1;
      const lines = extracted.pagesLines[i] ?? [];
      const text = joinPdfProseStrings(lines.map((l) => l.text));
      if (text) {
        const box = unionBBox(lines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })));
        blocks.push({
          pageNo,
          kind: 'paragraph',
          sectionTitle: 'Document Content',
          locator: `Page ${pageNo} · Content`,
          bbox: box ?? { x: 5, y: 5, w: 90, h: 90 },
          rawText: text,
          structuredPayload: { parserProvenance: 'builtin_local' },
        });
      }
      const imgs = extracted.pagesImageBoxes[i] ?? [];
      imgs.forEach((ib, idx) => {
        if (isPage1CoverOrLogoFigure(pageNo, ib, '', false)) return;
        const caption = `Embedded Visual Figure #${idx + 1} on Page ${pageNo}`;
        blocks.push({
          pageNo,
          kind: 'figure',
          sectionTitle: 'Visual Content',
          locator: `Page ${pageNo} · Figure #${idx + 1}`,
          bbox: ib,
          rawText: caption,
          structuredPayload: {
            figureCaption: caption,
            parserProvenance: 'builtin_local',
          },
        });
      });
    }
  }

  if (blocks.length === 0) {
    const pageLabel = extracted?.numPages ? ` (${extracted.numPages} pages)` : '';
    blocks.push({
      pageNo: 1,
      kind: 'paragraph',
      sectionTitle: 'Document Overview',
      locator: 'Page 1 · Document Overview',
      bbox: { x: 5, y: 5, w: 90, h: 90 },
      rawText: `Uploaded PDF "${input.title || input.filename}"${pageLabel}. Local layout parser found minimal embedded text; start the local Docker PP-StructureV3 service or connect a vision model for full OCR.`,
      structuredPayload: { parserProvenance: 'builtin_local' },
    });
  }

  return blocks.slice(0, MAX_PP_ANCHORS_PER_DOCUMENT);
}

export interface PPStructureV3ParserOptions {
  env?: Record<string, string | undefined>;
  localVlmOptions?: LocalVlmParseOptions;
  hostCliVisionOptions?: HostCliVisionParseOptions;
}

export class PPStructureV3DocumentParser implements ModalityParserAdapter {
  public readonly id = 'pp-structure-v3';
  private readonly fallbackMultimodalParser = new GeminiNativeModalityParser();
  private readonly options?: PPStructureV3ParserOptions;

  constructor(options?: PPStructureV3ParserOptions) {
    this.options = options;
  }

  canParse(desc: ModalityParserDescriptor): boolean {
    if (!desc.hasBinaryBuffer || desc.modality !== 'document') {
      return false;
    }
    const lowerMime = desc.mimeType.toLowerCase();
    const lowerName = desc.filename.toLowerCase();
    return lowerMime.includes('pdf') || lowerName.endsWith('.pdf');
  }

  /**
   * hq#18: resolves the CLI harness currently selected in Sidekick
   * (`activeCliHarnessId`) so host CLI vision follows the user's live choice
   * instead of the static priority list. Prefers
   * `ModelRouterInterface.resolveActiveCliHarnessId()` and otherwise falls back
   * to `getSlotProviderKind('deep_reasoning') -> getSlotProviderKind('fast_extract')`
   * via `isCliProviderKind` + `harnessIdForProviderKind`. Any error degrades to
   * `null` (smooth fallback to env/priority selection).
   */
  private async resolveSidekickPreferredHarness(
    ctx: ModalityParserContext,
  ): Promise<CliHarnessId | null> {
    try {
      const router = ctx.modelRouter;
      if (router && typeof router.resolveActiveCliHarnessId === 'function') {
        const resolved = await router.resolveActiveCliHarnessId();
        return resolved ?? null;
      }
      const deepKind = await router?.getSlotProviderKind?.('deep_reasoning');
      if (deepKind && isCliProviderKind(deepKind)) {
        return harnessIdForProviderKind(deepKind);
      }
      const fastKind = await router?.getSlotProviderKind?.('fast_extract');
      if (fastKind && isCliProviderKind(fastKind)) {
        return harnessIdForProviderKind(fastKind);
      }
      return null;
    } catch {
      return null;
    }
  }

  async parse(
    input: ModalityParseInput,
    ctx: ModalityParserContext,
  ): Promise<ModalityParseResult> {
    if (!input.buffer || input.buffer.byteLength === 0) {
      throw new Error(`Binary buffer is required to parse "${input.filename}".`);
    }

    const startedAt = Date.now();
    const env = this.options?.env ?? process.env;
    const requestedMode = resolveParserAcceleratorMode(env);
    const multimodalConfigured = await ctx.modelRouter.isSlotConfigured('multimodal_ingest');

    const attemptedChain: string[] = [];
    const failureReasons: string[] = [];
    let fallbackUsed = false;

    // hq#18: when neither a hard `harnessId` nor an explicit
    // `preferredHarnessId` is configured on the parser options, resolve the
    // Sidekick-selected CLI once per parse() (memoized) and thread it through
    // as the soft host-CLI-vision preference.
    const explicitHarnessId = this.options?.hostCliVisionOptions?.harnessId;
    // Environment used for host CLI discovery/dispatch. It may differ from the parser
    // `env` (e.g. the managed `cli-bin` PATH of an embedded app) and is then the SAME
    // one the status probes use.
    const hostCliBaseEnv = (this.options?.hostCliVisionOptions?.env ?? env) as Record<
      string,
      string | undefined
    >;
    // The global channel switch is honoured in BOTH the parser env and the nested host CLI
    // env; neither a different nested env nor an explicit harnessId can lift it.
    const isHostVisionOff = (): boolean =>
      isGlobalHostCliVisionDisabled(env) ||
      isHostCliVisionDisabled(hostCliBaseEnv, explicitHarnessId);
    const hasExplicitHarnessSelection =
      explicitHarnessId !== undefined ||
      this.options?.hostCliVisionOptions?.preferredHarnessId !== undefined;
    let sidekickHarnessPromise: Promise<CliHarnessId | null> | null = null;
    const resolveSidekickPreferredHarnessOnce = async (): Promise<
      CliHarnessId | null
    > => {
      if (hasExplicitHarnessSelection) return null;
      if (!sidekickHarnessPromise) {
        sidekickHarnessPromise = this.resolveSidekickPreferredHarness(ctx);
      }
      return sidekickHarnessPromise;
    };

    const recordFailure = (reason: string) => {
      const clean = redactParserSecrets(reason.trim(), env);
      if (clean && !failureReasons.includes(clean)) {
        failureReasons.push(clean);
      }
      fallbackUsed = true;
    };

    const currentFallbackReason = (): string | null =>
      fallbackUsed && failureReasons.length > 0 ? failureReasons.join(' -> ') : null;

    const tryPPStructureChannel = async (
      preProbed?: PPStructureProbeResult,
      forceModeHint?: 'pp_structure_gpu' | 'pp_structure_remote' | 'pp_structure_cpu',
    ): Promise<ModalityParseResult | null> => {
      const health = preProbed ?? (await probePPStructureHealth(env));
      const urls = resolveConfiguredPPStructureUrls(env);
      const isRemote = health.isRemote || forceModeHint === 'pp_structure_remote';
      const isGpu = health.healthy && (health.device === 'gpu' || health.gpuAvailable === true);
      const effectiveAcc: Exclude<ParserAcceleratorMode, 'auto'> = isRemote
        ? 'pp_structure_remote'
        : isGpu
          ? 'pp_structure_gpu'
          : 'pp_structure_cpu';

      const chainTag = forceModeHint ?? effectiveAcc;
      if (!attemptedChain.includes(chainTag)) {
        attemptedChain.push(chainTag);
      }

      const allowLegacyNoHealth = urls.explicit && health.httpStatus === 404;
      if (!health.healthy && !allowLegacyNoHealth) {
        recordFailure(health.statusText);
        return null;
      }

      if (forceModeHint === 'pp_structure_gpu' && !isGpu && health.healthy) {
        recordFailure('Requested PP-StructureV3 GPU, but endpoint is running on CPU.');
        if (!attemptedChain.includes(effectiveAcc)) {
          attemptedChain.push(effectiveAcc);
        }
      }

      let remoteFailure = '';
      const remote = await tryRemotePaddleXPStructureV3(input, ctx, env, {
        preProbedHealth: health,
        onFailure: (reason) => {
          remoteFailure = reason;
        },
      });
      if (!remote || remote.blocks.length === 0) {
        recordFailure(remoteFailure || 'PP-StructureV3 returned no extractable blocks.');
        return null;
      }

      const ppProvenance = isRemote
        ? 'pp_structure_v3_remote'
        : remote.device === 'gpu'
          ? 'pp_structure_v3_gpu'
          : 'pp_structure_v3_docker';

      return this.buildParseResult(
        input,
        remote.blocks.slice(0, MAX_PP_ANCHORS_PER_DOCUMENT),
        remote.numPages,
        {
          provenance: ppProvenance,
          parserMode: ppProvenance,
          accelerator: effectiveAcc,
          elapsedMs: Math.max(1, Date.now() - startedAt),
          fallbackUsed,
          fallbackReason: currentFallbackReason(),
          attemptedChain,
          actualParserSource: ppProvenance,
        },
      );
    };

    const tryLocalVlmChannel = async (): Promise<ModalityParseResult | null> => {
      if (!attemptedChain.includes('local_vlm')) {
        attemptedChain.push('local_vlm');
      }
      const vlmRes = await parsePdfWithLocalVlm(input, ctx, {
        ...this.options?.localVlmOptions,
        env,
      });
      if (!vlmRes.ok || vlmRes.blocks.length === 0) {
        recordFailure(
          vlmRes.ok ? 'Local VLM returned 0 extractable blocks.' : vlmRes.reason,
        );
        return null;
      }
      return this.buildParseResult(
        input,
        vlmRes.blocks.slice(0, MAX_PP_ANCHORS_PER_DOCUMENT),
        vlmRes.numPages,
        {
          modelId: vlmRes.modelId,
          provenance: 'local_vlm_openai',
          parserMode: 'local_vlm_openai',
          accelerator: 'local_vlm',
          elapsedMs: Math.max(1, Date.now() - startedAt),
          fallbackUsed,
          fallbackReason: currentFallbackReason(),
          attemptedChain,
          actualParserSource: 'local_vlm_openai',
        },
      );
    };

    const tryHostCliVisionChannel = async (): Promise<ModalityParseResult | null> => {
      if (!attemptedChain.includes('host_cli_vision')) {
        attemptedChain.push('host_cli_vision');
      }
      if (isHostVisionOff()) {
        recordFailure('Host CLI vision disabled via environment configuration.');
        return null;
      }
      const hostProbeEnv = buildEffectiveEnvForHostCliProbe(
        hostCliBaseEnv,
        this.options?.hostCliVisionOptions?.harnessOptions,
      );
      const sidekickPreferred = await resolveSidekickPreferredHarnessOnce();
      const cliRes = await parsePdfWithHostCliVision(input, ctx, {
        ...this.options?.hostCliVisionOptions,
        env: hostProbeEnv,
        ...(sidekickPreferred !== null
          ? { preferredHarnessId: sidekickPreferred }
          : {}),
      });
      if (!cliRes.ok || cliRes.blocks.length === 0) {
        recordFailure(
          cliRes.ok ? 'Host CLI vision returned 0 extractable blocks.' : cliRes.reason,
        );
        return null;
      }
      return this.buildParseResult(
        input,
        cliRes.blocks.slice(0, MAX_PP_ANCHORS_PER_DOCUMENT),
        cliRes.numPages,
        {
          modelId: cliRes.harnessId,
          provenance: 'host_cli_vision',
          parserMode: 'host_cli_vision',
          accelerator: 'host_cli_vision',
          elapsedMs: Math.max(1, Date.now() - startedAt),
          fallbackUsed,
          fallbackReason: currentFallbackReason(),
          attemptedChain,
          actualParserSource: 'host_cli_vision',
        },
      );
    };

    // --- Dispatch according to FIELDNOTES_PARSER_ACCELERATOR ---
    if (requestedMode === 'builtin') {
      return this.runBuiltinLocalPipeline(input, ctx, false, {
        startedAt,
        attemptedChain,
        fallbackUsed: false,
        fallbackReason: null,
        recordFailure,
        currentFallbackReason,
      });
    }

    if (requestedMode === 'local_vlm') {
      const vlmParsed = await tryLocalVlmChannel();
      if (vlmParsed) return vlmParsed;

      const ppHealth = await probePPStructureHealth(env);
      if (ppHealth.healthy) {
        const ppParsed = await tryPPStructureChannel(ppHealth);
        if (ppParsed) return ppParsed;
      }
    } else if (requestedMode === 'host_cli_vision') {
      const cliParsed = await tryHostCliVisionChannel();
      if (cliParsed) return cliParsed;

      const ppHealth = await probePPStructureHealth(env);
      if (ppHealth.healthy) {
        const ppParsed = await tryPPStructureChannel(ppHealth);
        if (ppParsed) return ppParsed;
      }
    } else if (
      requestedMode === 'pp_structure_gpu' ||
      requestedMode === 'pp_structure_remote' ||
      requestedMode === 'pp_structure_cpu'
    ) {
      const ppHealth = await probePPStructureHealth(env);
      const ppParsed = await tryPPStructureChannel(ppHealth, requestedMode);
      if (ppParsed) return ppParsed;
    } else {
      // 'auto' mode:
      // 1. Healthy PP-StructureV3 GPU / Remote GPU
      // 2. Configured & healthy Local VLM (`FIELDNOTES_LOCAL_VLM_URL`)
      // 3. Healthy PP-StructureV3 CPU Docker / Remote CPU
      // 4. Ready Host CLI Vision (when zero cloud VLM slot is configured and Docker PP-Structure is offline)
      // 5. Built-in Local (`pdfjs-dist` + optional `hybrid_vlm`)
      const ppUrls = resolveConfiguredPPStructureUrls(env);
      const ppHealth = await probePPStructureHealth(env);
      const ppIsGpu =
        ppHealth.healthy && (ppHealth.device === 'gpu' || ppHealth.gpuAvailable === true);
      const allowLegacyNoHealth = ppUrls.explicit && ppHealth.httpStatus === 404;

      if (ppHealth.authError) {
        const failedTag = ppHealth.isRemote ? 'pp_structure_remote' : 'pp_structure_cpu';
        attemptedChain.push(failedTag);
        recordFailure(ppHealth.statusText);
      }

      if (ppIsGpu) {
        const gpuParsed = await tryPPStructureChannel(ppHealth);
        if (gpuParsed) return gpuParsed;
      } else {
        const vlmStatus = await getLocalVlmStatus(
          env,
          this.options?.localVlmOptions?.fetchFn,
        );
        if (vlmStatus.configured && vlmStatus.healthy) {
          const vlmParsed = await tryLocalVlmChannel();
          if (vlmParsed) return vlmParsed;
          // Fallback from local_vlm -> PP-StructureV3 (if healthy) -> builtin_local
          if (ppHealth.healthy || allowLegacyNoHealth) {
            const ppFallback = await tryPPStructureChannel(ppHealth);
            if (ppFallback) return ppFallback;
          }
        } else if (ppHealth.healthy || allowLegacyNoHealth) {
          const cpuParsed = await tryPPStructureChannel(ppHealth);
          if (cpuParsed) return cpuParsed;
        } else if (!multimodalConfigured && !isHostVisionOff()) {
          const sidekickPreferred = await resolveSidekickPreferredHarnessOnce();
          const hostStatus = await getCachedHostCliVisionStatus(
            hostCliBaseEnv,
            this.options?.hostCliVisionOptions?.harnessOptions,
            {
              preferredCliHarnessId:
                this.options?.hostCliVisionOptions?.preferredHarnessId ??
                sidekickPreferred,
              explicitHarnessId,
            },
          );
          if (hostStatus.ready) {
            const cliParsed = await tryHostCliVisionChannel();
            if (cliParsed) return cliParsed;
          }
        }
      }
    }

    // Final guaranteed fallback: Tier-2 Built-in Local (`pdfjs-dist` + optional `hybrid_vlm`)
    return this.runBuiltinLocalPipeline(input, ctx, multimodalConfigured, {
      startedAt,
      attemptedChain,
      fallbackUsed,
      fallbackReason: currentFallbackReason(),
      recordFailure,
      currentFallbackReason,
    });
  }

  private async runBuiltinLocalPipeline(
    input: ModalityParseInput,
    ctx: ModalityParserContext,
    multimodalConfigured: boolean,
    telemetry: {
      startedAt: number;
      attemptedChain: string[];
      fallbackUsed: boolean;
      fallbackReason: string | null;
      recordFailure?: (reason: string) => void;
      currentFallbackReason?: () => string | null;
    },
  ): Promise<ModalityParseResult> {
    const extracted = await extractPdfPositionedPages(input.buffer!);
    const totalLines = extracted
      ? extracted.pagesLines.reduce((acc, pl) => acc + pl.length, 0)
      : 0;
    const avgCharsPerPage =
      extracted && extracted.numPages > 0 ? extracted.totalChars / extracted.numPages : 0;

    const stampExternalResult = (res: ModalityParseResult): ModalityParseResult => {
      const elapsedMs = Math.max(1, Date.now() - telemetry.startedAt);
      const chain = telemetry.attemptedChain.includes('hybrid_vlm')
        ? [...telemetry.attemptedChain]
        : [...telemetry.attemptedChain, 'hybrid_vlm'];
      const parserMode = res.provenance ?? 'hybrid_vlm';
      const effectiveAccelerator =
        parserMode === 'hybrid_vlm' ? 'hybrid_vlm' : 'builtin';
      const effectiveFallbackOccurred = Boolean(
        telemetry.currentFallbackReason ? telemetry.currentFallbackReason() : telemetry.fallbackUsed,
      );
      const effectiveFallbackReason = telemetry.currentFallbackReason
        ? telemetry.currentFallbackReason()
        : telemetry.fallbackReason;
      return {
        ...res,
        parserMode,
        accelerator: effectiveAccelerator,
        elapsedMs,
        fallbackUsed: effectiveFallbackOccurred,
        fallbackOccurred: effectiveFallbackOccurred,
        fallbackReason: effectiveFallbackReason,
        attemptedChain: chain,
        actualParserSource: parserMode,
        anchors: res.anchors.map((anc) => ({
          ...anc,
          structuredPayloadJson: {
            ...(anc.structuredPayloadJson ?? {}),
            parserProvenance: anc.structuredPayloadJson?.parserProvenance ?? parserMode,
            parserMode,
            accelerator: effectiveAccelerator,
            elapsedMs,
            fallbackUsed: effectiveFallbackOccurred,
            fallbackOccurred: effectiveFallbackOccurred,
            fallbackReason: effectiveFallbackReason,
            attemptedChain: [...chain],
            actualParserSource: parserMode,
          },
        })),
      };
    };

    // Minimal or scanned image-only PDFs (<90 chars/page):
    // Use cloud multimodal VLM if configured; otherwise emit clean built-in local anchors without throwing!
    if (
      !extracted ||
      (extracted.numPages <= 2 && totalLines < 12) ||
      avgCharsPerPage < 90
    ) {
      if (multimodalConfigured) {
        try {
          const extRes = await this.fallbackMultimodalParser.parse(input, ctx);
          return stampExternalResult(extRes);
        } catch (vlmErr) {
          if (!telemetry.attemptedChain.includes('hybrid_vlm')) {
            telemetry.attemptedChain.push('hybrid_vlm');
          }
          const msg = vlmErr instanceof Error ? vlmErr.message : String(vlmErr);
          telemetry.recordFailure?.(
            `Multimodal VLM parse failed (${msg}); fell back to built-in local parser.`,
          );
        }
      }
      if (!telemetry.attemptedChain.includes('builtin_local')) {
        telemetry.attemptedChain.push('builtin_local');
      }
      const minimalBlocks = buildMinimalLocalPdfBlocks(input, extracted);
      const effectiveFallback = telemetry.currentFallbackReason
        ? Boolean(telemetry.currentFallbackReason())
        : telemetry.fallbackUsed;
      const effectiveReason = telemetry.currentFallbackReason
        ? telemetry.currentFallbackReason()
        : telemetry.fallbackReason;
      return this.buildParseResult(input, minimalBlocks, extracted?.numPages ?? 1, {
        provenance: 'builtin_local',
        parserMode: 'builtin_local',
        accelerator: 'builtin',
        elapsedMs: Math.max(1, Date.now() - telemetry.startedAt),
        fallbackUsed: effectiveFallback,
        fallbackReason: effectiveReason,
        attemptedChain: telemetry.attemptedChain,
        actualParserSource: 'builtin_local',
      });
    }

    ctx.emitStep?.(
      `Running PP-StructureV3 layout & XY-cut sub-pipelines across ${extracted.numPages} pages of "${input.filename}"…`,
    );

    const heuristicBlocks = extractPPStructureBlocksFromPages(
      extracted.pagesLines,
      extracted.pagesImageBoxes,
    );

    // Tier 2A: Optional Hybrid VLM + PP-StructureV3 Curation when cloud `multimodal_ingest` IS configured
    if (multimodalConfigured) {
      let hybridFailure = '';
      const hybrid = await runHybridVlmPdfCuration(
        input,
        ctx,
        extracted,
        heuristicBlocks,
        (reason) => {
          hybridFailure = reason;
        },
      );
      if (hybrid && hybrid.blocks.length >= 1) {
        if (!telemetry.attemptedChain.includes('hybrid_vlm')) {
          telemetry.attemptedChain.push('hybrid_vlm');
        }
        const effectiveFallback = telemetry.currentFallbackReason
          ? Boolean(telemetry.currentFallbackReason())
          : telemetry.fallbackUsed;
        const effectiveReason = telemetry.currentFallbackReason
          ? telemetry.currentFallbackReason()
          : telemetry.fallbackReason;
        return this.buildParseResult(input, hybrid.blocks, extracted.numPages, {
          providerId: hybrid.providerId,
          modelId: hybrid.modelId,
          summaryOverride: hybrid.summaryOverride,
          provenance: 'hybrid_vlm',
          parserMode: 'hybrid_vlm',
          accelerator: 'hybrid_vlm',
          elapsedMs: Math.max(1, Date.now() - telemetry.startedAt),
          fallbackUsed: effectiveFallback,
          fallbackReason: effectiveReason,
          attemptedChain: telemetry.attemptedChain,
          actualParserSource: 'hybrid_vlm',
        });
      }
      if (hybridFailure) {
        if (!telemetry.attemptedChain.includes('hybrid_vlm')) {
          telemetry.attemptedChain.push('hybrid_vlm');
        }
        telemetry.recordFailure?.(hybridFailure);
      } else if (heuristicBlocks.length < 2) {
        try {
          const extRes = await this.fallbackMultimodalParser.parse(input, ctx);
          return stampExternalResult(extRes);
        } catch (vlmErr) {
          if (!telemetry.attemptedChain.includes('hybrid_vlm')) {
            telemetry.attemptedChain.push('hybrid_vlm');
          }
          const msg = vlmErr instanceof Error ? vlmErr.message : String(vlmErr);
          telemetry.recordFailure?.(
            `Multimodal VLM parse failed (${msg}); fell back to built-in local parser.`,
          );
        }
      }
    }

    if (!telemetry.attemptedChain.includes('builtin_local')) {
      telemetry.attemptedChain.push('builtin_local');
    }

    const finalBlocks =
      heuristicBlocks.length > 0
        ? heuristicBlocks
        : buildMinimalLocalPdfBlocks(input, extracted);
    const effectiveFallback = telemetry.currentFallbackReason
      ? Boolean(telemetry.currentFallbackReason()) || telemetry.fallbackUsed
      : telemetry.fallbackUsed;
    const effectiveReason = telemetry.currentFallbackReason
      ? telemetry.currentFallbackReason()
      : telemetry.fallbackReason;

    return this.buildParseResult(input, finalBlocks, extracted.numPages, {
      provenance: 'builtin_local',
      parserMode: 'builtin_local',
      accelerator: 'builtin',
      elapsedMs: Math.max(1, Date.now() - telemetry.startedAt),
      fallbackUsed: effectiveFallback,
      fallbackReason: effectiveReason,
      attemptedChain: telemetry.attemptedChain,
      actualParserSource: 'builtin_local',
    });
  }

  private buildParseResult(
    input: ModalityParseInput,
    blocks: ReadonlyArray<PPStructureLayoutBlock>,
    numPages: number | null,
    metaOpts?: {
      providerId?: string | null;
      modelId?: string | null;
      summaryOverride?: string | null;
      provenance?:
        | 'pp_structure_v3_docker'
        | 'pp_structure_v3_gpu'
        | 'pp_structure_v3_remote'
        | 'local_vlm_openai'
        | 'host_cli_vision'
        | 'builtin_local'
        | 'hybrid_vlm';
      parserMode?: string;
      accelerator?: Exclude<ParserAcceleratorMode, 'auto'> | 'hybrid_vlm';
      elapsedMs?: number;
      fallbackUsed?: boolean;
      fallbackReason?: string | null;
      attemptedChain?: ReadonlyArray<string>;
      actualParserSource?: string;
    },
  ): ModalityParseResult {
    const provenance = metaOpts?.provenance ?? 'builtin_local';
    const parserMode = metaOpts?.parserMode ?? provenance;
    const accelerator =
      metaOpts?.accelerator ?? (parserMode === 'hybrid_vlm' ? 'hybrid_vlm' : 'builtin');
    const actualParserSource = metaOpts?.actualParserSource ?? parserMode;
    const elapsedMs = Math.max(1, metaOpts?.elapsedMs ?? 1);
    const fallbackUsed = metaOpts?.fallbackUsed ?? false;
    const fallbackReason = metaOpts?.fallbackReason ?? null;
    const attemptedChain = metaOpts?.attemptedChain
      ? [...metaOpts.attemptedChain]
      : [parserMode];

    const anchors: ParsedAnchorDraft[] = blocks.map((blk, idx) => {
      const idx1 = idx + 1;
      const structuredPayloadJson: AnchorStructuredPayloadJson = {
        ...(blk.structuredPayload ?? {}),
        parserProvenance:
          metaOpts?.provenance ?? blk.structuredPayload?.parserProvenance ?? provenance,
        parserMode,
        accelerator,
        elapsedMs,
        fallbackUsed,
        fallbackOccurred: fallbackUsed,
        fallbackReason,
        attemptedChain: [...attemptedChain],
        actualParserSource,
      };
      return {
        id: `${input.sourceId}-anc-${String(idx1).padStart(2, '0')}`,
        anchorKind: blk.kind,
        pageNo: blk.pageNo,
        locator: blk.locator,
        startSec: null,
        endSec: null,
        bboxJson: blk.bbox,
        speaker: null,
        rawText: blk.rawText,
        structuredPayloadJson,
        sortOrder: idx,
      };
    });

    const tableCount = anchors.filter((a) => a.anchorKind === 'table').length;
    const formulaCount = anchors.filter((a) => a.anchorKind === 'formula').length;
    const figureCount = anchors.filter((a) => a.anchorKind === 'figure').length;
    const paraCount = anchors.filter((a) => a.anchorKind === 'paragraph').length;

    const firstProse =
      metaOpts?.summaryOverride ||
      anchors.find((a) => a.anchorKind === 'paragraph')?.rawText ||
      anchors[0]?.rawText ||
      input.title;
    const cleanPreview = firstProse.replace(/\s+/g, ' ').trim().slice(0, 280);

    const breakdownParts: string[] = [`${paraCount} sections`];
    if (tableCount > 0) breakdownParts.push(`${tableCount} tables`);
    if (formulaCount > 0) breakdownParts.push(`${formulaCount} formulas`);
    if (figureCount > 0) breakdownParts.push(`${figureCount} figures`);

    const pageBadge = numPages ? `${numPages}p · ` : '';
    let engineLabel: string;
    if (provenance === 'local_vlm_openai') {
      engineLabel = `Local VLM${metaOpts?.modelId ? ` (${metaOpts.modelId})` : ''}`;
    } else if (provenance === 'host_cli_vision') {
      engineLabel = `Host CLI Vision${metaOpts?.modelId ? ` (${metaOpts.modelId})` : ''}`;
    } else {
      const modelTag = metaOpts?.modelId
        ? ` + ${metaOpts.modelId}`
        : provenance === 'pp_structure_v3_gpu'
          ? ' (GPU)'
          : provenance === 'pp_structure_v3_remote'
            ? ' (Remote)'
            : provenance === 'pp_structure_v3_docker'
              ? ' (Docker)'
              : '';
      engineLabel = `PP-StructureV3${modelTag}`;
    }
    const meta = `${engineLabel} · ${pageBadge}${anchors.length} anchors (${breakdownParts.join(', ')})`;
    const todayStr = input.dateRecorded?.trim() || new Date().toISOString().slice(0, 10);

    return {
      modality: 'document',
      mimeType: input.mimeType || 'application/pdf',
      summary: cleanPreview || `${input.title} (${anchors.length} PP-StructureV3 anchors)`,
      meta,
      dateRecorded: todayStr,
      durationSec: null,
      waveform: null,
      anchors,
      parserId: this.id,
      providerId: metaOpts?.providerId ?? null,
      modelId: metaOpts?.modelId ?? null,
      provenance,
      parserMode,
      accelerator,
      elapsedMs,
      fallbackUsed,
      fallbackOccurred: fallbackUsed,
      fallbackReason,
      attemptedChain,
      actualParserSource,
    };
  }
}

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

/** hq#19: Cap on full-page figure slices emitted for scanned / image-only / PPT-export PDFs so 100+ page scans never explode the anchor budget. */
export const MAX_SCANNED_PAGE_FIGURES = 20;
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
  for (let sIdx = 0; sIdx < sorted.length; sIdx++) {
    const span = sorted[sIdx]!;
    let placed = false;
    for (let i = rawBuckets.length - 1; i >= Math.max(0, rawBuckets.length - 4); i--) {
      const bucket = rawBuckets[i]!;
      const ref = bucket[0]!;
      const yTol = Math.max(0.48, Math.min(ref.h, span.h) * 0.58);
      if (Math.abs(span.y - ref.y) <= yTol) {
        // Avoid merging across a column gutter (works for centered AND off-center gutters like x=46.9%,
        // full-width left captions only ~12.79pt away, AND split right-column caption heads like "Figure" + "2: ...")
        const lastInBucket = [...bucket].sort((a, b) => a.x - b.x).at(-1)!;
        const rightEdge = lastInBucket.x + lastInBucket.w;
        const gap = span.x - rightEdge;
        const bucketText = bucket.map((s) => s.text).join(' ').trim();
        const bucketStartsCaption = /^(?:fig(?:ure)?|table|图|表)\s*\.?\s*\d+/i.test(bucketText);
        const spanTrim = span.text.trim();
        const nextSpan = sorted[sIdx + 1];
        const lookaheadCombined =
          nextSpan &&
          Math.abs(nextSpan.y - span.y) <= yTol &&
          nextSpan.x - (span.x + span.w) <= 2.5
            ? `${spanTrim} ${nextSpan.text.trim()}`
            : spanTrim;
        const startsNewCaption =
          /^(?:fig(?:ure)?|table|图|表)\s*\.?\s*\d+/i.test(spanTrim) ||
          /^(?:fig(?:ure)?|table|图|表)\s*\.?\s*\d+/i.test(lookaheadCombined);
        const minCapGap = Math.max(0.7, Math.min(ref.h, span.h) * 0.48);
        // Only split non-caption spans across a column gutter for genuine 2-column prose /
        // repeated axis labels — NEVER split multi-column table rows (e.g. `Model | NMI | Silhouette`,
        // `RA-HGNN | 0.842 | 0.691`, or `area_m2 | Room usable floor area`).
        const rowSpanCount = sorted.filter((s) => Math.abs(s.y - ref.y) <= yTol).length;
        const looksLikeTwoColBodyOrAxis =
          rowSpanCount === 2 &&
          ((rightEdge >= 32 && span.w >= 16) ||
            (bucketText.length >= 6 &&
              bucketText.toLowerCase() === spanTrim.toLowerCase()));
        const crossesColumnGutter =
          (bucketStartsCaption && startsNewCaption && gap >= minCapGap) ||
          (gap >= 2.2 && startsNewCaption) ||
          (looksLikeTwoColBodyOrAxis &&
            rightEdge <= 56 &&
            span.x >= 38 &&
            gap >= Math.max(3.5, Math.min(ref.h, span.h) * 2.2));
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
  // Protect explicit numbered Figure/Table captions AND their compact continuation lines
  // near top/bottom margins (e.g. top 770/756 or bottom 48/34) from header/footer stripping.
  const orderedForCapProtect = [...lines].sort((a, b) =>
    Math.abs(a.y - b.y) <= 0.4 ? a.x - b.x : a.y - b.y,
  );
  const protectedCaptionLines = new Set<PositionedPdfLine>();
  for (let i = 0; i < orderedForCapProtect.length; i++) {
    const base = orderedForCapProtect[i]!;
    const trimmed = base.text.trim();
    if (!FIGURE_CAPTION_RE.test(trimmed) && !TABLE_CAPTION_RE.test(trimmed)) continue;
    protectedCaptionLines.add(base);
    let prev = base;
    let added = 0;
    for (let k = i + 1; k < orderedForCapProtect.length && added < 5; k++) {
      const nxt = orderedForCapProtect[k]!;
      const nt = nxt.text.trim();
      if (!nt) continue;
      // Skip lines from the OTHER column (zero horizontal overlap with this caption)
      // instead of aborting continuation protection prematurely!
      const hOv = Math.min(base.x + base.w, nxt.x + nxt.w) - Math.max(base.x, nxt.x);
      const lineGap = nxt.y - (prev.y + prev.h);
      if (hOv <= 0) {
        if (lineGap > Math.max(3.5, prev.h * 2.5)) break;
        continue;
      }
      if (lineGap > Math.max(2.2, prev.h * 1.45)) break;
      if (Math.abs(nxt.fontSize - base.fontSize) > 0.6) break;
      if (!isCaptionContinuationAligned(base, nxt)) break;
      if (FIGURE_CAPTION_RE.test(nt) || TABLE_CAPTION_RE.test(nt)) break;
      protectedCaptionLines.add(nxt);
      prev = nxt;
      added += 1;
    }
  }

  const filtered = lines.filter((ln) => {
    const isProtectedCaption = protectedCaptionLines.has(ln);
    const isTopOrBottomMargin = ln.y < 4.5 || ln.y + ln.h > 94.5;
    if (isTopOrBottomMargin && !isProtectedCaption && (ln.text.length < 95 || BOILERPLATE_HEADER_FOOTER_RE.test(ln.text))) {
      return false;
    }
    if (BOILERPLATE_HEADER_FOOTER_RE.test(ln.text) && ln.y < 14 && !isProtectedCaption) {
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
    // Dynamically locate widest uncrossed vertical column gutter in [30%..70%]
    // (handles off-center two-column pages where gutter sits at e.g. x=46.9%).
    let splitX = 50;
    const intervals = pendingBand.map((ln) => [ln.x, ln.x + ln.w] as const);
    let bestGutterW = 0;
    for (let cx = 30; cx <= 70; cx += 0.5) {
      let crossed = false;
      let maxLeft = 0;
      let minRight = 100;
      for (const [lx, rx] of intervals) {
        if (lx < cx && rx > cx) {
          crossed = true;
          break;
        }
        if (rx <= cx && rx > maxLeft) maxLeft = rx;
        if (lx >= cx && lx < minRight) minRight = lx;
      }
      if (!crossed && maxLeft > 0 && minRight < 100) {
        const gw = minRight - maxLeft;
        if (gw > bestGutterW) {
          bestGutterW = gw;
          splitX = (maxLeft + minRight) / 2;
        }
      }
    }

    const leftCol = pendingBand.filter((ln) => ln.x + ln.w <= splitX + 1.5 && ln.x < splitX - 1.5);
    const rightCol = pendingBand.filter((ln) => ln.x >= splitX - 1.5);
    const ambiguous = pendingBand.filter(
      (ln) => !leftCol.includes(ln) && !rightCol.includes(ln),
    );

    if (leftCol.length >= 2 && rightCol.length >= 2) {
      for (const amb of ambiguous) {
        const center = amb.x + amb.w / 2;
        if (center < splitX) leftCol.push(amb);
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
      if (segments.length > 0 && segments.at(-1)!.zone === 'full') {
        segments.at(-1)!.lines.push(...merged);
      } else {
        segments.push({ zone: 'full', lines: merged });
      }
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
      // A true corner logo must lie horizontally near a side edge AND vertically in the
      // header/footer band — never drop mid-page left/right body-column numbered figures!
      const isCornerEdgeLogo =
        (bbox.x < 12 || bbox.x + bbox.w > 88) &&
        (bbox.y < 10 || bbox.y + bbox.h > 90);
      if (!hasExplicitNum || isCornerEdgeLogo) {
        return true;
      }
    }
    return false;
  }

  if (!bbox) return false;

  // hq#19: Preserve full-page / dominant body-spanning figures (e.g. scanned
  // Page 1, PPT slide exports, cover photos) instead of mistaking them for a
  // top-band header logo.
  if (bbox.w >= 70 && bbox.h >= 60) return false;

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

function isLineInsideVisualBox(
  line: PositionedPdfLine,
  visualBoxes: ReadonlyArray<AnchorBBoxJson>,
): boolean {
  const midX = line.x + line.w / 2;
  const midY = line.y + line.h / 2;
  return visualBoxes.some(
    (b) => midX >= b.x - 1 && midX <= b.x + b.w + 1 && midY >= b.y - 1 && midY <= b.y + b.h + 1,
  );
}

function isCategoricalTickRow(
  line: PositionedPdfLine,
  visualBoxes: ReadonlyArray<AnchorBBoxJson>,
  maxFont?: number,
): boolean {
  const t = line.text.trim();
  if (!t || /[!?。！？,;:]/.test(t)) return false;
  if (maxFont && maxFont > 0 && line.fontSize > 0 && line.fontSize > maxFont + 0.35) {
    return false;
  }
  const tokens =
    line.spans.length >= 3 && line.spans.every((s) => s.text.trim().length <= 12)
      ? line.spans.map((s) => s.text.trim()).filter(Boolean)
      : t.split(/\s+/).filter(Boolean);
  if (tokens.length < 3 || tokens.length > 12) return false;
  const allShortLabels = tokens.every((tok) => {
    if (tok.length > 12) return false;
    // Allow optional trailing abbreviation period (e.g. "Jan.", "Feb.", "Q1.") or numeric decimals
    const cleaned = tok.replace(/\.$/, '');
    return cleaned.length > 0 && cleaned.length <= 10;
  });
  if (!allShortLabels) return false;
  // Distinguish abbreviated categorical ticks ("Jan. Feb. Mar. Apr. May.", "0.5 1.0 1.5")
  // from natural prose sentences ("First second third fourth.").
  if (t.includes('.')) {
    const dottedTokens = tokens.filter((tok) => tok.includes('.'));
    const allNumericDecimals = dottedTokens.every((tok) => /^\d+\.\d+%?$/.test(tok));
    const allAbbrevLike =
      dottedTokens.length >= 2 &&
      dottedTokens.every((tok) => /^[A-Za-z][A-Za-z0-9]{0,4}\.$/.test(tok) || /^\d+\.\d+%?$/.test(tok));
    if (!allNumericDecimals && !allAbbrevLike) return false;
  }
  return visualBoxes.some((b) => {
    const xOv = Math.min(b.x + b.w, line.x + line.w) - Math.max(b.x, line.x);
    if (xOv < Math.min(8, line.w * 0.5)) return false;
    const distBelow = line.y - (b.y + b.h);
    const distAbove = b.y - (line.y + line.h);
    return (distBelow >= -0.8 && distBelow <= 4.0) || (distAbove >= -0.8 && distAbove <= 4.0);
  });
}

function isLineNearVisualEdge(
  line: PositionedPdfLine,
  visualBoxes: ReadonlyArray<AnchorBBoxJson>,
): boolean {
  const t = line.text.trim();
  if (!t || t.length > 60 || /[.!?。！？]$/.test(t)) return false;
  return visualBoxes.some((b) => {
    const xOv = Math.min(b.x + b.w, line.x + line.w) - Math.max(b.x, line.x);
    if (xOv < Math.min(4, line.w * 0.4)) return false;
    const distBelow = line.y - (b.y + b.h);
    const distAbove = b.y - (line.y + line.h);
    return (distBelow >= -0.8 && distBelow <= 5.5) || (distAbove >= -0.8 && distAbove <= 5.5);
  });
}

/**
 * Computes clean body-prose median font size excluding lines inside visual boxes
 * (e.g. 9pt chart tick numbers 100/200/300), short axis labels hugging a visual edge,
 * short numeric labels, and explicit Figure/Table caption lines so chart ticks/labels
 * or 3-line captions never skew prose detection.
 */
function computeCleanBodyFontMedian(
  pagesLines: ReadonlyArray<ReadonlyArray<PositionedPdfLine>>,
  pagesImageBoxes?: ReadonlyArray<ReadonlyArray<AnchorBBoxJson>>,
  pagesVectorBoxes?: ReadonlyArray<ReadonlyArray<AnchorBBoxJson>>,
): number {
  const proseFontSizes: number[] = [];
  const allFontSizes: number[] = [];
  for (let p = 0; p < pagesLines.length; p++) {
    const pLines = pagesLines[p]!;
    const visuals = [
      ...(pagesImageBoxes?.[p] ?? []),
      ...(pagesVectorBoxes?.[p] ?? []),
    ];
    let skipCaptionLinesLeft = 0;
    for (let i = 0; i < pLines.length; i++) {
      const ln = pLines[i]!;
      if (ln.fontSize <= 0) continue;
      allFontSizes.push(ln.fontSize);
      const t = ln.text.trim();
      if (!t) continue;
      if (FIGURE_CAPTION_RE.test(t) || TABLE_CAPTION_RE.test(t)) {
        skipCaptionLinesLeft = 2;
        continue;
      }
      if (skipCaptionLinesLeft > 0) {
        const prev = pLines[i - 1];
        if (prev && ln.y - (prev.y + prev.h) <= 2.4 && Math.abs(ln.fontSize - prev.fontSize) <= 0.35) {
          skipCaptionLinesLeft -= 1;
          continue;
        }
        skipCaptionLinesLeft = 0;
      }
      if (/^[\d.,%\-+×÷/°\s()]+$/.test(t)) continue;
      if (isLineInsideVisualBox(ln, visuals)) continue;
      if (isCategoricalTickRow(ln, visuals)) continue;
      if (isLineNearVisualEdge(ln, visuals)) continue;
      proseFontSizes.push(ln.fontSize);
    }
  }
  return median(proseFontSizes) || median(allFontSizes) || 9.5;
}

/**
 * Splits `fullImgCandidates` into true full-page backgrounds/scans vs foreground
 * hero figures that sit below top-of-page prose without covering it.
 */
function partitionFullPageAndForegroundImages(
  pageLines: ReadonlyArray<PositionedPdfLine>,
  imgBoxes: ReadonlyArray<AnchorBBoxJson>,
  fullCandidates: ReadonlyArray<AnchorBBoxJson>,
): { trueFullImgs: AnchorBBoxJson[]; foregroundImgs: AnchorBBoxJson[] } {
  const substantiveLines = pageLines.filter(
    (l) => l.text.trim().length > 0 && l.y >= 4.0 && l.y + l.h <= 96.0,
  );
  const trueFullImgs: AnchorBBoxJson[] = [];
  const foregroundImgs: AnchorBBoxJson[] = [...imgBoxes];

  for (const cand of fullCandidates) {
    // Truly full-bleed (>=96x96) is always a full-page image/background.
    if (cand.w >= 96 && cand.h >= 96) {
      trueFullImgs.push(cand);
      continue;
    }
    // Otherwise (e.g. w=91, h=85 below 4 lines of top prose at y<14): check whether
    // it actually covers the page's text. If text sits cleanly outside it, it is a
    // foreground main hero figure, NOT a full-page background!
    if (substantiveLines.length === 0) {
      trueFullImgs.push(cand);
      continue;
    }
    const coveredLines = substantiveLines.filter((l) => {
      const midX = l.x + l.w / 2;
      const midY = l.y + l.h / 2;
      return midX >= cand.x && midX <= cand.x + cand.w && midY >= cand.y && midY <= cand.y + cand.h;
    }).length;
    if (coveredLines >= Math.ceil(substantiveLines.length * 0.5)) {
      trueFullImgs.push(cand);
    } else {
      foregroundImgs.push(cand);
    }
  }
  return { trueFullImgs, foregroundImgs };
}

function isSmallCornerOrEdgeBadge(bbox: AnchorBBoxJson): boolean {
  if (bbox.w * bbox.h < 200) return true;
  if (bbox.w < 24 && bbox.h < 24) {
    const nearTopOrBottom = bbox.y < 14 || bbox.y + bbox.h > 86;
    const nearLeftOrRight = bbox.x < 18 || bbox.x + bbox.w > 82;
    if (nearTopOrBottom && nearLeftOrRight) return true;
  }
  return false;
}

function isCaptionContinuationAligned(
  baseLine: Pick<PositionedPdfLine, 'x' | 'w'>,
  nextLine: Pick<PositionedPdfLine, 'x' | 'w'>,
): boolean {
  const leftAligned = Math.abs(nextLine.x - baseLine.x) <= 4.0;
  const baseCenter = baseLine.x + baseLine.w / 2;
  const nextCenter = nextLine.x + nextLine.w / 2;
  const horizOv =
    Math.min(baseLine.x + baseLine.w, nextLine.x + nextLine.w) -
    Math.max(baseLine.x, nextLine.x);
  const centerAligned = Math.abs(nextCenter - baseCenter) <= 5.5 && horizOv > 0;
  return leftAligned || centerAligned;
}

function isScannedOrImageSlidePage(
  pageLines: ReadonlyArray<PositionedPdfLine>,
  fullImgs: ReadonlyArray<AnchorBBoxJson>,
  foregroundImgs: ReadonlyArray<AnchorBBoxJson> = [],
  pageNo = 1,
  vecBoxes: ReadonlyArray<AnchorBBoxJson> = [],
): boolean {
  if (fullImgs.length === 0) return false;
  const substantiveLines = pageLines.filter(
    (l) => l.text.trim().length > 0 && l.y >= 4.0 && l.y + l.h <= 96.0,
  );
  const pageChars = substantiveLines.reduce((acc, l) => acc + l.text.trim().length, 0);
  const isTextlessPage = pageChars < 90;

  // Only veto full-page scan when there is at least one EMITTABLE standalone foreground
  // image. Tiny corner badges on ANY page (e.g. 78x60 on pages 1, 2, 3) must NEVER veto
  // a full-page scan!
  const hasEmittableForeground = foregroundImgs.some((ib) => {
    if (ib.w < 12 || ib.h < 7) return false;
    if (isSmallCornerOrEdgeBadge(ib)) return false;
    const isMainHero = isTextlessPage && isHeroPhotoOnTextlessPage(ib);
    return isMainHero || !isPage1CoverOrLogoFigure(pageNo, ib, '', false);
  });
  if (hasEmittableForeground) return false;

  if (substantiveLines.length === 0) return true;
  // Pure caption-only scan: ONLY when ALL substantive lines on the page form ONE compact,
  // uniformly spaced, aligned Figure/Table caption group (NO vertically isolated body prose
  // AND NO paragraph-gap jump at ANY boundary k — regardless of trailing period or 280 chars!).
  const sortedSub = [...substantiveLines].sort((a, b) => a.y - b.y);
  const firstSubTrim = sortedSub[0]!.text.trim();
  const gaps: number[] = [];
  for (let k = 0; k + 1 < sortedSub.length; k++) {
    gaps.push(sortedSub[k + 1]!.y - (sortedSub[k]!.y + sortedSub[k]!.h));
  }
  let hasParagraphGapBoundary = false;
  const DANGLING_CAP_TAIL_RE =
    /(?:[,;:\-(]|\b(?:of|in|on|at|to|for|with|from|by|across|between|under|over|during|through|into|and|or|the|a|an|that|which|as))$/i;
  const firstIsCaption =
    FIGURE_CAPTION_RE.test(firstSubTrim) || TABLE_CAPTION_RE.test(firstSubTrim);
  const isCoverTitleBlock =
    sortedSub.length === 2 &&
    (sortedSub[0]!.h >= 1.56 ||
      sortedSub[1]!.h >= 1.56 ||
      sortedSub[0]!.h > sortedSub[1]!.h * 1.05) &&
    gaps[0]! <= 15.0;
  const looksLikeStandaloneSingleProse = (line: PositionedPdfLine, gapFromPrev = 0): boolean => {
    const trimmed = line.text.trim();
    if (!trimmed) return false;
    const firstWord = trimmed.split(/\s+/)[0] ?? '';
    const notLowercaseCont = !/^[a-z]/.test(trimmed) || /[a-z][A-Z]/.test(firstWord);
    // Caption-first pages: distant lines (far past caption continuation spacing) reuse the
    // exact same unified prose-sentence helper so e.g. `iPhone`/`macOS` or `13pt` prose
    // is never swallowed by the display-size cover guard!
    if (firstIsCaption) {
      const farFromCaption = gapFromPrev > Math.max(2.8, line.h * 2.2);
      if (farFromCaption && isCompleteSentenceProseLine(trimmed, undefined, line)) return true;
      if (line.h >= 1.56) return false;
      return trimmed.length >= 45 && notLowercaseCont;
    }
    // Scale-invariant cover protection ONLY for display-sized typography (line.h >= 1.56% of pageH)
    // or a compact non-caption title/subtitle hierarchy block (gap <= 15% of pageH).
    if (line.h >= 1.56) return false;
    if (isCoverTitleBlock && !/[.!?。！？]$/.test(trimmed)) return false;
    if (isCompleteSentenceProseLine(trimmed, undefined, line)) return true;
    return !isCoverTitleBlock && trimmed.length >= 45 && notLowercaseCont;
  };
  if (gaps.length >= 2) {
    for (let k = 1; k < sortedSub.length; k++) {
      const tailLines = sortedSub.slice(k);
      const isLastSingleLine = tailLines.length === 1;
      if (!isLastSingleLine) {
        const tailGaps = gaps.slice(k);
        const tailMedianGap = median(tailGaps);
        const prevLineTrim = sortedSub[k - 1]!.text.trim();
        const prevComplete = !DANGLING_CAP_TAIL_RE.test(prevLineTrim);
        const tailFirstTrim = tailLines[0]!.text.trim();
        const tailFirstWord = tailFirstTrim.split(/\s+/)[0] ?? '';
        const tailNotLowercaseCont =
          !/^[a-z]/.test(tailFirstTrim) || /[a-z][A-Z]/.test(tailFirstWord);
        const tailJoined = tailLines.map((l) => l.text.trim()).join(' ');
        const farWrappedProse =
          firstIsCaption &&
          gaps[k - 1]! > Math.max(2.8, tailLines[0]!.h * 2.2) &&
          buildLogicalProseLineGroups(tailLines).some((g) =>
            isCompleteSentenceProseLine(joinPdfProseStrings(g.map((l) => l.text))),
          );
        const tailLooksLikeRealProse =
          prevComplete &&
          (farWrappedProse ||
            (tailNotLowercaseCont &&
              (tailJoined.length >= 90 ||
                (tailJoined.length >= 45 && /[.!?。！？]$/.test(tailJoined)))));
        if (gaps[k - 1]! > tailMedianGap + 0.25 && tailLooksLikeRealProse) {
          hasParagraphGapBoundary = true;
          break;
        }
      } else {
        // Last boundary k = n - 1: detect a single standalone prose line (allowing digit start
        // and unpunctuated lines after captions, while protecting cover title + subtitle pages).
        if (looksLikeStandaloneSingleProse(tailLines[0]!, gaps[k - 1]!)) {
          const prevLineTrim = sortedSub[k - 1]!.text.trim();
          const prevComplete = !DANGLING_CAP_TAIL_RE.test(prevLineTrim);
          const prevGaps = gaps.slice(0, k - 1);
          const hasJumpAfterMultiLineCaption =
            k >= 2 && prevComplete && gaps[k - 1]! > median(prevGaps) + 0.35;
          const hasJumpAfterSingleLineCaption =
            k === 1 &&
            prevComplete &&
            gaps[0]! > Math.max(2.0, sortedSub[0]!.h * 1.6);
          if (hasJumpAfterMultiLineCaption || hasJumpAfterSingleLineCaption) {
            hasParagraphGapBoundary = true;
            break;
          }
        }
      }
    }
  } else if (gaps.length === 1) {
    const prevComplete = !DANGLING_CAP_TAIL_RE.test(firstSubTrim);
    if (
      looksLikeStandaloneSingleProse(sortedSub[1]!, gaps[0]!) &&
      prevComplete &&
      gaps[0]! > Math.max(2.0, sortedSub[0]!.h * 1.6)
    ) {
      hasParagraphGapBoundary = true;
    }
  }
  const hasDistinctFontProseAfterCaption =
    sortedSub.length >= 3 &&
    /[.!?。！？]$/.test(firstSubTrim) &&
    sortedSub[1]!.fontSize > sortedSub[0]!.fontSize + 0.35;
  // Explicit standalone prose after caption NEVER falls back to scanned page via pageChars < 100!
  if (hasParagraphGapBoundary || hasDistinctFontProseAfterCaption) {
    return false;
  }
  const isSingleCompactCaptionGroup =
    (FIGURE_CAPTION_RE.test(firstSubTrim) || TABLE_CAPTION_RE.test(firstSubTrim)) &&
    sortedSub.length <= 10 &&
    pageChars < 600 &&
    sortedSub.every((cur, idx) => {
      if (idx === 0) return true;
      const prev = sortedSub[idx - 1]!;
      const gap = cur.y - (prev.y + prev.h);
      if (gap > Math.max(2.8, prev.h * 1.6)) return false;
      if (Math.abs(cur.fontSize - sortedSub[0]!.fontSize) > 0.6) return false;
      return isCaptionContinuationAligned(sortedSub[0]!, cur);
    });
  if (isSingleCompactCaptionGroup) {
    return vecBoxes.length === 0;
  }

  const longProseLines = substantiveLines.filter((l) => l.text.trim().length >= 90).length;
  if (longProseLines >= 2) return false;

  // Full-page scan + single cover title (e.g. 68 chars) -> scanned slide page
  if (substantiveLines.length === 1) return true;
  if (substantiveLines.length <= 3 && pageChars < 100) return true;
  return pageChars < 90;
}

function isHeroPhotoOnTextlessPage(bbox: AnchorBBoxJson): boolean {
  // Preserve meaningful photos on textless / single-title Page 1 (e.g. two 264x240 photos
  // at w=44%, h=30%, y=5%) while still rejecting small corner publisher logos (<24x24).
  return (bbox.w >= 25 && bbox.h >= 20) || bbox.w * bbox.h >= 1000;
}

function getSignificantUncaptionedVectorBoxes(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  claimed?: ReadonlySet<number>,
): AnchorBBoxJson[] {
  return boxes.filter((vb, idx) => {
    if (claimed?.has(idx)) return false;
    return (vb.w >= 12 && vb.h >= 10) || vb.w * vb.h >= 180;
  });
}

export function extractPPStructureBlocksFromPages(
  pagesLines: ReadonlyArray<ReadonlyArray<PositionedPdfLine>>,
  pagesImageBoxes?: ReadonlyArray<ReadonlyArray<AnchorBBoxJson>>,
  pagesVectorBoxes?: ReadonlyArray<ReadonlyArray<AnchorBBoxJson>>,
  pagesFullPageImageBoxes?: ReadonlyArray<ReadonlyArray<AnchorBBoxJson>>,
): PPStructureLayoutBlock[] {
  const bodyFontMedian = computeCleanBodyFontMedian(
    pagesLines,
    pagesImageBoxes,
    pagesVectorBoxes,
  );

  const structuralBlocks: PPStructureLayoutBlock[] = [];
  const proseBlocks: PPStructureLayoutBlock[] = [];

  let activeSection: string | null = 'Overview & Abstract';
  let reachedReferences = false;
  let tableSeq = 0;
  let formulaSeq = 0;
  let figureSeq = 0;
  let footnoteSeq = 0;
  let sectionParaSeq = 0;
  let emittedFullPageFigures = 0;

  for (let pageIdx = 0; pageIdx < pagesLines.length; pageIdx++) {
    const rawPageLines = pagesLines[pageIdx]!;
    const pageNo = rawPageLines[0]?.pageNo ?? pageIdx + 1;
    const rawVecBoxes = pagesVectorBoxes?.[pageIdx] ?? [];
    const { trueFullImgs: rawFullImgBoxes, foregroundImgs: rawImgBoxes } =
      partitionFullPageAndForegroundImages(
        rawPageLines,
        pagesImageBoxes?.[pageIdx] ?? [],
        pagesFullPageImageBoxes?.[pageIdx] ?? [],
      );
    const claimedImgIndices = new Set<number>();
    const claimedVecIndices = new Set<number>();
    const consumedChartLabelLines = new Set<PositionedPdfLine>();
    const pageProseEntries: Array<{ block: PPStructureLayoutBlock; lines: PositionedPdfLine[] }> = [];

    const resolveEffectiveColumn = (
      captionBox: AnchorBBoxJson,
      zoneKind: 'full' | 'left' | 'right',
    ): 'full' | 'left' | 'right' => {
      if (zoneKind === 'left' || zoneKind === 'right') return zoneKind;
      // Even when XY-cut merges a single same-baseline line per column into 'full',
      // infer the caption's own column directly from its horizontal interval.
      if (captionBox.x + captionBox.w <= 53.5 && captionBox.x < 46 && captionBox.w < 48) {
        return 'left';
      }
      if (captionBox.x >= 46.5 && captionBox.w < 48) {
        return 'right';
      }
      return 'full';
    };

    const hasBarrierLineBetween = (
      candBox: AnchorBBoxJson,
      captionBox: AnchorBBoxJson,
      captionLineSet: Set<PositionedPdfLine>,
      captionFontSizeOverride?: number,
    ): boolean => {
      const candAbove = candBox.y + candBox.h <= captionBox.y + 4;
      const bandTop = candAbove
        ? candBox.y + candBox.h - 0.4
        : captionBox.y + captionBox.h - 0.4;
      const bandBottom = candAbove
        ? captionBox.y + 0.4
        : candBox.y + 0.4;
      if (bandBottom <= bandTop + 1.0) return false;

      const spanLeft = Math.min(candBox.x, captionBox.x);
      const spanRight = Math.max(candBox.x + candBox.w, captionBox.x + captionBox.w);
      const minOverlap = Math.min(12, Math.max(4, candBox.w * 0.35));
      const captionFont =
        captionFontSizeOverride && captionFontSizeOverride > 0
          ? captionFontSizeOverride
          : captionLineSet.size > 0
            ? Array.from(captionLineSet)[0]!.fontSize
            : bodyFontMedian;

      // Collect non-caption, non-numeric lines inside the band for compact 1-2 line centered axis check
      const bandLines: PositionedPdfLine[] = [];
      for (const line of rawPageLines) {
        if (captionLineSet.has(line)) continue;
        if (line.y < 4.5 || line.y + line.h > 94.5) continue;
        const lineMidY = line.y + line.h / 2;
        if (lineMidY <= bandTop || lineMidY >= bandBottom) continue;
        const horizOv =
          Math.min(spanRight, line.x + line.w) - Math.max(spanLeft, line.x);
        if (horizOv < minOverlap) continue;
        const lineTrim = line.text.trim();
        if (!lineTrim) continue;
        if (
          FIGURE_CAPTION_RE.test(lineTrim) ||
          TABLE_CAPTION_RE.test(lineTrim) ||
          Boolean(isLikelyHeadingLine(line, bodyFontMedian))
        ) {
          return true;
        }
        if (/^[\d.,%\-+×÷/°\s()]+$/.test(lineTrim)) continue;
        // Skip categorical tick rows hugging the chart edge (e.g. "Mon Tue Wed Thu Fri")
        if (isCategoricalTickRow(line, [candBox], captionFont)) continue;
        bandLines.push(line);
      }

      if (bandLines.length === 0) return false;

      // Recognize compact 1-2 line centered axis-label groups (e.g. "Observation time across" /
      // "the first four weeks") sitting directly against a chart edge.
      if (bandLines.length <= 2) {
        const candCenter = candBox.x + candBox.w / 2;
        const dists = bandLines.map((l) =>
          candAbove
            ? Math.max(0, l.y - (candBox.y + candBox.h))
            : Math.max(0, candBox.y - (l.y + l.h)),
        );
        const allAxisLike = bandLines.every((l) => {
          const lt = l.text.trim();
          const lc = l.x + l.w / 2;
          const fontOk =
            (bodyFontMedian > 0 && l.fontSize > 0 && l.fontSize < bodyFontMedian * 0.96) ||
            (captionFont > 0 && l.fontSize > 0 && l.fontSize <= captionFont + 0.35);
          return (
            fontOk &&
            l.w <= candBox.w * 0.85 &&
            Math.abs(lc - candCenter) <= candBox.w * 0.30 &&
            !/[.!?。！？]$/.test(lt) &&
            lt.length <= 65
          );
        });
        if (allAxisLike && Math.min(...dists) <= 5.5 && Math.max(...dists) <= 10.5) {
          return false;
        }
      }

      for (const line of bandLines) {
        const lineTrim = line.text.trim();

        // Skip single-line edge-hugging axis labels / figure annotations
        const distFromCandEdge = candAbove
          ? Math.max(0, line.y - (candBox.y + candBox.h))
          : Math.max(0, candBox.y - (line.y + line.h));
        const lineCenterX = line.x + line.w / 2;
        const centeredOnCand =
          lineCenterX >= candBox.x - 2 &&
          lineCenterX <= candBox.x + candBox.w + 2 &&
          line.w <= candBox.w + 8;
        const isFontCompatible =
          (bodyFontMedian > 0 && line.fontSize > 0 && line.fontSize < bodyFontMedian * 0.96) ||
          (captionFont > 0 && line.fontSize > 0 && line.fontSize <= captionFont + 0.35);
        const stackedWithAnotherProseLine = rawPageLines.some((other) => {
          if (other === line || captionLineSet.has(other)) return false;
          const ot = other.text.trim();
          if (!ot || /^[\d.,%\-+×÷/°\s()]+$/.test(ot)) return false;
          const oMidY = other.y + other.h / 2;
          if (oMidY <= bandTop || oMidY >= bandBottom) return false;
          const isDifferentLine = Math.abs(other.y - line.y) >= Math.max(0.9, line.h * 0.55);
          const horizOverlap =
            Math.min(other.x + other.w, line.x + line.w) - Math.max(other.x, line.x);
          if (!isDifferentLine || horizOverlap <= 0) return false;
          return (
            Math.abs(other.y - (line.y + line.h)) <= 2.4 ||
            Math.abs(line.y - (other.y + other.h)) <= 2.4
          );
        });
        const isAxisOrTickLabel =
          distFromCandEdge <= 5.5 &&
          centeredOnCand &&
          isFontCompatible &&
          !stackedWithAnotherProseLine &&
          !/[.!?。！？]$/.test(lineTrim) &&
          lineTrim.length <= 65;
        if (isAxisOrTickLabel) continue;

        // Skip tight caption-like continuation lines sitting immediately below a top caption
        const distFromCapEdge = candAbove
          ? Math.max(0, captionBox.y - (line.y + line.h))
          : Math.max(0, line.y - (captionBox.y + captionBox.h));
        const isTightCaptionContinuation =
          !candAbove &&
          distFromCapEdge <= 2.2 &&
          line.fontSize > 0 &&
          captionFont > 0 &&
          line.fontSize <= captionFont + 0.3 &&
          isCaptionContinuationAligned(captionBox, line);
        if (isTightCaptionContinuation) continue;

        if (lineTrim.length >= 12) {
          return true;
        }
      }
      return false;
    };

    // hq#19: Unified scoring across raster + vector boxes; strictly forbids
    // cross-column steals, strongly prefers positive horizontal overlap, and
    // skips candidates separated by true prose/caption barriers (not axis labels).
    const findBestVisualBox = (
      captionBox: AnchorBBoxJson | null,
      captionLineSet: Set<PositionedPdfLine>,
      zoneKind: 'full' | 'left' | 'right',
    ): AnchorBBoxJson | null => {
      if (!captionBox) return null;
      const pool: Array<{ kind: 'image' | 'vector'; idx: number; box: AnchorBBoxJson }> = [];
      for (let i = 0; i < rawImgBoxes.length; i++) {
        if (!claimedImgIndices.has(i)) {
          pool.push({ kind: 'image', idx: i, box: rawImgBoxes[i]! });
        }
      }
      for (let i = 0; i < rawVecBoxes.length; i++) {
        if (!claimedVecIndices.has(i)) {
          pool.push({ kind: 'vector', idx: i, box: rawVecBoxes[i]! });
        }
      }
      if (pool.length === 0) return null;

      const effectiveCol = resolveEffectiveColumn(captionBox, zoneKind);
      let best: { kind: 'image' | 'vector'; idx: number; box: AnchorBBoxJson } | null = null;
      let bestScore = Infinity;

      for (const cand of pool) {
        const ib = cand.box;
        // Strict column isolation using effective caption column
        const isNarrowCand = ib.w < 48;
        if (effectiveCol === 'left' && isNarrowCand && ib.x >= 49.5) continue;
        if (effectiveCol === 'right' && isNarrowCand && ib.x + ib.w <= 50.5) continue;

        const horizOverlap =
          Math.min(captionBox.x + captionBox.w, ib.x + ib.w) -
          Math.max(captionBox.x, ib.x);
        if (horizOverlap < -8) continue;

        const gapAbove = captionBox.y - (ib.y + ib.h);
        const gapBelow = ib.y - (captionBox.y + captionBox.h);
        const vDist =
          gapAbove >= -6 && gapAbove <= 36
            ? Math.max(0, gapAbove)
            : gapBelow >= -6 && gapBelow <= 32
              ? Math.max(0, gapBelow) + 2
              : Infinity;
        if (vDist === Infinity) continue;

        // Never jump across intervening body prose, headings, or another caption
        if (hasBarrierLineBetween(ib, captionBox, captionLineSet)) continue;

        // Strongly prioritize actual positive horizontal overlap so a same-column
        // graphic always beats a closer neighboring/negative-overlap box.
        const overlapPenalty = horizOverlap >= 2 ? 0 : horizOverlap >= 0 ? 12 : 100;
        const kindTieBreak = cand.kind === 'image' ? 0 : 0.25;
        const score = vDist + overlapPenalty + kindTieBreak;
        if (score < bestScore) {
          bestScore = score;
          best = cand;
        }
      }

      if (!best) return null;
      if (best.kind === 'image') claimedImgIndices.add(best.idx);
      else claimedVecIndices.add(best.idx);
      return best.box;
    };

    const inferFigureBoxFromWhitespace = (
      captionBox: AnchorBBoxJson,
      captionLineSet: Set<PositionedPdfLine>,
      zoneKind: 'full' | 'left' | 'right',
    ): AnchorBBoxJson | null => {
      const isNarrowCentered =
        zoneKind === 'full' &&
        captionBox.x > 18 &&
        captionBox.x + captionBox.w < 82;
      const estLeft =
        zoneKind === 'left'
          ? Math.max(4, Math.min(captionBox.x, 8))
          : zoneKind === 'right'
            ? Math.max(50, Math.min(captionBox.x, 53))
            : isNarrowCentered
              ? 8
              : Math.max(4, captionBox.x);
      const estRight =
        zoneKind === 'left'
          ? Math.min(49, Math.max(captionBox.x + captionBox.w, 46))
          : zoneKind === 'right'
            ? Math.min(96, Math.max(captionBox.x + captionBox.w, 92))
            : isNarrowCentered
              ? 92
              : Math.min(96, Math.max(captionBox.x + captionBox.w, estLeft + Math.max(captionBox.w, 48)));
      const estWidth = Math.max(12, estRight - estLeft);

      const capBottom = captionBox.y + captionBox.h;
      let nearestAboveBottom: number | null = null;
      let nearestBelowTop: number | null = null;

      for (const line of rawPageLines) {
        if (captionLineSet.has(line)) continue;
        // Skip running headers / footers at the page margin
        if (line.y < 4.5 || line.y + line.h > 94.5) continue;
        const lineOverlap =
          Math.min(estRight, line.x + line.w) - Math.max(estLeft, line.x);
        if (lineOverlap < 2) continue;

        const lineBottom = line.y + line.h;
        if (lineBottom <= captionBox.y + 0.5) {
          if (nearestAboveBottom === null || lineBottom > nearestAboveBottom) {
            nearestAboveBottom = lineBottom;
          }
        } else if (line.y >= capBottom - 0.5) {
          if (nearestBelowTop === null || line.y < nearestBelowTop) {
            nearestBelowTop = line.y;
          }
        }
      }

      const aboveBound = nearestAboveBottom !== null ? nearestAboveBottom + 0.8 : 6;
      const belowBound = nearestBelowTop !== null ? nearestBelowTop - 0.8 : 93;
      const freeAbove = Math.max(0, captionBox.y - aboveBound);
      const freeBelow = Math.max(0, belowBound - capBottom);

      if (freeAbove < 4 && freeBelow < 4) {
        return null;
      }

      const maxInferHeight = 32;
      if (freeAbove >= freeBelow) {
        const inferredTop = Math.max(aboveBound, captionBox.y - maxInferHeight);
        if (captionBox.y - inferredTop < 3) return null;
        return normalizeBBox0To100({
          x: estLeft,
          y: inferredTop,
          w: Math.min(100 - estLeft, estWidth),
          h: capBottom - inferredTop,
        });
      }

      const inferredBottom = Math.min(belowBound, capBottom + maxInferHeight);
      if (inferredBottom - capBottom < 3) return null;
      return normalizeBBox0To100({
        x: estLeft,
        y: captionBox.y,
        w: Math.min(100 - estLeft, estWidth),
        h: inferredBottom - captionBox.y,
      });
    };

    // hq#19: Scanned / image-only / PPT-export page (never steals foreground photos or captions,
    // never lets a tiny corner badge on any page veto a full-page scan, and preserves a
    // full-page scan carrying only a Figure/Table caption text layer).
    if (isScannedOrImageSlidePage(rawPageLines, rawFullImgBoxes, rawImgBoxes, pageNo, rawVecBoxes)) {
      if (emittedFullPageFigures < MAX_SCANNED_PAGE_FIGURES) {
        emittedFullPageFigures += 1;
        figureSeq += 1;
        const shortTitle = joinPdfProseStrings(
          rawPageLines.map((l) => l.text.trim()).filter(Boolean),
        ).slice(0, 600);
        const caption = shortTitle
          ? `Page ${pageNo}: ${shortTitle}`
          : `Scanned Visual Page #${pageNo}`;
        structuralBlocks.push({
          pageNo,
          kind: 'figure',
          sectionTitle: activeSection,
          locator: `Page ${pageNo} · Figure #${figureSeq}`,
          bbox: rawFullImgBoxes[0]!,
          rawText: caption,
          structuredPayload: {
            figureCaption: caption,
          },
        });
      }
      continue;
    }

    if (rawPageLines.length === 0 && rawImgBoxes.length === 0 && rawVecBoxes.length === 0) continue;
    const zones = orderPageLinesByXYCut(rawPageLines);

    for (const zone of zones) {
      const zLines = zone.lines;
      let proseBuf: PositionedPdfLine[] = [];

      const flushProse = () => {
        if (proseBuf.length === 0) return;
        const flushedLines = proseBuf.filter((l) => !consumedChartLabelLines.has(l));
        proseBuf = [];
        if (flushedLines.length === 0) return;
        const joined = joinPdfProseStrings(flushedLines.map((l) => l.text));
        const box = unionBBox(
          flushedLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
        );
        const hasCjk = /[\u4E00-\u9FFF]/.test(joined);
        const minLen = hasCjk ? 24 : 50;
        if (joined.length < minLen || reachedReferences) return;
        sectionParaSeq += 1;
        const secLabel = activeSection ? ` · ${activeSection.slice(0, 48)}` : '';
        const block: PPStructureLayoutBlock = {
          pageNo,
          kind: 'paragraph',
          sectionTitle: activeSection,
          locator: `Page ${pageNo}${secLabel} (§${sectionParaSeq})`,
          bbox: box,
          rawText: joined,
          structuredPayload: null,
        };
        proseBlocks.push(block);
        pageProseEntries.push({ block, lines: flushedLines });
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
          // hq#19: First check whether this caption ALREADY has a directly adjacent unclaimed
          // visual box immediately ABOVE it (bottom-caption pattern). If so, NEVER treat it
          // as a top caption or absorb prose lines sitting between this figure and a lower figure!
          const baseCaptionFont = figLines[0]!.fontSize;
          const isDistinctCaptionFont =
            bodyFontMedian > 0 &&
            baseCaptionFont > 0 &&
            baseCaptionFont < bodyFontMedian - 0.3;

          const firstCapUnion = unionBBox(figLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })));
          const hasDirectVisualAbove = firstCapUnion
            ? (() => {
                const effCol = resolveEffectiveColumn(firstCapUnion, zone.zone);
                const firstSet = new Set(figLines);
                return [
                  ...rawImgBoxes.filter((_, i) => !claimedImgIndices.has(i)),
                  ...rawVecBoxes.filter((_, i) => !claimedVecIndices.has(i)),
                ].some((vb) => {
                  const isNarrowCand = vb.w < 48;
                  if (effCol === 'left' && isNarrowCand && vb.x >= 49.5) return false;
                  if (effCol === 'right' && isNarrowCand && vb.x + vb.w <= 50.5) return false;
                  const hOv =
                    Math.min(firstCapUnion.x + firstCapUnion.w, vb.x + vb.w) -
                    Math.max(firstCapUnion.x, vb.x);
                  if (hOv < 2) return false;
                  const gapAbove = firstCapUnion.y - (vb.y + vb.h);
                  if (gapAbove < -4.0 || gapAbove > 14) return false;
                  return !hasBarrierLineBetween(vb, firstCapUnion, firstSet, baseCaptionFont);
                });
              })()
            : false;

          const candidateTopLines: PositionedPdfLine[] = [...figLines];
          if (!hasDirectVisualAbove) {
            let probeIdx = idx;
            while (probeIdx < zLines.length && candidateTopLines.length < 6) {
              const nxt = zLines[probeIdx]!;
              const prev = candidateTopLines.at(-1)!;
              const lineGap = nxt.y - (prev.y + prev.h);
              const maxCapGap = Math.max(2.2, prev.h * 1.45);
              if (lineGap > maxCapGap) break;
              if (
                baseCaptionFont > 0 &&
                nxt.fontSize > 0 &&
                (nxt.fontSize > baseCaptionFont + 0.45 ||
                  baseCaptionFont - nxt.fontSize > Math.max(0.8, baseCaptionFont * 0.12))
              ) {
                break;
              }
              if (!isCaptionContinuationAligned(figLines[0]!, nxt)) break;
              if (
                matchAcademicCaptionLine('table', nxt, zLines[probeIdx + 1]) ||
                matchAcademicCaptionLine('figure', nxt, zLines[probeIdx + 1]) ||
                isLikelyHeadingLine(nxt, bodyFontMedian)
              ) {
                break;
              }
              candidateTopLines.push(nxt);
              probeIdx += 1;
            }
          }

          let topCaptionEndCount = 0;
          if (!hasDirectVisualAbove && candidateTopLines.length > figLines.length) {
            const probeUnion = unionBBox(candidateTopLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })));
            if (probeUnion) {
              const effCol = resolveEffectiveColumn(probeUnion, zone.zone);
              const probeSet = new Set(candidateTopLines);
              const visualBelow = [
                ...rawImgBoxes.filter((_, i) => !claimedImgIndices.has(i)),
                ...rawVecBoxes.filter((_, i) => !claimedVecIndices.has(i)),
              ].some((vb) => {
                const isNarrowCand = vb.w < 48;
                if (effCol === 'left' && isNarrowCand && vb.x >= 49.5) return false;
                if (effCol === 'right' && isNarrowCand && vb.x + vb.w <= 50.5) return false;
                const hOv =
                  Math.min(probeUnion.x + probeUnion.w, vb.x + vb.w) -
                  Math.max(probeUnion.x, vb.x);
                if (hOv < 2) return false;
                const gapBelow = vb.y - (probeUnion.y + probeUnion.h);
                if (gapBelow < -2.0 || gapBelow > 24) return false;
                return !hasBarrierLineBetween(vb, probeUnion, probeSet, baseCaptionFont);
              });
              if (visualBelow) {
                topCaptionEndCount = candidateTopLines.length;
              }
            }
          }

          if (topCaptionEndCount > figLines.length) {
            const extra = topCaptionEndCount - figLines.length;
            figLines.push(...zLines.slice(idx, idx + extra));
            idx += extra;
          } else {
            while (idx < zLines.length && figLines.length < 6) {
              const nxt = zLines[idx]!;
              const prev = figLines.at(-1)!;
              const prevEnded = /[.!?。！？]$/.test(prev.text.trim());
              const lineGap = nxt.y - (prev.y + prev.h);
              const maxCapGap = Math.max(2.2, prev.h * 1.45);
              if (lineGap > maxCapGap) break;
              // Immediately stop when font size jumps UP toward body prose (e.g. 10pt caption -> 11pt prose)
              if (
                baseCaptionFont > 0 &&
                nxt.fontSize > 0 &&
                (nxt.fontSize > baseCaptionFont + 0.45 ||
                  (isDistinctCaptionFont && nxt.fontSize >= bodyFontMedian - 0.25) ||
                  baseCaptionFont - nxt.fontSize > Math.max(0.8, baseCaptionFont * 0.12))
              ) {
                break;
              }
              if (!isCaptionContinuationAligned(figLines[0]!, nxt)) break;
              if (
                matchAcademicCaptionLine('table', nxt, zLines[idx + 1]) ||
                matchAcademicCaptionLine('figure', nxt, zLines[idx + 1]) ||
                isLikelyHeadingLine(nxt, bodyFontMedian)
              ) {
                break;
              }
              // Without a top-caption visual below, NEVER absorb same-size prose after sentence end.
              if (prevEnded && !isDistinctCaptionFont) {
                break;
              }
              // Even for a caption whose short title lacks a trailing period (whether above a
              // body paragraph below a visual OR over a full-page background with a paragraph
              // gap jump), stop immediately when an independent multi-line body prose paragraph
              // resumes underneath (generic structural/syntactic rule — NO English word list!).
              if (!prevEnded) {
                const prevTrim = prev.text.trim();
                const nxtTrim = nxt.text.trim();
                const DANGLING_TAIL_RE =
                  /(?:[,;:\-(]|\b(?:of|in|on|at|to|for|with|from|by|across|between|under|over|during|through|into|and|or|the|a|an|that|which|as))$/i;
                const prevLooksCompleteTitle = !DANGLING_TAIL_RE.test(prevTrim);
                const nxtNotLowercaseCont = !/^[a-z]/.test(nxtTrim);
                const nxtNext = zLines[idx + 1];
                const nxtGap = nxtNext ? nxtNext.y - (nxt.y + nxt.h) : Infinity;
                const prevGap = nxt.y - (prev.y + prev.h);
                const isMultiLineProse =
                  Boolean(
                    nxtNext &&
                      nxtGap <= Math.max(2.2, nxt.h * 1.45) &&
                      nxtNext.w >= nxt.w * 0.65 &&
                      (nxt.w >= 24 || nxtNext.w >= 24),
                  );
                const endsSoonWithPunct = zLines
                  .slice(idx, idx + 4)
                  .some((l) => /[.!?。！？]$/.test(l.text.trim()));
                const hasParaGapJump = Boolean(nxtNext && prevGap > nxtGap + 0.15);
                if (
                  prevLooksCompleteTitle &&
                  nxtNotLowercaseCont &&
                  ((hasDirectVisualAbove && figLines.length === 1 && nxt.w > prev.w + 4) ||
                    (hasDirectVisualAbove && isMultiLineProse && endsSoonWithPunct) ||
                    (hasParaGapJump && (isMultiLineProse || endsSoonWithPunct)))
                ) {
                  break;
                }
              }
              // Even for smaller-font captions, stop after sentence end when full-width body prose resumes.
              if (
                prevEnded &&
                isDistinctCaptionFont &&
                nxt.w > prev.w + 8 &&
                zLines[idx + 1] &&
                zLines[idx + 1]!.w > prev.w + 8
              ) {
                break;
              }
              figLines.push(nxt);
              idx += 1;
            }
          }
          const caption = joinPdfProseStrings(figLines.map((l) => l.text));
          const captionBox = unionBBox(
            figLines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
          );
          const captionLineSet = new Set(figLines);
          // Unified bitmap+vector scoring (same column, no prose/caption barrier) -> whitespace inference
          const pairedVisualBox = findBestVisualBox(
            captionBox,
            captionLineSet,
            zone.zone,
          );
          const effectiveColForInfer = captionBox
            ? resolveEffectiveColumn(captionBox, zone.zone)
            : zone.zone;
          const inferredBox =
            !pairedVisualBox && captionBox
              ? inferFigureBoxFromWhitespace(captionBox, captionLineSet, effectiveColForInfer)
              : null;
          const box = pairedVisualBox
            ? unionBBox([pairedVisualBox, captionBox])
            : inferredBox;

          if (!box) {
            // hq#19: Clamped caption with no visual box and insufficient whitespace
            // must NOT emit a bogus caption-only figure anchor; keep as prose instead.
            if (!reachedReferences && caption.length >= 20) {
              sectionParaSeq += 1;
              const secLabel = activeSection ? ` · ${activeSection.slice(0, 48)}` : '';
              proseBlocks.push({
                pageNo,
                kind: 'paragraph',
                sectionTitle: activeSection,
                locator: `Page ${pageNo}${secLabel} (§${sectionParaSeq})`,
                bbox: captionBox,
                rawText: caption,
                structuredPayload: null,
              });
            }
          } else if (!isPage1CoverOrLogoFigure(pageNo, box, caption, true)) {
            // Mark chart tick rows and axis labels inside / hugging the paired visual box so
            // they are never duplicated as pseudo-prose or prepended to body paragraphs!
            if (pairedVisualBox && captionBox) {
              const candAbove = pairedVisualBox.y + pairedVisualBox.h <= captionBox.y + 4;
              const bandTop = candAbove
                ? pairedVisualBox.y + pairedVisualBox.h - 0.4
                : captionBox.y + captionBox.h - 0.4;
              const bandBottom = candAbove
                ? captionBox.y + 0.4
                : pairedVisualBox.y + 0.4;
              const spanLeft = Math.min(pairedVisualBox.x, captionBox.x);
              const spanRight = Math.max(pairedVisualBox.x + pairedVisualBox.w, captionBox.x + captionBox.w);
              const minOverlap = Math.min(12, Math.max(4, pairedVisualBox.w * 0.35));
              const candCenter = pairedVisualBox.x + pairedVisualBox.w / 2;
              const interiorGroups = buildLogicalProseLineGroups(
                rawPageLines.filter((il) => {
                  if (captionLineSet.has(il)) return false;
                  const it = il.text.trim();
                  if (!it) return false;
                  if (
                    FIGURE_CAPTION_RE.test(it) ||
                    TABLE_CAPTION_RE.test(it) ||
                    Boolean(isLikelyHeadingLine(il, bodyFontMedian))
                  ) {
                    return false;
                  }
                  return (
                    il.x >= pairedVisualBox.x - 0.1 &&
                    il.x + il.w <= pairedVisualBox.x + pairedVisualBox.w + 0.1 &&
                    il.y >= pairedVisualBox.y - 0.1 &&
                    il.y + il.h <= pairedVisualBox.y + pairedVisualBox.h + 0.1
                  );
                }),
                [pairedVisualBox],
              );
              const protectedInteriorLines = new Set<PositionedPdfLine>();
              const chartCenterX = pairedVisualBox.x + pairedVisualBox.w * 0.5;
              for (const grp of interiorGroups) {
                const joined = joinPdfProseStrings(grp.map((l) => l.text)).trim();
                const grpBox = unionBBox(grp.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })));
                const isCenteredInsideChart = Boolean(
                  grpBox &&
                    Math.abs(grpBox.x + grpBox.w * 0.5 - chartCenterX) <= pairedVisualBox.w * 0.25,
                );
                const hasSentenceEnd = SENTENCE_END_WITH_CITATION_RE.test(joined);
                // Keep centered unpunctuated axis titles inside the chart consumed (e.g. "Mean monthly
                // precipitation / across all monitoring stations"); protect genuine punctuated sentences
                // (including optional trailing citations like `[1]`).
                if (
                  isCompleteSentenceProseLine(
                    joined,
                    [pairedVisualBox],
                    grp.length === 1 ? grp[0] : undefined,
                  ) &&
                  (hasSentenceEnd || !isCenteredInsideChart)
                ) {
                  for (const l of grp) protectedInteriorLines.add(l);
                }
              }
              for (const cl of rawPageLines) {
                if (captionLineSet.has(cl)) continue;
                const ct = cl.text.trim();
                if (!ct) continue;
                if (
                  FIGURE_CAPTION_RE.test(ct) ||
                  TABLE_CAPTION_RE.test(ct) ||
                  Boolean(isLikelyHeadingLine(cl, bodyFontMedian))
                ) {
                  continue;
                }
                // Strict interior-only chart-label removal (NO 1% outer halo!): never delete
                // independent body prose sitting 2pt outside the visual box, and never delete
                // full sentence prose lines (including multi-line wrapped sentences).
                const strictlyInsideVisual =
                  cl.x >= pairedVisualBox.x - 0.1 &&
                  cl.x + cl.w <= pairedVisualBox.x + pairedVisualBox.w + 0.1 &&
                  cl.y >= pairedVisualBox.y - 0.1 &&
                  cl.y + cl.h <= pairedVisualBox.y + pairedVisualBox.h + 0.1;
                if (strictlyInsideVisual && !protectedInteriorLines.has(cl)) {
                  consumedChartLabelLines.add(cl);
                  continue;
                }
                if (bandBottom > bandTop + 1.0) {
                  const midY = cl.y + cl.h / 2;
                  if (midY <= bandTop || midY >= bandBottom) continue;
                  const hOv = Math.min(spanRight, cl.x + cl.w) - Math.max(spanLeft, cl.x);
                  if (hOv < minOverlap) continue;
                  if (/^[\d.,%\-+×÷/°\s()]+$/.test(ct)) {
                    consumedChartLabelLines.add(cl);
                    continue;
                  }
                  if (isCategoricalTickRow(cl, [pairedVisualBox], baseCaptionFont)) {
                    consumedChartLabelLines.add(cl);
                    continue;
                  }
                  const distFromCand = candAbove
                    ? Math.max(0, cl.y - (pairedVisualBox.y + pairedVisualBox.h))
                    : Math.max(0, pairedVisualBox.y - (cl.y + cl.h));
                  const lc = cl.x + cl.w / 2;
                  const fontOk =
                    (bodyFontMedian > 0 && cl.fontSize > 0 && cl.fontSize < bodyFontMedian * 0.96) ||
                    (baseCaptionFont > 0 && cl.fontSize > 0 && cl.fontSize <= baseCaptionFont + 0.35);
                  if (
                    fontOk &&
                    cl.w <= pairedVisualBox.w * 0.85 &&
                    Math.abs(lc - candCenter) <= pairedVisualBox.w * 0.30 &&
                    !/[.!?。！？]$/.test(ct) &&
                    ct.length <= 65 &&
                    distFromCand <= 10.5
                  ) {
                    consumedChartLabelLines.add(cl);
                  }
                }
              }
            }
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

    // Strip any chart tick/axis label lines that were already flushed into proseBlocks on this page
    if (consumedChartLabelLines.size > 0 && pageProseEntries.length > 0) {
      const dropSet = new Set<PPStructureLayoutBlock>();
      for (const entry of pageProseEntries) {
        const remaining = entry.lines.filter((l) => !consumedChartLabelLines.has(l));
        if (remaining.length === entry.lines.length) continue;
        if (remaining.length === 0) {
          dropSet.add(entry.block);
          continue;
        }
        const joined = joinPdfProseStrings(remaining.map((l) => l.text));
        const hasCjk = /[\u4E00-\u9FFF]/.test(joined);
        const minLen = hasCjk ? 24 : 50;
        if (joined.length < minLen) {
          dropSet.add(entry.block);
          continue;
        }
        entry.block.rawText = joined;
        entry.block.bbox = unionBBox(remaining.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })));
      }
      if (dropSet.size > 0) {
        for (let pi = proseBlocks.length - 1; pi >= 0; pi--) {
          if (dropSet.has(proseBlocks[pi]!)) proseBlocks.splice(pi, 1);
        }
      }
    }

    const pageTextChars = rawPageLines.reduce((acc, l) => acc + l.text.trim().length, 0);
    const isTextlessPage = pageTextChars < 90;

    // Emit standalone embedded figure/diagram blocks on pages where an image XObject has no matched caption
    if (!reachedReferences && rawImgBoxes.length > 0) {
      for (let i = 0; i < rawImgBoxes.length; i++) {
        if (claimedImgIndices.has(i)) continue;
        const ib = rawImgBoxes[i]!;
        if (ib.w < 12 || ib.h < 7) continue;
        const isMainHeroOnTextlessPage = isTextlessPage && isHeroPhotoOnTextlessPage(ib);
        if (!isMainHeroOnTextlessPage && isPage1CoverOrLogoFigure(pageNo, ib, '', false)) continue;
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

    // hq#19: Emit standalone figure blocks on pure-vector diagram / PPT slides with
    // minimal text and unmatched substantial vector drawings (capped by MAX_SCANNED_PAGE_FIGURES).
    if (
      !reachedReferences &&
      isTextlessPage &&
      emittedFullPageFigures < MAX_SCANNED_PAGE_FIGURES
    ) {
      const unclaimedVecs = getSignificantUncaptionedVectorBoxes(rawVecBoxes, claimedVecIndices);
      if (unclaimedVecs.length > 0) {
        emittedFullPageFigures += 1;
        figureSeq += 1;
        const mergedVec = unionBBox(unclaimedVecs) ?? unclaimedVecs[0]!;
        const shortTitle = joinPdfProseStrings(
          rawPageLines.map((l) => l.text.trim()).filter(Boolean),
        ).slice(0, 180);
        const caption = shortTitle
          ? `Page ${pageNo}: ${shortTitle}`
          : `Vector Diagram Page #${pageNo}`;
        structuralBlocks.push({
          pageNo,
          kind: 'figure',
          sectionTitle: activeSection,
          locator: `Page ${pageNo} · Figure #${figureSeq}`,
          bbox: mergedVec,
          rawText: caption,
          structuredPayload: {
            figureCaption: caption,
          },
        });
      }
    }
  }

  // Budget total blocks so multi-page papers (e.g. 26 pages) emit a rich, balanced 24..42 anchor set
  // preserving ALL tables, key formulas/figures, and evenly covering every section's prose.
  const tables = structuralBlocks.filter((b) => b.kind === 'table');
  const formulas = structuralBlocks.filter((b) => b.kind === 'formula').slice(0, 8);
  const maxFigures = emittedFullPageFigures > 0 ? MAX_SCANNED_PAGE_FIGURES : 10;
  const figures = structuralBlocks.filter((b) => b.kind === 'figure').slice(0, maxFigures);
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

function applyMatrix2D(m: Matrix2D, x: number, y: number): [number, number] {
  return [
    m[0] * x + m[2] * y + m[4],
    m[1] * x + m[3] * y + m[5],
  ];
}

function isNumericArrayLike(v: unknown, minLen: number): v is ArrayLike<number> {
  if (!v || v instanceof DataView) return false;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    return (v as ArrayLike<number>).length >= minLen;
  }
  return false;
}

function toMatrix2D(raw: ArrayLike<number>): Matrix2D {
  return [
    Number(raw[0] ?? 1),
    Number(raw[1] ?? 0),
    Number(raw[2] ?? 0),
    Number(raw[3] ?? 1),
    Number(raw[4] ?? 0),
    Number(raw[5] ?? 0),
  ];
}

type Point2D = [number, number];

const VIEWPORT_POLY: ReadonlyArray<Point2D> = [
  [0, 0],
  [100, 0],
  [100, 100],
  [0, 100],
];

function polygonSignedArea(poly: ReadonlyArray<Point2D>): number {
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i]!;
    const [x2, y2] = poly[(i + 1) % poly.length]!;
    sum += x1 * y2 - x2 * y1;
  }
  return sum / 2;
}

function ensureCcwPolygon(poly: ReadonlyArray<Point2D>): Point2D[] {
  const copy = poly.map((p): Point2D => [p[0], p[1]]);
  return polygonSignedArea(copy) < 0 ? copy.reverse() : copy;
}

function clipPolygonByEdge(
  subject: ReadonlyArray<Point2D>,
  edgeA: Point2D,
  edgeB: Point2D,
): Point2D[] {
  const out: Point2D[] = [];
  if (subject.length === 0) return out;
  const ex = edgeB[0] - edgeA[0];
  const ey = edgeB[1] - edgeA[1];
  const isInside = (p: Point2D): boolean =>
    ex * (p[1] - edgeA[1]) - ey * (p[0] - edgeA[0]) >= -1e-7;
  const intersect = (p1: Point2D, p2: Point2D): Point2D => {
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-12) return p2;
    const t = ((edgeA[0] - p1[0]) * ey - (edgeA[1] - p1[1]) * ex) / denom;
    return [p1[0] + t * dx, p1[1] + t * dy];
  };

  for (let i = 0; i < subject.length; i++) {
    const curr = subject[i]!;
    const prev = subject[(i + subject.length - 1) % subject.length]!;
    const currIn = isInside(curr);
    const prevIn = isInside(prev);
    if (currIn) {
      if (!prevIn) out.push(intersect(prev, curr));
      out.push(curr);
    } else if (prevIn) {
      out.push(intersect(prev, curr));
    }
  }
  return out;
}

/** Sutherland-Hodgman convex polygon intersection (supports rotated/skewed Form clips). */
function intersectConvexPolygons(
  subject: ReadonlyArray<Point2D>,
  clip: ReadonlyArray<Point2D>,
): Point2D[] {
  let output = ensureCcwPolygon(subject);
  const ccwClip = ensureCcwPolygon(clip);
  for (let i = 0; i < ccwClip.length; i++) {
    if (output.length === 0) return [];
    const a = ccwClip[i]!;
    const b = ccwClip[(i + 1) % ccwClip.length]!;
    output = clipPolygonByEdge(output, a, b);
  }
  return output;
}

function rectToViewportPolygon(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  ctm: Matrix2D,
  vpTransform: Matrix2D,
  pageW: number,
  pageH: number,
): Point2D[] | null {
  const combined = multiplyMatrix2D(vpTransform, ctm);
  const rawPts: Point2D[] = [
    applyMatrix2D(combined, x0, y0),
    applyMatrix2D(combined, x1, y0),
    applyMatrix2D(combined, x1, y1),
    applyMatrix2D(combined, x0, y1),
  ];
  if (rawPts.some(([cx, cy]) => !Number.isFinite(cx) || !Number.isFinite(cy))) {
    return null;
  }
  const pctPts = rawPts.map(([cx, cy]): Point2D => [
    (cx / pageW) * 100,
    (cy / pageH) * 100,
  ]);
  return ensureCcwPolygon(pctPts);
}

function polygonToNormalizedBBox(poly: ReadonlyArray<Point2D>): AnchorBBoxJson | null {
  if (poly.length < 3 || Math.abs(polygonSignedArea(poly)) <= 1e-4) return null;
  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return normalizeBBox0To100({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
}

function intersectBBox(a: AnchorBBoxJson, b: AnchorBBoxJson): AnchorBBoxJson | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return null;
  return normalizeBBox0To100({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
}

function transformRectToViewportPct(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  ctm: Matrix2D,
  vpTransform: Matrix2D,
  pageW: number,
  pageH: number,
): AnchorBBoxJson | null {
  const poly = rectToViewportPolygon(x0, y0, x1, y1, ctm, vpTransform, pageW, pageH);
  if (!poly) return null;
  const clipped = intersectConvexPolygons(poly, VIEWPORT_POLY);
  return polygonToNormalizedBBox(clipped);
}

function isPointInPolygon(pt: Point2D, poly: ReadonlyArray<Point2D>): boolean {
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    const intersects =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function segmentsProperlyOrTouchIntersect(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
): boolean {
  const cross = (o: Point2D, p: Point2D, q: Point2D) =>
    (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const onSeg = (p: Point2D, q: Point2D, r: Point2D) =>
    r[0] >= Math.min(p[0], q[0]) - 1e-6 &&
    r[0] <= Math.max(p[0], q[0]) + 1e-6 &&
    r[1] >= Math.min(p[1], q[1]) - 1e-6 &&
    r[1] <= Math.max(p[1], q[1]) + 1e-6;
  const d1 = cross(a1, a2, b1);
  const d2 = cross(a1, a2, b2);
  const d3 = cross(b1, b2, a1);
  const d4 = cross(b1, b2, a2);
  if (((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6))) {
    return true;
  }
  if (Math.abs(d1) <= 1e-6 && onSeg(a1, a2, b1)) return true;
  if (Math.abs(d2) <= 1e-6 && onSeg(a1, a2, b2)) return true;
  if (Math.abs(d3) <= 1e-6 && onSeg(b1, b2, a1)) return true;
  if (Math.abs(d4) <= 1e-6 && onSeg(b1, b2, a2)) return true;
  return false;
}

function isConvexPolygon(poly: ReadonlyArray<Point2D>): boolean {
  if (poly.length < 3) return false;
  let sign = 0;
  let totalTurn = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const c = poly[(i + 2) % poly.length]!;
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const vx = c[0] - b[0];
    const vy = c[1] - b[1];
    const cross = ux * vy - uy * vx;
    const dot = ux * vx + uy * vy;
    if (Math.abs(cross) > 1e-6) {
      const s = cross > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (sign !== s) return false;
    }
    totalTurn += Math.atan2(cross, dot);
  }
  if (sign === 0) return false;
  // Simple convex polygon ALWAYS has total turning angle ±2π (rejects self-intersecting 5-point star ±4π!)
  if (Math.abs(Math.abs(totalTurn) - Math.PI * 2) > 0.35) return false;
  // Explicit non-adjacent segment intersection check
  for (let i = 0; i < poly.length; i++) {
    const a1 = poly[i]!;
    const a2 = poly[(i + 1) % poly.length]!;
    for (let j = i + 2; j < poly.length; j++) {
      if (i === 0 && j === poly.length - 1) continue;
      if (segmentsProperlyOrTouchIntersect(a1, a2, poly[j]!, poly[(j + 1) % poly.length]!)) {
        return false;
      }
    }
  }
  return true;
}

function asAxisAlignedRect(
  poly: ReadonlyArray<Point2D>,
): { x0: number; y0: number; x1: number; y1: number; dir: 1 | -1 } | null {
  const n =
    poly.length === 5 &&
    Math.hypot(poly[0]![0] - poly[4]![0], poly[0]![1] - poly[4]![1]) <= 1e-4
      ? 4
      : poly.length;
  if (n !== 4) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < 4; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % 4]!;
    const isH = Math.abs(a[1] - b[1]) <= 1e-4;
    const isV = Math.abs(a[0] - b[0]) <= 1e-4;
    if (!isH && !isV) return null;
    if (a[0] < x0) x0 = a[0];
    if (a[0] > x1) x1 = a[0];
    if (a[1] < y0) y0 = a[1];
    if (a[1] > y1) y1 = a[1];
  }
  if (x1 - x0 <= 1e-4 || y1 - y0 <= 1e-4) return null;
  const area = polygonSignedArea(poly.slice(0, 4));
  if (Math.abs(area) <= 1e-6) return null;
  return { x0, y0, x1, y1, dir: area > 0 ? 1 : -1 };
}

function groupBoxesByConnectivity(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  gapTol = 0.4,
): AnchorBBoxJson[] {
  const n = boxes.length;
  if (n <= 1) return [...boxes];
  // O(N log N) X-sorted sweep-line Union-Find (eliminates O(N^2) blowup on long polylines!)
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    while (parent[x] !== r) {
      const nxt = parent[x]!;
      parent[x] = r;
      x = nxt;
    }
    return r;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => boxes[a]!.x - boxes[b]!.x || boxes[a]!.y - boxes[b]!.y || a - b,
  );
  const active: number[] = [];
  for (const idx of order) {
    const cur = boxes[idx]!;
    const curX = cur.x;
    const curY0 = cur.y;
    const curY1 = cur.y + cur.h;
    for (let k = active.length - 1; k >= 0; k--) {
      const oIdx = active[k]!;
      const o = boxes[oIdx]!;
      if (curX - (o.x + o.w) > gapTol) {
        active.splice(k, 1);
        continue;
      }
      const yOv = Math.min(curY1, o.y + o.h) - Math.max(curY0, o.y);
      if (yOv >= -gapTol) {
        unite(idx, oIdx);
      }
    }
    active.push(idx);
  }

  const compMap = new Map<number, AnchorBBoxJson[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let list = compMap.get(r);
    if (!list) {
      list = [];
      compMap.set(r, list);
    }
    list.push(boxes[i]!);
  }
  const out: AnchorBBoxJson[] = [];
  for (const comp of compMap.values()) {
    const u = unionBBox(comp);
    if (u) out.push(u);
  }
  return out;
}

function isPolygonInsideHole(inner: ReadonlyArray<Point2D>, hole: ReadonlyArray<Point2D>): boolean {
  if (inner.length === 0 || hole.length < 3) return false;
  return inner.every((pt) => isPointInPolygon(pt, hole));
}

function sampleCubicBezier(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  steps = 6,
): Point2D[] {
  const pts: Point2D[] = [];
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const mt = 1 - t;
    pts.push([
      mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0],
      mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return pts;
}

function hasNonZeroExtentAndNonCollinear(poly: ReadonlyArray<Point2D>): boolean {
  if (poly.length < 3) return false;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [px, py] of poly) {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  if (maxX - minX <= 1e-4 || maxY - minY <= 1e-4) return false;
  const p0 = poly[0]!;
  for (let i = 1; i + 1 < poly.length; i++) {
    const p1 = poly[i]!;
    const p2 = poly[i + 1]!;
    const cross = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
    if (Math.abs(cross) > 1e-4) return true;
  }
  return false;
}

interface StrokeStyleOptions {
  lineCap?: number;
  lineJoin?: number;
  miterLimit?: number;
  dashArray?: ReadonlyArray<number>;
  dashPhase?: number;
}

function applyDashPatternToSubpath(
  pts: ReadonlyArray<Point2D>,
  closed: boolean,
  dashArray: ReadonlyArray<number>,
  dashPhase: number,
  lineCap = 0,
): Point2D[][] {
  if (pts.length < 2 || dashArray.length === 0) return [];
  const valid = dashArray.filter((v) => Number.isFinite(v) && v >= 0);
  if (valid.length === 0) return [];
  const pattern = valid.length % 2 === 1 ? [...valid, ...valid] : [...valid];
  const period = pattern.reduce((a, b) => a + b, 0);
  if (period <= 1e-6) return [];

  // Advance initial state by normalized dashPhase
  let phase = ((dashPhase % period) + period) % period;
  let patIdx = 0;
  let rem = pattern[0]!;
  let isOn = true;
  while (phase > 1e-9) {
    if (phase < rem) {
      rem -= phase;
      phase = 0;
    } else {
      phase -= rem;
      patIdx = (patIdx + 1) % pattern.length;
      rem = pattern[patIdx]!;
      isOn = !isOn;
    }
  }

  const out: Point2D[][] = [];
  let lastDot: Point2D | null = null;
  const emitDot = (pt: Point2D) => {
    if (lineCap !== 1 && lineCap !== 2) return;
    if (lastDot && Math.hypot(pt[0] - lastDot[0], pt[1] - lastDot[1]) <= 1e-5) return;
    lastDot = pt;
    out.push([pt]);
  };
  let activeDash: Point2D[] | null = isOn && rem > 1e-9 ? [pts[0]!] : null;
  const segCount = closed ? pts.length : pts.length - 1;
  for (let s = 0; s < segCount; s++) {
    const a = pts[s]!;
    const b = pts[(s + 1) % pts.length]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen <= 1e-6) continue;
    let dist = 0;
    while (dist < segLen - 1e-9) {
      if (rem <= 1e-9) {
        // Handle zero-length 'on' dash (e.g. [0 10] 0 d with round/square cap per PDF §8.4.3.6)
        let guard = 0;
        while (rem <= 1e-9 && guard < pattern.length) {
          if (isOn) {
            const tCur = dist / segLen;
            emitDot([a[0] + dx * tCur, a[1] + dy * tCur]);
          }
          patIdx = (patIdx + 1) % pattern.length;
          rem = pattern[patIdx]!;
          isOn = !isOn;
          guard += 1;
        }
        activeDash = null;
        if (rem <= 1e-9) break;
        continue;
      }
      const step = Math.min(segLen - dist, rem);
      const tEnd = (dist + step) / segLen;
      const pEnd: Point2D = [a[0] + dx * tEnd, a[1] + dy * tEnd];
      if (isOn) {
        if (!activeDash) {
          const tStart = dist / segLen;
          activeDash = [[a[0] + dx * tStart, a[1] + dy * tStart]];
        }
        activeDash.push(pEnd);
      }
      dist += step;
      rem -= step;
      if (rem <= 1e-9) {
        if (isOn && activeDash && activeDash.length >= 2) {
          out.push(activeDash);
          activeDash = null;
        }
        patIdx = (patIdx + 1) % pattern.length;
        rem = pattern[patIdx]!;
        isOn = !isOn;
        // Handle trailing zero-length 'on' dash exactly at the end of this segment (or skip zero-length 'off')
        let guard = 0;
        while (rem <= 1e-9 && guard < pattern.length) {
          if (isOn) {
            emitDot(pEnd);
          }
          patIdx = (patIdx + 1) % pattern.length;
          rem = pattern[patIdx]!;
          isOn = !isOn;
          guard += 1;
        }
      }
    }
  }
  if (isOn && activeDash && activeDash.length >= 2) {
    out.push(activeDash);
  }
  return out;
}

interface StrokeSubpathPolyGroup {
  isDashed: boolean;
  rawPolyline: Point2D[];
  closed: boolean;
  polys: Point2D[][];
}

function parseConstructPathStrokeSubpathGroupsToViewportPolys(
  rawSubpaths: unknown,
  halfWidthUser: number,
  ctm: Matrix2D,
  vpTransform: Matrix2D,
  pageW: number,
  pageH: number,
  style: StrokeStyleOptions = {},
): StrokeSubpathPolyGroup[] {
  if (!Array.isArray(rawSubpaths) || rawSubpaths.length === 0) return [];
  const lineCap = style.lineCap ?? 0;
  const lineJoin = style.lineJoin ?? 0;
  const miterLimit = Math.max(1, style.miterLimit ?? 10);
  const combined = multiplyMatrix2D(vpTransform, ctm);
  // Apply linear part of combined transform to user-space normal offset so
  // e.g. `400 0 0 400 cm 0.005 w` == `2 w` and non-uniform `400 0 0 200 cm` scales accurately!
  const linA = combined[0];
  const linB = combined[1];
  const linC = combined[2];
  const linD = combined[3];
  const toPctPt = (ux: number, uy: number): Point2D => {
    const [px, py] = applyMatrix2D(combined, ux, uy);
    return [(px / pageW) * 100, (py / pageH) * 100];
  };
  let activeSegPolys: Point2D[][] = [];
  const groups: StrokeSubpathPolyGroup[] = [];
  const getDotBasisVectors = (): { ux: number; uy: number; vx: number; vy: number } => {
    // Transform BOTH user-space basis vectors (halfW, 0) and (0, halfW) through the linear part
    // of combined CTM × vpTransform so rotated non-uniform transforms NEVER swap major/minor axes!
    let ux = linA * halfWidthUser;
    let uy = linB * halfWidthUser;
    let vx = linC * halfWidthUser;
    let vy = linD * halfWidthUser;
    const origULen = Math.hypot(ux, uy);
    const origVLen = Math.hypot(vx, vy);
    if (origULen < 0.5) {
      if (origULen > 1e-6) {
        const s = 0.5 / origULen;
        ux *= s;
        uy *= s;
      } else if (origVLen > 1e-6) {
        ux = (-vy / origVLen) * 0.5;
        uy = (vx / origVLen) * 0.5;
      } else {
        ux = 0.5;
        uy = 0;
      }
    }
    if (origVLen < 0.5) {
      if (origVLen > 1e-6) {
        const s = 0.5 / origVLen;
        vx *= s;
        vy *= s;
      } else if (origULen > 1e-6) {
        vx = (-uy / origULen) * 0.5;
        vy = (ux / origULen) * 0.5;
      } else {
        vx = 0;
        vy = 0.5;
      }
    }
    return { ux, uy, vx, vy };
  };
  const addRoundDisc = (cx: number, cy: number) => {
    const [pcx, pcy] = applyMatrix2D(combined, cx, cy);
    const { ux, uy, vx, vy } = getDotBasisVectors();
    const pts: Point2D[] = [];
    for (let k = 0; k < 12; k++) {
      const ca = Math.cos((k * 2 * Math.PI) / 12);
      const sa = Math.sin((k * 2 * Math.PI) / 12);
      pts.push([((pcx + ca * ux + sa * vx) / pageW) * 100, ((pcy + ca * uy + sa * vy) / pageH) * 100]);
    }
    activeSegPolys.push(ensureCcwPolygon(pts));
  };
  const addSquareDot = (cx: number, cy: number) => {
    const [pcx, pcy] = applyMatrix2D(combined, cx, cy);
    const { ux, uy, vx, vy } = getDotBasisVectors();
    activeSegPolys.push(
      ensureCcwPolygon([
        [((pcx - ux - vx) / pageW) * 100, ((pcy - uy - vy) / pageH) * 100],
        [((pcx + ux - vx) / pageW) * 100, ((pcy + uy - vy) / pageH) * 100],
        [((pcx + ux + vx) / pageW) * 100, ((pcy + uy + vy) / pageH) * 100],
        [((pcx - ux + vx) / pageW) * 100, ((pcy - uy + vy) / pageH) * 100],
      ]),
    );
  };
  const addSegmentQuad = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    extendStart = false,
    extendEnd = false,
  ) => {
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-6) return;
    const tx = dx / len;
    const ty = dy / len;
    const sx = extendStart ? ax - tx * halfWidthUser : ax;
    const sy = extendStart ? ay - ty * halfWidthUser : ay;
    const ex = extendEnd ? bx + tx * halfWidthUser : bx;
    const ey = extendEnd ? by + ty * halfWidthUser : by;
    const unx = -ty * halfWidthUser;
    const uny = tx * halfWidthUser;
    const [pax, pay] = applyMatrix2D(combined, sx, sy);
    const [pbx, pby] = applyMatrix2D(combined, ex, ey);
    let ox = linA * unx + linC * uny;
    let oy = linB * unx + linD * uny;
    // Enforce minimum 0.5px visibility ONLY in transformed viewport pixel space (never in user space!)
    if (Math.hypot(ox, oy) < 0.5) {
      const pdx = pbx - pax;
      const pdy = pby - pay;
      const plen = Math.hypot(pdx, pdy);
      if (plen <= 1e-6) return;
      ox = (-pdy / plen) * 0.5;
      oy = (pdx / plen) * 0.5;
    }
    activeSegPolys.push(
      ensureCcwPolygon([
        [((pax + ox) / pageW) * 100, ((pay + oy) / pageH) * 100],
        [((pbx + ox) / pageW) * 100, ((pby + oy) / pageH) * 100],
        [((pbx - ox) / pageW) * 100, ((pby - oy) / pageH) * 100],
        [((pax - ox) / pageW) * 100, ((pay - oy) / pageH) * 100],
      ]),
    );
  };
  const addJoinPoly = (p0: Point2D, p1: Point2D, p2: Point2D) => {
    if (halfWidthUser <= 1e-6) return;
    const d1x = p1[0] - p0[0];
    const d1y = p1[1] - p0[1];
    const d2x = p2[0] - p1[0];
    const d2y = p2[1] - p1[1];
    const l1 = Math.hypot(d1x, d1y);
    const l2 = Math.hypot(d2x, d2y);
    if (l1 <= 1e-6 || l2 <= 1e-6) return;
    const u1x = d1x / l1;
    const u1y = d1y / l1;
    const u2x = d2x / l2;
    const u2y = d2y / l2;
    const cross = u1x * u2y - u1y * u2x;
    if (Math.abs(cross) <= 1e-5) return;
    if (lineJoin === 1) {
      addRoundDisc(p1[0], p1[1]);
      return;
    }
    // Outer normal side depends on turn sign
    const sign = cross > 0 ? -1 : 1;
    const n1x = -u1y * sign * halfWidthUser;
    const n1y = u1x * sign * halfWidthUser;
    const n2x = -u2y * sign * halfWidthUser;
    const n2y = u2x * sign * halfWidthUser;
    const q1: Point2D = [p1[0] + n1x, p1[1] + n1y];
    const q2: Point2D = [p1[0] + n2x, p1[1] + n2y];
    if (lineJoin === 0) {
      // Intersect q1 + t * u1 == q2 - s * u2
      const denom = u1x * u2y - u1y * u2x;
      if (Math.abs(denom) > 1e-6) {
        const dx = q2[0] - q1[0];
        const dy = q2[1] - q1[1];
        const t = (dx * u2y - dy * u2x) / denom;
        const mx = q1[0] + t * u1x;
        const my = q1[1] + t * u1y;
        const miterLen = Math.hypot(mx - p1[0], my - p1[1]);
        if (miterLen <= miterLimit * halfWidthUser + 1e-4) {
          activeSegPolys.push(
            ensureCcwPolygon([
              toPctPt(p1[0], p1[1]),
              toPctPt(q1[0], q1[1]),
              toPctPt(mx, my),
              toPctPt(q2[0], q2[1]),
            ]),
          );
          return;
        }
      }
    }
    // Bevel fallback (lineJoin === 2 or miter limit exceeded)
    activeSegPolys.push(
      ensureCcwPolygon([toPctPt(p1[0], p1[1]), toPctPt(q1[0], q1[1]), toPctPt(q2[0], q2[1])]),
    );
  };

  for (const raw of rawSubpaths) {
    if (!isNumericArrayLike(raw, 3)) continue;
    // Collect polyline vertices per open/closed subpath so caps & joins apply accurately!
    const subVertsList: Array<{ pts: Point2D[]; closed: boolean }> = [];
    let curSub: Point2D[] = [];
    let startX = 0;
    let startY = 0;
    let curX = 0;
    let curY = 0;
    let hasStart = false;
    let idx = 0;
    const flushOpen = () => {
      if (curSub.length >= 2) subVertsList.push({ pts: curSub, closed: false });
      curSub = [];
    };
    const ensureSubStart = () => {
      if (curSub.length === 0 && hasStart) {
        curSub = [[curX, curY]];
      }
    };
    while (idx < raw.length) {
      const cmd = Number(raw[idx++]);
      if (cmd === 0) {
        if (idx + 1 >= raw.length) break;
        flushOpen();
        startX = Number(raw[idx++]);
        startY = Number(raw[idx++]);
        curX = startX;
        curY = startY;
        hasStart = true;
        curSub = [[startX, startY]];
      } else if (cmd === 1) {
        if (idx + 1 >= raw.length) break;
        ensureSubStart();
        const nx = Number(raw[idx++]);
        const ny = Number(raw[idx++]);
        curSub.push([nx, ny]);
        curX = nx;
        curY = ny;
      } else if (cmd === 2) {
        if (idx + 5 >= raw.length) break;
        ensureSubStart();
        const cx1 = Number(raw[idx++]);
        const cy1 = Number(raw[idx++]);
        const cx2 = Number(raw[idx++]);
        const cy2 = Number(raw[idx++]);
        const nx = Number(raw[idx++]);
        const ny = Number(raw[idx++]);
        const steps = 24;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const mt = 1 - t;
          const qx = mt * mt * mt * curX + 3 * mt * mt * t * cx1 + 3 * mt * t * t * cx2 + t * t * t * nx;
          const qy = mt * mt * mt * curY + 3 * mt * mt * t * cy1 + 3 * mt * t * t * cy2 + t * t * t * ny;
          curSub.push([qx, qy]);
        }
        curX = nx;
        curY = ny;
      } else if (cmd === 3) {
        if (idx + 3 >= raw.length) break;
        ensureSubStart();
        const cx = Number(raw[idx++]);
        const cy = Number(raw[idx++]);
        const nx = Number(raw[idx++]);
        const ny = Number(raw[idx++]);
        const steps = 16;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const mt = 1 - t;
          const qx = mt * mt * curX + 2 * mt * t * cx + t * t * nx;
          const qy = mt * mt * curY + 2 * mt * t * cy + t * t * ny;
          curSub.push([qx, qy]);
        }
        curX = nx;
        curY = ny;
      } else if (cmd === 4) {
        if (hasStart && curSub.length >= 2) {
          const last = curSub[curSub.length - 1]!;
          if (Math.hypot(last[0] - startX, last[1] - startY) <= 1e-4 && curSub.length >= 3) {
            curSub.pop();
          }
          subVertsList.push({ pts: curSub, closed: true });
          curSub = [];
          curX = startX;
          curY = startY;
        }
      } else {
        break;
      }
    }
    flushOpen();

    const hasDash = Array.isArray(style.dashArray) && style.dashArray.some((v) => v > 0);
    for (const origSub of subVertsList) {
      // Remove consecutive duplicate points so caps/joins apply to real non-zero segments!
      const dedup: Point2D[] = [];
      for (const pt of origSub.pts) {
        if (dedup.length === 0 || Math.hypot(pt[0] - dedup[dedup.length - 1]![0], pt[1] - dedup[dedup.length - 1]![1]) > 1e-6) {
          dedup.push(pt);
        }
      }
      if (origSub.closed && dedup.length >= 2 && Math.hypot(dedup[0]![0] - dedup[dedup.length - 1]![0], dedup[0]![1] - dedup[dedup.length - 1]![1]) <= 1e-6) {
        dedup.pop();
      }
      if (dedup.length === 0) continue;

      activeSegPolys = [];
      if (dedup.length === 1) {
        // Align with real Chromium / pdfjs-dist rendering: fully degenerate zero-length
        // subpaths emit 0 pixels for BOTH solid (including [] 0 d) and dashed strokes
        // (distinct from non-zero short segments like 150.01 200 and `[0 10]` dots on non-zero paths).
        continue;
      }

      const expandedSubs: Array<{ pts: Point2D[]; closed: boolean }> = [];
      if (hasDash) {
        const dashes = applyDashPatternToSubpath(dedup, origSub.closed, style.dashArray!, style.dashPhase ?? 0, lineCap);
        for (const d of dashes) {
          expandedSubs.push({ pts: d, closed: false });
        }
      } else {
        expandedSubs.push({ pts: dedup, closed: origSub.closed });
      }

      for (const sub of expandedSubs) {
        const pts = sub.pts;
        if (pts.length === 1) {
          if (lineCap === 1) addRoundDisc(pts[0]![0], pts[0]![1]);
          else if (lineCap === 2) addSquareDot(pts[0]![0], pts[0]![1]);
          continue;
        }
        const segCount = sub.closed ? pts.length : pts.length - 1;
        for (let s = 0; s < segCount; s++) {
          const a = pts[s]!;
          const b = pts[(s + 1) % pts.length]!;
          const isFirstOpen = !sub.closed && s === 0;
          const isLastOpen = !sub.closed && s === segCount - 1;
          addSegmentQuad(
            a[0],
            a[1],
            b[0],
            b[1],
            isFirstOpen && lineCap === 2,
            isLastOpen && lineCap === 2,
          );
        }
        if (!sub.closed && lineCap === 1) {
          addRoundDisc(pts[0]![0], pts[0]![1]);
          addRoundDisc(pts[pts.length - 1]![0], pts[pts.length - 1]![1]);
        }
        if (sub.closed && pts.length >= 3) {
          for (let k = 0; k < pts.length; k++) {
            const p0 = pts[(k - 1 + pts.length) % pts.length]!;
            const p1 = pts[k]!;
            const p2 = pts[(k + 1) % pts.length]!;
            addJoinPoly(p0, p1, p2);
          }
        } else if (!sub.closed && pts.length >= 3) {
          for (let k = 1; k < pts.length - 1; k++) {
            addJoinPoly(pts[k - 1]!, pts[k]!, pts[k + 1]!);
          }
        }
      }
      if (activeSegPolys.length > 0) {
        groups.push({
          isDashed: hasDash,
          rawPolyline: hasDash ? dedup.map((pt) => toPctPt(pt[0], pt[1])) : [],
          closed: origSub.closed,
          polys: activeSegPolys,
        });
      }
    }
  }
  return groups;
}

function parseConstructPathStrokeSegmentsToViewportPolys(
  rawSubpaths: unknown,
  halfWidthUser: number,
  ctm: Matrix2D,
  vpTransform: Matrix2D,
  pageW: number,
  pageH: number,
  style: StrokeStyleOptions = {},
): Point2D[][] {
  return parseConstructPathStrokeSubpathGroupsToViewportPolys(
    rawSubpaths,
    halfWidthUser,
    ctm,
    vpTransform,
    pageW,
    pageH,
    style,
  ).flatMap((g) => g.polys);
}

function parseConstructPathSubpathsToViewportPolygons(
  rawSubpaths: unknown,
  ctm: Matrix2D,
  vpTransform: Matrix2D,
  pageW: number,
  pageH: number,
): Point2D[][] {
  if (!Array.isArray(rawSubpaths) || rawSubpaths.length === 0) return [];
  const combined = multiplyMatrix2D(vpTransform, ctm);
  const toPct = (x: number, y: number): Point2D => {
    const [cx, cy] = applyMatrix2D(combined, x, y);
    return [(cx / pageW) * 100, (cy / pageH) * 100];
  };

  const polys: Point2D[][] = [];
  for (const raw of rawSubpaths) {
    if (!isNumericArrayLike(raw, 4)) continue;
    let cur: Point2D[] = [];
    let subStartPt: Point2D | null = null;
    let lastPt: Point2D | null = null;
    const flushSub = () => {
      if (cur.length >= 2) {
        const first = cur[0]!;
        const last = cur.at(-1)!;
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-4) {
          cur.pop();
        }
      }
      if (hasNonZeroExtentAndNonCollinear(cur)) {
        // Preserve raw winding direction AND self-intersecting bowtie contours (do not discard
        // contours whose net signed area cancels to 0!).
        polys.push(cur);
      }
      cur = [];
    };

    const ensureCurStart = () => {
      if (cur.length === 0 && lastPt !== null) {
        cur.push(lastPt);
        subStartPt = lastPt;
      }
    };

    let idx = 0;
    while (idx < raw.length) {
      const cmd = Number(raw[idx++]);
      if (cmd === 0) {
        if (cur.length > 0) flushSub();
        if (idx + 1 >= raw.length) break;
        const x = Number(raw[idx++]);
        const y = Number(raw[idx++]);
        lastPt = toPct(x, y);
        subStartPt = lastPt;
        cur.push(lastPt);
      } else if (cmd === 1) {
        if (idx + 1 >= raw.length) break;
        ensureCurStart();
        const x = Number(raw[idx++]);
        const y = Number(raw[idx++]);
        lastPt = toPct(x, y);
        cur.push(lastPt);
      } else if (cmd === 2) {
        if (idx + 5 >= raw.length) break;
        ensureCurStart();
        const startForCurve = lastPt ?? toPct(0, 0);
        const p1 = toPct(Number(raw[idx++]), Number(raw[idx++]));
        const p2 = toPct(Number(raw[idx++]), Number(raw[idx++]));
        const p3 = toPct(Number(raw[idx++]), Number(raw[idx++]));
        cur.push(...sampleCubicBezier(startForCurve, p1, p2, p3, 6));
        lastPt = p3;
      } else if (cmd === 3) {
        if (idx + 3 >= raw.length) break;
        ensureCurStart();
        const startForCurve = lastPt ?? toPct(0, 0);
        const c = toPct(Number(raw[idx++]), Number(raw[idx++]));
        const p = toPct(Number(raw[idx++]), Number(raw[idx++]));
        for (let s = 1; s <= 4; s++) {
          const t = s / 4;
          const mt = 1 - t;
          cur.push([
            mt * mt * startForCurve[0] + 2 * mt * t * c[0] + t * t * p[0],
            mt * mt * startForCurve[1] + 2 * mt * t * c[1] + t * t * p[1],
          ]);
        }
        lastPt = p;
      } else if (cmd === 4) {
        flushSub();
        // PDF §8.5.2.1: after closePath (`h`), current point resets to the subpath start!
        if (subStartPt !== null) {
          lastPt = subStartPt;
        }
      } else {
        break;
      }
    }
    if (cur.length > 0) flushSub();
  }
  return polys;
}

/**
 * Tier A: Clusters tiny vector scatter markers (e.g. >= 12 boxes with w<=3 && h<=3 such
 * as 32x16 / 24x16 / irregular 512-point scatter plots) into cohesive plot boxes using
 * O(N log N) sort-and-sweep Union-Find while respecting wide inter-column gutters!
 */
const SENTENCE_END_WITH_CITATION_RE =
  /[.!?。！？](?:\s*(?:\[\d+(?:[\s,\-–]+\d+)*\]|\(\d+\)|[*†‡§]))*$/;

function isCompleteSentenceProseLine(
  text: string,
  refBoxes?: ReadonlyArray<AnchorBBoxJson>,
  lineObj?: PositionedPdfLine,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^[\d.,%\-+×÷/°\s()]+$/.test(trimmed)) return false;
  if (lineObj && refBoxes && refBoxes.length > 0 && isCategoricalTickRow(lineObj, refBoxes, 0)) {
    return false;
  }
  const endsSentence = SENTENCE_END_WITH_CITATION_RE.test(trimmed);
  const words = trimmed.split(/\s+/).filter(Boolean);
  const cjkCount = (trimmed.match(/[\u4E00-\u9FFF]/g) ?? []).length;
  // Reject abbreviation tick strings like "Jan. Feb. Mar." (all short dot-terminated tokens)
  const allAbbrevTokens =
    words.length >= 2 && words.every((w) => /^[A-Za-z]{1,4}\.$/.test(w));
  if (allAbbrevTokens) return false;
  // Allow ANY mixed-case brand/scientific start containing `[a-z][A-Z]` (e.g. iPhone, macOS,
  // iPadOS, pH, mRNA, eBay) or short letter+digit scientific symbol (e.g. p53, m2) while still
  // rejecting obvious lowercase continuation fragments starting with conjunctions/prepositions/articles.
  const firstWord = words[0] ?? '';
  const isMixedCaseTerm = /[a-z][A-Z]/.test(firstWord) || /^[a-z]{1,2}\d/.test(firstWord);
  const startsLowerCont =
    /^[a-z]/.test(trimmed) &&
    !isMixedCaseTerm &&
    /^(?:and|or|but|with|from|of|in|on|at|to|for|by|during|across|between|through|under|over|into|that|which|as|the|a|an)$/i.test(
      firstWord,
    );
  if (startsLowerCont) return false;
  const startsCleanSentence = !/^[a-z]/.test(trimmed) || isMixedCaseTerm;
  // Recognize natural 3+ word complete sentences (e.g. "Field crews returned." /
  // "Surveyors repeated measurements." / "macOS installations increased.") as well as wrapped clauses.
  if (endsSentence && ((startsCleanSentence && words.length >= 3) || words.length >= 4 || cjkCount >= 8)) {
    return true;
  }
  return startsCleanSentence && trimmed.length >= 36 && words.length >= 6;
}

function buildLogicalProseLineGroups(
  lines: ReadonlyArray<PositionedPdfLine>,
  refBoxes?: ReadonlyArray<AnchorBBoxJson>,
): PositionedPdfLine[][] {
  if (lines.length === 0) return [];
  const filtered = lines.filter((ln) => {
    const t = ln.text.trim();
    if (!t) return false;
    // Always exclude / break on pure numeric or year tick rows (e.g. "2019 2020 2021 2022")
    // so they never glue onto a preceding sentence's trailing punctuation.
    if (/^[\d.,%\-+×÷/°\s()]+$/.test(t)) return false;
    // Only exclude multi-span categorical tick rows (e.g. separate axis labels "Mon Tue Wed")
    // before grouping; never drop a single-span wrapped prose line like "Field crews recorded
    // surface wear" before it can join its continuation line!
    if (refBoxes && refBoxes.length > 0 && ln.spans.length >= 3 && isCategoricalTickRow(ln, refBoxes, 0)) {
      return false;
    }
    return true;
  });
  if (filtered.length <= 1) return filtered.length === 1 ? [[filtered[0]!]] : [];
  const sorted = [...filtered].sort((a, b) => a.y - b.y || a.x - b.x);
  const groups: PositionedPdfLine[][] = [];
  for (const ln of sorted) {
    const prevGrp = groups.at(-1);
    const prev = prevGrp?.at(-1);
    // Unconditionally start a new group whenever the previous line already ended a complete
    // sentence (incl. optional trailing citation), decoupling wrapped-sentence joining from
    // horizontal indent heuristics or weekday/month/category word lists!
    const prevEndedSentence = Boolean(prev && SENTENCE_END_WITH_CITATION_RE.test(prev.text.trim()));
    if (
      prevGrp &&
      prev &&
      !prevEndedSentence &&
      ln.y - (prev.y + prev.h) <= Math.max(2.2, prev.h * 1.6) &&
      Math.abs(ln.fontSize - prev.fontSize) <= 0.6 &&
      (Math.abs(ln.x - prevGrp[0]!.x) <= 2.5 ||
        Math.min(ln.x + ln.w, prev.x + prev.w) - Math.max(ln.x, prev.x) > 4)
    ) {
      prevGrp.push(ln);
    } else {
      groups.push([ln]);
    }
  }
  return groups;
}

function hasInterveningCaptionOrProseBetween(
  boxA: AnchorBBoxJson,
  boxB: AnchorBBoxJson,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
): boolean {
  if (!pageLines || pageLines.length === 0) return false;
  const topBottom = Math.min(boxA.y + boxA.h, boxB.y + boxB.h);
  const botTop = Math.max(boxA.y, boxB.y);
  if (botTop <= topBottom) return false;
  const xMin = Math.min(boxA.x, boxB.x);
  const xMax = Math.max(boxA.x + boxA.w, boxB.x + boxB.w);
  const bandLines: PositionedPdfLine[] = [];
  for (const ln of pageLines) {
    const trimmed = ln.text.trim();
    if (!trimmed) continue;
    const lyCenter = ln.y + ln.h * 0.5;
    if (lyCenter < topBottom - 0.3 || lyCenter > botTop + 0.3) continue;
    const xOv = Math.min(xMax, ln.x + ln.w) - Math.max(xMin, ln.x);
    if (xOv <= 0) continue;
    if (FIGURE_CAPTION_RE.test(trimmed) || TABLE_CAPTION_RE.test(trimmed)) return true;
    bandLines.push(ln);
  }
  if (bandLines.length === 0) return false;
  // Coalesce adjacent wrapped lines BEFORE testing sentence completeness so multi-line
  // wrapped prose (e.g. "Field crews recorded surface wear" / "during each visit to the stations.")
  // blocks merging identically to a single-line sentence!
  for (const grp of buildLogicalProseLineGroups(bandLines, [boxA, boxB])) {
    const joined = joinPdfProseStrings(grp.map((l) => l.text));
    if (isCompleteSentenceProseLine(joined, [boxA, boxB], grp.length === 1 ? grp[0] : undefined)) {
      return true;
    }
  }
  return false;
}

function hasDualColumnCaptionAroundX(
  splitX: number,
  cloud: AnchorBBoxJson,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
  maxVertDist = 18,
): boolean {
  if (!pageLines || pageLines.length < 2) return false;
  const caps: PositionedPdfLine[] = [];
  for (const ln of pageLines) {
    const trimmed = ln.text.trim();
    if (!FIGURE_CAPTION_RE.test(trimmed) && !TABLE_CAPTION_RE.test(trimmed)) continue;
    if (ln.y < cloud.y - maxVertDist || ln.y > cloud.y + cloud.h + maxVertDist) continue;
    caps.push(ln);
  }
  if (caps.length < 2) return false;
  // Require two captions flanking splitX that ACTUALLY share a compatible vertical row band
  // AND sit on the same vertical side relative to `cloud` (both below OR both above), so an
  // upper figure's caption (e.g. y=605) NEVER pairs with a lower figure's caption (y=260)!
  const cloudTop = cloud.y;
  const cloudBot = cloud.y + cloud.h;
  for (let i = 0; i < caps.length; i++) {
    const a = caps[i]!;
    const acx = a.x + a.w * 0.5;
    const aSide: 'above' | 'below' | 'mid' =
      a.y + a.h <= cloudTop + 4 ? 'above' : a.y >= cloudBot - 4 ? 'below' : 'mid';
    for (let j = i + 1; j < caps.length; j++) {
      const b = caps[j]!;
      const bcx = b.x + b.w * 0.5;
      if (!((acx < splitX && bcx >= splitX) || (bcx < splitX && acx >= splitX))) continue;
      const bSide: 'above' | 'below' | 'mid' =
        b.y + b.h <= cloudTop + 4 ? 'above' : b.y >= cloudBot - 4 ? 'below' : 'mid';
      if (aSide !== bSide && aSide !== 'mid' && bSide !== 'mid') continue;
      const rowTol = Math.max(4.5, Math.max(a.h, b.h) * 2.5);
      if (Math.abs(a.y - b.y) <= rowTol) return true;
    }
  }
  return false;
}

interface ScatterGridStats {
  medW: number;
  medH: number;
  tolW: number;
  tolH: number;
  stepX: number;
  bodyCenterStepY: number;
  bodyDots: AnchorBBoxJson[];
  bodyColumns: Array<{ x: number; xRight: number; dots: AnchorBBoxJson[] }>;
  allColumns: Array<{ x: number; xRight: number; dots: AnchorBBoxJson[] }>;
}

function computeScatterGridStats(allBoxes: ReadonlyArray<AnchorBBoxJson>): ScatterGridStats | null {
  const small: AnchorBBoxJson[] = [];
  for (const b of allBoxes) {
    if (b.w <= 3.0 && b.h <= 3.0) small.push(b);
  }
  if (small.length < 12) return null;
  const medW = median(small.map((b) => b.w));
  const medH = median(small.map((b) => b.h));
  const tolW = Math.max(0.08, medW * 0.22);
  const tolH = Math.max(0.08, medH * 0.22);
  const bodyDots = small.filter(
    (b) => Math.abs(b.w - medW) <= tolW && Math.abs(b.h - medH) <= tolH,
  );
  if (bodyDots.length < 12) return null;

  const groupColumns = (pts: ReadonlyArray<AnchorBBoxJson>) => {
    const sortedByX = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
    const colTolX = Math.max(0.25, medW * 0.5);
    const cols: Array<{ x: number; xRight: number; dots: AnchorBBoxJson[] }> = [];
    for (const d of sortedByX) {
      const lastCol = cols.at(-1);
      if (lastCol && Math.abs(d.x - lastCol.x) <= colTolX) {
        lastCol.dots.push(d);
        lastCol.xRight = Math.max(lastCol.xRight, d.x + d.w);
      } else {
        cols.push({ x: d.x, xRight: d.x + d.w, dots: [d] });
      }
    }
    return cols;
  };

  // Group ALL small boxes into X-aligned columns so a slightly larger data column (e.g. 4x4
  // rightmost column next to nine 3x3 columns) keeps its column identity intact!
  const allColumns = groupColumns(small);
  const bodyColumns = groupColumns(bodyDots);

  const colHGaps: number[] = [];
  const mainCols = bodyColumns.filter((c) => c.dots.length >= 2);
  for (let i = 0; i + 1 < mainCols.length; i++) {
    const g = mainCols[i + 1]!.x - mainCols[i]!.xRight;
    if (g > 0.05 && g <= 10.0) colHGaps.push(g);
  }
  const vCenterSteps: number[] = [];
  for (const col of mainCols) {
    const sortedCol = [...col.dots].sort((a, b) => a.y + a.h * 0.5 - (b.y + b.h * 0.5));
    for (let k = 0; k + 1 < sortedCol.length; k++) {
      const cy0 = sortedCol[k]!.y + sortedCol[k]!.h * 0.5;
      const cy1 = sortedCol[k + 1]!.y + sortedCol[k + 1]!.h * 0.5;
      const d = cy1 - cy0;
      if (d > 0.05 && d <= 12.0) vCenterSteps.push(d);
    }
  }
  const rowHGaps: number[] = [];
  if (colHGaps.length === 0) {
    const sortedByY = [...bodyDots].sort((a, b) => a.y - b.y || a.x - b.x);
    let rowBucket: AnchorBBoxJson[] = [];
    const flushRow = () => {
      if (rowBucket.length >= 2) {
        const s = [...rowBucket].sort((a, b) => a.x - b.x);
        for (let k = 0; k + 1 < s.length; k++) {
          const g = s[k + 1]!.x - (s[k]!.x + s[k]!.w);
          if (g > 0.05 && g <= 10.0) rowHGaps.push(g);
        }
      }
      rowBucket = [];
    };
    for (const d of sortedByY) {
      if (rowBucket.length > 0 && d.y - rowBucket[0]!.y > Math.max(0.8, medH)) flushRow();
      rowBucket.push(d);
    }
    flushRow();
  }

  const stepX = colHGaps.length > 0 ? median(colHGaps) : rowHGaps.length > 0 ? median(rowHGaps) : 4.0;
  const bodyCenterStepY = vCenterSteps.length > 0 ? median(vCenterSteps) : 4.0;
  return { medW, medH, tolW, tolH, stepX, bodyCenterStepY, bodyDots, bodyColumns, allColumns };
}

function isProseListBulletBox(
  box: AnchorBBoxJson,
  allBoxes: ReadonlyArray<AnchorBBoxJson>,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
  gridStats?: ScatterGridStats | null,
): boolean {
  if (!pageLines || pageLines.length === 0) return false;
  if (box.w > 3.0 || box.h > 3.0) return false;
  const bRight = box.x + box.w;
  const bCenterY = box.y + box.h * 0.5;
  let nearText = false;
  for (const ln of pageLines) {
    const t = ln.text.trim();
    if (!t) continue;
    if (FIGURE_CAPTION_RE.test(t) || TABLE_CAPTION_RE.test(t)) continue;
    if (/^[\d.,%\-+×÷/°\s()]+$/.test(t)) continue;
    const gapToText = ln.x - bRight;
    if (gapToText < -0.2 || gapToText > 3.5) continue;
    if (bCenterY < ln.y - 0.5 || bCenterY > ln.y + ln.h + 0.5) continue;
    // Pure geometry rule: NO word-count shortcut (`words.length <= 2`)! Any non-caption,
    // non-numeric text line immediately right of `box` triggers the grid-structure check below.
    nearText = true;
    break;
  }
  if (!nearText) return false;

  const stats = gridStats === undefined ? computeScatterGridStats(allBoxes) : gridStats;
  if (!stats) {
    let hasLeft = false;
    let hasRight = false;
    for (const o of allBoxes) {
      if (o === box || o.w > 3.0 || o.h > 3.0) continue;
      if (Math.abs(o.w - box.w) > 0.12 || Math.abs(o.h - box.h) > 0.12) continue;
      if (Math.abs(o.y - box.y) > Math.max(0.8, Math.max(box.h, o.h))) continue;
      if (box.x - (o.x + o.w) > 0.05 && box.x - (o.x + o.w) <= 8.5) hasLeft = true;
      else if (o.x - (box.x + box.w) > 0.05 && o.x - (box.x + box.w) <= 8.5) hasRight = true;
    }
    return !(hasLeft && hasRight);
  }

  const matchesBodySize =
    Math.abs(box.w - stats.medW) <= stats.tolW && Math.abs(box.h - stats.medH) <= stats.tolH;
  const maxStepGapX = Math.max(stats.stepX * 1.35, 3.0);
  const colTolX = Math.max(0.25, stats.medW * 0.5);

  // Check if `box` is flanked by body dots on BOTH left and right along its row band
  let hasFlankLeft = false;
  let hasFlankRight = false;
  for (const o of stats.bodyDots) {
    if (o === box) continue;
    if (Math.abs(o.y - box.y) <= Math.max(0.8, Math.max(box.h, o.h))) {
      const gL = box.x - (o.x + o.w);
      const gR = o.x - (box.x + box.w);
      if (gL > 0.05 && gL <= maxStepGapX) hasFlankLeft = true;
      else if (gR > 0.05 && gR <= maxStepGapX) hasFlankRight = true;
    }
  }
  if (matchesBodySize && hasFlankLeft && hasFlankRight) return false;

  // Evaluate column-level structural evidence (cross-row step `stepY`, row alignment, and
  // horizontal column step `stepX` relative to adjacent body columns).
  let ownCol: { x: number; xRight: number; dots: AnchorBBoxJson[] } | null = null;
  for (const col of stats.allColumns) {
    if (Math.abs(col.x - box.x) <= colTolX) {
      ownCol = col;
      break;
    }
  }
  let nearestLeftBodyColGap = Infinity;
  for (const col of stats.bodyColumns) {
    if (col.xRight < box.x) {
      const g = box.x - col.xRight;
      if (g > 0.05 && g < nearestLeftBodyColGap) nearestLeftBodyColGap = g;
    }
  }
  const matchesStepX = nearestLeftBodyColGap <= maxStepGapX;

  let colMatchesCenterStepY = false;
  let colPhaseResidualOk = false;
  if (ownCol && ownCol.dots.length >= 3) {
    const centers = ownCol.dots
      .map((d) => d.y + d.h * 0.5)
      .sort((a, b) => a - b);
    const colCenterSteps: number[] = [];
    for (let k = 0; k + 1 < centers.length; k++) {
      const d = centers[k + 1]! - centers[k]!;
      if (d > 0.05 && d <= 12.0) colCenterSteps.push(d);
    }
    if (colCenterSteps.length >= 2) {
      const colCenterStepY = median(colCenterSteps);
      const stepTol = Math.max(0.25, stats.bodyCenterStepY * 0.08);
      colMatchesCenterStepY = Math.abs(colCenterStepY - stats.bodyCenterStepY) <= stepTol;
      const residTol = Math.max(0.4, stats.bodyCenterStepY * 0.12);
      const c0 = centers[0]!;
      let maxResid = 0;
      for (let j = 1; j < centers.length; j++) {
        const rel = centers[j]! - c0;
        const kGrid = Math.round(rel / stats.bodyCenterStepY);
        const resid = Math.abs(rel - kGrid * stats.bodyCenterStepY);
        if (resid > maxResid) maxResid = resid;
      }
      colPhaseResidualOk = maxResid <= residTol;
    }
  }

  // (i) Keep genuine scatter data columns (3x3 OR 4x4, with or without constant phase shift
  // like +8pt) whenever horizontal column step AND center-to-center vertical step + linear
  // phase residual strictly match the scatter body grid!
  if (matchesStepX && colMatchesCenterStepY && colPhaseResidualOk) {
    return false;
  }

  // (ii) Otherwise exclude as independent right-column prose list bullet (rejects drifting
  // list spacings such as 15pt or 24pt vs 30pt body step regardless of marker size!).
  return true;
}

function clusterTinyScatterMarkers(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
): {
  scatterBoxes: AnchorBBoxJson[];
  remaining: AnchorBBoxJson[];
} {
  const gridStats = computeScatterGridStats(boxes);
  const dotIndices: number[] = [];
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (b.w <= 3.0 && b.h <= 3.0 && !isProseListBulletBox(b, boxes, pageLines, gridStats)) {
      dotIndices.push(i);
    }
  }
  if (dotIndices.length < 12) return { scatterBoxes: [], remaining: [...boxes] };

  // Estimate INDEPENDENT typical nearest-neighbor X gap (from same-row dots) and Y gap (from same-col dots)
  // using STRICT TRANSITIVE comparators + sequential bucketing so forward/reverse input is 100% deterministic!
  const hGaps: number[] = [];
  const vGaps: number[] = [];
  const sortedByY = [...dotIndices].sort(
    (a, b) => boxes[a]!.y - boxes[b]!.y || boxes[a]!.x - boxes[b]!.x || a - b,
  );
  const hBuckets: number[][] = [];
  for (const idx of sortedByY) {
    const last = hBuckets.at(-1);
    if (last && boxes[idx]!.y - boxes[last[0]!]!.y <= 1.2) {
      last.push(idx);
    } else {
      hBuckets.push([idx]);
    }
  }
  for (const bkt of hBuckets) {
    if (bkt.length < 2) continue;
    bkt.sort((a, b) => boxes[a]!.x - boxes[b]!.x || a - b);
    for (let k = 0; k + 1 < bkt.length; k++) {
      const a = boxes[bkt[k]!]!;
      const b = boxes[bkt[k + 1]!]!;
      const gap = b.x - (a.x + a.w);
      if (gap > 0.05 && gap <= 8.5) hGaps.push(gap);
    }
  }
  const sortedByX = [...dotIndices].sort(
    (a, b) => boxes[a]!.x - boxes[b]!.x || boxes[a]!.y - boxes[b]!.y || a - b,
  );
  const vBuckets: number[][] = [];
  for (const idx of sortedByX) {
    const last = vBuckets.at(-1);
    if (last && boxes[idx]!.x - boxes[last[0]!]!.x <= 1.2) {
      last.push(idx);
    } else {
      vBuckets.push([idx]);
    }
  }
  for (const bkt of vBuckets) {
    if (bkt.length < 2) continue;
    bkt.sort((a, b) => boxes[a]!.y - boxes[b]!.y || a - b);
    for (let k = 0; k + 1 < bkt.length; k++) {
      const a = boxes[bkt[k]!]!;
      const b = boxes[bkt[k + 1]!]!;
      const gap = b.y - (a.y + a.h);
      if (gap > 0.05 && gap <= 8.5) vGaps.push(gap);
    }
  }
  const typicalStepX = hGaps.length > 0 ? median(hGaps) : 2.8;
  const typicalStepY = vGaps.length > 0 ? median(vGaps) : typicalStepX;
  const maxGapX = Math.max(1.8, Math.min(8.5, typicalStepX * 1.65));
  const maxGapY = Math.max(1.8, Math.min(8.5, typicalStepY * 1.65));

  const m = dotIndices.length;
  const parent = new Int32Array(m);
  for (let i = 0; i < m; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    while (parent[x] !== r) {
      const nxt = parent[x]!;
      parent[x] = r;
      x = nxt;
    }
    return r;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // O(N log N) sweep along X with independent maxGapX / maxGapY linkage thresholds
  const order = Array.from({ length: m }, (_, i) => i).sort(
    (a, b) =>
      boxes[dotIndices[a]!]!.x - boxes[dotIndices[b]!]!.x ||
      boxes[dotIndices[a]!]!.y - boxes[dotIndices[b]!]!.y ||
      a - b,
  );
  const active: number[] = [];
  for (const li of order) {
    const cur = boxes[dotIndices[li]!]!;
    for (let k = active.length - 1; k >= 0; k--) {
      const oLi = active[k]!;
      const o = boxes[dotIndices[oLi]!]!;
      if (cur.x - (o.x + o.w) > maxGapX) {
        active.splice(k, 1);
        continue;
      }
      const yGap = Math.max(0, cur.y - (o.y + o.h), o.y - (cur.y + cur.h));
      if (yGap <= maxGapY) {
        unite(li, oLi);
      }
    }
    active.push(li);
  }

  const comps = new Map<number, number[]>();
  for (let i = 0; i < m; i++) {
    const r = find(i);
    let list = comps.get(r);
    if (!list) {
      list = [];
      comps.set(r, list);
    }
    list.push(dotIndices[i]!);
  }

  const consumed = new Set<number>();
  const scatterBoxes: AnchorBBoxJson[] = [];
  const splitScatterByVerticalValley = (memberIndices: number[]): number[][] => {
    const u = unionBBox(memberIndices.map((idx) => boxes[idx]!));
    if (!u || memberIndices.length < 24 || u.w < 55) return [memberIndices];
    const minStripGap = Math.max(3.8, typicalStepX * 1.45);
    let bestSplitX: number | null = null;

    // Pass 1: Global completely-empty vertical strip inside the cloud (fast exact check)
    const sortedX = [...memberIndices].sort((a, b) => boxes[a]!.x - boxes[b]!.x);
    let maxRightSoFar = boxes[sortedX[0]!]!.x + boxes[sortedX[0]!]!.w;
    let bestGap = 0;
    for (let k = 1; k < sortedX.length; k++) {
      const b = boxes[sortedX[k]!]!;
      const gap = b.x - maxRightSoFar;
      if (gap > minStripGap && gap > bestGap) {
        const leftCount = k;
        const rightCount = sortedX.length - k;
        if (leftCount >= sortedX.length * 0.25 && rightCount >= sortedX.length * 0.25) {
          bestGap = gap;
          bestSplitX = (maxRightSoFar + b.x) / 2;
        }
      }
      const rEnd = b.x + b.w;
      if (rEnd > maxRightSoFar) maxRightSoFar = rEnd;
    }

    // Pass 2: Multi-row Y-band consensus valley verifying TRUE common empty intersection
    // width across rows that actually have dots on BOTH sides — using ONLY local dual-column
    // caption evidence near THIS scatter cloud (never page-wide unrelated caption counts!).
    if (bestSplitX === null) {
      const yTol = Math.max(0.8, typicalStepY * 0.4);
      const sortedY = [...memberIndices].sort(
        (a, b) => boxes[a]!.y - boxes[b]!.y || boxes[a]!.x - boxes[b]!.x || a - b,
      );
      const rowBands: number[][] = [];
      for (const idx of sortedY) {
        const y = boxes[idx]!.y;
        const last = rowBands.at(-1);
        if (last && y - boxes[last[0]!]!.y <= yTol) {
          last.push(idx);
        } else {
          rowBands.push([idx]);
        }
      }
      const eligibleRows = rowBands.filter((rb) => rb.length >= 2);
      if (eligibleRows.length >= 3) {
        const events: Array<{ x: number; delta: 1 | -1 }> = [];
        for (const rb of eligibleRows) {
          rb.sort((a, b) => boxes[a]!.x - boxes[b]!.x || a - b);
          let curMaxR = boxes[rb[0]!]!.x + boxes[rb[0]!]!.w;
          for (let k = 1; k < rb.length; k++) {
            const b = boxes[rb[k]!]!;
            const g = b.x - curMaxR;
            if (g > minStripGap) {
              events.push({ x: curMaxR, delta: 1 }, { x: b.x, delta: -1 });
            }
            if (b.x + b.w > curMaxR) curMaxR = b.x + b.w;
          }
        }
        if (events.length > 0) {
          events.sort((a, b) => a.x - b.x || a.delta - b.delta);
          const countRowsEmptyInSpan = (l: number, r: number): number => {
            let empty = 0;
            for (const rb of eligibleRows) {
              let clear = true;
              let hasLeft = false;
              let hasRight = false;
              for (const idx of rb) {
                const bx = boxes[idx]!;
                if (bx.x < r - 1e-6 && bx.x + bx.w > l + 1e-6) {
                  clear = false;
                  break;
                }
                if (bx.x + bx.w <= l + 1e-6) hasLeft = true;
                else if (bx.x >= r - 1e-6) hasRight = true;
              }
              // Only count rows that ACTUALLY straddle the valley (dots on BOTH sides)
              if (clear && hasLeft && hasRight) empty += 1;
            }
            return empty;
          };

          const evalCandidateSpan = (spanStart: number, spanEnd: number) => {
            const spanMid = (spanStart + spanEnd) * 0.5;
            const localDualCap = hasDualColumnCaptionAroundX(spanMid, u, pageLines, 12);
            const reqRatio = localDualCap ? 0.75 : 0.85;
            const reqMinGap = localDualCap ? minStripGap : Math.max(5.0, typicalStepX * 1.8);
            const spanW = spanEnd - spanStart;
            if (spanW < reqMinGap) return;
            const emptyRows = countRowsEmptyInSpan(spanStart, spanEnd);
            const leftCount = memberIndices.filter((idx) => boxes[idx]!.x + boxes[idx]!.w / 2 < spanMid).length;
            const rightCount = memberIndices.length - leftCount;
            if (
              emptyRows >= eligibleRows.length * reqRatio &&
              leftCount >= memberIndices.length * 0.25 &&
              rightCount >= memberIndices.length * 0.25 &&
              (emptyRows > bestCandRows || (emptyRows === bestCandRows && spanW > bestCandWidth))
            ) {
              bestCandRows = emptyRows;
              bestCandWidth = spanW;
              bestSplitX = spanMid;
            }
          };

          const baseMinRows = Math.ceil(eligibleRows.length * 0.75);
          let curCov = 0;
          let spanStart: number | null = null;
          let bestCandWidth = 0;
          let bestCandRows = 0;
          for (let ei = 0; ei + 1 < events.length; ei++) {
            curCov += events[ei]!.delta;
            const segL = events[ei]!.x;
            const segR = events[ei + 1]!.x;
            if (segR <= segL) continue;
            if (curCov >= baseMinRows) {
              if (spanStart === null) spanStart = segL;
            } else if (spanStart !== null) {
              evalCandidateSpan(spanStart, segL);
              spanStart = null;
            }
          }
          if (spanStart !== null) {
            evalCandidateSpan(spanStart, events.at(-1)!.x);
          }
        }
      }
    }

    if (bestSplitX === null) return [memberIndices];
    const left = memberIndices.filter((idx) => boxes[idx]!.x + boxes[idx]!.w / 2 < bestSplitX!);
    const right = memberIndices.filter((idx) => boxes[idx]!.x + boxes[idx]!.w / 2 >= bestSplitX!);
    if (left.length < 12 || right.length < 12) return [memberIndices];
    return [...splitScatterByVerticalValley(left), ...splitScatterByVerticalValley(right)];
  };

  // Pre-group satellite dot sub-clusters under a single covering caption (e.g. seed=5 100-dot
  // scatter splitting into 9/48/30/5/4 sub-clusters) when NO competing dual-column captions or
  // intervening caption/prose lines separate them — draw-order & op-split invariant!
  const rawCompGroups: Array<{ members: number[]; box: AnchorBBoxJson }> = [];
  for (const members of comps.values()) {
    const u = unionBBox(members.map((idx) => boxes[idx]!));
    if (u) rawCompGroups.push({ members, box: u });
  }
  if (rawCompGroups.length >= 2 && pageLines && pageLines.length > 0) {
    const gcN = rawCompGroups.length;
    const gp = new Int32Array(gcN);
    for (let i = 0; i < gcN; i++) gp[i] = i;
    const gFind = (x: number): number => {
      let r = x;
      while (gp[r] !== r) r = gp[r]!;
      while (gp[x] !== r) {
        const nxt = gp[x]!;
        gp[x] = r;
        x = nxt;
      }
      return r;
    };
    for (let i = 0; i < gcN; i++) {
      for (let j = i + 1; j < gcN; j++) {
        const a = rawCompGroups[i]!.box;
        const b = rawCompGroups[j]!.box;
        const yOv = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        const yGap = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
        if (yOv < -8 && yGap > 8) continue;
        if (hasInterveningCaptionOrProseBetween(a, b, pageLines)) continue;
        const uPair = unionBBox([a, b]);
        if (!uPair || (uPair.w >= 95 && uPair.h >= 95)) continue;
        const xGap = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
        if (xGap > 0) {
          const leftEnd = a.x < b.x ? a.x + a.w : b.x + b.w;
          const rightStart = a.x < b.x ? b.x : a.x;
          if (hasDualColumnCaptionAroundX((leftEnd + rightStart) * 0.5, uPair, pageLines, 18)) {
            continue;
          }
        }
        // Only merge satellite sub-clusters under a single local covering Figure/Table caption
        // when BOTH clusters fall within that caption's horizontal extent (+ <= 8% slack) AND
        // without unbounded xGap or intervening prose/caption barriers!
        const hasSingleCoveringCap = pageLines.some((ln) => {
          const t = ln.text.trim();
          if (!FIGURE_CAPTION_RE.test(t) && !TABLE_CAPTION_RE.test(t)) return false;
          const distY = Math.min(
            Math.abs(ln.y - (uPair.y + uPair.h)),
            Math.abs(uPair.y - (ln.y + ln.h)),
          );
          if (distY > 12) return false;
          const capLeft = ln.x - 8;
          const capRight = ln.x + ln.w + 8;
          const aCovered = a.x + a.w >= capLeft && a.x <= capRight && a.x + a.w <= capRight + 4;
          const bCovered = b.x + b.w >= capLeft && b.x <= capRight && b.x + b.w <= capRight + 4;
          return aCovered && bCovered && xGap <= 16;
        });
        if (!hasSingleCoveringCap) continue;
        const ra = gFind(i);
        const rb = gFind(j);
        if (ra !== rb) gp[rb] = ra;
      }
    }
    const mergedMap = new Map<number, number[]>();
    for (let i = 0; i < gcN; i++) {
      const r = gFind(i);
      let list = mergedMap.get(r);
      if (!list) {
        list = [];
        mergedMap.set(r, list);
      }
      list.push(...rawCompGroups[i]!.members);
    }
    rawCompGroups.length = 0;
    for (const mem of mergedMap.values()) {
      const u = unionBBox(mem.map((idx) => boxes[idx]!));
      if (u) rawCompGroups.push({ members: mem, box: u });
    }
  }

  for (const grp of rawCompGroups) {
    const members = grp.members;
    if (members.length < 12) continue;
    for (const part of splitScatterByVerticalValley(members)) {
      if (part.length < 12) continue;
      const u = unionBBox(part.map((idx) => boxes[idx]!));
      if (u && u.w >= 12 && u.h >= 8 && !(u.w >= 95 && u.h >= 95)) {
        scatterBoxes.push(u);
        for (const idx of part) consumed.add(idx);
      }
    }
  }
  const remaining = boxes.filter((_, idx) => !consumed.has(idx));
  return { scatterBoxes, remaining };
}

/**
 * Tier B: Clusters raw uniform small-cell 2D grids (e.g. 9x9 matrix `f`, 8x8 mask `W n`)
 * into 1 cohesive box ONLY when items are raw uniform small cells (w<=10 && h<=10),
 * NEVER touching variable-height stacked bar charts!
 */
function clusterUniformSmall2DGrids(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
): {
  gridBoxes: AnchorBBoxJson[];
  remaining: AnchorBBoxJson[];
} {
  const cellIndices: number[] = [];
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (b.w <= 10 && b.h <= 10 && b.w >= 1.0 && b.h >= 1.0) cellIndices.push(i);
  }
  if (cellIndices.length < 4) return { gridBoxes: [], remaining: [...boxes] };

  const medW = median(cellIndices.map((idx) => boxes[idx]!.w));
  const medH = median(cellIndices.map((idx) => boxes[idx]!.h));
  const uniform = cellIndices.filter((idx) => {
    const b = boxes[idx]!;
    return Math.abs(b.w - medW) <= Math.max(0.5, medW * 0.15) && Math.abs(b.h - medH) <= Math.max(0.5, medH * 0.15);
  });
  if (uniform.length < 4) return { gridBoxes: [], remaining: [...boxes] };

  // Group into rows sharing same top edge
  const rows: number[][] = [];
  for (const idx of uniform) {
    const b = boxes[idx]!;
    const row = rows.find((r) => Math.abs(boxes[r[0]!]!.y - b.y) <= Math.max(0.6, medH * 0.25));
    if (row) row.push(idx);
    else rows.push([idx]);
  }
  if (rows.length < 2) return { gridBoxes: [], remaining: [...boxes] };

  // Split each row adaptively by intra-row horizontal spacing so two-column 5x6 grids
  // (intra gap 21pt=3.5%, inter-col gap 108pt=18%) NEVER merge across the column gutter!
  const rowSegments: Array<{ indices: number[]; box: AnchorBBoxJson }> = [];
  for (const r of rows) {
    if (r.length < 2) continue;
    const sortedR = [...r].sort((a, b) => boxes[a]!.x - boxes[b]!.x);
    const rowGaps: number[] = [];
    for (let k = 0; k + 1 < sortedR.length; k++) {
      const g = boxes[sortedR[k + 1]!]!.x - (boxes[sortedR[k]!]!.x + boxes[sortedR[k]!]!.w);
      if (g > 0 && g <= 8.5) rowGaps.push(g);
    }
    const intraGap = rowGaps.length > 0 ? median(rowGaps) : 4.0;
    const maxSegGap = Math.max(5.0, intraGap * 1.8);
    let segStart = 0;
    for (let k = 1; k <= sortedR.length; k++) {
      const splitHere =
        k === sortedR.length ||
        boxes[sortedR[k]!]!.x - (boxes[sortedR[k - 1]!]!.x + boxes[sortedR[k - 1]!]!.w) > maxSegGap;
      if (splitHere) {
        const seg = sortedR.slice(segStart, k);
        if (seg.length >= 2) {
          const u = unionBBox(seg.map((idx) => boxes[idx]!));
          if (u) rowSegments.push({ indices: seg, box: u });
        }
        segStart = k;
      }
    }
  }

  if (rowSegments.length < 2) return { gridBoxes: [], remaining: [...boxes] };
  // Group row segments into horizontal-alignment columns before stacking vertically
  const segCols: Array<Array<{ indices: number[]; box: AnchorBBoxJson }>> = [];
  for (const seg of rowSegments) {
    const col = segCols.find(
      (c) => Math.abs(c[0]!.box.x - seg.box.x) <= 3.0 && Math.abs(c[0]!.box.w - seg.box.w) <= 3.0,
    );
    if (col) col.push(seg);
    else segCols.push([seg]);
  }

  const consumed = new Set<number>();
  const gridBoxes: AnchorBBoxJson[] = [];
  for (const col of segCols) {
    if (col.length < 2) continue;
    col.sort((a, b) => a.box.y - b.box.y);
    // Adaptive vertical row-gap jump detection (symmetric to horizontal row segmentation):
    // never merge two stacked 8x4 grids separated by a 60pt caption gap!
    const colGapsY: number[] = [];
    for (let r = 1; r < col.length; r++) {
      const g = col[r]!.box.y - (col[r - 1]!.box.y + col[r - 1]!.box.h);
      if (g > 0 && g <= 8.5) colGapsY.push(g);
    }
    const typicalRowGapY = colGapsY.length > 0 ? median(colGapsY) : 2.5;
    const maxRowGapY = Math.min(8.5, Math.max(4.0, typicalRowGapY * 1.8));
    let runStart = 0;
    for (let r = 1; r <= col.length; r++) {
      const gapY = r < col.length ? col[r]!.box.y - (col[r - 1]!.box.y + col[r - 1]!.box.h) : Infinity;
      const hasCapBetween =
        r < col.length &&
        hasInterveningCaptionOrProseBetween(col[r - 1]!.box, col[r]!.box, pageLines);
      const canJoin = r < col.length && gapY <= maxRowGapY && !hasCapBetween;
      if (canJoin) continue;
      if (r - runStart >= 2) {
        const runRows = col.slice(runStart, r);
        const u = unionBBox(runRows.map((rr) => rr.box));
        if (u && !(u.w >= 95 && u.h >= 95)) {
          gridBoxes.push(u);
          for (const rr of runRows) for (const idx of rr.indices) consumed.add(idx);
        }
      }
      runStart = r;
    }
  }

  return {
    gridBoxes,
    remaining: boxes.filter((_, idx) => !consumed.has(idx)),
  };
}

/**
 * Tier C: Merges genuinely narrow co-baseline vector bars (e.g. 6 separate vertical rectangles
 * each <= 14% wide forming a bar chart) into cohesive diagram boxes while:
 * 1) NEVER merging wide two-column vector figures across the x=50% gutter;
 * 2) Splitting separate bar-chart groups when the inter-group gap jumps significantly
 *    above the intra-group bar spacing (e.g. 18pt=3% intra vs 48pt=8% inter);
 * 3) NEVER feeding merged vertical bar charts into horizontal bar clustering (so two stacked
 *    bar charts with independent Figure 1 / Figure 2 captions stay strictly separate!).
 */
function clusterCoBaselineVectorBars(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
): AnchorBBoxJson[] {
  const { gridBoxes, remaining: afterGrid } = clusterUniformSmall2DGrids(boxes, pageLines);
  const minHorizCount = 3;
  // Horizontal bar thickness cap (6.5%) prevents EVER merging stacked 400x90pt (11.25%) photos/figures,
  // while gap <= 8.0% allows real 6-bar horizontal charts (h=3%, gap=6%) to cluster cleanly!
  const maxHorizGap = 8.0;
  const maxHorizBarH = 6.5;

  const runPass = (
    input: ReadonlyArray<AnchorBBoxJson>,
    direction: 'vert' | 'horiz',
  ): { merged: AnchorBBoxJson[]; unused: AnchorBBoxJson[] } => {
    const used = new Set<number>();
    const merged: AnchorBBoxJson[] = [];
    const maxGap = direction === 'horiz' ? maxHorizGap : 8.5;
    const minGroupSize = direction === 'horiz' ? minHorizCount : 2;

    const splitAxisSeries = (
      indices: number[],
      axis: 'vert' | 'horiz',
    ): number[][] => {
      if (indices.length <= 1) return [indices];
      const sorted = [...indices].sort((a, b) =>
        axis === 'vert' ? input[a]!.x - input[b]!.x : input[a]!.y - input[b]!.y,
      );
      const gaps: number[] = [];
      for (let k = 0; k + 1 < sorted.length; k++) {
        const a = input[sorted[k]!]!;
        const b = input[sorted[k + 1]!]!;
        const gap = axis === 'vert' ? b.x - (a.x + a.w) : b.y - (a.y + a.h);
        if (gap > 0 && gap <= maxGap) gaps.push(gap);
      }
      const minPositiveGap = gaps.length > 0 ? Math.min(...gaps) : 0;
      const seriesMinX =
        axis === 'horiz' ? Math.min(...sorted.map((idx) => input[idx]!.x)) : 0;
      const seriesMaxX =
        axis === 'horiz' ? Math.max(...sorted.map((idx) => input[idx]!.x + input[idx]!.w)) : 0;

      const groups: number[][] = [[sorted[0]!]];
      for (let k = 0; k + 1 < sorted.length; k++) {
        const a = input[sorted[k]!]!;
        const b = input[sorted[k + 1]!]!;
        const gap = axis === 'vert' ? b.x - (a.x + a.w) : b.y - (a.y + a.h);
        const isSignificantlyWiderGap =
          minPositiveGap > 0 && gap > Math.max(5.0, minPositiveGap * 1.8);
        const crossesGutterWithWiderGap =
          axis === 'vert' &&
          a.x + a.w <= 51.5 &&
          b.x >= 48.5 &&
          gap > 4.5 &&
          (minPositiveGap === 0 || gap > minPositiveGap * 1.35);
        // Use the ENTIRE series horizontal envelope [seriesMinX, seriesMaxX] so centered captions
        // (e.g. x=205 above/below a short w=80 bar in a [80..480] bar chart) properly block merging!
        const hasCapBetween =
          axis === 'horiz' &&
          hasInterveningCaptionOrProseBetween(
            { x: seriesMinX, y: a.y, w: seriesMaxX - seriesMinX, h: a.h },
            { x: seriesMinX, y: b.y, w: seriesMaxX - seriesMinX, h: b.h },
            pageLines,
          );
        if (gap > maxGap || isSignificantlyWiderGap || crossesGutterWithWiderGap || hasCapBetween) {
          groups.push([sorted[k + 1]!]);
        } else {
          groups.at(-1)!.push(sorted[k + 1]!);
        }
      }
      return groups;
    };

    for (let i = 0; i < input.length; i++) {
      if (used.has(i)) continue;
      const seed = input[i]!;
      const isSeedOk =
        direction === 'vert'
          ? seed.w <= 14 && seed.h >= 2.0
          : seed.h <= maxHorizBarH && seed.w >= 2.0;
      if (!isSeedOk) continue;
      const baseCoord = direction === 'vert' ? seed.y + seed.h : seed.x;
      const peers = [i];
      for (let j = i + 1; j < input.length; j++) {
        if (used.has(j)) continue;
        const cand = input[j]!;
        const isCandOk =
          direction === 'vert'
            ? cand.w <= 14 && cand.h >= 2.0
            : cand.h <= maxHorizBarH && cand.w >= 2.0;
        if (!isCandOk) continue;
        const candCoord = direction === 'vert' ? cand.y + cand.h : cand.x;
        if (Math.abs(candCoord - baseCoord) > 2.5) continue;
        const ratio =
          direction === 'vert'
            ? Math.max(seed.w, cand.w) / Math.max(0.1, Math.min(seed.w, cand.w))
            : Math.max(seed.h, cand.h) / Math.max(0.1, Math.min(seed.h, cand.h));
        if (ratio > 2.5) continue;
        peers.push(j);
      }
      if (peers.length < minGroupSize) continue;
      const groups = splitAxisSeries(peers, direction);
      for (const grp of groups) {
        if (grp.length < minGroupSize) continue;
        const u = unionBBox(grp.map((idx) => input[idx]!));
        if (u && !(u.w >= 95 && u.h >= 95)) {
          merged.push(u);
          for (const idx of grp) used.add(idx);
        }
      }
    }

    const unused: AnchorBBoxJson[] = [];
    for (let i = 0; i < input.length; i++) {
      if (!used.has(i)) unused.push(input[i]!);
    }
    return { merged, unused };
  };

  // Run vertical bars FIRST, then run horizontal bars ONLY on STILL-UNUSED raw items!
  // Merged vertical bar charts NEVER re-enter horizontal clustering.
  const vertRes = runPass(afterGrid, 'vert');
  const horizRes = runPass(vertRes.unused, 'horiz');
  return [...gridBoxes, ...vertRes.merged, ...horizRes.merged, ...horizRes.unused];
}

/**
 * Shared clustering + 2.5% adjacency-merge pipeline used identically at page level
 * and inside `paintFormXObjectEnd` pre-clustering so e.g. 11pt-gap 4-edge rectangles
 * coalesce identically in direct draw, wrapped Form, and redundant `W n`.
 */
function clusterAndMergeVectorBoxes(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  pageLines?: ReadonlyArray<PositionedPdfLine>,
  skipFullPageLimit = 95,
): AnchorBBoxJson[] {
  const { scatterBoxes, remaining } = clusterTinyScatterMarkers(boxes, pageLines);
  const clustered = clusterCoBaselineVectorBars(remaining, pageLines);
  return mergeAdjacentBoxes([...scatterBoxes, ...clustered], 2.5, skipFullPageLimit);
}

function bboxOverlapRatioOfSmaller(a: AnchorBBoxJson, b: AnchorBBoxJson): number {
  const xOv = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const yOv = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (xOv <= 0 || yOv <= 0) return 0;
  const inter = xOv * yOv;
  const smaller = Math.max(1e-6, Math.min(a.w * a.h, b.w * b.h));
  return inter / smaller;
}

function subtractConvexPolygon(
  subject: ReadonlyArray<Point2D>,
  hole: ReadonlyArray<Point2D>,
): Point2D[][] {
  const ccwSubj = ensureCcwPolygon(subject);
  const ccwHole = ensureCcwPolygon(hole);
  if (ccwSubj.length < 3) return [];
  if (ccwHole.length < 3) return [ccwSubj];

  // Fast disjoint check: if subject and hole do not overlap, keep subject intact
  const inter = intersectConvexPolygons(ccwSubj, ccwHole);
  if (inter.length < 3 || Math.abs(polygonSignedArea(inter)) <= 1e-4) {
    return [ccwSubj];
  }

  let remaining: Point2D[] = ccwSubj;
  const pieces: Point2D[][] = [];
  for (let i = 0; i < ccwHole.length; i++) {
    if (remaining.length < 3) break;
    const a = ccwHole[i]!;
    const b = ccwHole[(i + 1) % ccwHole.length]!;
    // Outside half-plane of CCW edge (a -> b) is left side of reversed edge (b -> a)
    const outside = clipPolygonByEdge(remaining, b, a);
    if (outside.length >= 3 && Math.abs(polygonSignedArea(outside)) > 1e-4) {
      pieces.push(outside);
    }
    remaining = clipPolygonByEdge(remaining, a, b);
  }
  return pieces;
}

function polygonCentroid(poly: ReadonlyArray<Point2D>): Point2D {
  if (poly.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (const [px, py] of poly) {
    sx += px;
    sy += py;
  }
  return [sx / poly.length, sy / poly.length];
}

function mergeAdjacentBoxes(
  boxes: ReadonlyArray<AnchorBBoxJson>,
  gapTolerance: number,
  skipFullPageLimit: number,
): AnchorBBoxJson[] {
  let current = [...boxes].sort((a, b) =>
    Math.abs(a.y - b.y) <= 2 ? a.x - b.x : a.y - b.y,
  );
  // Fixed-point merge (bounded passes) so boxes that overlap ONLY after another box grows
  // (e.g. a 64-gon ring's left arc meeting its grown top/bottom arc) always coalesce!
  for (let pass = 0; pass < 8; pass++) {
    const merged: AnchorBBoxJson[] = [];
    let changed = false;
    for (const box of current) {
      let absorbed = false;
      for (let i = 0; i < merged.length; i++) {
        const m = merged[i]!;
        const xOverlap = Math.min(m.x + m.w, box.x + box.w) - Math.max(m.x, box.x);
        const yOverlap = Math.min(m.y + m.h, box.y + box.h) - Math.max(m.y, box.y);
        if (xOverlap >= -gapTolerance && yOverlap >= -gapTolerance) {
          // NEVER merge two separated substantial figures across ANY positive whitespace gap
          // (handles centered x=50% AND off-center gutters like x=46.9%!).
          if (xOverlap < 0 || yOverlap < 0) {
            const bothSubstantial =
              m.w >= 18 && m.h >= 10 && box.w >= 18 && box.h >= 10;
            if (bothSubstantial) continue;
          }
          const u = unionBBox([m, box]);
          if (u && !(u.w >= skipFullPageLimit && u.h >= skipFullPageLimit)) {
            merged[i] = u;
            absorbed = true;
            changed = true;
            break;
          }
        }
      }
      if (!absorbed) {
        merged.push(box);
      }
    }
    current = merged;
    if (!changed) break;
  }
  return current;
}

/**
 * Decouples contiguous co-edge full-page background/scan strip & 2D grid tiles
 * (2 / 16 / 32 / 800 strips AND 2x2 / 3x3 / 4x4 grids) from stacked foreground photos
 * so background tiling NEVER absorbs or fragments a foreground figure.
 */
function stitchFullPageStripTiles(rawBoxes: ReadonlyArray<AnchorBBoxJson>): {
  stitchedFullPages: AnchorBBoxJson[];
  stitchedMemberIndices: Set<number>;
} {
  const stitchedFullPages: AnchorBBoxJson[] = [];
  const stitchedMemberIndices = new Set<number>();

  interface StripItem {
    box: AnchorBBoxJson;
    indices: number[];
    coveredArea: number;
    minOrder: number;
  }

  const combineAxisStrips = (
    items: StripItem[],
    axis: 'horiz' | 'vert',
  ): StripItem[] => {
    const groups: Array<{ refA: number; refB: number; refSize: number; members: StripItem[] }> = [];
    for (const item of items) {
      const a = axis === 'horiz' ? item.box.y : item.box.x;
      const itemSize = axis === 'horiz' ? item.box.h : item.box.w;
      const b = a + itemSize;
      // Scale-adaptive co-edge tolerance so dense grids (e.g. 50x50 2%x2% cells) never merge adjacent rows/cols!
      let grp = groups.find((g) => {
        const tol = Math.min(2.0, Math.min(g.refSize, itemSize) * 0.35);
        return Math.abs(g.refA - a) <= tol && Math.abs(g.refB - b) <= tol;
      });
      if (!grp) {
        grp = { refA: a, refB: b, refSize: itemSize, members: [] };
        groups.push(grp);
      }
      grp.members.push(item);
    }

    const out: StripItem[] = [];
    for (const grp of groups) {
      // Strict weak ordering by axis start, tie-break draw order ascending
      const sorted = [...grp.members].sort((i1, i2) => {
        const s1 = axis === 'horiz' ? i1.box.x : i1.box.y;
        const s2 = axis === 'horiz' ? i2.box.x : i2.box.y;
        if (Math.abs(s1 - s2) <= 1e-4) return i1.minOrder - i2.minOrder;
        return s1 - s2;
      });
      const chains: StripItem[][] = [[sorted[0]!]];
      for (let k = 1; k < sorted.length; k++) {
        const cur = sorted[k]!;
        const chain = chains.at(-1)!;
        const prev = chain.at(-1)!;
        const prevStart = axis === 'horiz' ? prev.box.x : prev.box.y;
        const prevEnd = axis === 'horiz' ? prev.box.x + prev.box.w : prev.box.y + prev.box.h;
        const curStart = axis === 'horiz' ? cur.box.x : cur.box.y;
        const curSize = axis === 'horiz' ? cur.box.w : cur.box.h;
        const prevSize = prevEnd - prevStart;
        const gap = curStart - prevEnd;
        const xOv2d = Math.min(prev.box.x + prev.box.w, cur.box.x + cur.box.w) - Math.max(prev.box.x, cur.box.x);
        const yOv2d = Math.min(prev.box.y + prev.box.h, cur.box.y + cur.box.h) - Math.max(prev.box.y, cur.box.y);
        const isSameCellOverlay =
          xOv2d > Math.min(prev.box.w, cur.box.w) * 0.5 &&
          yOv2d > Math.min(prev.box.h, cur.box.h) * 0.5;
        if (isSameCellOverlay) {
          // Keep the earlier-drawn bottom tile and skip the later overlay WITHOUT breaking the chain!
          if (cur.minOrder < prev.minOrder) {
            chain[chain.length - 1] = cur;
          }
          continue;
        }
        // Strict seamless-tiling seam gap (<= 0.5% / <= 3pt on 600pt page): NEVER stitch
        // two separated two-column photos across a 9pt (1.5%) column gutter!
        const tolGap = Math.min(0.5, Math.max(0.25, Math.min(curSize, prevSize) * 0.35));
        if (gap <= tolGap) {
          chain.push(cur);
        } else {
          chains.push([cur]);
        }
      }
      for (const ch of chains) {
        if (ch.length === 1) {
          out.push(ch[0]!);
          continue;
        }
        const union = unionBBox(ch.map((c) => c.box));
        if (!union) continue;
        // Exact non-overlapping covered area along the axis
        let coveredSpan = 0;
        let maxEnd = -Infinity;
        for (const c of ch) {
          const s = axis === 'horiz' ? c.box.x : c.box.y;
          const e = axis === 'horiz' ? c.box.x + c.box.w : c.box.y + c.box.h;
          const effS = Math.max(s, maxEnd);
          if (e > effS) {
            coveredSpan += e - effS;
            maxEnd = e;
          }
        }
        const crossSpan = axis === 'horiz' ? union.h : union.w;
        const coveredArea = Math.min(
          union.w * union.h,
          Math.min(
            ch.reduce((acc, c) => acc + c.coveredArea, 0),
            coveredSpan * crossSpan,
          ),
        );
        out.push({
          box: union,
          indices: ch.flatMap((c) => c.indices),
          coveredArea,
          minOrder: Math.min(...ch.map((c) => c.minOrder)),
        });
      }
    }
    return out;
  };

  const tryPromote = (candidates: StripItem[]) => {
    for (const c of candidates) {
      if (c.indices.length < 2) continue;
      if (c.indices.some((idx) => stitchedMemberIndices.has(idx))) continue;
      const unionArea = Math.max(1e-6, c.box.w * c.box.h);
      if (
        (c.box.w >= 90 && c.box.h >= 85 && c.coveredArea >= unionArea * 0.85) ||
        c.coveredArea >= 8000
      ) {
        stitchedFullPages.push(c.box);
        for (const i of c.indices) stitchedMemberIndices.add(i);
      }
    }
  };

  // Use draw-order-aware co-edge stitching directly (NEVER pre-drop earlier bottom tiles
  // that are later covered by a larger cross-cell foreground photo like 280x260 on a 4x4 grid!).
  const makeSeed = (): StripItem[] =>
    rawBoxes
      .map((box, idx) => ({ box, indices: [idx], coveredArea: box.w * box.h, minOrder: idx }))
      .filter((item) => !stitchedMemberIndices.has(item.indices[0]!));

  if (rawBoxes.length >= 2) {
    const rows = combineAxisStrips(makeSeed(), 'horiz');
    const rowStacked = combineAxisStrips(rows, 'vert');
    tryPromote(rowStacked);
  }

  // Pass 2: Column-first 2D co-edge stitching on any remaining boxes (handles vertical strips & col grids)
  const remForCols = makeSeed();
  if (remForCols.length >= 2) {
    const cols = combineAxisStrips(remForCols, 'vert');
    const colStacked = combineAxisStrips(cols, 'horiz');
    tryPromote(colStacked);
  }

  return { stitchedFullPages, stitchedMemberIndices };
}

export interface PageOperatorListLike {
  fnArray: ReadonlyArray<number>;
  argsArray: ReadonlyArray<unknown>;
}

export interface PageVisualBoxesResult {
  imageBoxes: AnchorBBoxJson[];
  vectorBoxes: AnchorBBoxJson[];
  fullPageImageBoxes: AnchorBBoxJson[];
}

const STROKE_PATH_OPS: ReadonlySet<number> = new Set([
  pdfjsLib.OPS.stroke,
  pdfjsLib.OPS.closeStroke,
  pdfjsLib.OPS.fillStroke,
  pdfjsLib.OPS.eoFillStroke,
  pdfjsLib.OPS.closeFillStroke,
  pdfjsLib.OPS.closeEOFillStroke,
]);

const PAINTING_PATH_OPS: ReadonlySet<number> = new Set([
  ...STROKE_PATH_OPS,
  pdfjsLib.OPS.fill,
  pdfjsLib.OPS.eoFill,
]);

/**
 * hq#19: Extracts embedded raster image boxes, vector drawing clusters (including
 * LaTeX `\includegraphics{fig.pdf}` / Word / PPT / Illustrator Form XObjects),
 * and full-page / tiled-stitched scanned image boxes from a PDF page operator list.
 *
 * Maintains a unified CTM + Clip + Form frame stack across both `beginGroup`/`endGroup`
 * (transparent Form XObjects carry `group.bbox` + `group.matrix`) and
 * `paintFormXObjectBegin`/`paintFormXObjectEnd`, distinguishes unconstrained clip
 * (`undefined`) from empty/off-page clip (`clippedEmpty: true`), tracks `setLineWidth`
 * so zero-width/zero-height stroked orthogonal lines survive normalization, preserves
 * composite vector+image Forms, and ignores pure-text Form XObjects.
 */
export function extractPageVisualBoxesFromOperatorList(
  opList: PageOperatorListLike,
  viewport: { width: number; height: number; transform?: ReadonlyArray<number> },
  pageLines?: ReadonlyArray<PositionedPdfLine>,
): PageVisualBoxesResult {
  const OPS = pdfjsLib.OPS;
  const pageW = Math.max(1, viewport.width);
  const pageH = Math.max(1, viewport.height);
  const vpTransform: Matrix2D =
    viewport.transform && viewport.transform.length >= 6
      ? toMatrix2D(viewport.transform)
      : [1, 0, 0, -1, 0, pageH];

  interface ClipLayer {
    subpaths: Point2D[][];
    rule: 'nonzero' | 'evenodd';
    bbox?: { x0: number; y0: number; x1: number; y1: number };
    edgeCount?: number;
    cachedVisiblePolys?: Array<{ poly: Point2D[]; x0: number; y0: number; x1: number; y1: number }>;
    localDomainCache?: Map<string, Array<{ poly: Point2D[]; x0: number; y0: number; x1: number; y1: number }>>;
    cacheTruncated?: boolean;
  }

  interface ClipState {
    // Disjoint union of visible convex polygons in [0..100] viewport pct coordinates.
    // null = unconstrained (or deferred to exact per-candidate local BSP via clipLayers).
    visiblePolys: Point2D[][] | null;
    clipLayers: ClipLayer[];
    hasHoles: boolean;
    clipPct: AnchorBBoxJson | null;
    clippedEmpty: boolean;
  }

  interface GStateSnapshot {
    ctm: Matrix2D;
    lineWidth: number;
    lineCap: number;
    lineJoin: number;
    miterLimit: number;
    dashArray: number[];
    dashPhase: number;
    clip: ClipState;
  }

  interface FormFrame {
    savedDepth: number;
    bboxPct: AnchorBBoxJson | null;
    clippedEmpty: boolean;
    hadInnerClip: boolean;
    hadOwnBbox: boolean;
    hasImage: boolean;
    hasVector: boolean;
    hasShading: boolean;
    hasText: boolean;
    pendingStrokeCount: number;
    vectorBoxes: AnchorBBoxJson[];
    imageBoxes: AnchorBBoxJson[];
  }

  interface PendingStrokeBucket {
    pieces: AnchorBBoxJson[];
    union: AnchorBBoxJson;
    isDashed: boolean;
    isClipTruncated: boolean;
    targetForm: FormFrame | null;
  }

  interface DeferredFormResolution {
    frame: FormFrame;
    parent: FormFrame | null;
    clipHasHoles: boolean;
  }

  const rawSingleFullPageImages: AnchorBBoxJson[] = [];
  // O(N) incremental strip stitcher buffer for ultra-thin scans (e.g. 800 x 600x1 strips)
  const rawNonFullRasterBoxes: AnchorBBoxJson[] = [];
  const rawVectorBoxes: AnchorBBoxJson[] = [];
  const pendingStrokeBuckets: PendingStrokeBucket[] = [];
  const deferredForms: DeferredFormResolution[] = [];

  const gStateStack: GStateSnapshot[] = [];
  const frameDepthStack: Array<{ savedDepth: number; isGroup: boolean; hadOwnBbox: boolean }> = [];
  const formStack: FormFrame[] = [];
  let ctm: Matrix2D = [1, 0, 0, 1, 0, 0];
  let lineWidth = 1;
  let lineCap = 0;
  let lineJoin = 0;
  let miterLimit = 10;
  let dashArray: number[] = [];
  let dashPhase = 0;
  let currentClipState: ClipState = {
    visiblePolys: null,
    clipLayers: [],
    hasHoles: false,
    clipPct: null,
    clippedEmpty: false,
  };
  let pendingPathClip: 'nonzero' | 'evenodd' | null = null;

  const pushGState = () => {
    gStateStack.push({
      ctm: [...ctm],
      lineWidth,
      lineCap,
      lineJoin,
      miterLimit,
      dashArray: [...dashArray],
      dashPhase,
      clip: currentClipState,
    });
  };

  const popGState = () => {
    const snap = gStateStack.pop();
    if (!snap) return;
    ctm = snap.ctm;
    lineWidth = snap.lineWidth;
    lineCap = snap.lineCap;
    lineJoin = snap.lineJoin;
    miterLimit = snap.miterLimit;
    dashArray = snap.dashArray;
    dashPhase = snap.dashPhase;
    currentClipState = snap.clip;
  };

  const restoreStateToDepth = (depth: number) => {
    while (gStateStack.length > depth) {
      popGState();
    }
  };

  const intersectRegionWithParent = (
    region: Point2D[][],
    parent: ClipState,
    extraLayer?: ClipLayer,
  ): ClipState => {
    const nextLayers = extraLayer ? [...parent.clipLayers, extraLayer] : parent.clipLayers;
    if (parent.visiblePolys === null && parent.clipLayers.length > 0) {
      // Parent already deferred to exact local BSP -> keep deferring with new layer attached!
      const allPts = region.flat();
      const minX = Math.min(...allPts.map((p) => p[0]));
      const maxX = Math.max(...allPts.map((p) => p[0]));
      const minY = Math.min(...allPts.map((p) => p[1]));
      const maxY = Math.max(...allPts.map((p) => p[1]));
      const candPct = normalizeBBox0To100({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
      const mergedPct = candPct && parent.clipPct ? intersectBBox(candPct, parent.clipPct) : candPct ?? parent.clipPct;
      if (!mergedPct) {
        return { visiblePolys: [], clipLayers: nextLayers, hasHoles: true, clipPct: null, clippedEmpty: true };
      }
      return { visiblePolys: null, clipLayers: nextLayers, hasHoles: true, clipPct: mergedPct, clippedEmpty: false };
    }

    const baseClip = parent.visiblePolys ?? [VIEWPORT_POLY];
    const nextVisible: Point2D[][] = [];
    for (const rPoly of region) {
      for (const pPoly of baseClip) {
        const inter = intersectConvexPolygons(rPoly, pPoly);
        if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) {
          nextVisible.push(inter);
        }
      }
    }
    if (nextVisible.length === 0) {
      return { visiblePolys: [], clipLayers: nextLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }
    const allPts = nextVisible.flat();
    const minX = Math.min(...allPts.map((p) => p[0]));
    const maxX = Math.max(...allPts.map((p) => p[0]));
    const minY = Math.min(...allPts.map((p) => p[1]));
    const maxY = Math.max(...allPts.map((p) => p[1]));
    const bboxPct = normalizeBBox0To100({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
    if (!bboxPct) {
      return { visiblePolys: [], clipLayers: nextLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }
    return {
      visiblePolys: nextVisible,
      clipLayers: nextLayers,
      hasHoles: parent.hasHoles,
      clipPct: bboxPct,
      clippedEmpty: false,
    };
  };

  const applyClipBox = (
    rawBbox: ArrayLike<number> | null | undefined,
    clipCtm: Matrix2D,
    parent: ClipState,
  ): ClipState => {
    if (parent.clippedEmpty) {
      return { visiblePolys: [], clipLayers: parent.clipLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }
    if (!isNumericArrayLike(rawBbox, 4)) {
      return parent;
    }
    const bx0 = Number(rawBbox[0]);
    const by0 = Number(rawBbox[1]);
    const bx1 = Number(rawBbox[2]);
    const by1 = Number(rawBbox[3]);
    if (![bx0, by0, bx1, by1].every(Number.isFinite) || bx1 === bx0 || by1 === by0) {
      return { visiblePolys: [], clipLayers: parent.clipLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }
    const poly = rectToViewportPolygon(
      Math.min(bx0, bx1),
      Math.min(by0, by1),
      Math.max(bx0, bx1),
      Math.max(by0, by1),
      clipCtm,
      vpTransform,
      pageW,
      pageH,
    );
    if (!poly) {
      return { visiblePolys: [], clipLayers: parent.clipLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }
    return intersectRegionWithParent([poly], parent, { subpaths: [poly], rule: 'nonzero' });
  };

  const windingNumberForPoint = (
    pt: Point2D,
    rawPolys: ReadonlyArray<ReadonlyArray<Point2D>>,
  ): number => {
    const [px, py] = pt;
    let winding = 0;
    for (const poly of rawPolys) {
      for (let i = 0; i < poly.length; i++) {
        const [x1, y1] = poly[i]!;
        const [x2, y2] = poly[(i + 1) % poly.length]!;
        if (y1 <= py) {
          if (y2 > py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) > 0) {
            winding += 1;
          }
        } else if (y2 <= py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) < 0) {
          winding -= 1;
        }
      }
    }
    return winding;
  };

  const evenOddInside = (
    pt: Point2D,
    rawPolys: ReadonlyArray<ReadonlyArray<Point2D>>,
  ): boolean => {
    const [px, py] = pt;
    let inside = false;
    for (const poly of rawPolys) {
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i]!;
        const [xj, yj] = poly[j]!;
        const intersects =
          yi > py !== yj > py &&
          px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
        if (intersects) inside = !inside;
      }
    }
    return inside;
  };

  /**
   * O(N log N) sweep-line + X-compressed difference-array evaluator for axis-aligned rects.
   * First decomposes rects into bbox-connected components via sort-and-sweep Union-Find so
   * N=512 disjoint scatter dots finish in <1ms; each overlapping component uses a single
   * 1D Y-event sweep over X-compressed difference arrays (strictly order-independent,
   * zero 256/512 BSP truncation, zero O(N^3) blowup!).
   */
  const evaluateAxisAlignedRectsFromCoords = (
    rects: ReadonlyArray<{ x0: number; y0: number; x1: number; y1: number; dir: 1 | -1 }>,
    rule: 'nonzero' | 'evenodd',
    domain?: { x0: number; y0: number; x1: number; y1: number },
  ): Point2D[][] => {
    if (rects.length === 0) return [];
    const clippedRects: Array<{ x0: number; y0: number; x1: number; y1: number; dir: 1 | -1 }> = [];
    for (const r of rects) {
      const x0 = domain ? Math.max(domain.x0, Math.min(domain.x1, r.x0)) : r.x0;
      const x1 = domain ? Math.max(domain.x0, Math.min(domain.x1, r.x1)) : r.x1;
      const y0 = domain ? Math.max(domain.y0, Math.min(domain.y1, r.y0)) : r.y0;
      const y1 = domain ? Math.max(domain.y0, Math.min(domain.y1, r.y1)) : r.y1;
      if (x1 - x0 > 1e-4 && y1 - y0 > 1e-4) {
        clippedRects.push({ x0, y0, x1, y1, dir: r.dir });
      }
    }
    const n = clippedRects.length;
    if (n === 0) return [];

    // Sort by x0 for O(N log N) connected-component sweep + Union-Find
    const order = Array.from({ length: n }, (_, i) => i).sort(
      (a, b) => clippedRects[a]!.x0 - clippedRects[b]!.x0,
    );
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r]!;
      while (parent[x] !== r) {
        const nxt = parent[x]!;
        parent[x] = r;
        x = nxt;
      }
      return r;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const active: number[] = [];
    for (const idx of order) {
      const cur = clippedRects[idx]!;
      for (let k = active.length - 1; k >= 0; k--) {
        const oIdx = active[k]!;
        const o = clippedRects[oIdx]!;
        if (o.x1 < cur.x0 - 1e-4) {
          active.splice(k, 1);
          continue;
        }
        if (o.y1 >= cur.y0 - 1e-4 && o.y0 <= cur.y1 + 1e-4) {
          unite(idx, oIdx);
        }
      }
      active.push(idx);
    }

    const compMap = new Map<number, Array<{ x0: number; y0: number; x1: number; y1: number; dir: 1 | -1 }>>();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      let list = compMap.get(root);
      if (!list) {
        list = [];
        compMap.set(root, list);
      }
      list.push(clippedRects[i]!);
    }

    const out: Point2D[][] = [];
    for (const comp of compMap.values()) {
      // Trivial single-rect component (e.g. 512 disjoint scatter dots!)
      if (comp.length === 1) {
        const r = comp[0]!;
        out.push([
          [r.x0, r.y0],
          [r.x1, r.y0],
          [r.x1, r.y1],
          [r.x0, r.y1],
        ]);
        continue;
      }

      // Coordinate-compress unique X breakpoints
      const xsRaw: number[] = [];
      for (const r of comp) xsRaw.push(r.x0, r.x1);
      xsRaw.sort((a, b) => a - b);
      const xs: number[] = [];
      for (const v of xsRaw) {
        if (xs.length === 0 || v - xs[xs.length - 1]! > 1e-4) xs.push(v);
      }
      if (xs.length < 2) continue;

      const findXIdx = (val: number): number => {
        let lo = 0;
        let hi = xs.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (xs[mid]! < val - 1e-4) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };

      // Build Y-sweep events (add delta on y0, subtract delta on y1)
      interface YEvent {
        y: number;
        xi0: number;
        xi1: number;
        delta: number;
      }
      const events: YEvent[] = [];
      for (const r of comp) {
        const xi0 = findXIdx(r.x0);
        const xi1 = findXIdx(r.x1);
        if (xi1 <= xi0) continue;
        const delta = rule === 'evenodd' ? 1 : r.dir;
        events.push({ y: r.y0, xi0, xi1, delta });
        events.push({ y: r.y1, xi0, xi1, delta: -delta });
      }
      events.sort((a, b) => a.y - b.y);

      const numX = xs.length - 1;
      const diff = new Int32Array(xs.length);
      const coverage = new Int32Array(numX);
      let ei = 0;
      while (ei < events.length) {
        const yCur = events[ei]!.y;
        while (ei < events.length && events[ei]!.y <= yCur + 1e-4) {
          const ev = events[ei]!;
          // O(1) difference-array update per event!
          diff[ev.xi0] = (diff[ev.xi0] ?? 0) + ev.delta;
          diff[ev.xi1] = (diff[ev.xi1] ?? 0) - ev.delta;
          ei += 1;
        }
        if (ei >= events.length) break;
        const yNext = events[ei]!.y;
        if (yNext - yCur <= 1e-4) continue;

        let running = 0;
        let runStart: number | null = null;
        for (let xi = 0; xi < numX; xi++) {
          running += diff[xi]!;
          coverage[xi] = running;
          const inside = rule === 'evenodd' ? (running & 1) === 1 : running !== 0;
          if (inside && runStart === null) {
            runStart = xs[xi]!;
          } else if (!inside && runStart !== null) {
            out.push([
              [runStart, yCur],
              [xs[xi]!, yCur],
              [xs[xi]!, yNext],
              [runStart, yNext],
            ]);
            runStart = null;
          }
        }
        if (runStart !== null) {
          const endX = xs[xs.length - 1]!;
          out.push([
            [runStart, yCur],
            [endX, yCur],
            [endX, yNext],
            [runStart, yNext],
          ]);
        }
      }
    }
    return out;
  };

  const evaluateAxisAlignedRectsExact = (
    subpaths: ReadonlyArray<ReadonlyArray<Point2D>>,
    rule: 'nonzero' | 'evenodd',
    domain?: { x0: number; y0: number; x1: number; y1: number },
  ): Point2D[][] | null => {
    const rects: Array<{ x0: number; y0: number; x1: number; y1: number; dir: 1 | -1 }> = [];
    for (const sp of subpaths) {
      const r = asAxisAlignedRect(sp);
      if (!r) return null;
      rects.push(r);
    }
    return evaluateAxisAlignedRectsFromCoords(rects, rule, domain);
  };

  /**
   * Generalized exact evaluator for ANY shared affine basis (parallelogram grid),
   * such as sheared (`1 0.05 0 1 0 0 cm`) or rotated 12x12 overlapping rectangle grids!
   * Maps to local axis-aligned (s, t) space, runs O(N log N) sweep-line, and maps back.
   */
  const evaluateParallelogramGridExact = (
    subpaths: ReadonlyArray<ReadonlyArray<Point2D>>,
    rule: 'nonzero' | 'evenodd',
    domainClipPoly?: Point2D[],
  ): Point2D[][] | null => {
    if (subpaths.length === 0) return [];
    const aa = evaluateAxisAlignedRectsExact(subpaths, rule);
    if (aa !== null) {
      if (!domainClipPoly) return aa;
      const clipped: Point2D[][] = [];
      for (const poly of aa) {
        const inter = intersectConvexPolygons(poly, domainClipPoly);
        if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) clipped.push(inter);
      }
      return clipped;
    }

    const normVerts = (sp: ReadonlyArray<Point2D>): Point2D[] | null => {
      const n =
        sp.length === 5 && Math.hypot(sp[0]![0] - sp[4]![0], sp[0]![1] - sp[4]![1]) <= 1e-4
          ? 4
          : sp.length;
      if (n !== 4) return null;
      const v = sp.slice(0, 4) as Point2D[];
      const e0x = v[1]![0] - v[0]![0];
      const e0y = v[1]![1] - v[0]![1];
      const e2x = v[2]![0] - v[3]![0];
      const e2y = v[2]![1] - v[3]![1];
      const e1x = v[3]![0] - v[0]![0];
      const e1y = v[3]![1] - v[0]![1];
      const e3x = v[2]![0] - v[1]![0];
      const e3y = v[2]![1] - v[1]![1];
      if (Math.hypot(e0x - e2x, e0y - e2y) > 1e-2 || Math.hypot(e1x - e3x, e1y - e3y) > 1e-2) {
        return null;
      }
      if (Math.hypot(e0x, e0y) <= 1e-4 || Math.hypot(e1x, e1y) <= 1e-4) return null;
      return v;
    };

    const first = normVerts(subpaths[0]!);
    if (!first) return null;
    const o = first[0]!;
    const uRaw: Point2D = [first[1]![0] - o[0], first[1]![1] - o[1]];
    const vRaw: Point2D = [first[3]![0] - o[0], first[3]![1] - o[1]];
    const uLen = Math.hypot(uRaw[0], uRaw[1]);
    const vLen = Math.hypot(vRaw[0], vRaw[1]);
    const u: Point2D = [uRaw[0] / uLen, uRaw[1] / uLen];
    const v: Point2D = [vRaw[0] / vLen, vRaw[1] / vLen];
    const det = u[0] * v[1] - u[1] * v[0];
    if (Math.abs(det) <= 1e-4) return null;
    const invDet = 1 / det;
    const toLocal = (p: Point2D): Point2D => {
      const dx = p[0] - o[0];
      const dy = p[1] - o[1];
      return [(dx * v[1] - dy * v[0]) * invDet, (-dx * u[1] + dy * u[0]) * invDet];
    };
    const toWorld = (s: number, t: number): Point2D => [
      o[0] + s * u[0] + t * v[0],
      o[1] + s * u[1] + t * v[1],
    ];

    const localRects: Array<{ x0: number; y0: number; x1: number; y1: number; dir: 1 | -1 }> = [];
    for (const sp of subpaths) {
      const v4 = normVerts(sp);
      if (!v4) return null;
      const lp = v4.map(toLocal);
      const r = asAxisAlignedRect(lp);
      if (!r) return null;
      localRects.push(r);
    }

    const localOut = evaluateAxisAlignedRectsFromCoords(localRects, rule);
    const worldOut: Point2D[][] = [];
    for (const lPoly of localOut) {
      const wPoly = ensureCcwPolygon(lPoly.map(([s, t]) => toWorld(s, t)));
      if (domainClipPoly) {
        const inter = intersectConvexPolygons(wPoly, domainClipPoly);
        if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) worldOut.push(inter);
      } else if (Math.abs(polygonSignedArea(wPoly)) > 1e-4) {
        worldOut.push(wPoly);
      }
    }
    return worldOut;
  };

  /**
   * Checks whether a segment intersects an axis-aligned rectangle (used to keep thin
   * 2pt edges alive during extreme non-rect fallback subdivision).
   */
  const segmentIntersectsRect = (
    a: Point2D,
    b: Point2D,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): boolean => {
    const sMinX = Math.min(a[0], b[0]);
    const sMaxX = Math.max(a[0], b[0]);
    const sMinY = Math.min(a[1], b[1]);
    const sMaxY = Math.max(a[1], b[1]);
    if (sMaxX < x0 - 1e-6 || sMinX > x1 + 1e-6 || sMaxY < y0 - 1e-6 || sMinY > y1 + 1e-6) {
      return false;
    }
    if (a[0] >= x0 && a[0] <= x1 && a[1] >= y0 && a[1] <= y1) return true;
    if (b[0] >= x0 && b[0] <= x1 && b[1] >= y0 && b[1] <= y1) return true;
    const c00: Point2D = [x0, y0];
    const c10: Point2D = [x1, y0];
    const c11: Point2D = [x1, y1];
    const c01: Point2D = [x0, y1];
    return (
      segmentsProperlyOrTouchIntersect(a, b, c00, c10) ||
      segmentsProperlyOrTouchIntersect(a, b, c10, c11) ||
      segmentsProperlyOrTouchIntersect(a, b, c11, c01) ||
      segmentsProperlyOrTouchIntersect(a, b, c01, c00)
    );
  };

  /**
   * Order-independent evaluator for compound polygon fill/clip regions.
   * 1. Exact O(N log N) sweep-line for axis-aligned & sheared/rotated parallelogram grids.
   * 2. Replaces hollow axis-aligned frame pairs (outerRect + holeRect) with 4 exact border
   *    strip rects so inner disjoint shapes (e.g. 8x8 triangles inside a 2pt frame) decouple
   *    into independent connected components!
   * 3. Connected-component exact BSP with edge-preserving grid fallback on extreme overflows.
   */
  /**
   * Exact duplicate-subpath cancellation before compound fill/clip evaluation:
   * - `evenodd`: identical shapes (CW or CCW) cancel pairwise (mod 2)
   * - `nonzero`: identical shapes with OPPOSITE orientations cancel pairwise!
   * Immediately collapses duplicate 40-vertex stars to [] in <0.1ms.
   */
  const cancelDuplicateSubpaths = (
    subpaths: ReadonlyArray<ReadonlyArray<Point2D>>,
    rule: 'nonzero' | 'evenodd',
  ): Point2D[][] => {
    if (subpaths.length <= 1) return subpaths.map((sp) => [...sp]);
    const canonPoly = (sp: ReadonlyArray<Point2D>): { key: string; dir: 1 | -1 } => {
      const closed =
        sp.length >= 4 && Math.hypot(sp[0]![0] - sp[sp.length - 1]![0], sp[0]![1] - sp[sp.length - 1]![1]) <= 1e-4
          ? sp.slice(0, -1)
          : sp;
      const rotKey = (pts: ReadonlyArray<Point2D>): string => {
        const strs = pts.map(([x, y]) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`);
        let best = 0;
        for (let i = 1; i < strs.length; i++) {
          if (strs[i]! < strs[best]!) best = i;
        }
        return strs.slice(best).concat(strs.slice(0, best)).join(';');
      };
      const kFwd = rotKey(closed);
      const kRev = rotKey([...closed].reverse());
      if (kFwd <= kRev) return { key: kFwd, dir: 1 };
      return { key: kRev, dir: -1 };
    };

    const buckets = new Map<string, { poly: Point2D[]; count: number }>();
    for (const sp of subpaths) {
      const { key, dir } = canonPoly(sp);
      const existing = buckets.get(key);
      if (rule === 'evenodd') {
        if (existing) {
          buckets.delete(key);
        } else {
          buckets.set(key, { poly: [...sp], count: 1 });
        }
      } else {
        if (!existing) {
          buckets.set(key, { poly: [...sp], count: dir });
        } else {
          existing.count += dir;
          if (existing.count === 0) buckets.delete(key);
        }
      }
    }
    const out: Point2D[][] = [];
    for (const { poly, count } of buckets.values()) {
      const times = Math.abs(count);
      for (let t = 0; t < times; t++) out.push(poly);
    }
    return out;
  };

  const evaluateCompoundPolygons = (
    rawSubpathsIn: ReadonlyArray<ReadonlyArray<Point2D>>,
    rule: 'nonzero' | 'evenodd',
    domainRect?: { x0: number; y0: number; x1: number; y1: number },
    truncatedFlag?: { value: boolean },
    subdivDepth = 0,
  ): Point2D[][] => {
    const subpaths = cancelDuplicateSubpaths(rawSubpathsIn, rule);
    if (subpaths.length === 0) return [];
    const domainPoly: Point2D[] | undefined = domainRect
      ? [
          [domainRect.x0, domainRect.y0],
          [domainRect.x1, domainRect.y0],
          [domainRect.x1, domainRect.y1],
          [domainRect.x0, domainRect.y1],
        ]
      : undefined;
    const exactGrid = evaluateParallelogramGridExact(subpaths, rule, domainPoly);
    if (exactGrid !== null) return exactGrid;

    // Decompose hollow axis-aligned rect frame pairs (e.g. 2pt outer frame enclosing 64 triangles)
    const working: Point2D[][] = [];
    const consumed = new Uint8Array(subpaths.length);
    const rectMeta = subpaths.map((sp) => asAxisAlignedRect(sp));
    for (let i = 0; i < subpaths.length; i++) {
      if (consumed[i] || !rectMeta[i]) continue;
      const outer = rectMeta[i]!;
      for (let j = 0; j < subpaths.length; j++) {
        if (i === j || consumed[j] || !rectMeta[j]) continue;
        const inner = rectMeta[j]!;
        const strictlyInside =
          inner.x0 > outer.x0 + 1e-4 &&
          inner.x1 < outer.x1 - 1e-4 &&
          inner.y0 > outer.y0 + 1e-4 &&
          inner.y1 < outer.y1 - 1e-4;
        const ruleCompatible = rule === 'evenodd' || outer.dir !== inner.dir;
        if (!strictlyInside || !ruleCompatible) continue;
        // Verify no other subpath intersects the 4 border strips
        const strips: Array<{ x0: number; y0: number; x1: number; y1: number }> = [
          { x0: outer.x0, y0: outer.y0, x1: inner.x0, y1: outer.y1 },
          { x0: inner.x1, y0: outer.y0, x1: outer.x1, y1: outer.y1 },
          { x0: inner.x0, y0: outer.y0, x1: inner.x1, y1: inner.y0 },
          { x0: inner.x0, y0: inner.y1, x1: inner.x1, y1: outer.y1 },
        ];
        const borderClean = subpaths.every((other, k) => {
          if (k === i || k === j || consumed[k]) return true;
          const ob = rawPolyBBox(other);
          return strips.every(
            (st) => ob.x1 < st.x0 - 1e-4 || ob.x0 > st.x1 + 1e-4 || ob.y1 < st.y0 - 1e-4 || ob.y0 > st.y1 + 1e-4,
          );
        });
        if (!borderClean) continue;
        consumed[i] = 1;
        consumed[j] = 1;
        for (const st of strips) {
          if (st.x1 - st.x0 > 1e-4 && st.y1 - st.y0 > 1e-4) {
            working.push([
              [st.x0, st.y0],
              [st.x1, st.y0],
              [st.x1, st.y1],
              [st.x0, st.y1],
            ]);
          }
        }
        break;
      }
    }
    for (let i = 0; i < subpaths.length; i++) {
      if (!consumed[i]) working.push([...subpaths[i]!]);
    }
    if (working.length === 0) return [];

    // Connected-component decomposition across remaining subpaths (4 strips + 64 triangles = 68!)
    const bbs = working.map((sp) => rawPolyBBox(sp));
    const visited = new Uint8Array(working.length);
    const outAll: Point2D[][] = [];
    for (let i = 0; i < working.length; i++) {
      if (visited[i]) continue;
      visited[i] = 1;
      const queue = [i];
      const comp: Point2D[][] = [];
      while (queue.length > 0) {
        const cur = queue.pop()!;
        comp.push(working[cur]!);
        const cb = bbs[cur]!;
        for (let j = 0; j < working.length; j++) {
          if (visited[j]) continue;
          const ob = bbs[j]!;
          if (ob.x1 >= cb.x0 - 1e-3 && ob.x0 <= cb.x1 + 1e-3 && ob.y1 >= cb.y0 - 1e-3 && ob.y0 <= cb.y1 + 1e-3) {
            visited[j] = 1;
            queue.push(j);
          }
        }
      }

      if (comp.length === 1 && isConvexPolygon(comp[0]!)) {
        const p = ensureCcwPolygon(comp[0]!);
        if (domainPoly) {
          const inter = intersectConvexPolygons(p, domainPoly);
          if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) outAll.push(inter);
        } else {
          outAll.push(p);
        }
        continue;
      }

      const compGrid = evaluateParallelogramGridExact(comp, rule, domainPoly);
      if (compGrid !== null) {
        outAll.push(...compGrid);
        continue;
      }

      const fb = domainRect ?? rawPolyBBox(comp.flat());
      let cells: Point2D[][] = [
        [
          [fb.x0, fb.y0],
          [fb.x1, fb.y0],
          [fb.x1, fb.y1],
          [fb.x0, fb.y1],
        ],
      ];
      let overflowed = false;
      for (const fp of comp) {
        for (let ei = 0; ei < fp.length; ei++) {
          const ea = fp[ei]!;
          const eb = fp[(ei + 1) % fp.length]!;
          if (Math.hypot(eb[0] - ea[0], eb[1] - ea[1]) <= 1e-4) continue;
          if (cells.length >= 512) {
            overflowed = true;
            break;
          }
          const nextFill: Point2D[][] = [];
          for (const fc of cells) {
            const left = clipPolygonByEdge(fc, ea, eb);
            const right = clipPolygonByEdge(fc, eb, ea);
            if (left.length >= 3 && Math.abs(polygonSignedArea(left)) > 1e-4) nextFill.push(left);
            if (right.length >= 3 && Math.abs(polygonSignedArea(right)) > 1e-4) nextFill.push(right);
          }
          cells = nextFill;
        }
        if (overflowed) break;
      }
      if (!overflowed) {
        for (const fc of cells) {
          const c = polygonCentroid(fc);
          const inside = rule === 'evenodd'
            ? evenOddInside(c, comp)
            : windingNumberForPoint(c, comp) !== 0;
          if (inside) outAll.push(fc);
        }
        continue;
      }

      // Exact cross-band convex trapezoid scanline solver:
      // ys contains ALL exact vertex Ys + ALL non-parallel edge-pair intersection Ys
      // STRICTLY overlapping the target evaluation domain [fb.y0, fb.y1] so off-domain
      // shapes (e.g. 132 thin triangles at y=580..673) NEVER consume intersection budget!
      const ysRaw: number[] = [fb.y0, fb.y1];
      const allEdges: Array<{ ax: number; ay: number; bx: number; by: number; x0: number; x1: number; y0: number; y1: number }> = [];
      for (const sp of comp) {
        for (let ei = 0; ei < sp.length; ei++) {
          const [ax, ay] = sp[ei]!;
          if (ay >= fb.y0 - 1e-6 && ay <= fb.y1 + 1e-6) {
            ysRaw.push(Math.max(fb.y0, Math.min(fb.y1, ay)));
          }
          const [bx, by] = sp[(ei + 1) % sp.length]!;
          if (Math.hypot(bx - ax, by - ay) <= 1e-9) continue;
          const ey0 = Math.min(ay, by);
          const ey1 = Math.max(ay, by);
          // Skip edges completely outside [fb.y0, fb.y1]: they cannot cross inside this domain!
          if (ey1 < fb.y0 - 1e-6 || ey0 > fb.y1 + 1e-6) continue;
          // Include exact Y intersections where slanted edges cross the left/right domain bounds
          // x = fb.x0 or x = fb.x1 so clamped trapezoids never bleed vertically past slanted boundaries!
          if (Math.abs(bx - ax) > 1e-9) {
            for (const xBound of [fb.x0, fb.x1]) {
              if ((ax < xBound && bx > xBound) || (bx < xBound && ax > xBound)) {
                const tx = (xBound - ax) / (bx - ax);
                const iy = ay + tx * (by - ay);
                if (iy >= fb.y0 - 1e-6 && iy <= fb.y1 + 1e-6) {
                  ysRaw.push(Math.max(fb.y0, Math.min(fb.y1, iy)));
                }
              }
            }
          }
          allEdges.push({
            ax, ay, bx, by,
            x0: Math.min(ax, bx), x1: Math.max(ax, bx),
            y0: ey0, y1: ey1,
          });
        }
      }
      allEdges.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
      const MAX_INTERSECTION_CHECKS = 50_000;
      let checkedPairs = 0;
      let hitBudget = false;
      const activeEdges: typeof allEdges = [];
      for (const e1 of allEdges) {
        if (checkedPairs >= MAX_INTERSECTION_CHECKS) {
          hitBudget = true;
          break;
        }
        for (let ai = activeEdges.length - 1; ai >= 0; ai--) {
          const e2 = activeEdges[ai]!;
          if (e2.y1 < e1.y0 - 1e-6) {
            activeEdges.splice(ai, 1);
            continue;
          }
          if (e1.x1 < e2.x0 - 1e-6 || e2.x1 < e1.x0 - 1e-6) continue;
          checkedPairs += 1;
          if (checkedPairs > MAX_INTERSECTION_CHECKS) {
            hitBudget = true;
            break;
          }
          const d1x = e1.bx - e1.ax;
          const d1y = e1.by - e1.ay;
          const d2x = e2.bx - e2.ax;
          const d2y = e2.by - e2.ay;
          const denom = d1x * d2y - d1y * d2x;
          if (Math.abs(denom) <= 1e-9) continue;
          const t = ((e2.ax - e1.ax) * d2y - (e2.ay - e1.ay) * d2x) / denom;
          const u = ((e2.ax - e1.ax) * d1y - (e2.ay - e1.ay) * d1x) / denom;
          if (t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6) {
            const ix = e1.ax + t * d1x;
            const iy = e1.ay + t * d1y;
            if (ix >= fb.x0 - 1e-6 && ix <= fb.x1 + 1e-6 && iy >= fb.y0 - 1e-6 && iy <= fb.y1 + 1e-6) {
              ysRaw.push(Math.max(fb.y0, Math.min(fb.y1, iy)));
            }
          }
        }
        activeEdges.push(e1);
      }
      if (hitBudget) {
        // NEVER return a silently truncated intersection table! Recursively bisect the target
        // evaluation domain along its longer axis (up to depth 8) so every sub-region solves cleanly.
        const dw = fb.x1 - fb.x0;
        const dh = fb.y1 - fb.y0;
        if (subdivDepth < 8 && (dw > 0.2 || dh > 0.2)) {
          const subA =
            dh >= dw
              ? { x0: fb.x0, y0: fb.y0, x1: fb.x1, y1: (fb.y0 + fb.y1) * 0.5 }
              : { x0: fb.x0, y0: fb.y0, x1: (fb.x0 + fb.x1) * 0.5, y1: fb.y1 };
          const subB =
            dh >= dw
              ? { x0: fb.x0, y0: (fb.y0 + fb.y1) * 0.5, x1: fb.x1, y1: fb.y1 }
              : { x0: (fb.x0 + fb.x1) * 0.5, y0: fb.y0, x1: fb.x1, y1: fb.y1 };
          outAll.push(
            ...evaluateCompoundPolygons(comp, rule, subA, truncatedFlag, subdivDepth + 1),
            ...evaluateCompoundPolygons(comp, rule, subB, truncatedFlag, subdivDepth + 1),
          );
          continue;
        }
        if (truncatedFlag) truncatedFlag.value = true;
      }
      ysRaw.sort((a, b) => a - b);
      const ys: number[] = [];
      for (const yv of ysRaw) {
        if (ys.length === 0 || yv - ys[ys.length - 1]! > 1e-6) ys.push(yv);
      }
      const clampX = (xv: number) => Math.max(fb.x0, Math.min(fb.x1, xv));

      for (let j = 0; j + 1 < ys.length; j++) {
        const y0 = ys[j]!;
        const y1 = ys[j + 1]!;
        if (y1 - y0 <= 1e-6) continue;
        const yMid = (y0 + y1) * 0.5;
        const hits: Array<{ x0: number; x1: number; xMid: number; dir: 1 | -1 }> = [];
        for (const sp of comp) {
          for (let ei = 0; ei < sp.length; ei++) {
            const [ax, ay] = sp[ei]!;
            const [bx, by] = sp[(ei + 1) % sp.length]!;
            if (Math.abs(by - ay) <= 1e-9) continue;
            const ymin = Math.min(ay, by);
            const ymax = Math.max(ay, by);
            if (yMid < ymin || yMid >= ymax) continue;
            const invDy = 1 / (by - ay);
            const x0 = ax + (y0 - ay) * invDy * (bx - ax);
            const x1 = ax + (y1 - ay) * invDy * (bx - ax);
            hits.push({ x0, x1, xMid: (x0 + x1) * 0.5, dir: by > ay ? 1 : -1 });
          }
        }
        if (hits.length < 2) continue;
        hits.sort((a, b) => (Math.abs(a.xMid - b.xMid) > 1e-9 ? a.xMid - b.xMid : a.x0 + a.x1 - (b.x0 + b.x1)));
        let acc = 0;
        for (let hi = 0; hi + 1 < hits.length; hi++) {
          const leftEdge = hits[hi]!;
          const rightEdge = hits[hi + 1]!;
          acc += rule === 'evenodd' ? 1 : leftEdge.dir;
          const inside = rule === 'evenodd' ? (acc & 1) === 1 : acc !== 0;
          if (!inside) continue;
          // Skip spans completely outside the horizontal evaluation domain [fb.x0, fb.x1]
          if (
            Math.max(rightEdge.x0, rightEdge.x1) <= fb.x0 + 1e-6 ||
            Math.min(leftEdge.x0, leftEdge.x1) >= fb.x1 - 1e-6
          ) {
            continue;
          }
          const xL0 = clampX(leftEdge.x0);
          const xR0 = clampX(rightEdge.x0);
          const xL1 = clampX(leftEdge.x1);
          const xR1 = clampX(rightEdge.x1);
          if (Math.max(xR0 - xL0, xR1 - xL1) <= 1e-6) continue;
          const trap: Point2D[] = [];
          if (xR0 - xL0 > 1e-6) {
            trap.push([xL0, y0], [xR0, y0]);
          } else {
            trap.push([(xL0 + xR0) * 0.5, y0]);
          }
          if (xR1 - xL1 > 1e-6) {
            trap.push([xR1, y1], [xL1, y1]);
          } else {
            trap.push([(xL1 + xR1) * 0.5, y1]);
          }
          if (trap.length >= 3 && Math.abs(polygonSignedArea(trap)) > 1e-7) {
            outAll.push(ensureCcwPolygon(trap));
          }
        }
      }
    }
    return outAll;
  };

  const applyClipSubpaths = (
    subpaths: Point2D[][],
    clipMode: 'nonzero' | 'evenodd',
    parent: ClipState,
  ): ClipState => {
    if (parent.clippedEmpty || subpaths.length === 0) {
      return { visiblePolys: [], clipLayers: parent.clipLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }

    // Use bbox + non-collinear check instead of net signed area so self-intersecting bowtie
    // contours (whose signed area cancels to 0) are NEVER dropped!
    const validSubpaths = subpaths.filter((sp) => hasNonZeroExtentAndNonCollinear(sp));
    if (validSubpaths.length === 0) {
      return { visiblePolys: [], clipLayers: parent.clipLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
    }

    const newLayer: ClipLayer = { subpaths: validSubpaths, rule: clipMode };
    const nextLayers = [...parent.clipLayers, newLayer];

    const allPtsOuter = validSubpaths.flat();
    const oMinX = Math.min(...allPtsOuter.map((p) => p[0]));
    const oMaxX = Math.max(...allPtsOuter.map((p) => p[0]));
    const oMinY = Math.min(...allPtsOuter.map((p) => p[1]));
    const oMaxY = Math.max(...allPtsOuter.map((p) => p[1]));
    const outerBbox = normalizeBBox0To100({ x: oMinX, y: oMinY, w: oMaxX - oMinX, h: oMaxY - oMinY });

    // Fast exact sweep-line path for BOTH axis-aligned AND sheared/rotated parallelogram grids
    // (100% order-independent, handles 12x12 overlapping grids with ZERO 256/512 BSP cap!).
    const gridSurviving = evaluateParallelogramGridExact(validSubpaths, clipMode, [...VIEWPORT_POLY]);
    if (gridSurviving !== null && (parent.visiblePolys !== null || parent.clipLayers.length === 0)) {
      let combined: Point2D[][];
      if (parent.visiblePolys === null) {
        combined = gridSurviving;
      } else {
        combined = [];
        for (const pPoly of parent.visiblePolys) {
          for (const rPoly of gridSurviving) {
            const inter = intersectConvexPolygons(pPoly, rPoly);
            if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) {
              combined.push(inter);
            }
          }
        }
      }
      if (combined.length === 0) {
        return { visiblePolys: [], clipLayers: nextLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
      }
      const cPts = combined.flat();
      const cMinX = Math.min(...cPts.map((p) => p[0]));
      const cMaxX = Math.max(...cPts.map((p) => p[0]));
      const cMinY = Math.min(...cPts.map((p) => p[1]));
      const cMaxY = Math.max(...cPts.map((p) => p[1]));
      const bboxPct = normalizeBBox0To100({ x: cMinX, y: cMinY, w: cMaxX - cMinX, h: cMaxY - cMinY });
      if (!bboxPct) {
        return { visiblePolys: [], clipLayers: nextLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
      }
      const hasComplexShape = validSubpaths.length > 1 || combined.length > 1;
      return {
        visiblePolys: combined,
        clipLayers: nextLayers,
        hasHoles: parent.hasHoles || hasComplexShape,
        clipPct: bboxPct,
        clippedEmpty: false,
      };
    }

    const edges: Array<[Point2D, Point2D]> = [];
    for (const sp of validSubpaths) {
      for (let i = 0; i < sp.length; i++) {
        const a = sp[i]!;
        const b = sp[(i + 1) % sp.length]!;
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-4) {
          edges.push([a, b]);
        }
      }
    }

    // Exact 2D half-plane arrangement (BSP cell decomposition) when edge & cell counts stay small.
    if (parent.visiblePolys !== null || parent.clipLayers.length === 0) {
      if (edges.length <= 64) {
        let cells: Point2D[][] = parent.visiblePolys ? [...parent.visiblePolys] : [[...VIEWPORT_POLY]];
        const MAX_CELLS = 512;
        let overflowed = false;
        for (const [a, b] of edges) {
          if (cells.length === 0) break;
          if (cells.length >= MAX_CELLS) {
            overflowed = true;
            break;
          }
          const nextCells: Point2D[][] = [];
          for (const cell of cells) {
            const left = clipPolygonByEdge(cell, a, b);
            const right = clipPolygonByEdge(cell, b, a);
            if (left.length >= 3 && Math.abs(polygonSignedArea(left)) > 1e-4) {
              nextCells.push(left);
            }
            if (right.length >= 3 && Math.abs(polygonSignedArea(right)) > 1e-4) {
              nextCells.push(right);
            }
          }
          cells = nextCells;
        }

        if (!overflowed) {
          const surviving = cells.filter((cell) => {
            const c = polygonCentroid(cell);
            return clipMode === 'evenodd'
              ? evenOddInside(c, validSubpaths)
              : windingNumberForPoint(c, validSubpaths) !== 0;
          });
          if (surviving.length === 0) {
            return { visiblePolys: [], clipLayers: nextLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
          }
          const allPts = surviving.flat();
          const minX = Math.min(...allPts.map((p) => p[0]));
          const maxX = Math.max(...allPts.map((p) => p[0]));
          const minY = Math.min(...allPts.map((p) => p[1]));
          const maxY = Math.max(...allPts.map((p) => p[1]));
          const bboxPct = normalizeBBox0To100({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
          if (!bboxPct) {
            return { visiblePolys: [], clipLayers: nextLayers, hasHoles: false, clipPct: null, clippedEmpty: true };
          }
          const hasComplexShape =
            validSubpaths.length > 1 || !isConvexPolygon(validSubpaths[0]!);
          return {
            visiblePolys: surviving,
            clipLayers: nextLayers,
            hasHoles: parent.hasHoles || hasComplexShape,
            clipPct: bboxPct,
            clippedEmpty: false,
          };
        }
      }
    }

    // NEVER fall back to a solid outer rectangle that resurrects holes!
    // Defer to exact per-candidate local clipping using preserved clipLayers.
    const deferredPct =
      outerBbox && parent.clipPct ? intersectBBox(outerBbox, parent.clipPct) : outerBbox ?? parent.clipPct;
    return {
      visiblePolys: null,
      clipLayers: nextLayers,
      hasHoles: true,
      clipPct: deferredPct,
      clippedEmpty: deferredPct === null,
    };
  };

  const rawPolyBBox = (poly: ReadonlyArray<Point2D>): { x0: number; y0: number; x1: number; y1: number } => {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [px, py] of poly) {
      if (px < x0) x0 = px;
      if (py < y0) y0 = py;
      if (px > x1) x1 = px;
      if (py > y1) y1 = py;
    }
    return { x0, y0, x1, y1 };
  };

  const getClipLayerBBox = (layer: ClipLayer): { x0: number; y0: number; x1: number; y1: number } => {
    if (layer.bbox) return layer.bbox;
    let lx0 = Infinity;
    let ly0 = Infinity;
    let lx1 = -Infinity;
    let ly1 = -Infinity;
    for (const sp of layer.subpaths) {
      for (const [px, py] of sp) {
        if (px < lx0) lx0 = px;
        if (py < ly0) ly0 = py;
        if (px > lx1) lx1 = px;
        if (py > ly1) ly1 = py;
      }
    }
    layer.bbox = { x0: lx0, y0: ly0, x1: lx1, y1: ly1 };
    return layer.bbox;
  };

  // Single shared outward-quantized localDomainCache evaluator used by BOTH fills
  // (`clipPolyToActiveState`) and stroke pre-solve (`grpLayerPolys`) so `f+f`, `S+f`,
  // `f+S`, and `S+S` NEVER diverge in cache entries!
  const getOrEvalLayerPolysForDomain = (
    layer: ClipLayer,
    rawDomain: { x0: number; y0: number; x1: number; y1: number },
  ): {
    polys: Array<{ poly: Point2D[]; x0: number; y0: number; x1: number; y1: number }>;
    truncated: boolean;
  } => {
    const qx0 = Math.floor(rawDomain.x0 * 100) / 100;
    const qy0 = Math.floor(rawDomain.y0 * 100) / 100;
    const qx1 = Math.ceil(rawDomain.x1 * 100) / 100;
    const qy1 = Math.ceil(rawDomain.y1 * 100) / 100;
    const domKey = `${qx0.toFixed(2)},${qy0.toFixed(2)},${qx1.toFixed(2)},${qy1.toFixed(2)}`;
    const cachedLocal = layer.localDomainCache?.get(domKey);
    if (cachedLocal) return { polys: cachedLocal, truncated: false };
    const localTrunc = { value: false };
    const qDomain = { x0: qx0, y0: qy0, x1: qx1, y1: qy1 };
    const built = evaluateCompoundPolygons(layer.subpaths, layer.rule, qDomain, localTrunc).map((p) => {
      const bb = rawPolyBBox(p);
      return { poly: p, x0: bb.x0, y0: bb.y0, x1: bb.x1, y1: bb.y1 };
    });
    if (!localTrunc.value) {
      if (!layer.localDomainCache) layer.localDomainCache = new Map();
      if (layer.localDomainCache.size < 64) layer.localDomainCache.set(domKey, built);
    }
    return { polys: built, truncated: localTrunc.value };
  };

  const clipSegmentAgainstConvexPoly = (
    a: Point2D,
    b: Point2D,
    poly: ReadonlyArray<Point2D>,
  ): [number, number] | null => {
    if (poly.length < 3) return null;
    const areaSign = polygonSignedArea(poly) >= 0 ? 1 : -1;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    let t0 = 0;
    let t1 = 1;
    for (let i = 0; i < poly.length; i++) {
      const p0 = poly[i]!;
      const p1 = poly[(i + 1) % poly.length]!;
      const ex = p1[0] - p0[0];
      const ey = p1[1] - p0[1];
      const nx = -ey * areaSign;
      const ny = ex * areaSign;
      const denom = nx * dx + ny * dy;
      const num = nx * (p0[0] - a[0]) + ny * (p0[1] - a[1]);
      if (Math.abs(denom) <= 1e-12) {
        if (num > 1e-6) return null;
      } else if (denom > 0) {
        const tEnter = num / denom;
        if (tEnter > t0) t0 = tEnter;
      } else {
        const tLeave = num / denom;
        if (tLeave < t1) t1 = tLeave;
      }
      if (t0 > t1 + 1e-6) return null;
    }
    if (t1 - t0 <= 1e-4) return null;
    return [Math.max(0, t0), Math.min(1, t1)];
  };

  const isSubpathTruncatedIntoMultipleComponents = (
    rawPolyline: ReadonlyArray<Point2D>,
    closed: boolean,
    clipPolys: ReadonlyArray<Point2D[]>,
  ): boolean => {
    if (rawPolyline.length < 2 || clipPolys.length === 0) return false;
    // Fast path: if single convex clip polygon strictly contains all vertices, zero truncation.
    if (clipPolys.length === 1) {
      const cp = clipPolys[0]!;
      const areaSign = polygonSignedArea(cp) >= 0 ? 1 : -1;
      let allInside = true;
      for (const pt of rawPolyline) {
        for (let i = 0; i < cp.length; i++) {
          const p0 = cp[i]!;
          const p1 = cp[(i + 1) % cp.length]!;
          const ex = p1[0] - p0[0];
          const ey = p1[1] - p0[1];
          const signed = -ey * areaSign * (pt[0] - p0[0]) + ex * areaSign * (pt[1] - p0[1]);
          if (signed < -1e-4) {
            allInside = false;
            break;
          }
        }
        if (!allInside) break;
      }
      if (allInside) return false;
    }
    const segCount = closed ? rawPolyline.length : rawPolyline.length - 1;
    let runs = 0;
    let activeRun = false;
    let firstSegStartsVisible = false;
    let lastSegEndsVisible = false;
    for (let s = 0; s < segCount; s++) {
      const a = rawPolyline[s]!;
      const b = rawPolyline[(s + 1) % rawPolyline.length]!;
      const rawIntervals: Array<[number, number]> = [];
      for (const cp of clipPolys) {
        const iv = clipSegmentAgainstConvexPoly(a, b, cp);
        if (iv) rawIntervals.push(iv);
      }
      if (rawIntervals.length === 0) {
        activeRun = false;
        continue;
      }
      rawIntervals.sort((u, v) => u[0] - v[0]);
      const merged: Array<[number, number]> = [rawIntervals[0]!];
      for (let k = 1; k < rawIntervals.length; k++) {
        const cur = rawIntervals[k]!;
        const last = merged[merged.length - 1]!;
        if (cur[0] <= last[1] + 1e-4) {
          if (cur[1] > last[1]) last[1] = cur[1];
        } else {
          merged.push(cur);
        }
      }
      if (s === 0 && merged[0]![0] <= 1e-4) firstSegStartsVisible = true;
      for (const iv of merged) {
        if (iv[0] > 1e-4 || !activeRun) runs += 1;
        activeRun = iv[1] >= 1 - 1e-4;
      }
      if (s === segCount - 1 && activeRun) lastSegEndsVisible = true;
    }
    if (closed && firstSegStartsVisible && lastSegEndsVisible && runs >= 2) {
      runs -= 1;
    }
    return runs >= 2;
  };

  const clipPolyToActiveState = (
    poly: Point2D[] | null,
    overrideLayerPolys?: ReadonlyArray<Array<{ poly: Point2D[]; x0: number; y0: number; x1: number; y1: number }> | null>,
  ): AnchorBBoxJson[] => {
    if (!poly || currentClipState.clippedEmpty) return [];

    if (currentClipState.clipLayers.length === 0) {
      let insideVp = true;
      for (const [px, py] of poly) {
        if (px < 0 || px > 100 || py < 0 || py > 100) {
          insideVp = false;
          break;
        }
      }
      if (insideVp) {
        const b = polygonToNormalizedBBox(poly);
        return b ? [b] : [];
      }
    }

    if (currentClipState.visiblePolys !== null) {
      const pieceBoxes: AnchorBBoxJson[] = [];
      for (const piece of currentClipState.visiblePolys) {
        const inter = intersectConvexPolygons(poly, piece);
        if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) {
          const b = polygonToNormalizedBBox(inter);
          if (b) pieceBoxes.push(b);
        }
      }
      return groupBoxesByConnectivity(pieceBoxes, 0.4);
    }

    // Start from viewport-clipped candidate polygon
    const vpClipped = intersectConvexPolygons(poly, VIEWPORT_POLY);
    if (vpClipped.length < 3 || Math.abs(polygonSignedArea(vpClipped)) <= 1e-4) return [];

    if (currentClipState.clipLayers.length === 0) {
      const b = polygonToNormalizedBBox(vpClipped);
      return b ? [b] : [];
    }

    // Tighten effective evaluation domain by intersecting the candidate bbox with ALL active
    // clipLayers' outer bboxes so nested clips (e.g. `bowtie+132tri W* n`, `0 440 600 80 re W n`,
    // `0 0 600 800 re f`) NEVER waste intersection budget outside the real visible region!
    const vpBb = rawPolyBBox(vpClipped);
    let effDomain = { x0: vpBb.x0, y0: vpBb.y0, x1: vpBb.x1, y1: vpBb.y1 };
    for (const layer of currentClipState.clipLayers) {
      const lb = getClipLayerBBox(layer);
      if (lb.x1 >= lb.x0 && lb.y1 >= lb.y0) {
        effDomain = {
          x0: Math.max(effDomain.x0, lb.x0),
          y0: Math.max(effDomain.y0, lb.y0),
          x1: Math.min(effDomain.x1, lb.x1),
          y1: Math.min(effDomain.y1, lb.y1),
        };
      }
      if (effDomain.x1 <= effDomain.x0 + 1e-6 || effDomain.y1 <= effDomain.y0 + 1e-6) return [];
    }

    // Exact per-candidate local clipping across all preserved clipLayers (with bbox-indexed per-layer
    // cache so 96 polyline segments inside a 40-vertex star clip skip non-overlapping strips in O(1)!).
    let cells: Point2D[][] = [vpClipped];
    for (let li = 0; li < currentClipState.clipLayers.length; li++) {
      const layer = currentClipState.clipLayers[li]!;
      if (cells.length === 0) return [];
      const preSolved = overrideLayerPolys?.[li] ?? null;
      if (preSolved !== null) {
        const nextLayerCells: Point2D[][] = [];
        for (const cell of cells) {
          const cb = rawPolyBBox(cell);
          for (const lp of preSolved) {
            if (lp.x1 < cb.x0 - 1e-4 || lp.x0 > cb.x1 + 1e-4 || lp.y1 < cb.y0 - 1e-4 || lp.y0 > cb.y1 + 1e-4) {
              continue;
            }
            const inter = intersectConvexPolygons(cell, lp.poly);
            if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) {
              nextLayerCells.push(inter);
            }
          }
        }
        cells = nextLayerCells;
        continue;
      }
      if (layer.edgeCount === undefined) {
        let cnt = 0;
        for (const sp of layer.subpaths) cnt += sp.length;
        layer.edgeCount = cnt;
      }
      const isTightened =
        effDomain.x0 > 1e-3 || effDomain.y0 > 1e-3 || effDomain.x1 < 100 - 1e-3 || effDomain.y1 < 100 - 1e-3;
      const useDirectScopedCache = isTightened && layer.edgeCount > 96;
      if (!useDirectScopedCache && !layer.cachedVisiblePolys && !layer.cacheTruncated) {
        const trunc = { value: false };
        const rawPolys = evaluateCompoundPolygons(
          layer.subpaths,
          layer.rule,
          { x0: 0, y0: 0, x1: 100, y1: 100 },
          trunc,
        );
        if (trunc.value) {
          layer.cacheTruncated = true;
        } else {
          layer.cachedVisiblePolys = rawPolys.map((poly) => {
            const bb = rawPolyBBox(poly);
            return { poly, x0: bb.x0, y0: bb.y0, x1: bb.x1, y1: bb.y1 };
          });
        }
      }
      const nextLayerCells: Point2D[][] = [];
      for (const cell of cells) {
        const cbRaw = rawPolyBBox(cell);
        const scopedDomain = isTightened
          ? {
              x0: Math.max(cbRaw.x0, effDomain.x0),
              y0: Math.max(cbRaw.y0, effDomain.y0),
              x1: Math.min(cbRaw.x1, effDomain.x1),
              y1: Math.min(cbRaw.y1, effDomain.y1),
            }
          : cbRaw;
        if (scopedDomain.x1 <= scopedDomain.x0 + 1e-6 || scopedDomain.y1 <= scopedDomain.y0 + 1e-6) {
          continue;
        }
        let layerPolys: Array<{ poly: Point2D[]; x0: number; y0: number; x1: number; y1: number }>;
        if (!useDirectScopedCache && !layer.cacheTruncated && layer.cachedVisiblePolys) {
          layerPolys = layer.cachedVisiblePolys;
        } else {
          layerPolys = getOrEvalLayerPolysForDomain(layer, scopedDomain).polys;
        }
        for (const lp of layerPolys) {
          if (
            lp.x1 < scopedDomain.x0 - 1e-4 ||
            lp.x0 > scopedDomain.x1 + 1e-4 ||
            lp.y1 < scopedDomain.y0 - 1e-4 ||
            lp.y0 > scopedDomain.y1 + 1e-4
          ) {
            continue;
          }
          const inter = intersectConvexPolygons(cell, lp.poly);
          if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) {
            nextLayerCells.push(inter);
          }
        }
      }
      cells = nextLayerCells;
    }

    if (cells.length === 0) return [];
    const outBoxes: AnchorBBoxJson[] = [];
    for (const cell of cells) {
      const b = polygonToNormalizedBBox(cell);
      if (b) outBoxes.push(b);
    }
    return groupBoxesByConnectivity(outBoxes, 0.4);
  };

  const recordRasterBBox = (clipped: AnchorBBoxJson | null, allowThinStrip = false) => {
    if (!clipped) return;
    if (clipped.w <= 0 || clipped.h <= 0) return;
    if (!allowThinStrip && clipped.w < 5 && clipped.h < 5 && (clipped.w < 0.2 || clipped.h < 0.2)) return;

    if (clipped.w >= 90 && clipped.h >= 85) {
      rawSingleFullPageImages.push(clipped);
    } else {
      rawNonFullRasterBoxes.push(clipped);
      const activeForm = formStack.at(-1);
      if (activeForm) activeForm.imageBoxes.push(clipped);
    }
    for (const f of formStack) f.hasImage = true;
  };

  const recordImagePoly = (poly: Point2D[] | null) => {
    const pieces = clipPolyToActiveState(poly);
    const hasThinMultiPieces = pieces.length >= 2;
    for (const b of pieces) {
      recordRasterBBox(b, hasThinMultiPieces);
    }
  };

  const recordVectorPoly = (poly: Point2D[] | null) => {
    const activeForm = formStack.at(-1);
    const pieces = clipPolyToActiveState(poly);
    for (const clipped of pieces) {
      if (clipped.w < 0.05 && clipped.h < 0.05) continue;
      if (clipped.w >= 95 && clipped.h >= 95) continue;
      if (activeForm) {
        activeForm.hasVector = true;
        activeForm.vectorBoxes.push(clipped);
      } else {
        rawVectorBoxes.push(clipped);
      }
    }
  };

  const isCaptionOwnedByOtherBox = (
    cap: PositionedPdfLine,
    curUnion: AnchorBBoxJson,
    otherBoxes: ReadonlyArray<AnchorBBoxJson>,
    extraUnions?: ReadonlyArray<AnchorBBoxJson>,
    skipExtraIndex = -1,
  ): boolean => {
    const curDistY = Math.min(
      Math.abs(cap.y - (curUnion.y + curUnion.h)),
      Math.abs(curUnion.y - (cap.y + cap.h)),
    );
    for (const ob of otherBoxes) {
      if (ob.w < 6 || ob.h < 4) continue;
      const hOv = Math.min(cap.x + cap.w, ob.x + ob.w) - Math.max(cap.x, ob.x);
      if (hOv <= 0) continue;
      const oDistY = Math.min(
        Math.abs(cap.y - (ob.y + ob.h)),
        Math.abs(ob.y - (cap.y + cap.h)),
      );
      if (oDistY + 1.0 < curDistY) return true;
    }
    if (extraUnions) {
      for (let ei = 0; ei < extraUnions.length; ei++) {
        if (ei === skipExtraIndex) continue;
        const ob = extraUnions[ei]!;
        if (ob.w < 6 || ob.h < 4) continue;
        const hOv = Math.min(cap.x + cap.w, ob.x + ob.w) - Math.max(cap.x, ob.x);
        if (hOv <= 0) continue;
        const oDistY = Math.min(
          Math.abs(cap.y - (ob.y + ob.h)),
          Math.abs(ob.y - (cap.y + cap.h)),
        );
        if (oDistY + 1.0 < curDistY) return true;
      }
    }
    return false;
  };

  const splitStrokePiecesByCaptionsOrProse = (
    pieces: ReadonlyArray<AnchorBBoxJson>,
    isDashed: boolean,
    isClipTruncated: boolean,
    otherBoxes: ReadonlyArray<AnchorBBoxJson>,
    extraUnions?: ReadonlyArray<AnchorBBoxJson>,
    skipExtraIndex = -1,
  ): AnchorBBoxJson[] => {
    const uAll = unionBBox(pieces);
    if (!uAll) return [];
    // O(N) fast path: uncaptioned long polylines (e.g. N=32,768 sine wave) skip
    // all connectivity / gap scans completely!
    if (!pageLines || pageLines.length === 0) return [uAll];
    // Pure geometric dash protection: dashed OFF gaps are ONLY eligible for splitting when
    // viewport ∩ activeClips genuinely truncated the continuous un-dashed subpath into >= 2
    // disconnected visible components (NEVER keyed on `clipLayers.length === 0`!).
    if (isDashed && !isClipTruncated) return [uAll];
    const relevantLines = pageLines.filter((ln) => {
      const t = ln.text.trim();
      if (!t) return false;
      return (
        ln.y >= uAll.y - 18 &&
        ln.y <= uAll.y + uAll.h + 18 &&
        ln.x + ln.w >= uAll.x - 10 &&
        ln.x <= uAll.x + uAll.w + 10
      );
    });
    const capCount = relevantLines.reduce((acc, ln) => {
      const t = ln.text.trim();
      return acc + (FIGURE_CAPTION_RE.test(t) || TABLE_CAPTION_RE.test(t) ? 1 : 0);
    }, 0);
    const hasAnyInteriorLine = relevantLines.some((ln) => {
      const cy = ln.y + ln.h * 0.5;
      return cy > uAll.y + 0.5 && cy < uAll.y + uAll.h - 0.5;
    });
    if (capCount < 2 && !hasAnyInteriorLine) return [uAll];

    const findEmptyGapSplit = (
      items: ReadonlyArray<AnchorBBoxJson>,
      axis: 'x' | 'y',
      isValidSplit: (gapL: number, gapR: number, union: AnchorBBoxJson) => boolean,
    ): number | null => {
      if (items.length < 2) return null;
      const sorted = [...items].sort((a, b) => (axis === 'x' ? a.x - b.x : a.y - b.y));
      let maxEnd = axis === 'x' ? sorted[0]!.x + sorted[0]!.w : sorted[0]!.y + sorted[0]!.h;
      let bestMid: number | null = null;
      let bestGap = 0;
      for (let k = 1; k < sorted.length; k++) {
        const cur = sorted[k]!;
        const curStart = axis === 'x' ? cur.x : cur.y;
        const curEnd = axis === 'x' ? cur.x + cur.w : cur.y + cur.h;
        const gap = curStart - maxEnd;
        if (gap > 0.2 && gap > bestGap && isValidSplit(maxEnd, curStart, uAll)) {
          bestGap = gap;
          bestMid = (maxEnd + curStart) * 0.5;
        }
        if (curEnd > maxEnd) maxEnd = curEnd;
      }
      return bestMid;
    };

    const splitX = findEmptyGapSplit(pieces, 'x', (gL, gR, union) => {
      const splitMid = (gL + gR) * 0.5;
      const lItems = pieces.filter((p) => p.x + p.w * 0.5 < splitMid);
      const rItems = pieces.filter((p) => p.x + p.w * 0.5 >= splitMid);
      const uL = unionBBox(lItems);
      const uR = unionBBox(rItems);
      if (!uL || !uR || uL.w < 8 || uL.h < 6 || uR.w < 8 || uR.h < 6) return false;
      const yOv = Math.min(uL.y + uL.h, uR.y + uR.h) - Math.max(uL.y, uR.y);
      if (yOv < Math.min(uL.h, uR.h) * 0.45) return false;
      const leftCap = relevantLines.find((ln) => {
        const t = ln.text.trim();
        if (!FIGURE_CAPTION_RE.test(t) && !TABLE_CAPTION_RE.test(t)) return false;
        if (isCaptionOwnedByOtherBox(ln, union, otherBoxes, extraUnions, skipExtraIndex)) return false;
        const cx = ln.x + ln.w * 0.5;
        if (cx >= splitMid) return false;
        const distY = Math.min(
          Math.abs(ln.y - (uL.y + uL.h)),
          Math.abs(uL.y - (ln.y + ln.h)),
        );
        return distY <= 18 && ln.x + ln.w >= uL.x - 4 && ln.x <= uL.x + uL.w + 4;
      });
      const rightCap = relevantLines.find((ln) => {
        if (ln === leftCap) return false;
        const t = ln.text.trim();
        if (!FIGURE_CAPTION_RE.test(t) && !TABLE_CAPTION_RE.test(t)) return false;
        if (isCaptionOwnedByOtherBox(ln, union, otherBoxes, extraUnions, skipExtraIndex)) return false;
        const cx = ln.x + ln.w * 0.5;
        if (cx < splitMid) return false;
        const distY = Math.min(
          Math.abs(ln.y - (uR.y + uR.h)),
          Math.abs(uR.y - (ln.y + ln.h)),
        );
        return distY <= 18 && ln.x + ln.w >= uR.x - 4 && ln.x <= uR.x + uR.w + 4;
      });
      return Boolean(leftCap && rightCap);
    });
    if (splitX !== null) {
      const left = pieces.filter((p) => p.x + p.w * 0.5 < splitX);
      const right = pieces.filter((p) => p.x + p.w * 0.5 >= splitX);
      const uL = unionBBox(left);
      const uR = unionBBox(right);
      if (uL && uR && uL.w >= 8 && uL.h >= 6 && uR.w >= 8 && uR.h >= 6) {
        return [
          ...splitStrokePiecesByCaptionsOrProse(left, isDashed, isClipTruncated, otherBoxes, extraUnions, skipExtraIndex),
          ...splitStrokePiecesByCaptionsOrProse(right, isDashed, isClipTruncated, otherBoxes, extraUnions, skipExtraIndex),
        ];
      }
    }

    const splitY = findEmptyGapSplit(pieces, 'y', (gL, gR, union) =>
      hasInterveningCaptionOrProseBetween(
        { x: union.x, y: union.y, w: union.w, h: Math.max(0.1, gL - union.y) },
        { x: union.x, y: gR, w: union.w, h: Math.max(0.1, union.y + union.h - gR) },
        relevantLines,
      ),
    );
    if (splitY !== null) {
      const top = pieces.filter((p) => p.y + p.h * 0.5 < splitY);
      const bot = pieces.filter((p) => p.y + p.h * 0.5 >= splitY);
      const uT = unionBBox(top);
      const uB = unionBBox(bot);
      if (uT && uB && uT.w >= 8 && uT.h >= 6 && uB.w >= 8 && uB.h >= 6) {
        return [
          ...splitStrokePiecesByCaptionsOrProse(top, isDashed, isClipTruncated, otherBoxes, extraUnions, skipExtraIndex),
          ...splitStrokePiecesByCaptionsOrProse(bot, isDashed, isClipTruncated, otherBoxes, extraUnions, skipExtraIndex),
        ];
      }
    }

    return [uAll];
  };

  const finalizeFormFrame = (frame: FormFrame, parent: FormFrame | null, clipHasHoles: boolean) => {
    if (!frame.clippedEmpty && (frame.hasVector || frame.hasShading)) {
      const vecUnion = unionBBox(frame.vectorBoxes);
      const hasTightFormBbox =
        frame.bboxPct &&
        frame.bboxPct.w >= 6 &&
        frame.bboxPct.h >= 5 &&
        !(frame.bboxPct.w >= 95 && frame.bboxPct.h >= 95);

      const vecArea = vecUnion ? vecUnion.w * vecUnion.h : 0;
      const formArea = frame.bboxPct ? frame.bboxPct.w * frame.bboxPct.h : 0;
      // Pre-cluster frame.vectorBoxes & frame.imageBoxes with the EXACT SAME 2.5% pipeline
      // as page level (clusterAndMergeVectorBoxes) so 11pt-gap 4-edge rectangles coalesce
      // identically in direct draw, wrapped Form, and redundant W n!
      const preClusteredChildren = [
        ...clusterAndMergeVectorBoxes(frame.vectorBoxes, pageLines),
        ...clusterAndMergeVectorBoxes(frame.imageBoxes, pageLines),
      ];
      const largeChildren = preClusteredChildren.filter((b) => b.w >= 18 && b.h >= 10);
      let hasDisjointLargeChildren = false;
      for (let li = 0; li < largeChildren.length && !hasDisjointLargeChildren; li++) {
        const a = largeChildren[li]!;
        for (let lj = li + 1; lj < largeChildren.length; lj++) {
          const b = largeChildren[lj]!;
          const xOv = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
          const yOv = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
          if (xOv < 0 || yOv < 0) {
            hasDisjointLargeChildren = true;
            break;
          }
        }
      }
      // NEVER overwrite inner-clipped Form content with the unclipped outer Form BBox!
      const useFormBbox =
        Boolean(hasTightFormBbox) &&
        !hasDisjointLargeChildren &&
        !frame.hadInnerClip &&
        !clipHasHoles &&
        (frame.hasShading || (vecUnion !== null && vecArea >= formArea * 0.15));

      if (useFormBbox && frame.bboxPct) {
        if (parent) {
          parent.hasVector = true;
          parent.vectorBoxes.push(frame.bboxPct);
        } else {
          rawVectorBoxes.push(frame.bboxPct);
        }
      } else if (frame.vectorBoxes.length > 0) {
        if (parent) {
          parent.hasVector = true;
          parent.vectorBoxes.push(...frame.vectorBoxes);
        } else {
          rawVectorBoxes.push(...frame.vectorBoxes);
        }
      }
    }
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];

    if (fn === OPS.save) {
      pushGState();
    } else if (fn === OPS.restore) {
      const minDepth = frameDepthStack.at(-1) ? frameDepthStack.at(-1)!.savedDepth + 1 : 0;
      if (gStateStack.length > minDepth) {
        popGState();
      }
      pendingPathClip = null;
    } else if (fn === OPS.setLineWidth && Array.isArray(args) && args.length >= 1) {
      const lw = Number(args[0]);
      if (Number.isFinite(lw) && lw >= 0) lineWidth = lw;
    } else if (fn === OPS.setLineCap && Array.isArray(args) && args.length >= 1) {
      const lc = Number(args[0]);
      if (lc === 0 || lc === 1 || lc === 2) lineCap = lc;
    } else if (fn === OPS.setLineJoin && Array.isArray(args) && args.length >= 1) {
      const lj = Number(args[0]);
      if (lj === 0 || lj === 1 || lj === 2) lineJoin = lj;
    } else if (fn === OPS.setMiterLimit && Array.isArray(args) && args.length >= 1) {
      const ml = Number(args[0]);
      if (Number.isFinite(ml) && ml >= 1) miterLimit = ml;
    } else if (fn === OPS.setDash && Array.isArray(args) && args.length >= 2) {
      const rawArr = Array.isArray(args[0]) ? args[0].map(Number).filter((v) => Number.isFinite(v) && v >= 0) : [];
      const ph = Number(args[1]);
      dashArray = rawArr;
      dashPhase = Number.isFinite(ph) ? ph : 0;
    } else if (fn === OPS.setGState && Array.isArray(args) && Array.isArray(args[0])) {
      for (const entry of args[0]) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const k = entry[0];
        const v = entry[1];
        if (k === 'D' && Array.isArray(v) && v.length >= 2) {
          const rawArr = Array.isArray(v[0]) ? v[0].map(Number).filter((n) => Number.isFinite(n) && n >= 0) : [];
          const ph = Number(v[1]);
          dashArray = rawArr;
          dashPhase = Number.isFinite(ph) ? ph : 0;
          continue;
        }
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        if (k === 'LW' && v >= 0) lineWidth = v;
        else if (k === 'LC' && (v === 0 || v === 1 || v === 2)) lineCap = v;
        else if (k === 'LJ' && (v === 0 || v === 1 || v === 2)) lineJoin = v;
        else if (k === 'ML' && v >= 1) miterLimit = v;
      }
    } else if (fn === OPS.clip) {
      pendingPathClip = 'nonzero';
    } else if (fn === OPS.eoClip) {
      pendingPathClip = 'evenodd';
    } else if (fn === OPS.endPath) {
      pendingPathClip = null;
    } else if (fn === OPS.beginGroup) {
      const savedDepth = gStateStack.length;
      pushGState();
      pendingPathClip = null;

      const group = (Array.isArray(args) ? args[0] : args) as
        | { bbox?: ArrayLike<number> | null; matrix?: ArrayLike<number> | null }
        | null
        | undefined;
      const clipCtm =
        group && isNumericArrayLike(group.matrix, 6)
          ? multiplyMatrix2D(ctm, toMatrix2D(group.matrix))
          : ctm;
      currentClipState = applyClipBox(group?.bbox, clipCtm, currentClipState);
      frameDepthStack.push({ savedDepth, isGroup: true, hadOwnBbox: isNumericArrayLike(group?.bbox, 4) });
    } else if (fn === OPS.endGroup) {
      pendingPathClip = null;
      if (frameDepthStack.at(-1)?.isGroup) {
        const frame = frameDepthStack.pop()!;
        restoreStateToDepth(frame.savedDepth);
        if (frame.hadOwnBbox) {
          for (const f of formStack) f.hadInnerClip = true;
        }
      } else if (gStateStack.length > 0) {
        popGState();
      }
    } else if (fn === OPS.transform && isNumericArrayLike(args, 6)) {
      ctm = multiplyMatrix2D(ctm, toMatrix2D(args));
    } else if (fn === OPS.paintFormXObjectBegin) {
      const savedDepth = gStateStack.length;
      pushGState();
      pendingPathClip = null;

      const formArgs = Array.isArray(args) ? args : [];
      const rawMatrix = formArgs[0];
      if (isNumericArrayLike(rawMatrix, 6)) {
        ctm = multiplyMatrix2D(ctm, toMatrix2D(rawMatrix));
      }

      const hasOwnBbox = isNumericArrayLike(formArgs[1], 4);
      currentClipState = applyClipBox(
        formArgs[1] as ArrayLike<number> | null | undefined,
        ctm,
        currentClipState,
      );
      frameDepthStack.push({ savedDepth, isGroup: false, hadOwnBbox: hasOwnBbox });
      formStack.push({
        savedDepth,
        bboxPct: currentClipState.clipPct,
        clippedEmpty: currentClipState.clippedEmpty,
        hadInnerClip: false,
        hadOwnBbox: hasOwnBbox,
        hasImage: false,
        hasVector: false,
        hasShading: false,
        hasText: false,
        pendingStrokeCount: 0,
        vectorBoxes: [],
        imageBoxes: [],
      });
    } else if (fn === OPS.paintFormXObjectEnd) {
      pendingPathClip = null;
      const frame = formStack.pop();
      if (frameDepthStack.at(-1) && !frameDepthStack.at(-1)!.isGroup) {
        frameDepthStack.pop();
      }
      if (frame) {
        restoreStateToDepth(frame.savedDepth);
        const parent = formStack.at(-1) ?? null;
        // Bubble clip flag & image boxes upward so outer Forms see disjoint large image+vector children!
        if (parent) {
          if (frame.hadInnerClip || frame.hadOwnBbox) parent.hadInnerClip = true;
          if (frame.imageBoxes.length > 0) parent.imageBoxes.push(...frame.imageBoxes);
          if (frame.pendingStrokeCount > 0) parent.pendingStrokeCount += frame.pendingStrokeCount;
        }
        if (frame.pendingStrokeCount > 0) {
          // Defer Form aggregation until ALL page candidates & deferred stroke buckets settle
          // so Form-first, rect-first, and inline strokes yield 100% identical results!
          deferredForms.push({ frame, parent, clipHasHoles: currentClipState.hasHoles });
        } else {
          finalizeFormFrame(frame, parent, currentClipState.hasHoles);
        }
      } else if (gStateStack.length > 0) {
        popGState();
      }
    } else if (
      fn === OPS.showText ||
      fn === OPS.showSpacedText ||
      fn === OPS.nextLineShowText ||
      fn === OPS.nextLineSetSpacingShowText
    ) {
      for (const f of formStack) f.hasText = true;
    } else if (
      fn === OPS.paintImageXObject ||
      fn === OPS.paintInlineImageXObject ||
      fn === OPS.paintImageMaskXObject
    ) {
      recordImagePoly(rectToViewportPolygon(0, 0, 1, 1, ctm, vpTransform, pageW, pageH));
    } else if (
      fn === OPS.paintImageXObjectRepeat ||
      fn === OPS.paintImageMaskXObjectRepeat
    ) {
      const repeatArgs = Array.isArray(args) ? args : [];
      const isMaskRepeat = fn === OPS.paintImageMaskXObjectRepeat;
      const scaleX = Number(repeatArgs[1] ?? 1);
      const skewX = isMaskRepeat ? Number(repeatArgs[2] ?? 0) : 0;
      const skewY = isMaskRepeat ? Number(repeatArgs[3] ?? 0) : 0;
      const scaleY = Number(repeatArgs[isMaskRepeat ? 4 : 2] ?? 1);
      const positions = repeatArgs[isMaskRepeat ? 5 : 3];
      if (isNumericArrayLike(positions, 2)) {
        // hq#19: Clip EACH instance individually against active clip/hole BEFORE merging
        // so sparse out-of-clip instances never hallucinate a blank box inside the clip!
        const visibleInstances: AnchorBBoxJson[] = [];
        const maxCoords = Math.min(positions.length, 40_000);
        for (let p = 0; p + 1 < maxCoords; p += 2) {
          const px = Number(positions[p] ?? 0);
          const py = Number(positions[p + 1] ?? 0);
          const localM: Matrix2D = [scaleX, skewX, skewY, scaleY, px, py];
          const instBoxes = clipPolyToActiveState(
            rectToViewportPolygon(
              0,
              0,
              1,
              1,
              multiplyMatrix2D(ctm, localM),
              vpTransform,
              pageW,
              pageH,
            ),
          );
          if (instBoxes.length > 0) visibleInstances.push(...instBoxes);
        }
        if (visibleInstances.length > 0) {
          const mergedRepeats = mergeAdjacentBoxes(visibleInstances, 1.5, 96);
          for (const mb of mergedRepeats) recordRasterBBox(mb);
        }
      } else {
        recordImagePoly(rectToViewportPolygon(0, 0, 1, 1, ctm, vpTransform, pageW, pageH));
      }
    } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 3) {
      const pathOp = Number(args[0]);
      const rawSubpaths = args[1];
      const minMax = args[2];
      const hasSubpathData = Array.isArray(rawSubpaths) && rawSubpaths.length > 0;
      const pendingClipForThisPath = pendingPathClip;
      pendingPathClip = null;

      // PDF §8.5.4: For combined `W S` / `W* S` / `W f`, paint using the OLD clip state FIRST,
      // then commit the new clipping path AFTER painting to constrain subsequent operations!
      if (PAINTING_PATH_OPS.has(pathOp)) {
        const isFill = pathOp !== OPS.stroke && pathOp !== OPS.closeStroke;
        const isStroke = STROKE_PATH_OPS.has(pathOp);
        const fillRule: 'evenodd' | 'nonzero' =
          pathOp === OPS.eoFill || pathOp === OPS.eoFillStroke || pathOp === OPS.closeEOFillStroke
            ? 'evenodd'
            : 'nonzero';
        let handledExact = false;

        const emitCompoundVectorBoxes = (boxes: ReadonlyArray<AnchorBBoxJson>) => {
          if (boxes.length === 0) return;
          // Emit strict connected components (gapTol=0.4) with NO cross-column 8.5% pre-merge!
          // Small bars/grid cells are clustered downstream by gutter-aware clusterCoBaselineVectorBars.
          const strictComps = groupBoxesByConnectivity(boxes, 0.4);
          const activeForm = formStack.at(-1);
          for (const comp of strictComps) {
            if ((comp.w < 0.05 && comp.h < 0.05) || (comp.w >= 95 && comp.h >= 95)) continue;
            if (activeForm) {
              activeForm.hasVector = true;
              activeForm.vectorBoxes.push(comp);
            } else {
              rawVectorBoxes.push(comp);
            }
          }
        };

        if (isFill && hasSubpathData) {
          handledExact = true;
          const fillPolys = parseConstructPathSubpathsToViewportPolygons(
            rawSubpaths,
            ctm,
            vpTransform,
            pageW,
            pageH,
          );
          if (fillPolys.length > 0) {
            if (fillPolys.length === 1 && isConvexPolygon(fillPolys[0]!)) {
              recordVectorPoly(ensureCcwPolygon(fillPolys[0]!));
            } else {
              // Restrict compound fill evaluation strictly to active clip domain (if clipped)
              // so e.g. `0 440 600 80 re W n (bowtie+132tri) f*` skips all off-domain triangles!
              let fillDomain: { x0: number; y0: number; x1: number; y1: number } | undefined;
              if (currentClipState.clipPct && !currentClipState.clippedEmpty) {
                const cp = currentClipState.clipPct;
                fillDomain = { x0: cp.x, y0: cp.y, x1: cp.x + cp.w, y1: cp.y + cp.h };
              }
              const solidFillCells = evaluateCompoundPolygons(fillPolys, fillRule, fillDomain);
              const clippedFillBoxes: AnchorBBoxJson[] = [];
              for (const fc of solidFillCells) {
                clippedFillBoxes.push(...clipPolyToActiveState(fc));
              }
              emitCompoundVectorBoxes(clippedFillBoxes);
            }
          }
        }
        if (isStroke && hasSubpathData) {
          handledExact = true;
          // Pass TRUE user-space half-width + lineCap/lineJoin/miterLimit (no premature 0.5 clamp!)
          const halfWUser = Math.max(0, lineWidth * 0.5);
          const strokeGroups = parseConstructPathStrokeSubpathGroupsToViewportPolys(
            rawSubpaths,
            halfWUser,
            ctm,
            vpTransform,
            pageW,
            pageH,
            { lineCap, lineJoin, miterLimit, dashArray, dashPhase },
          );
          if (strokeGroups.length > 0) {
            let cachedClipComponents: AnchorBBoxJson[] | null = null;
            for (const grp of strokeGroups) {
              // Pre-solve >96-edge clip layers ONCE per subpath envelope bbox (for ANY subpath
              // length, including short 1-2 segment dashed strokes!) intersected with viewport
              // AND ALL active clipLayers' outer bboxes, reusing localDomainCache!
              let grpLayerPolys:
                | Array<Array<{ poly: Point2D[]; x0: number; y0: number; x1: number; y1: number }> | null>
                | undefined;
              let grpEnv: { x0: number; y0: number; x1: number; y1: number } | null = null;
              if (
                currentClipState.visiblePolys === null &&
                currentClipState.clipLayers.length > 0
              ) {
                let ex0 = Infinity;
                let ey0 = Infinity;
                let ex1 = -Infinity;
                let ey1 = -Infinity;
                for (const q of grp.polys) {
                  for (const [qx, qy] of q) {
                    if (qx < ex0) ex0 = qx;
                    if (qy < ey0) ey0 = qy;
                    if (qx > ex1) ex1 = qx;
                    if (qy > ey1) ey1 = qy;
                  }
                }
                if (grp.isDashed && pageLines && pageLines.length > 0) {
                  for (const [rx, ry] of grp.rawPolyline) {
                    if (rx < ex0) ex0 = rx;
                    if (ry < ey0) ey0 = ry;
                    if (rx > ex1) ex1 = rx;
                    if (ry > ey1) ey1 = ry;
                  }
                }
                const env = {
                  x0: Math.max(0, ex0),
                  y0: Math.max(0, ey0),
                  x1: Math.min(100, ex1),
                  y1: Math.min(100, ey1),
                };
                for (const layer of currentClipState.clipLayers) {
                  const lb = getClipLayerBBox(layer);
                  if (lb.x1 >= lb.x0 && lb.y1 >= lb.y0) {
                    env.x0 = Math.max(env.x0, lb.x0);
                    env.y0 = Math.max(env.y0, lb.y0);
                    env.x1 = Math.min(env.x1, lb.x1);
                    env.y1 = Math.min(env.y1, lb.y1);
                  }
                }
                if (env.x1 <= env.x0 + 1e-6 || env.y1 <= env.y0 + 1e-6) {
                  continue;
                }
                grpEnv = env;
                grpLayerPolys = currentClipState.clipLayers.map((layer) => {
                  if (layer.edgeCount === undefined) {
                    let cnt = 0;
                    for (const sp of layer.subpaths) cnt += sp.length;
                    layer.edgeCount = cnt;
                  }
                  if (layer.edgeCount <= 96 && layer.cachedVisiblePolys) return layer.cachedVisiblePolys;
                  if (layer.edgeCount <= 96) {
                    const trunc = { value: false };
                    const built = evaluateCompoundPolygons(
                      layer.subpaths,
                      layer.rule,
                      { x0: 0, y0: 0, x1: 100, y1: 100 },
                      trunc,
                    ).map((p) => {
                      const bb = rawPolyBBox(p);
                      return { poly: p, x0: bb.x0, y0: bb.y0, x1: bb.x1, y1: bb.y1 };
                    });
                    if (!trunc.value) layer.cachedVisiblePolys = built;
                    return trunc.value ? null : built;
                  }
                  // Shared helper ALWAYS evaluates & caches on outward-quantized `qDomain`
                  // so fill+stroke, stroke+fill, and stroke+stroke share identical cache entries!
                  const { polys, truncated } = getOrEvalLayerPolysForDomain(layer, env);
                  return truncated ? null : polys;
                });
              }
              const visibleStrokeBoxes: AnchorBBoxJson[] = [];
              for (const quad of grp.polys) {
                visibleStrokeBoxes.push(...clipPolyToActiveState(quad, grpLayerPolys));
              }
              if (visibleStrokeBoxes.length === 0) continue;
              // Determine whether viewport ∩ activeClips genuinely truncated a continuous dashed
              // subpath into >= 2 disconnected visible components (pure geometry, draw-order free!).
              let isClipTruncated = false;
              if (grp.isDashed && pageLines && pageLines.length > 0 && grp.rawPolyline.length >= 2) {
                let activeClipPolys: Point2D[][];
                if (currentClipState.clipLayers.length === 0) {
                  activeClipPolys = [[...VIEWPORT_POLY]];
                } else if (currentClipState.visiblePolys !== null) {
                  activeClipPolys = currentClipState.visiblePolys;
                } else {
                  let cells: Point2D[][] = [[...VIEWPORT_POLY]];
                  const evalEnv = grpEnv ?? { x0: 0, y0: 0, x1: 100, y1: 100 };
                  for (let li = 0; li < currentClipState.clipLayers.length && cells.length > 0; li++) {
                    const layer = currentClipState.clipLayers[li]!;
                    const lpList =
                      grpLayerPolys?.[li] ??
                      layer.cachedVisiblePolys ??
                      evaluateCompoundPolygons(
                        layer.subpaths,
                        layer.rule,
                        evalEnv,
                        { value: false },
                      ).map((p) => {
                        const bb = rawPolyBBox(p);
                        return { poly: p, x0: bb.x0, y0: bb.y0, x1: bb.x1, y1: bb.y1 };
                      });
                    const next: Point2D[][] = [];
                    for (const c of cells) {
                      for (const lp of lpList) {
                        const inter = intersectConvexPolygons(c, lp.poly);
                        if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) {
                          next.push(inter);
                        }
                      }
                    }
                    cells = next;
                  }
                  activeClipPolys = cells;
                }
                isClipTruncated = isSubpathTruncatedIntoMultipleComponents(
                  grp.rawPolyline,
                  grp.closed,
                  activeClipPolys,
                );
              }
              // Share the EXACT SAME per-subpath + connected-clip-component bucketing for BOTH
              // solid and dashed strokes so e.g. solid vs [999 1] 0 d / [9999 1] 0 d match 100%!
              if (cachedClipComponents === null) {
                cachedClipComponents =
                  currentClipState.clipLayers.length > 0
                    ? clipPolyToActiveState([...VIEWPORT_POLY])
                    : [];
              }
              const emitStrokeBucket = (pieces: ReadonlyArray<AnchorBBoxJson>) => {
                if (pieces.length === 0) return;
                const activeForm = formStack.at(-1) ?? null;
                // O(1) zero-copy fast path when no pageLines exist or a bucket has only 1 piece
                // (cannot be split further!).
                if (!pageLines || pageLines.length === 0 || pieces.length === 1) {
                  const u = pieces.length === 1 ? pieces[0]! : unionBBox(pieces);
                  if (!u || (u.w < 0.05 && u.h < 0.05) || (u.w >= 95 && u.h >= 95)) return;
                  if (activeForm) {
                    activeForm.hasVector = true;
                    activeForm.vectorBoxes.push(u);
                  } else {
                    rawVectorBoxes.push(u);
                  }
                  return;
                }
                const u = unionBBox(pieces);
                if (!u) return;
                // Defer BOTH top-level AND Form-scoped stroke splitting until ALL page
                // candidates are collected so Form-first, rect-first, and inline are identical!
                pendingStrokeBuckets.push({
                  pieces: [...pieces],
                  union: u,
                  isDashed: grp.isDashed,
                  isClipTruncated,
                  targetForm: activeForm,
                });
                if (activeForm) {
                  activeForm.hasVector = true;
                  activeForm.pendingStrokeCount += 1;
                }
              };
              if (cachedClipComponents.length >= 2) {
                const buckets = cachedClipComponents.map(() => [] as AnchorBBoxJson[]);
                const unbucketed: AnchorBBoxJson[] = [];
                for (const vb of visibleStrokeBoxes) {
                  let matched = -1;
                  for (let ci = 0; ci < cachedClipComponents.length; ci++) {
                    const cc = cachedClipComponents[ci]!;
                    const xOv = Math.min(vb.x + vb.w, cc.x + cc.w) - Math.max(vb.x, cc.x);
                    const yOv = Math.min(vb.y + vb.h, cc.y + cc.h) - Math.max(vb.y, cc.y);
                    if (xOv > -0.05 && yOv > -0.05) {
                      matched = ci;
                      break;
                    }
                  }
                  if (matched >= 0) buckets[matched]!.push(vb);
                  else unbucketed.push(vb);
                }
                for (const bkt of buckets) emitStrokeBucket(bkt);
                emitStrokeBucket(unbucketed);
              } else {
                emitStrokeBucket(visibleStrokeBoxes);
              }
            }
          }
        }

        if (!handledExact && isNumericArrayLike(minMax, 4)) {
          const x0 = Number(minMax[0]);
          const y0 = Number(minMax[1]);
          const x1 = Number(minMax[2]);
          const y1 = Number(minMax[3]);
          if ([x0, y0, x1, y1].every(Number.isFinite) && (x1 !== x0 || y1 !== y0)) {
            const pad = isStroke ? Math.max(0, lineWidth * 0.5) : 0;
            recordVectorPoly(
              rectToViewportPolygon(
                Math.min(x0, x1) - pad,
                Math.min(y0, y1) - pad,
                Math.max(x0, x1) + pad,
                Math.max(y0, y1) + pad,
                ctm,
                vpTransform,
                pageW,
                pageH,
              ),
            );
          }
        }
      }

      if (pendingClipForThisPath) {
        for (const f of formStack) f.hadInnerClip = true;
        if (hasSubpathData) {
          const subPolys = parseConstructPathSubpathsToViewportPolygons(
            rawSubpaths,
            ctm,
            vpTransform,
            pageW,
            pageH,
          );
          if (subPolys.length > 0) {
            currentClipState = applyClipSubpaths(subPolys, pendingClipForThisPath, currentClipState);
          } else {
            // Parsed path had ZERO positive closed area (e.g. a lone line segment clip) -> empty clip!
            currentClipState = {
              visiblePolys: [],
              clipLayers: currentClipState.clipLayers,
              hasHoles: false,
              clipPct: null,
              clippedEmpty: true,
            };
          }
        } else if (isNumericArrayLike(minMax, 4)) {
          currentClipState = applyClipBox(minMax, ctm, currentClipState);
        }
      }
    } else if (fn === OPS.shadingFill) {
      if (!currentClipState.clippedEmpty && currentClipState.clipPct) {
        const activeForm = formStack.at(-1);
        // NO premature w>=5 && h>=4 filter: 12-bar W n shading (each bar w=4%) routes cleanly
        // through the exact same vector clustering pipeline as filled paths.
        // Empty clipPolyToActiveState([]) means 0 visible pixels: NEVER fall back to clipPct!
        const shadePieces = clipPolyToActiveState([...VIEWPORT_POLY]).filter(
          (b) => !(b.w >= 95 && b.h >= 95) && b.w > 0.2 && b.h > 0.2,
        );
        if (shadePieces.length > 0) {
          if (activeForm) {
            activeForm.hasShading = true;
            activeForm.hasVector = true;
            activeForm.vectorBoxes.push(...shadePieces);
          } else {
            rawVectorBoxes.push(...shadePieces);
          }
        }
      }
    }
  }

  // Resolve deferred stroke buckets (both top-level AND Form-scoped) AFTER all page
  // image/fill/stroke/shading candidates have been collected, sharing ONE candidate array
  // in O(N) total so neither draw order nor 8,192 independent subpaths can degrade behavior!
  if (pendingStrokeBuckets.length > 0) {
    // Include known fill/stroke candidates living inside still-deferred Forms so co-located
    // Form items (e.g. rect + dashed V-shape in the same /Fm) see each other symmetrically!
    const sharedBaseBoxes: AnchorBBoxJson[] = [...rawVectorBoxes, ...rawNonFullRasterBoxes];
    for (const df of deferredForms) {
      if (df.frame.vectorBoxes.length > 0) {
        sharedBaseBoxes.push(...df.frame.vectorBoxes);
      }
      if (df.frame.imageBoxes.length > 0) {
        sharedBaseBoxes.push(...df.frame.imageBoxes);
      }
    }
    const pendingUnions: AnchorBBoxJson[] = pendingStrokeBuckets.map((b) => b.union);
    const resolvedTopLevel: AnchorBBoxJson[] = [];
    for (let bi = 0; bi < pendingStrokeBuckets.length; bi++) {
      const bucket = pendingStrokeBuckets[bi]!;
      const splitBoxes = splitStrokePiecesByCaptionsOrProse(
        bucket.pieces,
        bucket.isDashed,
        bucket.isClipTruncated,
        sharedBaseBoxes,
        pendingUnions,
        bi,
      );
      const emitList =
        splitBoxes.length === 1 ? splitBoxes : groupBoxesByConnectivity(splitBoxes, 0.4);
      for (const comp of emitList) {
        if ((comp.w < 0.05 && comp.h < 0.05) || (comp.w >= 95 && comp.h >= 95)) continue;
        if (bucket.targetForm) {
          bucket.targetForm.vectorBoxes.push(comp);
        } else {
          resolvedTopLevel.push(comp);
        }
      }
    }
    rawVectorBoxes.push(...resolvedTopLevel);
  }
  if (deferredForms.length > 0) {
    // Finalize inner Forms before outer Forms (deferredForms was pushed on pop = inner-first!)
    for (const df of deferredForms) {
      finalizeFormFrame(df.frame, df.parent, df.clipHasHoles);
    }
  }

  // hq#19: Decoupled co-edge background/scan strip-chain stitching (2 / 16 / 32 / 800 strips)
  const fullPageImageBoxes: AnchorBBoxJson[] = [];
  if (rawSingleFullPageImages.length > 0) {
    const mergedBg = unionBBox(rawSingleFullPageImages);
    if (mergedBg) fullPageImageBoxes.push(mergedBg);
  }
  const { stitchedFullPages, stitchedMemberIndices } =
    stitchFullPageStripTiles(rawNonFullRasterBoxes);
  fullPageImageBoxes.push(...stitchedFullPages);

  // Only drop strips that ACTUALLY formed a stitched full-page scan.
  // Independent foreground photos stacked over single OR tiled (2/16/32/800) backgrounds STAY!
  const remainingNonFull = rawNonFullRasterBoxes.filter(
    (_, idx) => !stitchedMemberIndices.has(idx),
  );

  // Run Tier A scatter clustering on raster mask pieces BEFORE < 5x4 filtering too!
  const { scatterBoxes: rasterScatter, remaining: nonScatterRaster } =
    clusterTinyScatterMarkers(remainingNonFull, pageLines);
  // Cluster only narrow vertical bars / thin horizontal strips on raster (never wide 400x90 photos!)
  const clusteredRaster = clusterCoBaselineVectorBars(nonScatterRaster, pageLines);
  let imageBoxes = mergeAdjacentBoxes([...rasterScatter, ...clusteredRaster], 1.5, 96)
    .filter((b) => b.w >= 5 && b.h >= 4)
    .slice(0, 8);

  // Tier A + B + C + 2.5% merge via shared helper (identical to Form pre-clustering!)
  const touchingVectors = clusterAndMergeVectorBoxes(rawVectorBoxes, pageLines);
  const rawClusteredVectors = touchingVectors
    .filter((b) => b.w >= 8 && b.h >= 6 && !(b.w >= 95 && b.h >= 95))
    .slice(0, 12);

  // Area-aware deduplication between composite vector boxes and raster boxes
  const vectorBoxes: AnchorBBoxJson[] = [];
  const droppedImgIndices = new Set<number>();

  for (const vb of rawClusteredVectors) {
    const vbArea = Math.max(1e-6, vb.w * vb.h);
    let subsumedByBiggerImage = false;
    for (let idx = 0; idx < imageBoxes.length; idx++) {
      const ib = imageBoxes[idx]!;
      const ibArea = Math.max(1e-6, ib.w * ib.h);
      const xOv = Math.min(vb.x + vb.w, ib.x + ib.w) - Math.max(vb.x, ib.x);
      const yOv = Math.min(vb.y + vb.h, ib.y + ib.h) - Math.max(vb.y, ib.y);
      if (xOv <= 0 || yOv <= 0) continue;
      const inter = xOv * yOv;
      if (ibArea >= vbArea * 0.8 && inter / vbArea > 0.65) {
        subsumedByBiggerImage = true;
        break;
      }
      if (vbArea > ibArea * 1.6 && inter / ibArea > 0.65) {
        droppedImgIndices.add(idx);
      }
    }
    if (!subsumedByBiggerImage) {
      vectorBoxes.push(vb);
    }
  }
  if (droppedImgIndices.size > 0) {
    imageBoxes = imageBoxes.filter((_, idx) => !droppedImgIndices.has(idx));
  }

  return {
    imageBoxes,
    vectorBoxes: vectorBoxes.slice(0, 10),
    fullPageImageBoxes: fullPageImageBoxes.slice(0, 4),
  };
}

async function extractPageVisualBoxes(
  page: pdfjsLib.PDFPageProxy,
  viewport: { width: number; height: number; transform?: ReadonlyArray<number> },
  pageLines?: ReadonlyArray<PositionedPdfLine>,
): Promise<PageVisualBoxesResult> {
  try {
    const opList = await page.getOperatorList();
    return extractPageVisualBoxesFromOperatorList(opList, viewport, pageLines);
  } catch {
    return { imageBoxes: [], vectorBoxes: [], fullPageImageBoxes: [] };
  }
}

/**
 * Extracts positioned glyph spans, embedded image XObject boxes, vector drawing clusters,
 * and full-page scanned image boxes from a PDF buffer using `pdfjs-dist`.
 */
async function extractPdfPositionedPages(buffer: Buffer): Promise<{
  numPages: number;
  totalChars: number;
  pagesLines: PositionedPdfLine[][];
  pagesImageBoxes: AnchorBBoxJson[][];
  pagesVectorBoxes: AnchorBBoxJson[][];
  pagesFullPageImageBoxes: AnchorBBoxJson[][];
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
    const pagesVectorBoxes: AnchorBBoxJson[][] = [];
    const pagesFullPageImageBoxes: AnchorBBoxJson[][] = [];
    let totalChars = 0;

    try {
      for (let p = 1; p <= numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const viewport = page.getViewport({ scale: 1.0 });
        const pageW = Math.max(1, viewport.width);
        const pageH = Math.max(1, viewport.height);
        const vpTransform: Matrix2D =
          Array.isArray(viewport.transform) && viewport.transform.length >= 6
            ? toMatrix2D(viewport.transform)
            : [1, 0, 0, -1, 0, pageH];

        const [textContent, opList] = await Promise.all([
          page.getTextContent(),
          page.getOperatorList().catch(() => null),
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

          // Map PDF user-space baseline/ascent via viewport.transform (respects MediaBox/CropBox & rotation)
          const dirNorm = Math.hypot(Number(transform[0] ?? 1), Number(transform[1] ?? 0)) || 1;
          const ux = Number(transform[0] ?? 1) / dirNorm;
          const uy = Number(transform[1] ?? 0) / dirNorm;
          const upNorm = Math.hypot(Number(transform[2] ?? 0), Number(transform[3] ?? 1)) || 1;
          const vx = Number(transform[2] ?? 0) / upNorm;
          const vy = Number(transform[3] ?? 1) / upNorm;
          const descent = fontH * 0.15;
          const ascent = fontH * 0.85;
          const corners: Array<[number, number]> = [
            applyMatrix2D(vpTransform, pdfX - vx * descent, pdfY - vy * descent),
            applyMatrix2D(vpTransform, pdfX + ux * itemW - vx * descent, pdfY + uy * itemW - vy * descent),
            applyMatrix2D(vpTransform, pdfX + vx * ascent, pdfY + vy * ascent),
            applyMatrix2D(vpTransform, pdfX + ux * itemW + vx * ascent, pdfY + uy * itemW + vy * ascent),
          ];
          const minX = Math.min(...corners.map((c) => c[0]));
          const maxX = Math.max(...corners.map((c) => c[0]));
          const minY = Math.min(...corners.map((c) => c[1]));
          const maxY = Math.max(...corners.map((c) => c[1]));

          const xPct = (minX / pageW) * 100;
          const yTopPct = (minY / pageH) * 100;
          const wPct = ((maxX - minX) / pageW) * 100;
          const hPct = ((maxY - minY) / pageH) * 100;

          spans.push({
            text: str,
            x: clampPct(xPct),
            y: clampPct(yTopPct),
            w: clampPct(wPct),
            h: clampPct(Math.max(0.6, hPct)),
            fontSize: fontH,
          });
        }

        const assembledLines = assemblePositionedLines(p, spans);
        const visualBoxes = opList
          ? extractPageVisualBoxesFromOperatorList(opList, viewport, assembledLines)
          : { imageBoxes: [], vectorBoxes: [], fullPageImageBoxes: [] };
        pagesLines.push(assembledLines);
        pagesImageBoxes.push(visualBoxes.imageBoxes);
        pagesVectorBoxes.push(visualBoxes.vectorBoxes);
        pagesFullPageImageBoxes.push(visualBoxes.fullPageImageBoxes);
      }
    } finally {
      await pdfDoc.cleanup().catch(() => undefined);
      await loadingTask.destroy().catch(() => undefined);
    }

    return {
      numPages,
      totalChars,
      pagesLines,
      pagesImageBoxes,
      pagesVectorBoxes,
      pagesFullPageImageBoxes,
    };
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
    pagesVectorBoxes?: AnchorBBoxJson[][];
    pagesFullPageImageBoxes?: AnchorBBoxJson[][];
  } | null,
): PPStructureLayoutBlock[] {
  const blocks: PPStructureLayoutBlock[] = [];
  let emittedScannedFigures = 0;

  if (extracted) {
    for (let i = 0; i < extracted.pagesLines.length; i++) {
      const pageNo = i + 1;
      const lines = extracted.pagesLines[i] ?? [];
      const text = joinPdfProseStrings(lines.map((l) => l.text));
      const vecs = extracted.pagesVectorBoxes?.[i] ?? [];
      const { trueFullImgs: fullImgs, foregroundImgs: imgs } =
        partitionFullPageAndForegroundImages(
          lines,
          extracted.pagesImageBoxes[i] ?? [],
          extracted.pagesFullPageImageBoxes?.[i] ?? [],
        );

      // hq#19: Scanned / image-only / PPT-export page (never steals foreground photos or captions,
      // never lets a tiny corner badge on any page veto a full-page scan, and keeps Figure/Table
      // caption-only scans as full-page figures).
      if (isScannedOrImageSlidePage(lines, fullImgs, imgs, pageNo, vecs)) {
        if (emittedScannedFigures < MAX_SCANNED_PAGE_FIGURES) {
          emittedScannedFigures += 1;
          const caption = text
            ? `Page ${pageNo}: ${text.slice(0, 600)}`
            : `Scanned Visual Page #${pageNo}`;
          blocks.push({
            pageNo,
            kind: 'figure',
            sectionTitle: 'Visual Content',
            locator: `Page ${pageNo} · Figure #${pageNo}`,
            bbox: fullImgs[0]!,
            rawText: caption,
            structuredPayload: {
              figureCaption: caption,
              parserProvenance: 'builtin_local',
            },
          });
        }
        continue;
      }

      // hq#19: Short documents that carry explicit Figure captions run full layout
      // matching & whitespace inference (even with zero extracted image/vector boxes!).
      const hasFigureCaption = lines.some((l, li) =>
        Boolean(matchAcademicCaptionLine('figure', l, lines[li + 1])),
      );
      if (hasFigureCaption) {
        const structured = extractPPStructureBlocksFromPages(
          [lines],
          [imgs],
          [vecs],
          [fullImgs],
        );
        if (structured.some((b) => b.kind === 'figure')) {
          for (const sb of structured) {
            if (sb.kind === 'figure' && emittedScannedFigures >= MAX_SCANNED_PAGE_FIGURES) {
              continue;
            }
            if (sb.kind === 'figure') emittedScannedFigures += 1;
            blocks.push({
              ...sb,
              pageNo,
              structuredPayload: {
                ...(sb.structuredPayload ?? {}),
                parserProvenance: 'builtin_local',
              },
            });
          }
          continue;
        }
      }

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

      // hq#19: On textless / minimal-text pages, preserve substantial main visual figures
      // (e.g. centered 400x800 vertical photo or top 560x350 hero photo) instead of letting
      // the Page 1 header-logo rule delete them; keep filtering tiny corner logos.
      const isTextlessPage = text.length < 90;
      const emittedImgBoxesOnPage: AnchorBBoxJson[] = [];
      imgs.forEach((ib, idx) => {
        if (fullImgs.length > 0 && isSmallCornerOrEdgeBadge(ib)) return;
        const isMainHeroOnTextlessPage = isTextlessPage && isHeroPhotoOnTextlessPage(ib);
        if (!isMainHeroOnTextlessPage && isPage1CoverOrLogoFigure(pageNo, ib, '', false)) {
          return;
        }
        if (emittedScannedFigures >= MAX_SCANNED_PAGE_FIGURES) return;
        emittedScannedFigures += 1;
        emittedImgBoxesOnPage.push(ib);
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

      // hq#19: Emit significant uncaptioned vector diagrams on minimal-text pages
      // even when raster images ALSO exist on the same page (e.g. left bitmap + right vector).
      if (isTextlessPage) {
        const sigVecs = getSignificantUncaptionedVectorBoxes(vecs).filter(
          (vb) => !emittedImgBoxesOnPage.some((ib) => bboxOverlapRatioOfSmaller(vb, ib) > 0.65),
        );
        for (let vIdx = 0; vIdx < sigVecs.length; vIdx++) {
          if (emittedScannedFigures >= MAX_SCANNED_PAGE_FIGURES) break;
          emittedScannedFigures += 1;
          const vb = sigVecs[vIdx]!;
          const caption = text
            ? `Page ${pageNo}: ${text.slice(0, 180)}`
            : `Vector Diagram #${vIdx + 1} on Page ${pageNo}`;
          blocks.push({
            pageNo,
            kind: 'figure',
            sectionTitle: 'Visual Content',
            locator: `Page ${pageNo} · Figure #${emittedImgBoxesOnPage.length + vIdx + 1}`,
            bbox: vb,
            rawText: caption,
            structuredPayload: {
              figureCaption: caption,
              parserProvenance: 'builtin_local',
            },
          });
        }
      }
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
      extracted.pagesVectorBoxes,
      extracted.pagesFullPageImageBoxes,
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

import http from 'node:http';
import https from 'node:https';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { SourceAnchorKind } from '../../src/domain/data';
import type {
  AnchorBBoxJson, AnchorStructuredPayloadJson, CliHarnessId, CliHarnessStatus,
  HealthResponse, ParserAcceleratorMode, ParserServiceChannels, ParserServiceStatus,
} from '../../src/domain/apiTypes';
import { harnessIdForProviderKind, isCliProviderKind, type CliHarnessOptions } from '../providers/cliHarnessRegistry';
import { ModelNotConfiguredError } from '../skills/types';
import { bboxesOverlapSignificantly, deduplicatePageFigureBlocks } from './figureDedup';
import {
  deriveHostCliVisionStatus, parsePdfWithHostCliVision, probeHostCliVisionRaw,
  type HostCliVisionParseOptions, type HostCliVisionRawProbe, type HostCliVisionStatus,
} from './hostCliVisionParser';
import { getLocalVlmStatus, parsePdfWithLocalVlm, type LocalVlmParseOptions } from './localVlmParser';
import {
  GeminiModalityParseSchema, GeminiNativeModalityParser, inferSourceModality, normalizeBBox0To100,
  type GeminiModalityParsePayload, type ModalityParseInput, type ModalityParseResult,
  type ModalityParserAdapter, type ModalityParserContext, type ModalityParserDescriptor,
  type ParsedAnchorDraft, type PdfExtractionStats,
} from './modalityParser';
import {
  BOILERPLATE_HEADER_FOOTER_RE, DISABLED_PARSER_VALUES, EQUATION_TRAILER_RE, EXPLICIT_FIGURE_NUM_RE,
  FIGURE_CAPTION_RE, TABLE_CAPTION_RE, clampPct, convertHtmlTableToMarkdown, isPage1CoverOrLogoFigure,
  isValidFormulaExpression, redactSecret, runWithConcurrency, sanitizeControlChars,
} from './parserShared';
import { detectAvailablePdfRenderers } from './pdfPageRenderer';

export { convertHtmlTableToMarkdown, isPage1CoverOrLogoFigure, isValidFormulaExpression };

type EnvMap = Record<string, string | undefined>;
type Box = AnchorBBoxJson;
type Boxes = ReadonlyArray<Box>;
type PdfLines = ReadonlyArray<PositionedPdfLine>;
type LayoutBlocks = ReadonlyArray<PPStructureLayoutBlock>;
const PP_PROV = { parserProvenance: 'pp_structure_v3_docker' } as const;
const LOCAL_PROV = { parserProvenance: 'builtin_local' } as const;
export interface PositionedPdfSpan { text: string; x: number; y: number; w: number; h: number; fontSize: number }
export interface PositionedPdfLine { pageNo: number; text: string; x: number; y: number; w: number; h: number; fontSize: number; spans: PositionedPdfSpan[] }
export interface PPStructureLayoutBlock { pageNo: number; kind: SourceAnchorKind; sectionTitle: string | null;
  locator: string; bbox: Box | null; rawText: string; structuredPayload: AnchorStructuredPayloadJson | null }

const TARGET_PROSE_MIN_CHARS = 480;
const TARGET_PROSE_MAX_CHARS = 1120;

const SECTION_HEADING_RE =
  /^(?:abstract|introduction|background|related\s+works?|methodology|methods?|materials?\s+and\s+methods?|preliminar(?:y|ies)|framework|model(?:ing)?|architecture|study\s+area(?:\s+and\s+data)?|datasets?|data(?:\s+collection|\s+preprocessing)?|experiments?(?:\s+and\s+results?)?|results?(?:\s+and\s+discussion)?|evaluation|ablation\s+stud(?:y|ies)|case\s+stud(?:y|ies)|discussion|limitations?|conclusions?(?:\s+and\s+future\s+work)?|appendix(?:\s+[a-z0-9]+)?|摘\s*要|引\s*言|研究方法|实验(?:结果|与分析)?|讨论|结论)$/i;
const NUMBERED_HEADING_RE =
  /^(?:(?:section\s+)?(\d{1,2}(?:\.\d{1,2}){0,3})\.?|[IVX]{1,4}\.)\s+([A-Z\u4E00-\u9FFF][^\n]{1,88})$/;
const REFERENCES_HEADING_RE = /^(?:(?:\d{1,2}\.?\s+)?(?:references|bibliography|works\s+cited)|参考文献)$/i;
const PROSE_CAPTION_REF_VERB_RE =
  /^(?:summarizes|summarise[sd]?|shows?|presents?|lists?|compares?|reports?|illustrates?|depicts?|demonstrates?|describes?|provides?|gives?|contains?|displays?|indicates?|reveals?|outlines?|details?|evaluates?|is|are|was|were|has|have|can|may|will|in|on|of|for|from|with|and|or|to|at|by)\b/i;
const MATH_SYMBOL_RE = /[=∑∏∫√±×÷∈∉⊂⊆∪∩≈≠≤≥∞∂∇⊕⊗⊤⊥⟨⟩α-ωΑ-Ω]|\\[a-zA-Z]{2,}/g;
const ACADEMIC_NOISE_FRAGMENT_RE =
  /^(?:(?:[A-Z]\.\s*){1,5}|©\s*\d{4}.*|\(c\)\s*\d{4}.*|all\s+rights\s+reserved\.?|corresponding\s+authors?\b.*|e-?mail\s+address(?:es)?\s*:.*|available\s+online\b.*|contents\s+lists\s+available\b.*|journal\s+homepage\b.*)$/i;
const DANGLING_CAP_TAIL_RE =
  /(?:[,;:\-(]|\b(?:of|in|on|at|to|for|with|from|by|across|between|under|over|during|through|into|and|or|the|a|an|that|which|as))$/i;
const SENTENCE_END_WITH_CITATION_RE = /[.!?。！？](?:\s*(?:\[\d+(?:[\s,\-–]+\d+)*\]|\(\d+\)|[*†‡§]))*$/;
const NUMERIC_TICK_RE = /^[\d.,%\-+×÷/°\s()]+$/;
const CJK_END_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]$/;
const CJK_START_RE = /^[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
const IS_CAPTION_LINE = (t: string) => FIGURE_CAPTION_RE.test(t) || TABLE_CAPTION_RE.test(t);

export const sanitizePdfTextSpan = sanitizeControlChars;

function unionBBox(boxes: ReadonlyArray<Box | null | undefined>): Box | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of boxes) {
    if (!b || b.w <= 0 || b.h <= 0) continue;
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  return Number.isFinite(minX) && maxX > minX && maxY > minY
    ? normalizeBBox0To100({ x: minX, y: minY, w: maxX - minX, h: maxY - minY })
    : null;
}

const lineToBox = (l: Pick<PositionedPdfLine, 'x' | 'y' | 'w' | 'h'>): Box => ({ x: l.x, y: l.y, w: l.w, h: l.h });
const xOverlap = (a: Box, b: Box) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
const yOverlap = (a: Box, b: Box) => Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
const bboxOverlapRatioOfSmaller = (a: Box, b: Box) => {
  const xo = xOverlap(a, b), yo = yOverlap(a, b);
  return xo > 0 && yo > 0 ? (xo * yo) / Math.max(1e-6, Math.min(a.w * a.h, b.w * b.h)) : 0;
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function matchAcademicCaptionLine(
  kind: 'table' | 'figure',
  line: PositionedPdfLine,
  nextLine: PositionedPdfLine | undefined,
): { num: string; consumesNextLineAsTitle: boolean } | null {
  const m = (kind === 'table' ? TABLE_CAPTION_RE : FIGURE_CAPTION_RE).exec(line.text.trim());
  if (!m) return null;
  const num = m[1]!;
  const rawRest = (m[2] ?? '').trim();
  if (rawRest === '' || rawRest === '.' || rawRest === ':' || rawRest === '：') {
    if (!nextLine) return null;
    const nxt = nextLine.text.trim();
    if (nextLine.y - (line.y + line.h) > 3.6 || nxt.length < 6 || IS_CAPTION_LINE(nxt) || !/^[A-Z0-9\u4E00-\u9FFF“"‘'（(]/.test(nxt) || PROSE_CAPTION_REF_VERB_RE.test(nxt)) {
      return null;
    }
    return { num, consumesNextLineAsTitle: true };
  }
  if (/^[:：.。、\-–—]\s*\S+/.test(rawRest)) {
    return PROSE_CAPTION_REF_VERB_RE.test(rawRest.replace(/^[:：.。、\-–—]\s*/, '')) ? null : { num, consumesNextLineAsTitle: false };
  }
  return rawRest.length >= 4 && /^[A-Z\u4E00-\u9FFF]/.test(rawRest) && !PROSE_CAPTION_REF_VERB_RE.test(rawRest)
    ? { num, consumesNextLineAsTitle: false }
    : null;
}

export function assemblePositionedLines(pageNo: number, spans: ReadonlyArray<PositionedPdfSpan>): PositionedPdfLine[] {
  const clean = spans.map((s) => ({ ...s, text: sanitizePdfTextSpan(s.text) })).filter((s) => s.text.trim().length > 0 && s.w >= 0 && s.h >= 0);
  if (clean.length === 0) return [];
  const sorted = [...clean].sort((a, b) => (Math.abs(a.y - b.y) <= Math.max(0.45, Math.min(a.h, b.h) * 0.5) ? a.x - b.x : a.y - b.y));
  const rawBuckets: PositionedPdfSpan[][] = [];

  for (let sIdx = 0; sIdx < sorted.length; sIdx++) {
    const span = sorted[sIdx]!;
    let placed = false;
    for (let i = rawBuckets.length - 1; i >= Math.max(0, rawBuckets.length - 4); i--) {
      const bucket = rawBuckets[i]!;
      const ref = bucket[0]!;
      const yTol = Math.max(0.48, Math.min(ref.h, span.h) * 0.58);
      if (Math.abs(span.y - ref.y) > yTol) continue;
      const lastInBucket = [...bucket].sort((a, b) => a.x - b.x).at(-1)!;
      const rightEdge = lastInBucket.x + lastInBucket.w;
      const gap = span.x - rightEdge;
      const bucketText = bucket.map((s) => s.text).join(' ').trim();
      const spanTrim = span.text.trim();
      const nextSpan = sorted[sIdx + 1];
      const lookahead = nextSpan && Math.abs(nextSpan.y - span.y) <= yTol && nextSpan.x - (span.x + span.w) <= 2.5
        ? `${spanTrim} ${nextSpan.text.trim()}`
        : spanTrim;
      const capHeadRe = /^(?:fig(?:ure)?|table|图|表)\s*\.?\s*\d+/i;
      const bucketStartsCap = capHeadRe.test(bucketText);
      const startsNewCap = capHeadRe.test(spanTrim) || capHeadRe.test(lookahead);
      const minCapGap = Math.max(0.7, Math.min(ref.h, span.h) * 0.48);
      const rowSpanCount = sorted.filter((s) => Math.abs(s.y - ref.y) <= yTol).length;
      const twoColBodyOrAxis = rowSpanCount === 2 && ((rightEdge >= 32 && span.w >= 16) || (bucketText.length >= 6 && bucketText.toLowerCase() === spanTrim.toLowerCase()));
      const crossesGutter =
        (bucketStartsCap && startsNewCap && gap >= minCapGap) ||
        (gap >= 2.2 && startsNewCap) ||
        (twoColBodyOrAxis && rightEdge <= 56 && span.x >= 38 && gap >= Math.max(3.5, Math.min(ref.h, span.h) * 2.2));
      if (!crossesGutter) {
        bucket.push(span);
        placed = true;
        break;
      }
    }
    if (!placed) rawBuckets.push([span]);
  }

  return rawBuckets
    .map((bucket) => {
      const ordered = [...bucket].sort((a, b) => a.x - b.x);
      let text = '';
      for (let i = 0; i < ordered.length; i++) {
        const cur = ordered[i]!;
        if (i > 0) {
          const prev = ordered[i - 1]!;
          const cjk = CJK_END_RE.test(text) && CJK_START_RE.test(cur.text);
          const threshold = cjk ? Math.max(1.85, cur.h * 0.95) : Math.max(0.22, cur.h * 0.16);
          if (cur.x - (prev.x + prev.w) > threshold && !text.endsWith(' ') && !cur.text.startsWith(' ')) text += ' ';
        }
        text += cur.text;
      }
      const norm = text.replace(/\s+/g, ' ').trim();
      if (!norm) return null;
      const minX = Math.min(...ordered.map((s) => s.x));
      const minY = Math.min(...ordered.map((s) => s.y));
      const maxX = Math.max(...ordered.map((s) => s.x + Math.max(0.4, s.w)));
      const maxY = Math.max(...ordered.map((s) => s.y + Math.max(0.6, s.h)));
      const avgFont = ordered.reduce((acc, s) => acc + s.fontSize, 0) / Math.max(1, ordered.length);
      return { pageNo, text: norm, x: clampPct(minX), y: clampPct(minY), w: clampPct(maxX - minX), h: clampPct(maxY - minY), fontSize: avgFont, spans: ordered };
    })
    .filter((ln): ln is PositionedPdfLine => ln !== null)
    .sort((a, b) => (Math.abs(a.y - b.y) <= 0.4 ? a.x - b.x : a.y - b.y));
}

function isCaptionContinuationAligned(baseLine: Pick<PositionedPdfLine, 'x' | 'w'>, nextLine: Pick<PositionedPdfLine, 'x' | 'w'>): boolean {
  const horizOv = xOverlap(
    { x: baseLine.x, y: 0, w: baseLine.w, h: 1 },
    { x: nextLine.x, y: 0, w: nextLine.w, h: 1 },
  );
  return Math.abs(nextLine.x - baseLine.x) <= 4.0 || (Math.abs(nextLine.x + nextLine.w / 2 - (baseLine.x + baseLine.w / 2)) <= 5.5 && horizOv > 0);
}

export function orderPageLinesByXYCut(lines: PdfLines): Array<{ zone: 'full' | 'left' | 'right'; lines: PositionedPdfLine[] }> {
  const ordered = [...lines].sort((a, b) => (Math.abs(a.y - b.y) <= 0.4 ? a.x - b.x : a.y - b.y));
  const protectedCap = new Set<PositionedPdfLine>();
  for (let i = 0; i < ordered.length; i++) {
    const base = ordered[i]!;
    if (!IS_CAPTION_LINE(base.text.trim())) continue;
    protectedCap.add(base);
    let prev = base;
    for (let k = i + 1, added = 0; k < ordered.length && added < 5; k++) {
      const nxt = ordered[k]!;
      const nt = nxt.text.trim();
      if (!nt) continue;
      const lineGap = nxt.y - (prev.y + prev.h);
      if (xOverlap(lineToBox(base), lineToBox(nxt)) <= 0) {
        if (lineGap > Math.max(3.5, prev.h * 2.5)) break;
        continue;
      }
      if (lineGap > Math.max(2.2, prev.h * 1.45) || Math.abs(nxt.fontSize - base.fontSize) > 0.6 || !isCaptionContinuationAligned(base, nxt) || IS_CAPTION_LINE(nt)) break;
      protectedCap.add(nxt);
      prev = nxt;
      added += 1;
    }
  }

  const filtered = lines.filter((ln) => {
    const prot = protectedCap.has(ln);
    if ((ln.y < 4.5 || ln.y + ln.h > 94.5) && !prot && (ln.text.length < 95 || BOILERPLATE_HEADER_FOOTER_RE.test(ln.text))) return false;
    return !(BOILERPLATE_HEADER_FOOTER_RE.test(ln.text) && ln.y < 14 && !prot);
  });
  if (filtered.length === 0) return [];

  const segments: Array<{ zone: 'full' | 'left' | 'right'; lines: PositionedPdfLine[] }> = [];
  let pendingBand: PositionedPdfLine[] = [];
  const pushFull = (items: PositionedPdfLine[]) => {
    if (segments.at(-1)?.zone === 'full') segments.at(-1)!.lines.push(...items);
    else segments.push({ zone: 'full', lines: items });
  };
  const flushBand = () => {
    if (pendingBand.length === 0) return;
    let splitX = 50, bestGutterW = 0;
    const intervals = pendingBand.map((ln) => [ln.x, ln.x + ln.w] as const);
    for (let cx = 30; cx <= 70; cx += 0.5) {
      let crossed = false, maxLeft = 0, minRight = 100;
      for (const [lx, rx] of intervals) {
        if (lx < cx && rx > cx) {
          crossed = true;
          break;
        }
        if (rx <= cx && rx > maxLeft) maxLeft = rx;
        if (lx >= cx && lx < minRight) minRight = lx;
      }
      if (!crossed && maxLeft > 0 && minRight < 100 && minRight - maxLeft > bestGutterW) {
        bestGutterW = minRight - maxLeft;
        splitX = (maxLeft + minRight) / 2;
      }
    }
    const leftCol = pendingBand.filter((ln) => ln.x + ln.w <= splitX + 1.5 && ln.x < splitX - 1.5);
    const rightCol = pendingBand.filter((ln) => ln.x >= splitX - 1.5);
    const ambiguous = pendingBand.filter((ln) => !leftCol.includes(ln) && !rightCol.includes(ln));
    if (leftCol.length >= 2 && rightCol.length >= 2) {
      for (const amb of ambiguous) (amb.x + amb.w / 2 < splitX ? leftCol : rightCol).push(amb);
      leftCol.sort((a, b) => a.y - b.y);
      rightCol.sort((a, b) => a.y - b.y);
      segments.push({ zone: 'left', lines: leftCol }, { zone: 'right', lines: rightCol });
    } else {
      pushFull([...pendingBand].sort((a, b) => (Math.abs(a.y - b.y) <= 0.4 ? a.x - b.x : a.y - b.y)));
    }
    pendingBand = [];
  };

  for (const ln of filtered) {
    if (ln.w >= 54 || (ln.x < 44 && ln.x + ln.w > 56 && ln.w >= 26)) {
      flushBand();
      pushFull([ln]);
    } else {
      pendingBand.push(ln);
    }
  }
  flushBand();
  return segments;
}

function formatPipeTable(rows: string[][], colCount: number): string {
  const header = `| ${rows[0]!.map((c, i) => (c && c !== '—' ? c : `Col ${i + 1}`)).join(' | ')} |`;
  const sep = `| ${new Array<string>(colCount).fill('---').join(' | ')} |`;
  return [header, sep, ...rows.slice(1).map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function reconstructMarkdownTableFromLines(captionLine: string, gridLines: PdfLines): string {
  const nonCap = gridLines.filter((ln) => ln.text.trim().length > 0 && !TABLE_CAPTION_RE.test(ln.text.trim()));
  if (nonCap.length === 0) return '';
  const multiSpan = nonCap.filter((ln) => ln.spans.length >= 2);
  const delimitedRows = nonCap
    .map((ln) => ln.text.trim().split(/\t+|\s{2,}/).map((c) => c.trim().replace(/\|/g, '\\|')).filter(Boolean))
    .filter((cells) => cells.length >= 2);

  const buildFromDelimited = () => {
    const colCount = Math.min(8, Math.max(...delimitedRows.map((r) => r.length)));
    const norm = delimitedRows.slice(0, 38).map((r) => {
      const p = r.slice(0, colCount);
      while (p.length < colCount) p.push('—');
      return p;
    });
    return formatPipeTable(norm, colCount);
  };
  const buildSingleCol = () => {
    const rows = nonCap.slice(0, 32).map((l) => l.text.trim().replace(/\|/g, '\\|'));
    return rows.length === 0 ? '' : [`| ${captionLine.replace(/\|/g, '\\|').slice(0, 90) || 'Table Row'} |`, '| --- |', ...rows.map((r) => `| ${r} |`)].join('\n');
  };

  if (multiSpan.length === 0) {
    if (delimitedRows.length >= 1) return buildFromDelimited();
    const kvRows: Array<[string, string]> = [];
    for (const ln of nonCap.slice(0, 32)) {
      const txt = ln.text.trim();
      const m = /^([^:：]{2,48})[:：]\s*(.+)$/.exec(txt) ?? /^(.{2,48}?)\s+([+-]?\d[\d.,%\s/]*)$/.exec(txt);
      if (m) kvRows.push([m[1]!.trim().replace(/\|/g, '\\|'), m[2]!.trim().replace(/\|/g, '\\|')]);
    }
    if (kvRows.length >= 2) return ['| Item | Value |', '| --- | --- |', ...kvRows.map(([k, v]) => `| ${k} | ${v} |`)].join('\n');
    return nonCap.length >= 2 ? buildSingleCol() : '';
  }

  const xStarts = multiSpan.flatMap((ln) => ln.spans.filter((sp) => sp.text.trim()).map((sp) => sp.x)).sort((a, b) => a - b);
  const colAnchors: number[] = [];
  for (const x of xStarts) {
    if (colAnchors.length === 0 || x - colAnchors.at(-1)! > 5.5) colAnchors.push(x);
  }
  const cols = colAnchors.slice(0, 8);
  if (cols.length < 2) return delimitedRows.length >= 1 ? buildFromDelimited() : buildSingleCol();

  const tableRows: string[][] = [];
  for (const ln of nonCap.slice(0, 38)) {
    const row = new Array<string>(cols.length).fill('');
    for (const sp of ln.spans) {
      const txt = sp.text.trim().replace(/\|/g, '\\|');
      if (!txt) continue;
      let bestCol = 0, bestDist = Infinity;
      for (let c = 0; c < cols.length; c++) {
        const d = Math.abs(sp.x - cols[c]!);
        if (d < bestDist) {
          bestDist = d;
          bestCol = c;
        }
      }
      row[bestCol] = row[bestCol] ? `${row[bestCol]} ${txt}` : txt;
    }
    if (row.some((c) => c.length > 0)) tableRows.push(row.map((c) => c || '—'));
  }
  return tableRows.length === 0 ? '' : formatPipeTable(tableRows, cols.length);
}

function isLikelyHeadingLine(ln: PositionedPdfLine, bodyFontMedian: number): { heading: string } | null {
  const t = ln.text.trim();
  if (t.length < 3 || t.length > 105 || /[.;:,]$/.test(t) || IS_CAPTION_LINE(t)) return null;
  if (SECTION_HEADING_RE.test(t)) return { heading: t };
  const numMatch = NUMBERED_HEADING_RE.exec(t);
  if (numMatch) {
    const titlePart = numMatch[2]!.trim();
    if (!/^\d/.test(titlePart) && titlePart.split(/\s+/).length <= 14) return { heading: `${numMatch[1]} ${titlePart}` };
  }
  return bodyFontMedian > 0 && ln.fontSize >= bodyFontMedian * 1.16 && t.split(/\s+/).length <= 14 && /^[A-Z0-9\u4E00-\u9FFF]/.test(t)
    ? { heading: t }
    : null;
}

function isLikelyDisplayFormulaLine(ln: PositionedPdfLine): { eqNo: string | null } | null {
  const t = ln.text.trim();
  if (t.length < 4 || t.length > 180 || IS_CAPTION_LINE(t) || !isValidFormulaExpression(t)) return null;
  const eqMatch = EQUATION_TRAILER_RE.exec(t);
  const mathHits = (t.match(MATH_SYMBOL_RE) ?? []).length;
  if (eqMatch && t.length <= 150) {
    const body = t.slice(0, -eqMatch[0].length).trim();
    if (mathHits >= 1 || /[=≈≠≤≥^_]/.test(body) || /(?:[A-Za-z0-9)]\s*[+*/]\s*[A-Za-z0-9(])/.test(body)) {
      return { eqNo: eqMatch[1]! };
    }
  }
  return mathHits >= 3 && t.split(/\s+/).length <= 24 && !/\b(?:https?:|doi:|fig\.|table)\b/i.test(t) ? { eqNo: null } : null;
}

function joinPdfProseStrings(parts: ReadonlyArray<string>): string {
  let acc = '';
  for (const raw of parts) {
    const seg = raw.trim();
    if (!seg) continue;
    if (!acc) acc = seg;
    else if (acc.endsWith('-') && /^[a-z]/.test(seg)) acc = `${acc.slice(0, -1)}${seg}`;
    else acc = CJK_END_RE.test(acc) && CJK_START_RE.test(seg) ? `${acc}${seg}` : `${acc} ${seg}`;
  }
  return acc.replace(/\s+/g, ' ').trim();
}

function formatCoalescedProseLocator(startPage: number, endPage: number, sectionTitle: string | null, fallbackLocator: string): string {
  const cleanSection = sectionTitle?.trim() || '';
  if (!cleanSection && startPage === endPage) return fallbackLocator;
  const pagePart = startPage === endPage ? `Page ${startPage}` : `Pages ${startPage}–${endPage}`;
  return cleanSection ? `${pagePart} · ${cleanSection.slice(0, 52)}` : pagePart;
}

export function coalesceAcademicProseBlocks(blocks: LayoutBlocks): PPStructureLayoutBlock[] {
  if (blocks.length === 0) return [];
  type WithEnd = PPStructureLayoutBlock & { endPageNo: number };
  const mergeInto = (target: WithEnd, add: WithEnd, first: boolean) => {
    const startP = first ? target.pageNo : add.pageNo;
    const endP = Math.max(target.endPageNo, add.endPageNo);
    const sec = (first ? target.sectionTitle : add.sectionTitle) || (first ? add.sectionTitle : target.sectionTitle);
    const rawText = first ? joinPdfProseStrings([target.rawText, add.rawText]) : joinPdfProseStrings([add.rawText, target.rawText]);
    const bbox = target.pageNo === add.pageNo ? unionBBox([target.bbox, add.bbox]) : (first ? target.bbox : add.bbox);
    return {
      ...target,
      pageNo: startP,
      endPageNo: endP,
      sectionTitle: sec,
      bbox,
      rawText,
      locator: formatCoalescedProseLocator(startP, endP, sec, first ? target.locator : add.locator),
    };
  };

  const cleaned: WithEnd[] = [];
  for (const b of blocks) {
    if (b.kind !== 'paragraph') {
      cleaned.push({ ...b, endPageNo: b.pageNo });
      continue;
    }
    const text = b.rawText.replace(/\s+/g, ' ').trim();
    if (!text || ACADEMIC_NOISE_FRAGMENT_RE.test(text)) continue;
    if (!/[\u4E00-\u9FFF]/.test(text) && blocks.length > 1 && text.length < 48 && !/[.!?]$/.test(text)) continue;
    cleaned.push({ ...b, rawText: text, endPageNo: b.pageNo });
  }
  if (cleaned.length <= 1) return cleaned.map(({ endPageNo: _e, ...rest }) => rest);

  const merged: WithEnd[] = [];
  for (const blk of cleaned) {
    const prev = merged.at(-1);
    if (!prev || prev.kind !== 'paragraph' || blk.kind !== 'paragraph') {
      merged.push({ ...blk });
      continue;
    }
    const pageGap = Math.abs(blk.pageNo - prev.endPageNo);
    const combLen = prev.rawText.length + 1 + blk.rawText.length;
    const isCont = pageGap <= 1 && (/^[a-z,;)\]]/.test(blk.rawText) || !/[.!?。！？"”)\]]$/.test(prev.rawText)) && combLen <= 1780;
    const sameSec = Boolean(prev.sectionTitle && blk.sectionTitle) && prev.sectionTitle === blk.sectionTitle;
    const sameUnsecPage = !prev.sectionTitle && !blk.sectionTitle && prev.endPageNo === blk.pageNo;
    const isSame = pageGap <= 1 && (sameSec || sameUnsecPage) && combLen <= 1560 && (prev.rawText.length < 560 || blk.rawText.length < 440 || combLen <= 1360);
    if (isCont || isSame) merged[merged.length - 1] = mergeInto(prev, blk, true);
    else merged.push({ ...blk });
  }

  const absorbed: WithEnd[] = [];
  for (let i = 0; i < merged.length; i++) {
    const curr = merged[i]!;
    if (curr.kind !== 'paragraph') {
      absorbed.push(curr);
      continue;
    }
    const hasCjk = /[\u4E00-\u9FFF]/.test(curr.rawText);
    if (!(hasCjk ? curr.rawText.length < 75 : curr.rawText.length < 220)) {
      absorbed.push(curr);
      continue;
    }
    const prev = absorbed.at(-1), next = merged[i + 1];
    const canAttach = (a: WithEnd, b: WithEnd) =>
      a.kind === 'paragraph' && Math.abs(b.pageNo - a.endPageNo) <= 1 && (a.sectionTitle === b.sectionTitle || a.endPageNo === b.pageNo) && a.rawText.length + 1 + b.rawText.length <= 1900;
    if (prev && canAttach(prev, curr)) absorbed[absorbed.length - 1] = mergeInto(prev, curr, true);
    else if (next && canAttach({ ...curr, endPageNo: next.pageNo }, next) && next.kind === 'paragraph') merged[i + 1] = mergeInto(next, curr, false);
    else if (!hasCjk && curr.rawText.length < 65 && (absorbed.length > 0 || i + 1 < merged.length)) continue;
    else absorbed.push(curr);
  }
  return absorbed.map(({ endPageNo: _e, ...rest }) => rest);
}

function isLineInsideVisualBox(line: PositionedPdfLine, visualBoxes: Boxes): boolean {
  const midX = line.x + line.w / 2, midY = line.y + line.h / 2;
  return visualBoxes.some((b) => midX >= b.x - 1 && midX <= b.x + b.w + 1 && midY >= b.y - 1 && midY <= b.y + b.h + 1);
}

function isCategoricalTickRow(line: PositionedPdfLine, visualBoxes: Boxes, maxFont?: number): boolean {
  const t = line.text.trim();
  if (!t || /[!?。！？,;:]/.test(t) || (maxFont && maxFont > 0 && line.fontSize > 0 && line.fontSize > maxFont + 0.35)) return false;
  const tokens = line.spans.length >= 3 && line.spans.every((s) => s.text.trim().length <= 12)
    ? line.spans.map((s) => s.text.trim()).filter(Boolean)
    : t.split(/\s+/).filter(Boolean);
  if (tokens.length < 3 || tokens.length > 12) return false;
  if (!tokens.every((tok) => {
    const c = tok.replace(/\.$/, '');
    return tok.length <= 12 && c.length > 0 && c.length <= 10;
  })) return false;
  if (t.includes('.')) {
    const dotted = tokens.filter((tok) => tok.includes('.'));
    if (!dotted.every((tok) => /^\d+\.\d+%?$/.test(tok)) && !(dotted.length >= 2 && dotted.every((tok) => /^[A-Za-z][A-Za-z0-9]{0,4}\.$/.test(tok) || /^\d+\.\d+%?$/.test(tok)))) {
      return false;
    }
  }
  return visualBoxes.some((b) => {
    if (xOverlap(b, lineToBox(line)) < Math.min(8, line.w * 0.5)) return false;
    const db = line.y - (b.y + b.h), da = b.y - (line.y + line.h);
    return (db >= -0.8 && db <= 4.0) || (da >= -0.8 && da <= 4.0);
  });
}

function isLineNearVisualEdge(line: PositionedPdfLine, visualBoxes: Boxes): boolean {
  const t = line.text.trim();
  if (!t || t.length > 60 || /[.!?。！？]$/.test(t)) return false;
  return visualBoxes.some((b) => {
    if (xOverlap(b, lineToBox(line)) < Math.min(4, line.w * 0.4)) return false;
    const db = line.y - (b.y + b.h), da = b.y - (line.y + line.h);
    return (db >= -0.8 && db <= 5.5) || (da >= -0.8 && da <= 5.5);
  });
}

function computeCleanBodyFontMedian(
  pagesLines: ReadonlyArray<PdfLines>,
  pagesImageBoxes?: ReadonlyArray<Boxes>,
  pagesVectorBoxes?: ReadonlyArray<Boxes>,
): number {
  const prose: number[] = [], all: number[] = [];
  for (let p = 0; p < pagesLines.length; p++) {
    const pLines = pagesLines[p]!;
    const visuals = [...(pagesImageBoxes?.[p] ?? []), ...(pagesVectorBoxes?.[p] ?? [])];
    let skipCap = 0;
    for (let i = 0; i < pLines.length; i++) {
      const ln = pLines[i]!;
      if (ln.fontSize <= 0) continue;
      all.push(ln.fontSize);
      const t = ln.text.trim();
      if (!t) continue;
      if (IS_CAPTION_LINE(t)) {
        skipCap = 2;
        continue;
      }
      if (skipCap > 0) {
        const prev = pLines[i - 1];
        if (prev && ln.y - (prev.y + prev.h) <= 2.4 && Math.abs(ln.fontSize - prev.fontSize) <= 0.35) {
          skipCap -= 1;
          continue;
        }
        skipCap = 0;
      }
      if (NUMERIC_TICK_RE.test(t) || isLineInsideVisualBox(ln, visuals) || isCategoricalTickRow(ln, visuals) || isLineNearVisualEdge(ln, visuals)) continue;
      prose.push(ln.fontSize);
    }
  }
  return median(prose) || median(all) || 9.5;
}

function partitionFullPageAndForegroundImages(
  pageLines: PdfLines,
  imgBoxes: Boxes,
  fullCandidates: Boxes,
): { trueFullImgs: Box[]; foregroundImgs: Box[] } {
  const sub = pageLines.filter((l) => l.text.trim().length > 0 && l.y >= 4.0 && l.y + l.h <= 96.0);
  const trueFullImgs: Box[] = [];
  const foregroundImgs: Box[] = [...imgBoxes];
  for (const cand of fullCandidates) {
    if ((cand.w >= 96 && cand.h >= 96) || sub.length === 0) {
      trueFullImgs.push(cand);
      continue;
    }
    const covered = sub.filter((l) => {
      const mx = l.x + l.w / 2, my = l.y + l.h / 2;
      return mx >= cand.x && mx <= cand.x + cand.w && my >= cand.y && my <= cand.y + cand.h;
    }).length;
    (covered >= Math.ceil(sub.length * 0.5) ? trueFullImgs : foregroundImgs).push(cand);
  }
  return { trueFullImgs, foregroundImgs };
}

const isSmallCornerOrEdgeBadge = (bbox: Box) =>
  bbox.w * bbox.h < 200 || (bbox.w < 24 && bbox.h < 24 && (bbox.y < 14 || bbox.y + bbox.h > 86) && (bbox.x < 18 || bbox.x + bbox.w > 82));
const isHeroPhotoOnTextlessPage = (bbox: Box) => (bbox.w >= 25 && bbox.h >= 20) || bbox.w * bbox.h >= 1000;
const getSignificantUncaptionedVectorBoxes = (boxes: Boxes, claimed?: ReadonlySet<number>) =>
  boxes.filter((vb, idx) => !claimed?.has(idx) && ((vb.w >= 12 && vb.h >= 10) || vb.w * vb.h >= 180));

function isScannedOrImageSlidePage(
  pageLines: PdfLines,
  fullImgs: Boxes,
  foregroundImgs: Boxes = [],
  pageNo = 1,
  vecBoxes: Boxes = [],
): boolean {
  if (fullImgs.length === 0) return false;
  const sub = pageLines.filter((l) => l.text.trim().length > 0 && l.y >= 4.0 && l.y + l.h <= 96.0);
  const pageChars = sub.reduce((acc, l) => acc + l.text.trim().length, 0);
  const isTextless = pageChars < 90;
  if (foregroundImgs.some((ib) => ib.w >= 12 && ib.h >= 7 && !isSmallCornerOrEdgeBadge(ib) && ((isTextless && isHeroPhotoOnTextlessPage(ib)) || !isPage1CoverOrLogoFigure(pageNo, ib, '', false)))) {
    return false;
  }
  if (sub.length === 0) return true;
  const sorted = [...sub].sort((a, b) => a.y - b.y);
  const firstTrim = sorted[0]!.text.trim();
  const gaps = sorted.slice(0, -1).map((l, k) => sorted[k + 1]!.y - (l.y + l.h));
  const firstIsCap = IS_CAPTION_LINE(firstTrim);
  const isCoverTitle = sorted.length === 2 && (sorted[0]!.h >= 1.56 || sorted[1]!.h >= 1.56 || sorted[0]!.h > sorted[1]!.h * 1.05) && gaps[0]! <= 15.0;
  const looksStandaloneProse = (line: PositionedPdfLine, gapFromPrev = 0): boolean => {
    const trimmed = line.text.trim();
    if (!trimmed) return false;
    const firstWord = trimmed.split(/\s+/)[0] ?? '';
    const notLower = !/^[a-z]/.test(trimmed) || /[a-z][A-Z]/.test(firstWord);
    if (firstIsCap) {
      if (gapFromPrev > Math.max(2.8, line.h * 2.2) && isCompleteSentenceProseLine(trimmed, undefined, line)) return true;
      return line.h < 1.56 && trimmed.length >= 45 && notLower;
    }
    if (line.h >= 1.56 || (isCoverTitle && !/[.!?。！？]$/.test(trimmed))) return false;
    return isCompleteSentenceProseLine(trimmed, undefined, line) || (!isCoverTitle && trimmed.length >= 45 && notLower);
  };

  let hasParaGap = false;
  if (gaps.length >= 2) {
    for (let k = 1; k < sorted.length; k++) {
      const tail = sorted.slice(k);
      const prevComplete = !DANGLING_CAP_TAIL_RE.test(sorted[k - 1]!.text.trim());
      if (tail.length > 1) {
        const tailMedGap = median(gaps.slice(k));
        const tailFirst = tail[0]!.text.trim();
        const notLower = !/^[a-z]/.test(tailFirst) || /[a-z][A-Z]/.test(tailFirst.split(/\s+/)[0] ?? '');
        const joined = tail.map((l) => l.text.trim()).join(' ');
        const farWrapped = firstIsCap && gaps[k - 1]! > Math.max(2.8, tail[0]!.h * 2.2) && buildLogicalProseLineGroups(tail).some((g) => isCompleteSentenceProseLine(joinPdfProseStrings(g.map((l) => l.text))));
        if (prevComplete && gaps[k - 1]! > tailMedGap + 0.25 && (farWrapped || (notLower && (joined.length >= 90 || (joined.length >= 45 && /[.!?。！？]$/.test(joined)))))) {
          hasParaGap = true;
          break;
        }
      } else if (looksStandaloneProse(tail[0]!, gaps[k - 1]!) && prevComplete) {
        if ((k >= 2 && gaps[k - 1]! > median(gaps.slice(0, k - 1)) + 0.35) || (k === 1 && gaps[0]! > Math.max(2.0, sorted[0]!.h * 1.6))) {
          hasParaGap = true;
          break;
        }
      }
    }
  } else if (gaps.length === 1 && looksStandaloneProse(sorted[1]!, gaps[0]!) && !DANGLING_CAP_TAIL_RE.test(firstTrim) && gaps[0]! > Math.max(2.0, sorted[0]!.h * 1.6)) {
    hasParaGap = true;
  }
  if (hasParaGap || (sorted.length >= 3 && /[.!?。！？]$/.test(firstTrim) && sorted[1]!.fontSize > sorted[0]!.fontSize + 0.35)) return false;

  if (firstIsCap && sorted.length <= 10 && pageChars < 600 && sorted.every((cur, idx) => idx === 0 || (cur.y - (sorted[idx - 1]!.y + sorted[idx - 1]!.h) <= Math.max(2.8, sorted[idx - 1]!.h * 1.6)
    && Math.abs(cur.fontSize - sorted[0]!.fontSize) <= 0.6 && isCaptionContinuationAligned(sorted[0]!, cur)))) {
    return vecBoxes.length === 0;
  }
  if (sub.filter((l) => l.text.trim().length >= 90).length >= 2) return false;
  return sub.length === 1 || (sub.length <= 3 && pageChars < 100) || pageChars < 90;
}

function sortPPStructureBlocks(blocks: LayoutBlocks): PPStructureLayoutBlock[] {
  return [...blocks].sort((a, b) => {
    if (a.pageNo !== b.pageNo) return a.pageNo - b.pageNo;
    const aSpan = (a.bbox?.w ?? 0) >= 54, bSpan = (b.bbox?.w ?? 0) >= 54;
    const aCol = (a.bbox?.x ?? 0) >= 47 ? 1 : 0, bCol = (b.bbox?.x ?? 0) >= 47 ? 1 : 0;
    if (!aSpan && !bSpan && aCol !== bCol) return aCol - bCol;
    return (a.bbox?.y ?? 50) - (b.bbox?.y ?? 50);
  });
}

function canContinueCaptionLine(base: PositionedPdfLine, prev: PositionedPdfLine, nxt: PositionedPdfLine, baseFont: number, bodyFont: number, distinctFont: boolean): boolean {
  if (nxt.y - (prev.y + prev.h) > Math.max(2.2, prev.h * 1.45)) return false;
  if (baseFont > 0 && nxt.fontSize > 0 && (nxt.fontSize > baseFont + 0.45 || (distinctFont && nxt.fontSize >= bodyFont - 0.25)
    || baseFont - nxt.fontSize > Math.max(0.8, baseFont * 0.12))) return false;
  return isCaptionContinuationAligned(base, nxt);
}

function makeProseBlock(pageNo: number, sectionTitle: string | null, seq: number, bbox: Box | null, rawText: string): PPStructureLayoutBlock {
  return { pageNo, kind: 'paragraph', sectionTitle, locator: `Page ${pageNo}${sectionTitle ? ` · ${sectionTitle.slice(0, 48)}` : ''} (§${seq})`, bbox, rawText, structuredPayload: null };
}

function makeFigureBlock(pageNo: number, sectionTitle: string | null, labelNum: string | number, bbox: Box, caption: string, extra?: AnchorStructuredPayloadJson): PPStructureLayoutBlock {
  return { pageNo, kind: 'figure', sectionTitle, locator: `Page ${pageNo} · Figure ${labelNum}`, bbox, rawText: caption, structuredPayload: { figureCaption: caption, ...(extra ?? {}) } };
}

export function extractPPStructureBlocksFromPages(
  pagesLines: ReadonlyArray<PdfLines>,
  pagesImageBoxes?: ReadonlyArray<Boxes>,
  pagesVectorBoxes?: ReadonlyArray<Boxes>,
  pagesFullPageImageBoxes?: ReadonlyArray<Boxes>,
): PPStructureLayoutBlock[] {
  const bodyFontMedian = computeCleanBodyFontMedian(pagesLines, pagesImageBoxes, pagesVectorBoxes);
  const structuralBlocks: PPStructureLayoutBlock[] = [];
  const visualBoxByStructuralIndex = new Map<number, Box>();
  const proseBlocks: PPStructureLayoutBlock[] = [];
  let activeSection: string | null = 'Overview & Abstract';
  let reachedReferences = false;
  let tableSeq = 0, formulaSeq = 0, figureSeq = 0, footnoteSeq = 0, sectionParaSeq = 0;

  for (let pageIdx = 0; pageIdx < pagesLines.length; pageIdx++) {
    const rawPageLines = pagesLines[pageIdx]!;
    const pageNo = rawPageLines[0]?.pageNo ?? pageIdx + 1;
    const rawVecBoxes = pagesVectorBoxes?.[pageIdx] ?? [];
    const { trueFullImgs: rawFullImgBoxes, foregroundImgs: rawImgBoxes } = partitionFullPageAndForegroundImages(
      rawPageLines,
      pagesImageBoxes?.[pageIdx] ?? [],
      pagesFullPageImageBoxes?.[pageIdx] ?? [],
    );
    const claimedImgIndices = new Set<number>();
    const claimedVecIndices = new Set<number>();
    const consumedChartLabelLines = new Set<PositionedPdfLine>();
    const pageProseEntries: Array<{ block: PPStructureLayoutBlock; lines: PositionedPdfLine[] }> = [];

    const resolveEffectiveCol = (box: Box, zone: 'full' | 'left' | 'right'): 'full' | 'left' | 'right' => {
      if (zone !== 'full') return zone;
      if (box.x + box.w <= 53.5 && box.x < 46 && box.w < 48) return 'left';
      return box.x >= 46.5 && box.w < 48 ? 'right' : 'full';
    };

    const columnCompatible = (box: Box, effCol: 'full' | 'left' | 'right') => {
      if (box.w >= 48) return true;
      return !(effCol === 'left' && box.x >= 49.5) && !(effCol === 'right' && box.x + box.w <= 50.5);
    };

    const hasBarrierLineBetween = (candBox: Box, capBox: Box, capLines: Set<PositionedPdfLine>, capFontOverride?: number): boolean => {
      const candAbove = candBox.y + candBox.h <= capBox.y + 4;
      const bandTop = (candAbove ? candBox.y + candBox.h : capBox.y + capBox.h) - 0.4;
      const bandBottom = (candAbove ? capBox.y : candBox.y) + 0.4;
      if (bandBottom <= bandTop + 1.0) return false;
      const spanL = Math.min(candBox.x, capBox.x), spanR = Math.max(candBox.x + candBox.w, capBox.x + capBox.w);
      const minOv = Math.min(12, Math.max(4, candBox.w * 0.35));
      const capFont = capFontOverride && capFontOverride > 0 ? capFontOverride : capLines.size > 0 ? Array.from(capLines)[0]!.fontSize : bodyFontMedian;
      const bandLines: PositionedPdfLine[] = [];
      for (const line of rawPageLines) {
        if (capLines.has(line) || line.y < 4.5 || line.y + line.h > 94.5) continue;
        const midY = line.y + line.h / 2;
        if (midY <= bandTop || midY >= bandBottom || Math.min(spanR, line.x + line.w) - Math.max(spanL, line.x) < minOv) continue;
        const lt = line.text.trim();
        if (!lt) continue;
        if (IS_CAPTION_LINE(lt) || isLikelyHeadingLine(line, bodyFontMedian)) return true;
        if (NUMERIC_TICK_RE.test(lt) || isCategoricalTickRow(line, [candBox], capFont)) continue;
        bandLines.push(line);
      }
      if (bandLines.length === 0) return false;
      const fontOk = (l: PositionedPdfLine) =>
        (bodyFontMedian > 0 && l.fontSize > 0 && l.fontSize < bodyFontMedian * 0.96) || (capFont > 0 && l.fontSize > 0 && l.fontSize <= capFont + 0.35);
      if (bandLines.length <= 2) {
        const candC = candBox.x + candBox.w / 2;
        const dists = bandLines.map((l) => Math.max(0, candAbove ? l.y - (candBox.y + candBox.h) : candBox.y - (l.y + l.h)));
        const allAxis = bandLines.every((l) => fontOk(l) && l.w <= candBox.w * 0.85 && Math.abs(l.x + l.w / 2 - candC) <= candBox.w * 0.3
          && !/[.!?。！？]$/.test(l.text.trim()) && l.text.trim().length <= 65);
        if (allAxis && Math.min(...dists) <= 5.5 && Math.max(...dists) <= 10.5) return false;
      }
      for (const line of bandLines) {
        const lt = line.text.trim();
        const distCand = Math.max(0, candAbove ? line.y - (candBox.y + candBox.h) : candBox.y - (line.y + line.h));
        const cx = line.x + line.w / 2;
        const stacked = rawPageLines.some((o) => {
          if (o === line || capLines.has(o) || NUMERIC_TICK_RE.test(o.text.trim()) || !o.text.trim()) return false;
          const om = o.y + o.h / 2;
          return om > bandTop && om < bandBottom && Math.abs(o.y - line.y) >= Math.max(0.9, line.h * 0.55)
            && xOverlap(lineToBox(o), lineToBox(line)) > 0 && (Math.abs(o.y - (line.y + line.h)) <= 2.4 || Math.abs(line.y - (o.y + o.h)) <= 2.4);
        });
        if (distCand <= 5.5 && cx >= candBox.x - 2 && cx <= candBox.x + candBox.w + 2 && line.w <= candBox.w + 8 && fontOk(line) && !stacked && !/[.!?。！？]$/.test(lt) && lt.length <= 65) continue;
        const distCap = Math.max(0, candAbove ? capBox.y - (line.y + line.h) : line.y - (capBox.y + capBox.h));
        if (!candAbove && distCap <= 2.2 && line.fontSize > 0 && capFont > 0 && line.fontSize <= capFont + 0.3 && isCaptionContinuationAligned(capBox, line)) continue;
        if (lt.length >= 12) return true;
      }
      return false;
    };

    const unclaimedVisuals = () => [
      ...rawImgBoxes.map((box, idx) => ({ kind: 'image' as const, idx, box })).filter((c) => !claimedImgIndices.has(c.idx)),
      ...rawVecBoxes.map((box, idx) => ({ kind: 'vector' as const, idx, box })).filter((c) => !claimedVecIndices.has(c.idx)),
    ];

    const findBestVisualBox = (capBox: Box | null, capLines: Set<PositionedPdfLine>, zone: 'full' | 'left' | 'right'): Box | null => {
      if (!capBox) return null;
      const effCol = resolveEffectiveCol(capBox, zone);
      let best: { kind: 'image' | 'vector'; idx: number; box: Box } | null = null;
      let bestScore = Infinity;
      for (const cand of unclaimedVisuals()) {
        const ib = cand.box;
        if (!columnCompatible(ib, effCol)) continue;
        const ho = xOverlap(capBox, ib);
        if (ho < -8) continue;
        const gapAbove = capBox.y - (ib.y + ib.h), gapBelow = ib.y - (capBox.y + capBox.h);
        const vDist = gapAbove >= -6 && gapAbove <= 36 ? Math.max(0, gapAbove) : gapBelow >= -6 && gapBelow <= 32 ? Math.max(0, gapBelow) + 2 : Infinity;
        if (vDist === Infinity || hasBarrierLineBetween(ib, capBox, capLines)) continue;
        const score = vDist + (ho >= 2 ? 0 : ho >= 0 ? 12 : 100) + (cand.kind === 'image' ? 0 : 0.25);
        if (score < bestScore) {
          bestScore = score;
          best = cand;
        }
      }
      if (!best) return null;
      (best.kind === 'image' ? claimedImgIndices : claimedVecIndices).add(best.idx);
      return best.box;
    };

    const inferFigureBoxFromWhitespace = (capBox: Box, capLines: Set<PositionedPdfLine>, zone: 'full' | 'left' | 'right'): Box | null => {
      const narrowCentered = zone === 'full' && capBox.x > 18 && capBox.x + capBox.w < 82;
      const estL = zone === 'left' ? Math.max(4, Math.min(capBox.x, 8)) : zone === 'right' ? Math.max(50, Math.min(capBox.x, 53)) : narrowCentered ? 8 : Math.max(4, capBox.x);
      const estR = zone === 'left' ? Math.min(49, Math.max(capBox.x + capBox.w, 46)) : zone === 'right' ? Math.min(96,
        Math.max(capBox.x + capBox.w, 92)) : narrowCentered ? 92 : Math.min(96, Math.max(capBox.x + capBox.w, estL + Math.max(capBox.w, 48)));
      const estW = Math.max(12, estR - estL);
      const capBot = capBox.y + capBox.h;
      let nearAbove: number | null = null, nearBelow: number | null = null;
      for (const l of rawPageLines) {
        if (capLines.has(l) || l.y < 4.5 || l.y + l.h > 94.5 || Math.min(estR, l.x + l.w) - Math.max(estL, l.x) < 2) continue;
        const lb = l.y + l.h;
        if (lb <= capBox.y + 0.5 && (nearAbove === null || lb > nearAbove)) nearAbove = lb;
        else if (l.y >= capBot - 0.5 && (nearBelow === null || l.y < nearBelow)) nearBelow = l.y;
      }
      const aboveBound = nearAbove !== null ? nearAbove + 0.8 : 6;
      const belowBound = nearBelow !== null ? nearBelow - 0.8 : 93;
      const freeAbove = Math.max(0, capBox.y - aboveBound), freeBelow = Math.max(0, belowBound - capBot);
      if (freeAbove < 4 && freeBelow < 4) return null;
      if (freeAbove >= freeBelow) {
        const top = Math.max(aboveBound, capBox.y - 32);
        return capBox.y - top < 3 ? null : normalizeBBox0To100({ x: estL, y: top, w: Math.min(100 - estL, estW), h: capBot - top });
      }
      const bot = Math.min(belowBound, capBot + 32);
      return bot - capBot < 3 ? null : normalizeBBox0To100({ x: estL, y: capBox.y, w: Math.min(100 - estL, estW), h: bot - capBox.y });
    };

    if (isScannedOrImageSlidePage(rawPageLines, rawFullImgBoxes, rawImgBoxes, pageNo, rawVecBoxes)) {
      figureSeq += 1;
      const shortTitle = joinPdfProseStrings(rawPageLines.map((l) => l.text.trim()).filter(Boolean)).slice(0, 600);
      const caption = shortTitle ? `Page ${pageNo}: ${shortTitle}` : `Scanned Visual Page #${pageNo}`;
      visualBoxByStructuralIndex.set(structuralBlocks.length, rawFullImgBoxes[0]!);
      structuralBlocks.push(makeFigureBlock(pageNo, activeSection, `#${figureSeq}`, rawFullImgBoxes[0]!, caption));
      continue;
    }

    if (rawPageLines.length === 0 && rawImgBoxes.length === 0 && rawVecBoxes.length === 0) continue;

    for (const zone of orderPageLinesByXYCut(rawPageLines)) {
      const zLines = zone.lines;
      let proseBuf: PositionedPdfLine[] = [];
      const flushProse = () => {
        if (proseBuf.length === 0) return;
        const flushed = proseBuf.filter((l) => !consumedChartLabelLines.has(l));
        proseBuf = [];
        if (flushed.length === 0) return;
        const joined = joinPdfProseStrings(flushed.map((l) => l.text));
        if (joined.length < (/[\u4E00-\u9FFF]/.test(joined) ? 24 : 50) || reachedReferences) return;
        sectionParaSeq += 1;
        const blk = makeProseBlock(pageNo, activeSection, sectionParaSeq, unionBBox(flushed.map(lineToBox)), joined);
        proseBlocks.push(blk);
        pageProseEntries.push({ block: blk, lines: flushed });
      };

      for (let idx = 0; idx < zLines.length;) {
        const ln = zLines[idx]!;
        const trimmed = ln.text.trim();
        if (REFERENCES_HEADING_RE.test(trimmed)) {
          flushProse();
          reachedReferences = true;
          idx += 1;
          continue;
        }

        const tableHit = matchAcademicCaptionLine('table', ln, zLines[idx + 1]);
        if (tableHit) {
          flushProse();
          tableSeq += 1;
          const capLines: PositionedPdfLine[] = [ln];
          idx += 1;
          if (tableHit.consumesNextLineAsTitle && idx < zLines.length) capLines.push(zLines[idx++]!);
          if (idx < zLines.length && zLines[idx]!.y - (capLines.at(-1)!.y + capLines.at(-1)!.h) < 1.6 && zLines[idx]!.spans.length <= 2
            && !matchAcademicCaptionLine('table', zLines[idx]!, zLines[idx + 1])) {
            capLines.push(zLines[idx++]!);
          }
          const gridLines: PositionedPdfLine[] = [];
          while (idx < zLines.length && gridLines.length < 44) {
            const cand = zLines[idx]!, nextCand = zLines[idx + 1];
            const prevY = (gridLines.at(-1) ?? capLines.at(-1)!).y + (gridLines.at(-1) ?? capLines.at(-1)!).h;
            if (cand.y - prevY > 7.5 || matchAcademicCaptionLine('figure', cand, nextCand) || matchAcademicCaptionLine('table', cand, nextCand)
              || isLikelyHeadingLine(cand, bodyFontMedian) || isLikelyDisplayFormulaLine(cand)) break;
            if (cand.spans.length === 1 && nextCand && isLikelyDisplayFormulaLine(nextCand) && nextCand.y - (cand.y + cand.h) < 2.3) break;
            const consecProse = cand.spans.length === 1 && cand.w > 38 && cand.text.length > 78 && Boolean(nextCand
              && nextCand.spans.length === 1 && nextCand.w > 36 && nextCand.text.length > 65 && nextCand.y - (cand.y + cand.h) < 2.2);
            const longSent = cand.spans.length === 1 && cand.w > 44 && cand.text.length > 105 && /[.!?]$/.test(cand.text.trim());
            if (gridLines.length >= 2 && (consecProse || longSent)) break;
            gridLines.push(cand);
            idx += 1;
          }
          const fullCap = capLines.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
          const mdTable = reconstructMarkdownTableFromLines(fullCap, gridLines);
          structuralBlocks.push({
            pageNo,
            kind: 'table',
            sectionTitle: activeSection,
            locator: `Page ${pageNo} · Table ${tableHit.num || tableSeq}`,
            bbox: unionBBox([...capLines, ...gridLines].map(lineToBox)),
            rawText: mdTable ? `${fullCap}\n${mdTable}` : fullCap,
            structuredPayload: mdTable ? { markdownTable: mdTable } : null,
          });
          continue;
        }

        const figHit = matchAcademicCaptionLine('figure', ln, zLines[idx + 1]);
        if (figHit && (figHit.consumesNextLineAsTitle || trimmed.length >= 12)) {
          flushProse();
          figureSeq += 1;
          const figLines: PositionedPdfLine[] = [ln];
          idx += 1;
          if (figHit.consumesNextLineAsTitle && idx < zLines.length) figLines.push(zLines[idx++]!);
          const baseFont = figLines[0]!.fontSize;
          const distinctFont = bodyFontMedian > 0 && baseFont > 0 && baseFont < bodyFontMedian - 0.3;
          const hasAdjacentVisual = (capList: PositionedPdfLine[], above: boolean) => {
            const u = unionBBox(capList.map(lineToBox));
            if (!u) return false;
            const effCol = resolveEffectiveCol(u, zone.zone);
            const capSet = new Set(capList);
            return unclaimedVisuals().some(({ box: vb }) => {
              if (!columnCompatible(vb, effCol) || xOverlap(u, vb) < 2) return false;
              const gap = above ? u.y - (vb.y + vb.h) : vb.y - (u.y + u.h);
              const inRange = above ? gap >= -4 && gap <= 14 : gap >= -2 && gap <= 24;
              return inRange && !hasBarrierLineBetween(vb, u, capSet, baseFont);
            });
          };
          const hasDirectAbove = hasAdjacentVisual(figLines, true);
          const candTop = [...figLines];
          if (!hasDirectAbove) {
            for (let pi = idx; pi < zLines.length && candTop.length < 6; pi++) {
              const nxt = zLines[pi]!, prev = candTop.at(-1)!;
              if (!canContinueCaptionLine(figLines[0]!, prev, nxt, baseFont, bodyFontMedian, false) || matchAcademicCaptionLine('table', nxt, zLines[pi + 1])
                || matchAcademicCaptionLine('figure', nxt, zLines[pi + 1]) || isLikelyHeadingLine(nxt, bodyFontMedian)) break;
              candTop.push(nxt);
            }
          }
          if (!hasDirectAbove && candTop.length > figLines.length && hasAdjacentVisual(candTop, false)) {
            const extra = candTop.length - figLines.length;
            figLines.push(...zLines.slice(idx, idx + extra));
            idx += extra;
          } else {
            while (idx < zLines.length && figLines.length < 6) {
              const nxt = zLines[idx]!, prev = figLines.at(-1)!;
              const prevEnded = /[.!?。！？]$/.test(prev.text.trim());
              if (!canContinueCaptionLine(figLines[0]!, prev, nxt, baseFont, bodyFontMedian, distinctFont)
                || matchAcademicCaptionLine('table', nxt, zLines[idx + 1]) || matchAcademicCaptionLine('figure', nxt, zLines[idx + 1])
                || isLikelyHeadingLine(nxt, bodyFontMedian)) break;
              if (prevEnded && !distinctFont) break;
              if (!prevEnded) {
                const nxtNext = zLines[idx + 1];
                const nxtGap = nxtNext ? nxtNext.y - (nxt.y + nxt.h) : Infinity;
                const multiLine = Boolean(nxtNext && nxtGap <= Math.max(2.2, nxt.h * 1.45) && nxtNext.w >= nxt.w * 0.65 && (nxt.w >= 24 || nxtNext.w >= 24));
                const endsSoon = zLines.slice(idx, idx + 4).some((l) => /[.!?。！？]$/.test(l.text.trim()));
                const paraJump = Boolean(nxtNext && nxt.y - (prev.y + prev.h) > nxtGap + 0.15);
                if (!DANGLING_CAP_TAIL_RE.test(prev.text.trim()) && !/^[a-z]/.test(nxt.text.trim()) && ((hasDirectAbove
                  && figLines.length === 1 && nxt.w > prev.w + 4) || (hasDirectAbove && multiLine && endsSoon)
                  || (paraJump && (multiLine || endsSoon)))) break;
              }
              if (prevEnded && distinctFont && nxt.w > prev.w + 8 && zLines[idx + 1] && zLines[idx + 1]!.w > prev.w + 8) break;
              figLines.push(nxt);
              idx += 1;
            }
          }
          const caption = joinPdfProseStrings(figLines.map((l) => l.text));
          const capBox = unionBBox(figLines.map(lineToBox));
          const capSet = new Set(figLines);
          const paired = findBestVisualBox(capBox, capSet, zone.zone);
          const box = paired ? unionBBox([paired, capBox]) : (capBox ? inferFigureBoxFromWhitespace(capBox, capSet, resolveEffectiveCol(capBox, zone.zone)) : null);
          if (!box) {
            if (!reachedReferences && caption.length >= 20) {
              sectionParaSeq += 1;
              proseBlocks.push(makeProseBlock(pageNo, activeSection, sectionParaSeq, capBox, caption));
            }
          } else if (!isPage1CoverOrLogoFigure(pageNo, box, caption, true)) {
            if (paired && capBox) {
              const candAbove = paired.y + paired.h <= capBox.y + 4;
              const bandTop = (candAbove ? paired.y + paired.h : capBox.y + capBox.h) - 0.4;
              const bandBottom = (candAbove ? capBox.y : paired.y) + 0.4;
              const spanL = Math.min(paired.x, capBox.x), spanR = Math.max(paired.x + paired.w, capBox.x + capBox.w);
              const minOv = Math.min(12, Math.max(4, paired.w * 0.35));
              const candC = paired.x + paired.w / 2;
              const isInside = (l: PositionedPdfLine) => l.x >= paired.x - 0.1 && l.x + l.w <= paired.x + paired.w + 0.1 && l.y >= paired.y - 0.1 && l.y + l.h <= paired.y + paired.h + 0.1;
              const protectedInt = new Set<PositionedPdfLine>();
              for (const grp of buildLogicalProseLineGroups(rawPageLines.filter((il) => !capSet.has(il) && il.text.trim()
                && !IS_CAPTION_LINE(il.text.trim()) && !isLikelyHeadingLine(il, bodyFontMedian) && isInside(il)), [paired])) {
                const joined = joinPdfProseStrings(grp.map((l) => l.text)).trim();
                const gb = unionBBox(grp.map(lineToBox));
                const centered = Boolean(gb && Math.abs(gb.x + gb.w * 0.5 - candC) <= paired.w * 0.25);
                if (isCompleteSentenceProseLine(joined, [paired], grp.length === 1 ? grp[0] : undefined) && (SENTENCE_END_WITH_CITATION_RE.test(joined) || !centered)) {
                  for (const l of grp) protectedInt.add(l);
                }
              }
              for (const cl of rawPageLines) {
                const ct = cl.text.trim();
                if (capSet.has(cl) || !ct || IS_CAPTION_LINE(ct) || isLikelyHeadingLine(cl, bodyFontMedian)) continue;
                if (isInside(cl)) {
                  if (!protectedInt.has(cl)) consumedChartLabelLines.add(cl);
                  continue;
                }
                if (bandBottom <= bandTop + 1.0) continue;
                const midY = cl.y + cl.h / 2;
                if (midY <= bandTop || midY >= bandBottom || Math.min(spanR, cl.x + cl.w) - Math.max(spanL, cl.x) < minOv) continue;
                const fontOk = (bodyFontMedian > 0 && cl.fontSize > 0 && cl.fontSize < bodyFontMedian * 0.96) || (baseFont > 0 && cl.fontSize > 0 && cl.fontSize <= baseFont + 0.35);
                const dist = Math.max(0, candAbove ? cl.y - (paired.y + paired.h) : paired.y - (cl.y + cl.h));
                if (NUMERIC_TICK_RE.test(ct) || isCategoricalTickRow(cl, [paired], baseFont) || (fontOk && cl.w <= paired.w * 0.85
                  && Math.abs(cl.x + cl.w / 2 - candC) <= paired.w * 0.3 && !/[.!?。！？]$/.test(ct) && ct.length <= 65
                  && dist <= 10.5)) {
                  consumedChartLabelLines.add(cl);
                }
              }
            }
            visualBoxByStructuralIndex.set(structuralBlocks.length, paired ?? box);
            structuralBlocks.push(makeFigureBlock(pageNo, activeSection, figHit.num || figureSeq, box, caption));
          }
          continue;
        }

        const formulaHit = !reachedReferences ? isLikelyDisplayFormulaLine(ln) : null;
        if (formulaHit) {
          const isEqPart = (pl: PositionedPdfLine, yGap: number) => {
            const pt = pl.text.trim();
            if (yGap < -0.9 || yGap >= 2.3 || pt.length < 2 || pt.length > 48 || /[.!?。！？:：]$/.test(pt)) return false;
            if (IS_CAPTION_LINE(pt) || isLikelyHeadingLine(pl, bodyFontMedian) || /^(?:where|here|with|in\s+which|and\s+where|let|denotes?|is\s+the|are\s+the)\b/i.test(pt)) return false;
            return (pt.match(MATH_SYMBOL_RE) ?? []).length >= 1 || /[=+\-*/^_()]/.test(pt) || /^[A-Z0-9()+\-*/\s.,_]{2,36}$/.test(pt);
          };
          const preEq: PositionedPdfLine[] = [];
          while (proseBuf.length > 0 && preEq.length < 2) {
            const tail = proseBuf.at(-1)!;
            if (!isEqPart(tail, (preEq[0]?.y ?? ln.y) - (tail.y + tail.h))) break;
            preEq.unshift(proseBuf.pop()!);
          }
          flushProse();
          formulaSeq += 1;
          const eqLines = [...preEq, ln];
          idx += 1;
          while (idx < zLines.length && eqLines.length < 5 && (isLikelyDisplayFormulaLine(zLines[idx]!) || isEqPart(zLines[idx]!, zLines[idx]!.y - (eqLines.at(-1)!.y + eqLines.at(-1)!.h)))) {
            eqLines.push(zLines[idx++]!);
          }
          const latexRaw = eqLines.map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim();
          const eqLabel = formulaHit.eqNo ? `(${formulaHit.eqNo})` : `#${formulaSeq}`;
          const rawBox = unionBBox(eqLines.map(lineToBox));
          const box = rawBox && rawBox.h < 3.6 ? normalizeBBox0To100({ x: Math.max(0, rawBox.x - 1), y: Math.max(0, rawBox.y - 1.6), w: Math.min(100, rawBox.w + 2), h: rawBox.h + 3.2 }) : rawBox;
          structuralBlocks.push({
            pageNo, kind: 'formula', sectionTitle: activeSection,
            locator: `Page ${pageNo} · Formula ${eqLabel}`, bbox: box,
            rawText: activeSection ? `[${activeSection}] Equation ${eqLabel}: ${latexRaw}` : `Equation ${eqLabel}: ${latexRaw}`,
            structuredPayload: { latex: latexRaw, displayMode: true },
          });
          continue;
        }

        if (!reachedReferences && ln.y >= 82 && ln.fontSize <= bodyFontMedian * 0.92 && /^(?:\d{1,2}|[*†‡§])\s+[A-Z\u4E00-\u9FFFh]/.test(trimmed)) {
          flushProse();
          footnoteSeq += 1;
          const marker = /^(\d{1,2}|[*†‡§])\s+/.exec(trimmed)?.[1] ?? String(footnoteSeq);
          const fnLines = [ln];
          idx += 1;
          while (idx < zLines.length && fnLines.length < 4 && zLines[idx]!.y >= 82 && zLines[idx]!.fontSize <= bodyFontMedian * 0.94) fnLines.push(zLines[idx++]!);
          structuralBlocks.push({
            pageNo, kind: 'footnote', sectionTitle: activeSection,
            locator: `Page ${pageNo} · Footnote ${marker}`, bbox: unionBBox(fnLines.map(lineToBox)),
            rawText: fnLines.map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim(),
            structuredPayload: { footnoteMarker: marker },
          });
          continue;
        }

        const headingHit = isLikelyHeadingLine(ln, bodyFontMedian);
        if (headingHit) {
          flushProse();
          activeSection = headingHit.heading;
          if (/^appendix/i.test(headingHit.heading)) reachedReferences = false;
          idx += 1;
          continue;
        }

        if (!reachedReferences) {
          const prev = proseBuf.at(-1);
          const curLen = proseBuf.reduce((acc, l) => acc + l.text.length + 1, 0);
          if (curLen >= TARGET_PROSE_MAX_CHARS || (prev && ln.y - (prev.y + prev.h) > Math.max(1.5, prev.h * 0.95) && curLen >= TARGET_PROSE_MIN_CHARS)) flushProse();
          proseBuf.push(ln);
        }
        idx += 1;
      }
      flushProse();
    }

    if (consumedChartLabelLines.size > 0 && pageProseEntries.length > 0) {
      const dropSet = new Set<PPStructureLayoutBlock>();
      for (const entry of pageProseEntries) {
        const rem = entry.lines.filter((l) => !consumedChartLabelLines.has(l));
        if (rem.length === entry.lines.length) continue;
        const joined = joinPdfProseStrings(rem.map((l) => l.text));
        if (rem.length === 0 || joined.length < (/[\u4E00-\u9FFF]/.test(joined) ? 24 : 50)) {
          dropSet.add(entry.block);
          continue;
        }
        entry.block.rawText = joined;
        entry.block.bbox = unionBBox(rem.map(lineToBox));
      }
      for (let pi = proseBlocks.length - 1; pi >= 0; pi--) if (dropSet.has(proseBlocks[pi]!)) proseBlocks.splice(pi, 1);
    }

    const isTextlessPage = rawPageLines.reduce((acc, l) => acc + l.text.trim().length, 0) < 90;
    const claimedVisualBoxes: Box[] = [];
    for (let si = 0; si < structuralBlocks.length; si++) {
      const sb = structuralBlocks[si]!;
      if (sb.pageNo !== pageNo || sb.kind !== 'figure') continue;
      const vb = visualBoxByStructuralIndex.get(si) ?? sb.bbox;
      if (vb) claimedVisualBoxes.push(vb);
    }
    if (!reachedReferences && rawImgBoxes.length > 0) {
      for (let i = 0; i < rawImgBoxes.length; i++) {
        if (claimedImgIndices.has(i)) continue;
        const ib = rawImgBoxes[i]!;
        if (claimedVisualBoxes.some((cf) => bboxesOverlapSignificantly(ib, cf))) continue;
        if (ib.w < 12 || ib.h < 7 || (!(isTextlessPage && isHeroPhotoOnTextlessPage(ib)) && isPage1CoverOrLogoFigure(pageNo, ib, '', false))) continue;
        figureSeq += 1;
        const cap = `Embedded Visual Figure #${figureSeq} on Page ${pageNo}${activeSection ? ` (${activeSection})` : ''}`;
        visualBoxByStructuralIndex.set(structuralBlocks.length, ib);
        structuralBlocks.push(makeFigureBlock(pageNo, activeSection, `#${figureSeq}`, ib, cap));
        claimedVisualBoxes.push(ib);
      }
    }
    if (!reachedReferences && isTextlessPage) {
      const unclaimedVecs = getSignificantUncaptionedVectorBoxes(rawVecBoxes, claimedVecIndices)
        .filter((vb) => !claimedVisualBoxes.some((cf) => bboxesOverlapSignificantly(vb, cf)));
      if (unclaimedVecs.length > 0) {
        figureSeq += 1;
        const shortTitle = joinPdfProseStrings(rawPageLines.map((l) => l.text.trim()).filter(Boolean)).slice(0, 180);
        const cap = shortTitle ? `Page ${pageNo}: ${shortTitle}` : `Vector Diagram Page #${pageNo}`;
        const vecBox = unionBBox(unclaimedVecs) ?? unclaimedVecs[0]!;
        visualBoxByStructuralIndex.set(structuralBlocks.length, vecBox);
        structuralBlocks.push(makeFigureBlock(pageNo, activeSection, `#${figureSeq}`, vecBox, cap));
      }
    }
  }

  const dedupedStructural = deduplicatePageFigureBlocks(structuralBlocks, {
    visualBoxByIndex: visualBoxByStructuralIndex,
  });
  const demotedFromStructural = dedupedStructural.filter((b) => b.kind === 'paragraph');
  const keptStructural = [
    ...dedupedStructural.filter((b) => b.kind === 'table'),
    ...dedupedStructural.filter((b) => b.kind === 'formula'),
    ...dedupedStructural.filter((b) => b.kind === 'figure'),
    ...dedupedStructural.filter((b) => b.kind === 'footnote'),
  ];
  const coalesced = coalesceAcademicProseBlocks([...proseBlocks, ...demotedFromStructural]);
  return sortPPStructureBlocks([...keptStructural, ...coalesced]);
}

type Matrix2D = [number, number, number, number, number, number];
type Point2D = [number, number];
type Poly = ReadonlyArray<Point2D>;
type BoxBounds = { x0: number; y0: number; x1: number; y1: number };

const VIEWPORT_POLY: Poly = [[0, 0], [100, 0], [100, 100], [0, 100]];

const multiplyMatrix2D = (m1: Matrix2D, m2: Matrix2D): Matrix2D => [
  m1[0] * m2[0] + m1[2] * m2[1],
  m1[1] * m2[0] + m1[3] * m2[1],
  m1[0] * m2[2] + m1[2] * m2[3],
  m1[1] * m2[2] + m1[3] * m2[3],
  m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
  m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
];
const applyMatrix2D = (m: Matrix2D, x: number, y: number): Point2D => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const isNumericArrayLike = (v: unknown, minLen: number): v is ArrayLike<number> =>
  Boolean(v && !(v instanceof DataView) && (Array.isArray(v) || ArrayBuffer.isView(v)) && (v as ArrayLike<number>).length >= minLen);
const toMatrix2D = (raw: ArrayLike<number>): Matrix2D => [
  Number(raw[0] ?? 1), Number(raw[1] ?? 0), Number(raw[2] ?? 0), Number(raw[3] ?? 1), Number(raw[4] ?? 0), Number(raw[5] ?? 0),
];

function createUnionFind(n: number) {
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
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  return { find, unite };
}

function rawPolyBBox(poly: Poly): BoxBounds {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [px, py] of poly) {
    if (px < x0) x0 = px;
    if (py < y0) y0 = py;
    if (px > x1) x1 = px;
    if (py > y1) y1 = py;
  }
  return { x0, y0, x1, y1 };
}

function boundsToNormalizedBBox(b: BoxBounds): Box | null {
  return Number.isFinite(b.x0) && b.x1 > b.x0 && b.y1 > b.y0
    ? normalizeBBox0To100({ x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 })
    : null;
}

function polygonSignedArea(poly: Poly): number {
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i]!;
    const [x2, y2] = poly[(i + 1) % poly.length]!;
    sum += x1 * y2 - x2 * y1;
  }
  return sum / 2;
}

function ensureCcwPolygon(poly: Poly): Point2D[] {
  const copy = poly.map((p): Point2D => [p[0], p[1]]);
  return polygonSignedArea(copy) < 0 ? copy.reverse() : copy;
}

function clipPolygonByEdge(subject: Poly, edgeA: Point2D, edgeB: Point2D): Point2D[] {
  const out: Point2D[] = [];
  if (subject.length === 0) return out;
  const ex = edgeB[0] - edgeA[0], ey = edgeB[1] - edgeA[1];
  const isInside = (p: Point2D) => ex * (p[1] - edgeA[1]) - ey * (p[0] - edgeA[0]) >= -1e-7;
  const intersect = (p1: Point2D, p2: Point2D): Point2D => {
    const dx = p2[0] - p1[0], dy = p2[1] - p1[1], denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-12) return p2;
    const t = ((edgeA[0] - p1[0]) * ey - (edgeA[1] - p1[1]) * ex) / denom;
    return [p1[0] + t * dx, p1[1] + t * dy];
  };
  for (let i = 0; i < subject.length; i++) {
    const curr = subject[i]!, prev = subject[(i + subject.length - 1) % subject.length]!;
    const currIn = isInside(curr), prevIn = isInside(prev);
    if (currIn) {
      if (!prevIn) out.push(intersect(prev, curr));
      out.push(curr);
    }
    else if (prevIn) out.push(intersect(prev, curr));
  }
  return out;
}

function intersectConvexPolygons(subject: Poly, clip: Poly): Point2D[] {
  let output = ensureCcwPolygon(subject);
  const ccwClip = ensureCcwPolygon(clip);
  for (let i = 0; i < ccwClip.length && output.length > 0; i++) {
    output = clipPolygonByEdge(output, ccwClip[i]!, ccwClip[(i + 1) % ccwClip.length]!);
  }
  return output;
}

function intersectPolySets(a: ReadonlyArray<Poly>, b: ReadonlyArray<Poly>): Point2D[][] {
  const out: Point2D[][] = [];
  for (const pa of a) {
    for (const pb of b) {
      const inter = intersectConvexPolygons(pa, pb);
      if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) out.push(inter);
    }
  }
  return out;
}

function rectToViewportPolygon(x0: number, y0: number, x1: number, y1: number, ctm: Matrix2D, vp: Matrix2D, pageW: number, pageH: number): Point2D[] | null {
  const combined = multiplyMatrix2D(vp, ctm);
  const rawPts: Point2D[] = [applyMatrix2D(combined, x0, y0), applyMatrix2D(combined, x1, y0), applyMatrix2D(combined, x1, y1), applyMatrix2D(combined, x0, y1)];
  if (rawPts.some(([cx, cy]) => !Number.isFinite(cx) || !Number.isFinite(cy))) return null;
  return ensureCcwPolygon(rawPts.map(([cx, cy]): Point2D => [(cx / pageW) * 100, (cy / pageH) * 100]));
}

const polygonToNormalizedBBox = (poly: Poly): Box | null =>
  poly.length < 3 || Math.abs(polygonSignedArea(poly)) <= 1e-4 ? null : boundsToNormalizedBBox(rawPolyBBox(poly));

const intersectBBox = (a: Box, b: Box): Box | null => {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? normalizeBBox0To100({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }) : null;
};

function segmentsProperlyOrTouchIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const cross = (o: Point2D, p: Point2D, q: Point2D) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const onSeg = (p: Point2D, q: Point2D, r: Point2D) =>
    r[0] >= Math.min(p[0], q[0]) - 1e-6 && r[0] <= Math.max(p[0], q[0]) + 1e-6 && r[1] >= Math.min(p[1], q[1]) - 1e-6 && r[1] <= Math.max(p[1], q[1]) + 1e-6;
  const d1 = cross(a1, a2, b1), d2 = cross(a1, a2, b2), d3 = cross(b1, b2, a1), d4 = cross(b1, b2, a2);
  if (((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6))) return true;
  return (Math.abs(d1) <= 1e-6 && onSeg(a1, a2, b1)) || (Math.abs(d2) <= 1e-6 && onSeg(a1, a2, b2)) || (Math.abs(d3) <= 1e-6 && onSeg(b1, b2, a1)) || (Math.abs(d4) <= 1e-6 && onSeg(b1, b2, a2));
}

function isConvexPolygon(poly: Poly): boolean {
  if (poly.length < 3) return false;
  let sign = 0, totalTurn = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!, c = poly[(i + 2) % poly.length]!;
    const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
    const cross = ux * vy - uy * vx;
    if (Math.abs(cross) > 1e-6) {
      const s = cross > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (sign !== s) return false;
    }
    totalTurn += Math.atan2(cross, ux * vx + uy * vy);
  }
  if (sign === 0 || Math.abs(Math.abs(totalTurn) - Math.PI * 2) > 0.35) return false;
  for (let i = 0; i < poly.length; i++) {
    for (let j = i + 2; j < poly.length; j++) {
      if (i === 0 && j === poly.length - 1) continue;
      if (segmentsProperlyOrTouchIntersect(poly[i]!, poly[(i + 1) % poly.length]!, poly[j]!, poly[(j + 1) % poly.length]!)) return false;
    }
  }
  return true;
}

function asAxisAlignedRect(poly: Poly): (BoxBounds & { dir: 1 | -1 }) | null {
  const n = poly.length === 5 && Math.hypot(poly[0]![0] - poly[4]![0], poly[0]![1] - poly[4]![1]) <= 1e-4 ? 4 : poly.length;
  if (n !== 4) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 4; i++) {
    const a = poly[i]!, b = poly[(i + 1) % 4]!;
    if (Math.abs(a[1] - b[1]) > 1e-4 && Math.abs(a[0] - b[0]) > 1e-4) return null;
    if (a[0] < x0) x0 = a[0];
    if (a[0] > x1) x1 = a[0];
    if (a[1] < y0) y0 = a[1];
    if (a[1] > y1) y1 = a[1];
  }
  const area = polygonSignedArea(poly.slice(0, 4));
  return x1 - x0 > 1e-4 && y1 - y0 > 1e-4 && Math.abs(area) > 1e-6 ? { x0, y0, x1, y1, dir: area > 0 ? 1 : -1 } : null;
}

function pushMapList<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

function sortedPositiveGaps(starts: ReadonlyArray<number>, ends: ReadonlyArray<number>, maxGap: number): number[] {
  const gaps: number[] = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    const g = starts[i + 1]! - ends[i]!;
    if (g > 0.05 && g <= maxGap) gaps.push(g);
  }
  return gaps;
}

function bucketSortedItems<T>(sorted: ReadonlyArray<T>, coord: (item: T) => number, tol: number): T[][] {
  const buckets: T[][] = [];
  for (const item of sorted) {
    const last = buckets.at(-1);
    if (last && Math.abs(coord(item) - coord(last[0]!)) <= tol) last.push(item);
    else buckets.push([item]);
  }
  return buckets;
}

function sweepBoxesByGap(boxes: Boxes, gapX: number, gapY: number): number[][] {
  const n = boxes.length;
  const uf = createUnionFind(n);
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => boxes[a]!.x - boxes[b]!.x || boxes[a]!.y - boxes[b]!.y || a - b);
  const active: number[] = [];
  for (const idx of order) {
    const cur = boxes[idx]!;
    for (let k = active.length - 1; k >= 0; k--) {
      const oIdx = active[k]!, o = boxes[oIdx]!;
      if (cur.x - (o.x + o.w) > gapX) {
        active.splice(k, 1);
        continue;
      }
      if (Math.max(0, cur.y - (o.y + o.h), o.y - (cur.y + cur.h)) <= gapY) uf.unite(idx, oIdx);
    }
    active.push(idx);
  }
  const comps = new Map<number, number[]>();
  for (let i = 0; i < n; i++) pushMapList(comps, uf.find(i), i);
  return Array.from(comps.values());
}

function groupBoxesByConnectivity(boxes: Boxes, gapTol = 0.4): Box[] {
  if (boxes.length <= 1) return [...boxes];
  return sweepBoxesByGap(boxes, gapTol, gapTol)
    .map((idxs) => unionBBox(idxs.map((i) => boxes[i]!)))
    .filter((b): b is Box => b !== null);
}

function sampleCubicBezier(p0: Point2D, p1: Point2D, p2: Point2D, p3: Point2D, steps: number): Point2D[] {
  const pts: Point2D[] = [];
  for (let s = 1; s <= steps; s++) {
    const t = s / steps, mt = 1 - t;
    pts.push([
      mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0],
      mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return pts;
}

function sampleQuadBezier(p0: Point2D, c: Point2D, p: Point2D, steps: number): Point2D[] {
  const pts: Point2D[] = [];
  for (let s = 1; s <= steps; s++) {
    const t = s / steps, mt = 1 - t;
    pts.push([mt * mt * p0[0] + 2 * mt * t * c[0] + t * t * p[0], mt * mt * p0[1] + 2 * mt * t * c[1] + t * t * p[1]]);
  }
  return pts;
}

function hasNonZeroExtentAndNonCollinear(poly: Poly): boolean {
  if (poly.length < 3) return false;
  const bb = rawPolyBBox(poly);
  if (bb.x1 - bb.x0 <= 1e-4 || bb.y1 - bb.y0 <= 1e-4) return false;
  const p0 = poly[0]!;
  for (let i = 1; i + 1 < poly.length; i++) {
    const p1 = poly[i]!, p2 = poly[i + 1]!;
    if (Math.abs((p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0])) > 1e-4) return true;
  }
  return false;
}

function extractRawSubpaths(raw: ArrayLike<number>, cubicSteps: number, quadSteps: number, mapPt: (x: number, y: number) => Point2D): Array<{ pts: Point2D[]; closed: boolean }> {
  const out: Array<{ pts: Point2D[]; closed: boolean }> = [];
  let cur: Point2D[] = [], startPt: Point2D | null = null, lastPt: Point2D | null = null;
  const flush = (closed: boolean) => {
    if (cur.length >= 2) {
      if (closed && Math.hypot(cur[0]![0] - cur.at(-1)![0], cur[0]![1] - cur.at(-1)![1]) <= 1e-4 && cur.length >= 3) cur.pop();
      out.push({ pts: cur, closed });
    }
    cur = [];
  };
  const ensureStart = () => { if (cur.length === 0 && lastPt !== null) cur.push(lastPt); };
  for (let idx = 0; idx < raw.length;) {
    const cmd = Number(raw[idx++]);
    if (cmd === 0) {
      if (idx + 1 >= raw.length) break;
      flush(false);
      startPt = lastPt = mapPt(Number(raw[idx++]), Number(raw[idx++]));
      cur = [lastPt];
    } else if (cmd === 1) {
      if (idx + 1 >= raw.length) break;
      ensureStart();
      lastPt = mapPt(Number(raw[idx++]), Number(raw[idx++]));
      cur.push(lastPt);
    } else if (cmd === 2) {
      if (idx + 5 >= raw.length) break;
      ensureStart();
      const p1 = mapPt(Number(raw[idx++]), Number(raw[idx++])), p2 = mapPt(Number(raw[idx++]), Number(raw[idx++])), p3 = mapPt(Number(raw[idx++]), Number(raw[idx++]));
      cur.push(...sampleCubicBezier(lastPt ?? mapPt(0, 0), p1, p2, p3, cubicSteps));
      lastPt = p3;
    } else if (cmd === 3) {
      if (idx + 3 >= raw.length) break;
      ensureStart();
      const c = mapPt(Number(raw[idx++]), Number(raw[idx++])), p = mapPt(Number(raw[idx++]), Number(raw[idx++]));
      cur.push(...sampleQuadBezier(lastPt ?? mapPt(0, 0), c, p, quadSteps));
      lastPt = p;
    } else if (cmd === 4) {
      flush(true);
      if (startPt !== null) lastPt = startPt;
    } else break;
  }
  flush(false);
  return out;
}

interface StrokeStyleOptions {
  lineCap?: number;
  lineJoin?: number;
  miterLimit?: number;
  dashArray?: ReadonlyArray<number>;
  dashPhase?: number;
}

function applyDashPatternToSubpath(pts: Poly, closed: boolean, dashArray: ReadonlyArray<number>, dashPhase: number, lineCap = 0): Point2D[][] {
  if (pts.length < 2 || dashArray.length === 0) return [];
  const valid = dashArray.filter((v) => Number.isFinite(v) && v >= 0);
  if (valid.length === 0) return [];
  const pattern = valid.length % 2 === 1 ? [...valid, ...valid] : [...valid];
  const period = pattern.reduce((a, b) => a + b, 0);
  if (period <= 1e-6) return [];

  const advance = () => {
    patIdx = (patIdx + 1) % pattern.length;
    rem = pattern[patIdx]!;
    isOn = !isOn;
  };
  let phase = ((dashPhase % period) + period) % period, patIdx = 0, rem = pattern[0]!, isOn = true;
  while (phase > 1e-9) {
    if (phase < rem) {
      rem -= phase;
      phase = 0;
    }
    else {
      phase -= rem;
      advance();
    }
  }
  const out: Point2D[][] = [];
  let lastDot: Point2D | null = null;
  const emitDot = (pt: Point2D) => {
    if ((lineCap !== 1 && lineCap !== 2) || (lastDot && Math.hypot(pt[0] - lastDot[0], pt[1] - lastDot[1]) <= 1e-5)) return;
    lastDot = pt;
    out.push([pt]);
  };
  const consumeZeros = (pt: Point2D) => {
    for (let g = 0; rem <= 1e-9 && g < pattern.length; g++) {
      if (isOn) emitDot(pt);
      advance();
    }
  };
  let activeDash: Point2D[] | null = isOn && rem > 1e-9 ? [pts[0]!] : null;
  const segCount = closed ? pts.length : pts.length - 1;
  for (let s = 0; s < segCount; s++) {
    const a = pts[s]!, b = pts[(s + 1) % pts.length]!;
    const dx = b[0] - a[0], dy = b[1] - a[1], segLen = Math.hypot(dx, dy);
    if (segLen <= 1e-6) continue;
    for (let dist = 0; dist < segLen - 1e-9;) {
      if (rem <= 1e-9) {
        consumeZeros([a[0] + dx * (dist / segLen), a[1] + dy * (dist / segLen)]);
        activeDash = null;
        if (rem <= 1e-9) break;
        continue;
      }
      const step = Math.min(segLen - dist, rem);
      const pEnd: Point2D = [a[0] + dx * ((dist + step) / segLen), a[1] + dy * ((dist + step) / segLen)];
      if (isOn) {
        if (!activeDash) activeDash = [[a[0] + dx * (dist / segLen), a[1] + dy * (dist / segLen)]];
        activeDash.push(pEnd);
      }
      dist += step;
      rem -= step;
      if (rem <= 1e-9) {
        if (isOn && activeDash && activeDash.length >= 2) {
          out.push(activeDash);
          activeDash = null;
        }
        advance();
        consumeZeros(pEnd);
      }
    }
  }
  if (isOn && activeDash && activeDash.length >= 2) out.push(activeDash);
  return out;
}

interface StrokeSubpathPolyGroup { isDashed: boolean; rawPolyline: Point2D[]; closed: boolean; polys: Point2D[][] }

function parseConstructPathStrokeSubpathGroupsToViewportPolys(
  rawSubpaths: unknown, halfWidthUser: number, ctm: Matrix2D, vpTransform: Matrix2D, pageW: number, pageH: number, style: StrokeStyleOptions = {},
): StrokeSubpathPolyGroup[] {
  if (!Array.isArray(rawSubpaths) || rawSubpaths.length === 0) return [];
  const lineCap = style.lineCap ?? 0, lineJoin = style.lineJoin ?? 0, miterLimit = Math.max(1, style.miterLimit ?? 10);
  const combined = multiplyMatrix2D(vpTransform, ctm);
  const [linA, linB, linC, linD] = combined;
  const toPctPt = (ux: number, uy: number): Point2D => {
    const [px, py] = applyMatrix2D(combined, ux, uy);
    return [(px / pageW) * 100, (py / pageH) * 100];
  };
  const getDotBasis = () => {
    let ux = linA * halfWidthUser, uy = linB * halfWidthUser, vx = linC * halfWidthUser, vy = linD * halfWidthUser;
    const ul = Math.hypot(ux, uy), vl = Math.hypot(vx, vy);
    if (ul < 0.5) {
      if (ul > 1e-6) {
        ux *= 0.5 / ul;
        uy *= 0.5 / ul;
      } else if (vl > 1e-6) {
        ux = (-vy / vl) * 0.5;
        uy = (vx / vl) * 0.5;
      } else {
        ux = 0.5;
        uy = 0;
      }
    }
    if (vl < 0.5) {
      if (vl > 1e-6) {
        vx *= 0.5 / vl;
        vy *= 0.5 / vl;
      } else if (ul > 1e-6) {
        vx = (-uy / ul) * 0.5;
        vy = (ux / ul) * 0.5;
      } else {
        vx = 0;
        vy = 0.5;
      }
    }
    return { ux, uy, vx, vy };
  };
  let activeSegPolys: Point2D[][] = [];
  const groups: StrokeSubpathPolyGroup[] = [];
  const addDisc = (cx: number, cy: number) => {
    const [pcx, pcy] = applyMatrix2D(combined, cx, cy);
    const { ux, uy, vx, vy } = getDotBasis();
    activeSegPolys.push(ensureCcwPolygon(Array.from({ length: 12 }, (_, k): Point2D => {
      const ca = Math.cos((k * 2 * Math.PI) / 12), sa = Math.sin((k * 2 * Math.PI) / 12);
      return [((pcx + ca * ux + sa * vx) / pageW) * 100, ((pcy + ca * uy + sa * vy) / pageH) * 100];
    })));
  };
  const addSquareDot = (cx: number, cy: number) => {
    const [pcx, pcy] = applyMatrix2D(combined, cx, cy);
    const { ux, uy, vx, vy } = getDotBasis();
    activeSegPolys.push(ensureCcwPolygon([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]): Point2D => [((pcx + sx * ux + sy * vx) / pageW) * 100, ((pcy + sx * uy + sy * vy) / pageH) * 100])));
  };
  const addQuad = (ax: number, ay: number, bx: number, by: number, extS: boolean, extE: boolean) => {
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
    if (len <= 1e-6) return;
    const tx = dx / len, ty = dy / len;
    const [pax, pay] = applyMatrix2D(combined, extS ? ax - tx * halfWidthUser : ax, extS ? ay - ty * halfWidthUser : ay);
    const [pbx, pby] = applyMatrix2D(combined, extE ? bx + tx * halfWidthUser : bx, extE ? by + ty * halfWidthUser : by);
    let ox = linA * (-ty * halfWidthUser) + linC * (tx * halfWidthUser);
    let oy = linB * (-ty * halfWidthUser) + linD * (tx * halfWidthUser);
    if (Math.hypot(ox, oy) < 0.5) {
      const plen = Math.hypot(pbx - pax, pby - pay);
      if (plen <= 1e-6) return;
      ox = (-(pby - pay) / plen) * 0.5;
      oy = ((pbx - pax) / plen) * 0.5;
    }
    activeSegPolys.push(ensureCcwPolygon([
      [((pax + ox) / pageW) * 100, ((pay + oy) / pageH) * 100], [((pbx + ox) / pageW) * 100, ((pby + oy) / pageH) * 100],
      [((pbx - ox) / pageW) * 100, ((pby - oy) / pageH) * 100], [((pax - ox) / pageW) * 100, ((pay - oy) / pageH) * 100],
    ]));
  };
  const addJoin = (p0: Point2D, p1: Point2D, p2: Point2D) => {
    if (halfWidthUser <= 1e-6) return;
    const l1 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), l2 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (l1 <= 1e-6 || l2 <= 1e-6) return;
    const u1x = (p1[0] - p0[0]) / l1, u1y = (p1[1] - p0[1]) / l1, u2x = (p2[0] - p1[0]) / l2, u2y = (p2[1] - p1[1]) / l2;
    const cross = u1x * u2y - u1y * u2x;
    if (Math.abs(cross) <= 1e-5) return;
    if (lineJoin === 1) {
      addDisc(p1[0], p1[1]);
      return;
    }
    const sign = cross > 0 ? -1 : 1;
    const q1: Point2D = [p1[0] - u1y * sign * halfWidthUser, p1[1] + u1x * sign * halfWidthUser];
    const q2: Point2D = [p1[0] - u2y * sign * halfWidthUser, p1[1] + u2x * sign * halfWidthUser];
    if (lineJoin === 0 && Math.abs(cross) > 1e-6) {
      const t = ((q2[0] - q1[0]) * u2y - (q2[1] - q1[1]) * u2x) / cross;
      const mx = q1[0] + t * u1x, my = q1[1] + t * u1y;
      if (Math.hypot(mx - p1[0], my - p1[1]) <= miterLimit * halfWidthUser + 1e-4) {
        activeSegPolys.push(ensureCcwPolygon([toPctPt(p1[0], p1[1]), toPctPt(q1[0], q1[1]), toPctPt(mx, my), toPctPt(q2[0], q2[1])]));
        return;
      }
    }
    activeSegPolys.push(ensureCcwPolygon([toPctPt(p1[0], p1[1]), toPctPt(q1[0], q1[1]), toPctPt(q2[0], q2[1])]));
  };

  const hasDash = Array.isArray(style.dashArray) && style.dashArray.some((v) => v > 0);
  for (const raw of rawSubpaths) {
    if (!isNumericArrayLike(raw, 3)) continue;
    for (const origSub of extractRawSubpaths(raw, 24, 16, (x, y) => [x, y])) {
      const dedup: Point2D[] = [];
      for (const pt of origSub.pts) {
        if (dedup.length === 0 || Math.hypot(pt[0] - dedup.at(-1)![0], pt[1] - dedup.at(-1)![1]) > 1e-6) dedup.push(pt);
      }
      if (origSub.closed && dedup.length >= 2 && Math.hypot(dedup[0]![0] - dedup.at(-1)![0], dedup[0]![1] - dedup.at(-1)![1]) <= 1e-6) dedup.pop();
      if (dedup.length <= 1) continue;
      activeSegPolys = [];
      const expanded = hasDash ? applyDashPatternToSubpath(dedup, origSub.closed, style.dashArray!, style.dashPhase ?? 0,
        lineCap).map((pts) => ({ pts, closed: false })) : [{ pts: dedup, closed: origSub.closed }];
      for (const sub of expanded) {
        const { pts, closed } = sub;
        if (pts.length === 1) {
          if (lineCap === 1) addDisc(pts[0]![0], pts[0]![1]);
          else if (lineCap === 2) addSquareDot(pts[0]![0], pts[0]![1]);
          continue;
        }
        const segCount = closed ? pts.length : pts.length - 1;
        for (let s = 0; s < segCount; s++) {
          const a = pts[s]!, b = pts[(s + 1) % pts.length]!;
          addQuad(a[0], a[1], b[0], b[1], !closed && s === 0 && lineCap === 2, !closed && s === segCount - 1 && lineCap === 2);
        }
        if (!closed && lineCap === 1) {
          addDisc(pts[0]![0], pts[0]![1]);
          addDisc(pts.at(-1)![0], pts.at(-1)![1]);
        }
        if (pts.length >= 3) {
          const startK = closed ? 0 : 1, endK = closed ? pts.length : pts.length - 1;
          for (let k = startK; k < endK; k++) addJoin(pts[(k - 1 + pts.length) % pts.length]!, pts[k]!, pts[(k + 1) % pts.length]!);
        }
      }
      if (activeSegPolys.length > 0) groups.push({ isDashed: hasDash, rawPolyline: hasDash ? dedup.map((pt) => toPctPt(pt[0], pt[1])) : [], closed: origSub.closed, polys: activeSegPolys });
    }
  }
  return groups;
}

function parseConstructPathSubpathsToViewportPolygons(rawSubpaths: unknown, ctm: Matrix2D, vpTransform: Matrix2D, pageW: number, pageH: number): Point2D[][] {
  if (!Array.isArray(rawSubpaths) || rawSubpaths.length === 0) return [];
  const combined = multiplyMatrix2D(vpTransform, ctm);
  const toPct = (x: number, y: number): Point2D => {
    const [cx, cy] = applyMatrix2D(combined, x, y);
    return [(cx / pageW) * 100, (cy / pageH) * 100];
  };
  const polys: Point2D[][] = [];
  for (const raw of rawSubpaths) {
    if (!isNumericArrayLike(raw, 4)) continue;
    for (const sub of extractRawSubpaths(raw, 6, 4, toPct)) {
      if (sub.pts.length >= 2 && Math.hypot(sub.pts[0]![0] - sub.pts.at(-1)![0], sub.pts[0]![1] - sub.pts.at(-1)![1]) <= 1e-4) sub.pts.pop();
      if (hasNonZeroExtentAndNonCollinear(sub.pts)) polys.push(sub.pts);
    }
  }
  return polys;
}

function isCompleteSentenceProseLine(text: string, refBoxes?: Boxes, lineObj?: PositionedPdfLine): boolean {
  const trimmed = text.trim();
  if (!trimmed || NUMERIC_TICK_RE.test(trimmed)) return false;
  if (lineObj && refBoxes?.length && isCategoricalTickRow(lineObj, refBoxes, 0)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && words.every((w) => /^[A-Za-z]{1,4}\.$/.test(w))) return false;
  const firstWord = words[0] ?? '';
  const isMixed = /[a-z][A-Z]/.test(firstWord) || /^[a-z]{1,2}\d/.test(firstWord);
  if (/^[a-z]/.test(trimmed) && !isMixed && /^(?:and|or|but|with|from|of|in|on|at|to|for|by|during|across|between|through|under|over|into|that|which|as|the|a|an)$/i.test(firstWord)) return false;
  const startsClean = !/^[a-z]/.test(trimmed) || isMixed;
  const endsSent = SENTENCE_END_WITH_CITATION_RE.test(trimmed);
  if (endsSent && ((startsClean && words.length >= 3) || words.length >= 4 || (trimmed.match(/[\u4E00-\u9FFF]/g) ?? []).length >= 8)) return true;
  return startsClean && trimmed.length >= 36 && words.length >= 6;
}

function buildLogicalProseLineGroups(lines: PdfLines, refBoxes?: Boxes): PositionedPdfLine[][] {
  const filtered = lines.filter((ln) => {
    const t = ln.text.trim();
    if (!t || NUMERIC_TICK_RE.test(t)) return false;
    return !(refBoxes?.length && ln.spans.length >= 3 && isCategoricalTickRow(ln, refBoxes, 0));
  });
  if (filtered.length <= 1) return filtered.length === 1 ? [[filtered[0]!]] : [];
  const groups: PositionedPdfLine[][] = [];
  for (const ln of [...filtered].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const prevGrp = groups.at(-1), prev = prevGrp?.at(-1);
    if (prevGrp && prev && !SENTENCE_END_WITH_CITATION_RE.test(prev.text.trim()) && ln.y - (prev.y + prev.h) <= Math.max(2.2, prev.h * 1.6)
      && Math.abs(ln.fontSize - prev.fontSize) <= 0.6 && (Math.abs(ln.x - prevGrp[0]!.x) <= 2.5 || xOverlap(lineToBox(ln), lineToBox(prev)) > 4)) {
      prevGrp.push(ln);
    } else groups.push([ln]);
  }
  return groups;
}

function hasInterveningCaptionOrProseBetween(boxA: Box, boxB: Box, pageLines?: PdfLines): boolean {
  if (!pageLines?.length) return false;
  const topBot = Math.min(boxA.y + boxA.h, boxB.y + boxB.h), botTop = Math.max(boxA.y, boxB.y);
  if (botTop <= topBot) return false;
  const xMin = Math.min(boxA.x, boxB.x), xMax = Math.max(boxA.x + boxA.w, boxB.x + boxB.w);
  const bandLines: PositionedPdfLine[] = [];
  for (const ln of pageLines) {
    const t = ln.text.trim();
    const cy = ln.y + ln.h * 0.5;
    if (!t || cy < topBot - 0.3 || cy > botTop + 0.3 || Math.min(xMax, ln.x + ln.w) - Math.max(xMin, ln.x) <= 0) continue;
    if (IS_CAPTION_LINE(t)) return true;
    bandLines.push(ln);
  }
  return buildLogicalProseLineGroups(bandLines, [boxA, boxB]).some((grp) =>
    isCompleteSentenceProseLine(joinPdfProseStrings(grp.map((l) => l.text)), [boxA, boxB], grp.length === 1 ? grp[0] : undefined),
  );
}

function hasDualColumnCaptionAroundX(splitX: number, cloud: Box, pageLines?: PdfLines, maxVertDist = 18): boolean {
  if (!pageLines || pageLines.length < 2) return false;
  const caps = pageLines.filter((ln) => IS_CAPTION_LINE(ln.text.trim()) && ln.y >= cloud.y - maxVertDist && ln.y <= cloud.y + cloud.h + maxVertDist);
  const side = (ln: PositionedPdfLine) => (ln.y + ln.h <= cloud.y + 4 ? 'above' : ln.y >= cloud.y + cloud.h - 4 ? 'below' : 'mid');
  for (let i = 0; i < caps.length; i++) {
    const a = caps[i]!, acx = a.x + a.w * 0.5, aS = side(a);
    for (let j = i + 1; j < caps.length; j++) {
      const b = caps[j]!, bcx = b.x + b.w * 0.5, bS = side(b);
      if (!((acx < splitX && bcx >= splitX) || (bcx < splitX && acx >= splitX))) continue;
      if ((aS === bS || aS === 'mid' || bS === 'mid') && Math.abs(a.y - b.y) <= Math.max(4.5, Math.max(a.h, b.h) * 2.5)) return true;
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
  bodyDots: Box[];
  bodyColumns: Array<{ x: number; xRight: number; dots: Box[] }>;
  allColumns: Array<{ x: number; xRight: number; dots: Box[] }>;
}

function computeScatterGridStats(allBoxes: Boxes): ScatterGridStats | null {
  const small = allBoxes.filter((b) => b.w <= 3.0 && b.h <= 3.0);
  if (small.length < 12) return null;
  const medW = median(small.map((b) => b.w)), medH = median(small.map((b) => b.h));
  const tolW = Math.max(0.08, medW * 0.22), tolH = Math.max(0.08, medH * 0.22);
  const bodyDots = small.filter((b) => Math.abs(b.w - medW) <= tolW && Math.abs(b.h - medH) <= tolH);
  if (bodyDots.length < 12) return null;
  const groupCols = (pts: Boxes) =>
    bucketSortedItems([...pts].sort((a, b) => a.x - b.x || a.y - b.y), (d) => d.x, Math.max(0.25, medW * 0.5))
      .map((dots) => ({ x: dots[0]!.x, xRight: Math.max(...dots.map((d) => d.x + d.w)), dots }));
  const allColumns = groupCols(small), bodyColumns = groupCols(bodyDots);
  const mainCols = bodyColumns.filter((c) => c.dots.length >= 2);
  const colHGaps = sortedPositiveGaps(mainCols.map((c) => c.x), mainCols.map((c) => c.xRight), 10);
  const vSteps = mainCols.flatMap((col) => {
    const cs = col.dots.map((d) => d.y + d.h * 0.5).sort((a, b) => a - b);
    return sortedPositiveGaps(cs, cs, 12);
  });
  const rowHGaps = colHGaps.length > 0 ? [] : bucketSortedItems([...bodyDots].sort((a, b) => a.y - b.y || a.x - b.x), (d) => d.y, Math.max(0.8, medH))
    .filter((b) => b.length >= 2)
    .flatMap((b) => {
      const s = [...b].sort((a, b2) => a.x - b2.x);
      return sortedPositiveGaps(s.map((d) => d.x), s.map((d) => d.x + d.w), 10);
    });
  return {
    medW, medH, tolW, tolH, bodyDots, bodyColumns, allColumns,
    stepX: colHGaps.length > 0 ? median(colHGaps) : rowHGaps.length > 0 ? median(rowHGaps) : 4.0,
    bodyCenterStepY: vSteps.length > 0 ? median(vSteps) : 4.0,
  };
}

function isProseListBulletBox(box: Box, allBoxes: Boxes, pageLines?: PdfLines, gridStats?: ScatterGridStats | null): boolean {
  if (!pageLines?.length || box.w > 3.0 || box.h > 3.0) return false;
  const bRight = box.x + box.w, bCenterY = box.y + box.h * 0.5;
  const nearText = pageLines.some((ln) => {
    const t = ln.text.trim();
    return Boolean(t && !IS_CAPTION_LINE(t) && !NUMERIC_TICK_RE.test(t) && ln.x - bRight >= -0.2 && ln.x - bRight <= 3.5 && bCenterY >= ln.y - 0.5 && bCenterY <= ln.y + ln.h + 0.5);
  });
  if (!nearText) return false;
  const stats = gridStats === undefined ? computeScatterGridStats(allBoxes) : gridStats;
  if (!stats) {
    let hasL = false, hasR = false;
    for (const o of allBoxes) {
      if (o === box || o.w > 3 || o.h > 3 || Math.abs(o.w - box.w) > 0.12 || Math.abs(o.h - box.h) > 0.12 || Math.abs(o.y - box.y) > Math.max(0.8, Math.max(box.h, o.h))) continue;
      if (box.x - (o.x + o.w) > 0.05 && box.x - (o.x + o.w) <= 8.5) hasL = true;
      else if (o.x - bRight > 0.05 && o.x - bRight <= 8.5) hasR = true;
    }
    return !(hasL && hasR);
  }
  const maxStepGapX = Math.max(stats.stepX * 1.35, 3.0);
  if (Math.abs(box.w - stats.medW) <= stats.tolW && Math.abs(box.h - stats.medH) <= stats.tolH) {
    let hasL = false, hasR = false;
    for (const o of stats.bodyDots) {
      if (o === box || Math.abs(o.y - box.y) > Math.max(0.8, Math.max(box.h, o.h))) continue;
      if (box.x - (o.x + o.w) > 0.05 && box.x - (o.x + o.w) <= maxStepGapX) hasL = true;
      else if (o.x - bRight > 0.05 && o.x - bRight <= maxStepGapX) hasR = true;
    }
    if (hasL && hasR) return false;
  }
  const ownCol = stats.allColumns.find((c) => Math.abs(c.x - box.x) <= Math.max(0.25, stats.medW * 0.5));
  const leftGap = Math.min(...stats.bodyColumns.filter((c) => c.xRight < box.x && box.x - c.xRight > 0.05).map((c) => box.x - c.xRight), Infinity);
  if (leftGap <= maxStepGapX && ownCol && ownCol.dots.length >= 3) {
    const centers = ownCol.dots.map((d) => d.y + d.h * 0.5).sort((a, b) => a - b);
    const steps = centers.slice(0, -1).map((c, k) => centers[k + 1]! - c).filter((d) => d > 0.05 && d <= 12);
    if (steps.length >= 2 && Math.abs(median(steps) - stats.bodyCenterStepY) <= Math.max(0.25, stats.bodyCenterStepY * 0.08)) {
      const residTol = Math.max(0.4, stats.bodyCenterStepY * 0.12);
      const maxResid = Math.max(...centers.slice(1).map((c) => Math.abs(c - centers[0]! - Math.round((c - centers[0]!) / stats.bodyCenterStepY) * stats.bodyCenterStepY)));
      if (maxResid <= residTol) return false;
    }
  }
  return true;
}

function clusterTinyScatterMarkers(boxes: Boxes, pageLines?: PdfLines): { scatterBoxes: Box[]; remaining: Box[] } {
  const gridStats = computeScatterGridStats(boxes);
  const dotIndices = boxes.map((b, i) => (b.w <= 3.0 && b.h <= 3.0 && !isProseListBulletBox(b, boxes, pageLines, gridStats) ? i : -1)).filter((i) => i >= 0);
  if (dotIndices.length < 12) return { scatterBoxes: [], remaining: [...boxes] };

  const measureGaps = (primary: 'y' | 'x') => {
    const sorted = [...dotIndices].sort((a, b) => (primary === 'y' ? boxes[a]!.y - boxes[b]!.y || boxes[a]!.x - boxes[b]!.x : boxes[a]!.x - boxes[b]!.x || boxes[a]!.y - boxes[b]!.y) || a - b);
    return bucketSortedItems(sorted, (i) => (primary === 'y' ? boxes[i]!.y : boxes[i]!.x), 1.2)
      .filter((bkt) => bkt.length >= 2)
      .flatMap((bkt) => {
        const s = [...bkt].sort((a, b) => (primary === 'y' ? boxes[a]!.x - boxes[b]!.x : boxes[a]!.y - boxes[b]!.y) || a - b);
        return sortedPositiveGaps(s.map((i) => (primary === 'y' ? boxes[i]!.x : boxes[i]!.y)), s.map((i) => (primary === 'y' ? boxes[i]!.x + boxes[i]!.w : boxes[i]!.y + boxes[i]!.h)), 8.5);
      });
  };
  const hGaps = measureGaps('y'), vGaps = measureGaps('x');
  const typicalStepX = hGaps.length > 0 ? median(hGaps) : 2.8;
  const typicalStepY = vGaps.length > 0 ? median(vGaps) : typicalStepX;
  const maxGapX = Math.max(1.8, Math.min(8.5, typicalStepX * 1.65));
  const maxGapY = Math.max(1.8, Math.min(8.5, typicalStepY * 1.65));

  const rawCompGroups = sweepBoxesByGap(dotIndices.map((i) => boxes[i]!), maxGapX, maxGapY)
    .map((localIdxs) => {
      const members = localIdxs.map((li) => dotIndices[li]!);
      return { members, box: unionBBox(members.map((i) => boxes[i]!)) };
    })
    .filter((g): g is { members: number[]; box: Box } => g.box !== null);

  if (rawCompGroups.length >= 2 && pageLines?.length) {
    const uf = createUnionFind(rawCompGroups.length);
    for (let i = 0; i < rawCompGroups.length; i++) {
      for (let j = i + 1; j < rawCompGroups.length; j++) {
        const a = rawCompGroups[i]!.box, b = rawCompGroups[j]!.box;
        if (yOverlap(a, b) < -8 && Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h)) > 8) continue;
        if (hasInterveningCaptionOrProseBetween(a, b, pageLines)) continue;
        const uPair = unionBBox([a, b]);
        if (!uPair || (uPair.w >= 95 && uPair.h >= 95)) continue;
        const xGap = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
        if (xGap > 0 && hasDualColumnCaptionAroundX(((a.x < b.x ? a.x + a.w : b.x + b.w) + (a.x < b.x ? b.x : a.x)) * 0.5, uPair, pageLines, 18)) continue;
        const covering = xGap <= 16 && pageLines.some((ln) => {
          if (!IS_CAPTION_LINE(ln.text.trim())) return false;
          if (Math.min(Math.abs(ln.y - (uPair.y + uPair.h)), Math.abs(uPair.y - (ln.y + ln.h))) > 12) return false;
          const capL = ln.x - 8, capR = ln.x + ln.w + 8;
          return a.x + a.w >= capL && a.x <= capR && a.x + a.w <= capR + 4 && b.x + b.w >= capL && b.x <= capR && b.x + b.w <= capR + 4;
        });
        if (covering) uf.unite(i, j);
      }
    }
    const merged = new Map<number, number[]>();
    for (let i = 0; i < rawCompGroups.length; i++) {
      const r = uf.find(i), list = merged.get(r);
      if (list) list.push(...rawCompGroups[i]!.members);
      else merged.set(r, [...rawCompGroups[i]!.members]);
    }
    rawCompGroups.length = 0;
    for (const mem of merged.values()) {
      const u = unionBBox(mem.map((i) => boxes[i]!));
      if (u) rawCompGroups.push({ members: mem, box: u });
    }
  }

  const splitByValley = (members: number[]): number[][] => {
    const u = unionBBox(members.map((i) => boxes[i]!));
    if (!u || members.length < 24 || u.w < 55) return [members];
    const minStripGap = Math.max(3.8, typicalStepX * 1.45);
    let bestSplitX: number | null = null, bestGap = 0;
    const sortedX = [...members].sort((a, b) => boxes[a]!.x - boxes[b]!.x);
    let maxR = boxes[sortedX[0]!]!.x + boxes[sortedX[0]!]!.w;
    for (let k = 1; k < sortedX.length; k++) {
      const b = boxes[sortedX[k]!]!;
      const gap = b.x - maxR;
      if (gap > minStripGap && gap > bestGap && k >= sortedX.length * 0.25 && sortedX.length - k >= sortedX.length * 0.25) {
        bestGap = gap;
        bestSplitX = (maxR + b.x) / 2;
      }
      maxR = Math.max(maxR, b.x + b.w);
    }
    if (bestSplitX === null) {
      const eligible = bucketSortedItems(
        [...members].sort((a, b) => boxes[a]!.y - boxes[b]!.y || boxes[a]!.x - boxes[b]!.x || a - b),
        (i) => boxes[i]!.y,
        Math.max(0.8, typicalStepY * 0.4),
      ).filter((rb) => rb.length >= 2);
      if (eligible.length >= 3) {
        const events: Array<{ x: number; delta: 1 | -1 }> = [];
        for (const rb of eligible) {
          rb.sort((a, b) => boxes[a]!.x - boxes[b]!.x || a - b);
          let curMaxR = boxes[rb[0]!]!.x + boxes[rb[0]!]!.w;
          for (let k = 1; k < rb.length; k++) {
            const b = boxes[rb[k]!]!;
            if (b.x - curMaxR > minStripGap) events.push({ x: curMaxR, delta: 1 }, { x: b.x, delta: -1 });
            curMaxR = Math.max(curMaxR, b.x + b.w);
          }
        }
        events.sort((a, b) => a.x - b.x || a.delta - b.delta);
        const minRows = Math.ceil(eligible.length * 0.75);
        let curCov = 0, spanStart: number | null = null, bestW = 0, bestRows = 0;
        const evalSpan = (sL: number, sR: number) => {
          const mid = (sL + sR) * 0.5;
          const dual = hasDualColumnCaptionAroundX(mid, u, pageLines, 12);
          const spanW = sR - sL;
          if (spanW < (dual ? minStripGap : Math.max(5.0, typicalStepX * 1.8))) return;
          const empty = eligible.filter((rb) => {
            let clear = true, hasL = false, hasR = false;
            for (const i of rb) {
              const bx = boxes[i]!;
              if (bx.x < sR - 1e-6 && bx.x + bx.w > sL + 1e-6) {
                clear = false;
                break;
              }
              if (bx.x + bx.w <= sL + 1e-6) hasL = true;
              else if (bx.x >= sR - 1e-6) hasR = true;
            }
            return clear && hasL && hasR;
          }).length;
          const lc = members.filter((i) => boxes[i]!.x + boxes[i]!.w / 2 < mid).length;
          if (empty >= eligible.length * (dual ? 0.75 : 0.85) && lc >= members.length * 0.25 && members.length - lc >= members.length * 0.25
            && (empty > bestRows || (empty === bestRows && spanW > bestW))) {
            bestRows = empty;
            bestW = spanW;
            bestSplitX = mid;
          }
        };
        for (let ei = 0; ei + 1 < events.length; ei++) {
          curCov += events[ei]!.delta;
          if (events[ei + 1]!.x <= events[ei]!.x) continue;
          if (curCov >= minRows) { if (spanStart === null) spanStart = events[ei]!.x; }
          else if (spanStart !== null) {
            evalSpan(spanStart, events[ei]!.x);
            spanStart = null;
          }
        }
        if (spanStart !== null) evalSpan(spanStart, events.at(-1)!.x);
      }
    }
    if (bestSplitX === null) return [members];
    const left = members.filter((i) => boxes[i]!.x + boxes[i]!.w / 2 < bestSplitX!);
    const right = members.filter((i) => boxes[i]!.x + boxes[i]!.w / 2 >= bestSplitX!);
    return left.length < 12 || right.length < 12 ? [members] : [...splitByValley(left), ...splitByValley(right)];
  };

  const consumed = new Set<number>(), scatterBoxes: Box[] = [];
  for (const grp of rawCompGroups) {
    if (grp.members.length < 12) continue;
    for (const part of splitByValley(grp.members)) {
      if (part.length < 12) continue;
      const u = unionBBox(part.map((i) => boxes[i]!));
      if (u && u.w >= 12 && u.h >= 8 && !(u.w >= 95 && u.h >= 95)) {
        scatterBoxes.push(u);
        for (const i of part) consumed.add(i);
      }
    }
  }
  return { scatterBoxes, remaining: boxes.filter((_, i) => !consumed.has(i)) };
}

function clusterUniformSmall2DGrids(boxes: Boxes, pageLines?: PdfLines): { gridBoxes: Box[]; remaining: Box[] } {
  const cellIdx = boxes.map((b, i) => (b.w <= 10 && b.h <= 10 && b.w >= 1 && b.h >= 1 ? i : -1)).filter((i) => i >= 0);
  if (cellIdx.length < 4) return { gridBoxes: [], remaining: [...boxes] };
  const medW = median(cellIdx.map((i) => boxes[i]!.w)), medH = median(cellIdx.map((i) => boxes[i]!.h));
  const uniform = cellIdx.filter((i) => Math.abs(boxes[i]!.w - medW) <= Math.max(0.5, medW * 0.15) && Math.abs(boxes[i]!.h - medH) <= Math.max(0.5, medH * 0.15));
  if (uniform.length < 4) return { gridBoxes: [], remaining: [...boxes] };

  const rows = bucketSortedItems([...uniform].sort((a, b) => boxes[a]!.y - boxes[b]!.y), (i) => boxes[i]!.y, Math.max(0.6, medH * 0.25));
  if (rows.length < 2) return { gridBoxes: [], remaining: [...boxes] };

  const rowSegments: Array<{ indices: number[]; box: Box }> = [];
  for (const r of rows) {
    if (r.length < 2) continue;
    const sr = [...r].sort((a, b) => boxes[a]!.x - boxes[b]!.x);
    const gaps = sr.slice(0, -1).map((a, k) => boxes[sr[k + 1]!]!.x - (boxes[a]!.x + boxes[a]!.w)).filter((g) => g > 0 && g <= 8.5);
    const maxSegGap = Math.max(5.0, (gaps.length > 0 ? median(gaps) : 4.0) * 1.8);
    for (let s = 0, k = 1; k <= sr.length; k++) {
      if (k === sr.length || boxes[sr[k]!]!.x - (boxes[sr[k - 1]!]!.x + boxes[sr[k - 1]!]!.w) > maxSegGap) {
        const seg = sr.slice(s, k);
        if (seg.length >= 2) {
          const u = unionBBox(seg.map((i) => boxes[i]!));
          if (u) rowSegments.push({ indices: seg, box: u });
        }
        s = k;
      }
    }
  }
  const segCols: Array<Array<{ indices: number[]; box: Box }>> = [];
  for (const seg of rowSegments) {
    const col = segCols.find((c) => Math.abs(c[0]!.box.x - seg.box.x) <= 3 && Math.abs(c[0]!.box.w - seg.box.w) <= 3);
    if (col) col.push(seg);
    else segCols.push([seg]);
  }
  const consumed = new Set<number>(), gridBoxes: Box[] = [];
  for (const col of segCols) {
    if (col.length < 2) continue;
    col.sort((a, b) => a.box.y - b.box.y);
    const gapsY = col.slice(0, -1).map((c, r) => col[r + 1]!.box.y - (c.box.y + c.box.h)).filter((g) => g > 0 && g <= 8.5);
    const maxRowGapY = Math.min(8.5, Math.max(4.0, (gapsY.length > 0 ? median(gapsY) : 2.5) * 1.8));
    for (let s = 0, r = 1; r <= col.length; r++) {
      if (r < col.length && col[r]!.box.y - (col[r - 1]!.box.y + col[r - 1]!.box.h) <= maxRowGapY && !hasInterveningCaptionOrProseBetween(col[r - 1]!.box, col[r]!.box, pageLines)) continue;
      if (r - s >= 2) {
        const run = col.slice(s, r);
        const u = unionBBox(run.map((rr) => rr.box));
        if (u && !(u.w >= 95 && u.h >= 95)) {
          gridBoxes.push(u);
          for (const rr of run) for (const i of rr.indices) consumed.add(i);
        }
      }
      s = r;
    }
  }
  return { gridBoxes, remaining: boxes.filter((_, i) => !consumed.has(i)) };
}

function clusterCoBaselineVectorBars(boxes: Boxes, pageLines?: PdfLines): Box[] {
  const { gridBoxes, remaining: afterGrid } = clusterUniformSmall2DGrids(boxes, pageLines);
  const runPass = (input: Boxes, dir: 'vert' | 'horiz') => {
    const used = new Set<number>(), merged: Box[] = [];
    const maxGap = dir === 'horiz' ? 8.0 : 8.5, minSize = dir === 'horiz' ? 3 : 2;
    const okBox = (b: Box) => (dir === 'vert' ? b.w <= 14 && b.h >= 2 : b.h <= 6.5 && b.w >= 2);
    const baseOf = (b: Box) => (dir === 'vert' ? b.y + b.h : b.x);
    const thickOf = (b: Box) => (dir === 'vert' ? b.w : b.h);
    for (let i = 0; i < input.length; i++) {
      if (used.has(i) || !okBox(input[i]!)) continue;
      const seed = input[i]!;
      const peers = [i];
      for (let j = i + 1; j < input.length; j++) {
        if (used.has(j) || !okBox(input[j]!)) continue;
        if (Math.abs(baseOf(input[j]!) - baseOf(seed)) <= 2.5 && Math.max(thickOf(seed), thickOf(input[j]!)) / Math.max(0.1, Math.min(thickOf(seed), thickOf(input[j]!))) <= 2.5) peers.push(j);
      }
      if (peers.length < minSize) continue;
      const sorted = [...peers].sort((a, b) => (dir === 'vert' ? input[a]!.x - input[b]!.x : input[a]!.y - input[b]!.y));
      const gaps = sorted.slice(0, -1).map((a, k) => (dir === 'vert' ? input[sorted[k + 1]!]!.x - (input[a]!.x + input[a]!.w) : input[sorted[k + 1]!]!.y - (input[a]!.y + input[a]!.h))).filter((g) => g > 0
        && g <= maxGap);
      const minPosGap = gaps.length > 0 ? Math.min(...gaps) : 0;
      const sMinX = dir === 'horiz' ? Math.min(...sorted.map((idx) => input[idx]!.x)) : 0;
      const sMaxX = dir === 'horiz' ? Math.max(...sorted.map((idx) => input[idx]!.x + input[idx]!.w)) : 0;
      const groups: number[][] = [[sorted[0]!]];
      for (let k = 0; k + 1 < sorted.length; k++) {
        const a = input[sorted[k]!]!, b = input[sorted[k + 1]!]!;
        const gap = dir === 'vert' ? b.x - (a.x + a.w) : b.y - (a.y + a.h);
        const wideJump = minPosGap > 0 && gap > Math.max(5.0, minPosGap * 1.8);
        const gutterCross = dir === 'vert' && a.x + a.w <= 51.5 && b.x >= 48.5 && gap > 4.5 && (minPosGap === 0 || gap > minPosGap * 1.35);
        const capBetween = dir === 'horiz' && hasInterveningCaptionOrProseBetween({ x: sMinX, y: a.y, w: sMaxX - sMinX, h: a.h }, { x: sMinX, y: b.y, w: sMaxX - sMinX, h: b.h }, pageLines);
        if (gap > maxGap || wideJump || gutterCross || capBetween) groups.push([sorted[k + 1]!]);
        else groups.at(-1)!.push(sorted[k + 1]!);
      }
      for (const grp of groups) {
        if (grp.length < minSize) continue;
        const u = unionBBox(grp.map((idx) => input[idx]!));
        if (u && !(u.w >= 95 && u.h >= 95)) {
          merged.push(u);
          for (const idx of grp) used.add(idx);
        }
      }
    }
    return { merged, unused: input.filter((_, i) => !used.has(i)) };
  };
  const v = runPass(afterGrid, 'vert');
  const h = runPass(v.unused, 'horiz');
  return [...gridBoxes, ...v.merged, ...h.merged, ...h.unused];
}

function polygonCentroid(poly: Poly): Point2D {
  if (poly.length === 0) return [0, 0];
  let sx = 0, sy = 0;
  for (const [px, py] of poly) {
    sx += px;
    sy += py;
  }
  return [sx / poly.length, sy / poly.length];
}

function mergeAdjacentBoxes(boxes: Boxes, gapTol: number, skipFullLimit: number): Box[] {
  let current = [...boxes].sort((a, b) => (Math.abs(a.y - b.y) <= 2 ? a.x - b.x : a.y - b.y));
  for (let pass = 0; pass < 8; pass++) {
    const merged: Box[] = [];
    let changed = false;
    for (const box of current) {
      let absorbed = false;
      for (let i = 0; i < merged.length; i++) {
        const m = merged[i]!;
        const xo = xOverlap(m, box), yo = yOverlap(m, box);
        if (xo < -gapTol || yo < -gapTol) continue;
        if ((xo < 0 || yo < 0) && m.w >= 18 && m.h >= 10 && box.w >= 18 && box.h >= 10) continue;
        const u = unionBBox([m, box]);
        if (u && !(u.w >= skipFullLimit && u.h >= skipFullLimit)) {
          merged[i] = u;
          absorbed = changed = true;
          break;
        }
      }
      if (!absorbed) merged.push(box);
    }
    current = merged;
    if (!changed) break;
  }
  return current;
}

const clusterAndMergeVectorBoxes = (boxes: Boxes, pageLines?: PdfLines, skipLimit = 95): Box[] => {
  const { scatterBoxes, remaining } = clusterTinyScatterMarkers(boxes, pageLines);
  return mergeAdjacentBoxes([...scatterBoxes, ...clusterCoBaselineVectorBars(remaining, pageLines)], 2.5, skipLimit);
};

function stitchFullPageStripTiles(rawBoxes: Boxes): { stitchedFullPages: Box[]; stitchedMemberIndices: Set<number> } {
  const stitchedFullPages: Box[] = [], stitchedMemberIndices = new Set<number>();
  interface StripItem { box: Box; indices: number[]; coveredArea: number; minOrder: number }
  const combineAxis = (items: StripItem[], axis: 'horiz' | 'vert'): StripItem[] => {
    const groups: Array<{ refA: number; refB: number; refSize: number; members: StripItem[] }> = [];
    for (const item of items) {
      const a = axis === 'horiz' ? item.box.y : item.box.x, size = axis === 'horiz' ? item.box.h : item.box.w, b = a + size;
      let grp = groups.find((g) => {
        const tol = Math.min(2.0, Math.min(g.refSize, size) * 0.35);
        return Math.abs(g.refA - a) <= tol && Math.abs(g.refB - b) <= tol;
      });
      if (!grp) groups.push((grp = { refA: a, refB: b, refSize: size, members: [] }));
      grp.members.push(item);
    }
    const out: StripItem[] = [];
    for (const grp of groups) {
      const sorted = [...grp.members].sort((i1, i2) => {
        const s1 = axis === 'horiz' ? i1.box.x : i1.box.y, s2 = axis === 'horiz' ? i2.box.x : i2.box.y;
        return Math.abs(s1 - s2) <= 1e-4 ? i1.minOrder - i2.minOrder : s1 - s2;
      });
      const chains: StripItem[][] = [[sorted[0]!]];
      for (let k = 1; k < sorted.length; k++) {
        const cur = sorted[k]!, chain = chains.at(-1)!, prev = chain.at(-1)!;
        const pS = axis === 'horiz' ? prev.box.x : prev.box.y, pSize = axis === 'horiz' ? prev.box.w : prev.box.h, pE = pS + pSize;
        const cS = axis === 'horiz' ? cur.box.x : cur.box.y, cSize = axis === 'horiz' ? cur.box.w : cur.box.h;
        if (xOverlap(prev.box, cur.box) > Math.min(prev.box.w, cur.box.w) * 0.5 && yOverlap(prev.box, cur.box) > Math.min(prev.box.h, cur.box.h) * 0.5) {
          if (cur.minOrder < prev.minOrder) chain[chain.length - 1] = cur;
          continue;
        }
        if (cS - pE <= Math.min(0.5, Math.max(0.25, Math.min(cSize, pSize) * 0.35))) chain.push(cur);
        else chains.push([cur]);
      }
      for (const ch of chains) {
        if (ch.length === 1) {
          out.push(ch[0]!);
          continue;
        }
        const u = unionBBox(ch.map((c) => c.box));
        if (!u) continue;
        let span = 0, maxE = -Infinity;
        for (const c of ch) {
          const s = axis === 'horiz' ? c.box.x : c.box.y, e = s + (axis === 'horiz' ? c.box.w : c.box.h);
          if (e > Math.max(s, maxE)) {
            span += e - Math.max(s, maxE);
            maxE = e;
          }
        }
        out.push({ box: u, indices: ch.flatMap((c) => c.indices), coveredArea: Math.min(u.w * u.h, ch.reduce((acc,
          c) => acc + c.coveredArea, 0), span * (axis === 'horiz' ? u.h : u.w)), minOrder: Math.min(...ch.map((c) => c.minOrder)) });
      }
    }
    return out;
  };
  const tryPromote = (cands: StripItem[]) => {
    for (const c of cands) {
      if (c.indices.length < 2 || c.indices.some((i) => stitchedMemberIndices.has(i))) continue;
      if ((c.box.w >= 90 && c.box.h >= 85 && c.coveredArea >= Math.max(1e-6, c.box.w * c.box.h) * 0.85) || c.coveredArea >= 8000) {
        stitchedFullPages.push(c.box);
        for (const i of c.indices) stitchedMemberIndices.add(i);
      }
    }
  };
  const makeSeed = (): StripItem[] => rawBoxes.map((box, idx) => ({ box, indices: [idx], coveredArea: box.w * box.h, minOrder: idx })).filter((it) => !stitchedMemberIndices.has(it.indices[0]!));
  if (rawBoxes.length >= 2) tryPromote(combineAxis(combineAxis(makeSeed(), 'horiz'), 'vert'));
  const rem = makeSeed();
  if (rem.length >= 2) tryPromote(combineAxis(combineAxis(rem, 'vert'), 'horiz'));
  return { stitchedFullPages, stitchedMemberIndices };
}

export interface PageOperatorListLike { fnArray: ReadonlyArray<number>; argsArray: ReadonlyArray<unknown> }
export interface PageVisualBoxesResult { imageBoxes: Box[]; vectorBoxes: Box[]; fullPageImageBoxes: Box[] }

const STROKE_PATH_OPS = new Set<number>([
  pdfjsLib.OPS.stroke, pdfjsLib.OPS.closeStroke, pdfjsLib.OPS.fillStroke,
  pdfjsLib.OPS.eoFillStroke, pdfjsLib.OPS.closeFillStroke, pdfjsLib.OPS.closeEOFillStroke,
]);
const PAINTING_PATH_OPS = new Set<number>([...STROKE_PATH_OPS, pdfjsLib.OPS.fill, pdfjsLib.OPS.eoFill]);

function pointInsidePolys(pt: Point2D, rawPolys: ReadonlyArray<Poly>, rule: 'nonzero' | 'evenodd'): boolean {
  const [px, py] = pt;
  if (rule === 'evenodd') {
    let inside = false;
    for (const poly of rawPolys) {
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i]!, [xj, yj] = poly[j]!;
        if ((yi > py !== yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) inside = !inside;
      }
    }
    return inside;
  }
  let winding = 0;
  for (const poly of rawPolys) {
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i]!, [x2, y2] = poly[(i + 1) % poly.length]!;
      if (y1 <= py) { if (y2 > py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) > 0) winding += 1; }
      else if (y2 <= py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) < 0) winding -= 1;
    }
  }
  return winding !== 0;
}

function splitCellsByEdges(initialCells: Point2D[][], edges: ReadonlyArray<[Point2D, Point2D]>, maxCells = 512): Point2D[][] | null {
  let cells = initialCells;
  for (const [ea, eb] of edges) {
    if (cells.length === 0) break;
    if (cells.length >= maxCells) return null;
    const next: Point2D[][] = [];
    for (const cell of cells) {
      const left = clipPolygonByEdge(cell, ea, eb), right = clipPolygonByEdge(cell, eb, ea);
      if (left.length >= 3 && Math.abs(polygonSignedArea(left)) > 1e-4) next.push(left);
      if (right.length >= 3 && Math.abs(polygonSignedArea(right)) > 1e-4) next.push(right);
    }
    cells = next;
  }
  return cells;
}

const boundsToPoly = (b: BoxBounds): Point2D[] => [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]];

function evaluateAxisAlignedRectsFromCoords(
  rects: ReadonlyArray<BoxBounds & { dir: 1 | -1 }>,
  rule: 'nonzero' | 'evenodd',
  domain?: BoxBounds,
): Point2D[][] {
  const clipped = rects
    .map((r) => ({
      x0: domain ? Math.max(domain.x0, Math.min(domain.x1, r.x0)) : r.x0,
      x1: domain ? Math.max(domain.x0, Math.min(domain.x1, r.x1)) : r.x1,
      y0: domain ? Math.max(domain.y0, Math.min(domain.y1, r.y0)) : r.y0,
      y1: domain ? Math.max(domain.y0, Math.min(domain.y1, r.y1)) : r.y1,
      dir: r.dir,
    }))
    .filter((r) => r.x1 - r.x0 > 1e-4 && r.y1 - r.y0 > 1e-4);
  if (clipped.length === 0) return [];

  const compGroups = sweepBoxesByGap(clipped.map((r) => ({ x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 })), 1e-4, 1e-4);
  const out: Point2D[][] = [];
  for (const compIdxs of compGroups) {
    const comp = compIdxs.map((i) => clipped[i]!);
    if (comp.length === 1) {
      out.push(boundsToPoly(comp[0]!));
      continue;
    }
    const xs: number[] = [];
    for (const v of comp.flatMap((r) => [r.x0, r.x1]).sort((a, b) => a - b)) {
      if (xs.length === 0 || v - xs.at(-1)! > 1e-4) xs.push(v);
    }
    if (xs.length < 2) continue;
    const findX = (val: number) => {
      let lo = 0, hi = xs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (xs[mid]! < val - 1e-4) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const events: Array<{ y: number; xi0: number; xi1: number; delta: number }> = [];
    for (const r of comp) {
      const xi0 = findX(r.x0), xi1 = findX(r.x1);
      if (xi1 <= xi0) continue;
      const d = rule === 'evenodd' ? 1 : r.dir;
      events.push({ y: r.y0, xi0, xi1, delta: d }, { y: r.y1, xi0, xi1, delta: -d });
    }
    events.sort((a, b) => a.y - b.y);
    const diff = new Int32Array(xs.length);
    for (let ei = 0; ei < events.length;) {
      const yCur = events[ei]!.y;
      while (ei < events.length && events[ei]!.y <= yCur + 1e-4) {
        const ev = events[ei++]!;
        diff[ev.xi0] = diff[ev.xi0]! + ev.delta;
        diff[ev.xi1] = diff[ev.xi1]! - ev.delta;
      }
      if (ei >= events.length) break;
      const yNext = events[ei]!.y;
      if (yNext - yCur <= 1e-4) continue;
      let running = 0, runStart: number | null = null;
      for (let xi = 0; xi < xs.length - 1; xi++) {
        running += diff[xi]!;
        const inside = rule === 'evenodd' ? (running & 1) === 1 : running !== 0;
        if (inside && runStart === null) runStart = xs[xi]!;
        else if (!inside && runStart !== null) {
          out.push(boundsToPoly({ x0: runStart, y0: yCur, x1: xs[xi]!, y1: yNext }));
          runStart = null;
        }
      }
      if (runStart !== null) out.push(boundsToPoly({ x0: runStart, y0: yCur, x1: xs.at(-1)!, y1: yNext }));
    }
  }
  return out;
}

function evaluateParallelogramGridExact(subpaths: ReadonlyArray<Poly>, rule: 'nonzero' | 'evenodd', domainClipPoly?: Point2D[]): Point2D[][] | null {
  if (subpaths.length === 0) return [];
  const aaRects = subpaths.map((sp) => asAxisAlignedRect(sp));
  if (aaRects.every((r): r is BoxBounds & { dir: 1 | -1 } => r !== null)) {
    const aa = evaluateAxisAlignedRectsFromCoords(aaRects, rule);
    return domainClipPoly ? intersectPolySets(aa, [domainClipPoly]) : aa;
  }
  const normVerts = (sp: Poly): Point2D[] | null => {
    const n = sp.length === 5 && Math.hypot(sp[0]![0] - sp[4]![0], sp[0]![1] - sp[4]![1]) <= 1e-4 ? 4 : sp.length;
    if (n !== 4) return null;
    const v = sp.slice(0, 4) as Point2D[];
    const e0x = v[1]![0] - v[0]![0], e0y = v[1]![1] - v[0]![1], e1x = v[3]![0] - v[0]![0], e1y = v[3]![1] - v[0]![1];
    if (Math.hypot(e0x - (v[2]![0] - v[3]![0]), e0y - (v[2]![1] - v[3]![1])) > 1e-2 || Math.hypot(e1x - (v[2]![0] - v[1]![0]), e1y - (v[2]![1] - v[1]![1])) > 1e-2) return null;
    return Math.hypot(e0x, e0y) > 1e-4 && Math.hypot(e1x, e1y) > 1e-4 ? v : null;
  };
  const first = normVerts(subpaths[0]!);
  if (!first) return null;
  const o = first[0]!;
  const uLen = Math.hypot(first[1]![0] - o[0], first[1]![1] - o[1]), vLen = Math.hypot(first[3]![0] - o[0], first[3]![1] - o[1]);
  const u: Point2D = [(first[1]![0] - o[0]) / uLen, (first[1]![1] - o[1]) / uLen], v: Point2D = [(first[3]![0] - o[0]) / vLen, (first[3]![1] - o[1]) / vLen];
  const det = u[0] * v[1] - u[1] * v[0];
  if (Math.abs(det) <= 1e-4) return null;
  const toLocal = (p: Point2D): Point2D => [((p[0] - o[0]) * v[1] - (p[1] - o[1]) * v[0]) / det, (-(p[0] - o[0]) * u[1] + (p[1] - o[1]) * u[0]) / det];
  const toWorld = (s: number, t: number): Point2D => [o[0] + s * u[0] + t * v[0], o[1] + s * u[1] + t * v[1]];
  const localRects: Array<BoxBounds & { dir: 1 | -1 }> = [];
  for (const sp of subpaths) {
    const v4 = normVerts(sp);
    const r = v4 && asAxisAlignedRect(v4.map(toLocal));
    if (!r) return null;
    localRects.push(r);
  }
  const worldOut: Point2D[][] = [];
  for (const lPoly of evaluateAxisAlignedRectsFromCoords(localRects, rule)) {
    const wPoly = ensureCcwPolygon(lPoly.map(([s, t]) => toWorld(s, t)));
    if (domainClipPoly) {
      const inter = intersectConvexPolygons(wPoly, domainClipPoly);
      if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) worldOut.push(inter);
    } else if (Math.abs(polygonSignedArea(wPoly)) > 1e-4) worldOut.push(wPoly);
  }
  return worldOut;
}

function cancelDuplicateSubpaths(subpaths: ReadonlyArray<Poly>, rule: 'nonzero' | 'evenodd'): Point2D[][] {
  if (subpaths.length <= 1) return subpaths.map((sp) => [...sp]);
  const canon = (sp: Poly): { key: string; dir: 1 | -1 } => {
    const closed = sp.length >= 4 && Math.hypot(sp[0]![0] - sp.at(-1)![0], sp[0]![1] - sp.at(-1)![1]) <= 1e-4 ? sp.slice(0, -1) : sp;
    const rotKey = (pts: Poly) => {
      const strs = pts.map(([x, y]) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`);
      let best = 0;
      for (let i = 1; i < strs.length; i++) if (strs[i]! < strs[best]!) best = i;
      return strs.slice(best).concat(strs.slice(0, best)).join(';');
    };
    const kFwd = rotKey(closed), kRev = rotKey([...closed].reverse());
    return kFwd <= kRev ? { key: kFwd, dir: 1 } : { key: kRev, dir: -1 };
  };
  const buckets = new Map<string, { poly: Point2D[]; count: number }>();
  for (const sp of subpaths) {
    const { key, dir } = canon(sp);
    const existing = buckets.get(key);
    if (rule === 'evenodd') {
      if (existing) buckets.delete(key);
      else buckets.set(key, { poly: [...sp], count: 1 });
    }
    else if (!existing) buckets.set(key, { poly: [...sp], count: dir });
    else {
      existing.count += dir;
      if (existing.count === 0) buckets.delete(key);
    }
  }
  const out: Point2D[][] = [];
  for (const { poly, count } of buckets.values()) for (let t = 0; t < Math.abs(count); t++) out.push(poly);
  return out;
}

function evaluateCompoundPolygons(
  rawSubpathsIn: ReadonlyArray<Poly>,
  rule: 'nonzero' | 'evenodd',
  domainRect?: BoxBounds,
  truncatedFlag?: { value: boolean },
  subdivDepth = 0,
): Point2D[][] {
  const subpaths = cancelDuplicateSubpaths(rawSubpathsIn, rule);
  if (subpaths.length === 0) return [];
  const domainPoly = domainRect ? boundsToPoly(domainRect) : undefined;
  const exactGrid = evaluateParallelogramGridExact(subpaths, rule, domainPoly);
  if (exactGrid !== null) return exactGrid;

  const working: Point2D[][] = [], consumed = new Uint8Array(subpaths.length), rectMeta = subpaths.map((sp) => asAxisAlignedRect(sp));
  for (let i = 0; i < subpaths.length; i++) {
    if (consumed[i] || !rectMeta[i]) continue;
    const outer = rectMeta[i]!;
    for (let j = 0; j < subpaths.length; j++) {
      if (i === j || consumed[j] || !rectMeta[j]) continue;
      const inner = rectMeta[j]!;
      if (!(inner.x0 > outer.x0 + 1e-4 && inner.x1 < outer.x1 - 1e-4 && inner.y0 > outer.y0 + 1e-4 && inner.y1 < outer.y1 - 1e-4) || (rule !== 'evenodd' && outer.dir === inner.dir)) continue;
      const strips: BoxBounds[] = [
        { x0: outer.x0, y0: outer.y0, x1: inner.x0, y1: outer.y1 }, { x0: inner.x1, y0: outer.y0, x1: outer.x1, y1: outer.y1 },
        { x0: inner.x0, y0: outer.y0, x1: inner.x1, y1: inner.y0 }, { x0: inner.x0, y0: inner.y1, x1: inner.x1, y1: outer.y1 },
      ];
      if (!subpaths.every((o, k) => {
        if (k === i || k === j || consumed[k]) return true;
        const ob = rawPolyBBox(o);
        return strips.every((st) => ob.x1 < st.x0 - 1e-4 || ob.x0 > st.x1 + 1e-4 || ob.y1 < st.y0 - 1e-4 || ob.y0 > st.y1 + 1e-4);
      })) continue;
      consumed[i] = consumed[j] = 1;
      for (const st of strips) if (st.x1 - st.x0 > 1e-4 && st.y1 - st.y0 > 1e-4) working.push(boundsToPoly(st));
      break;
    }
  }
  for (let i = 0; i < subpaths.length; i++) if (!consumed[i]) working.push([...subpaths[i]!]);
  if (working.length === 0) return [];

  const bbs = working.map(rawPolyBBox), visited = new Uint8Array(working.length), outAll: Point2D[][] = [];
  for (let i = 0; i < working.length; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i], comp: Point2D[][] = [];
    while (queue.length > 0) {
      const cur = queue.pop()!, cb = bbs[cur]!;
      comp.push(working[cur]!);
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
      if (domainPoly) outAll.push(...intersectPolySets([p], [domainPoly]));
      else outAll.push(p);
      continue;
    }
    const compGrid = evaluateParallelogramGridExact(comp, rule, domainPoly);
    if (compGrid !== null) {
      outAll.push(...compGrid);
      continue;
    }

    const fb = domainRect ?? rawPolyBBox(comp.flat());
    const edges: Array<[Point2D, Point2D]> = [];
    for (const fp of comp) for (let ei = 0; ei < fp.length; ei++) {
      const ea = fp[ei]!, eb = fp[(ei + 1) % fp.length]!;
      if (Math.hypot(eb[0] - ea[0], eb[1] - ea[1]) > 1e-4) edges.push([ea, eb]);
    }
    const bspCells = splitCellsByEdges([boundsToPoly(fb)], edges, 512);
    if (bspCells !== null) {
      for (const fc of bspCells) if (pointInsidePolys(polygonCentroid(fc), comp, rule)) outAll.push(fc);
      continue;
    }

    const ysRaw: number[] = [fb.y0, fb.y1];
    const allEdges: Array<BoxBounds & { ax: number; ay: number; bx: number; by: number }> = [];
    for (const sp of comp) for (let ei = 0; ei < sp.length; ei++) {
      const [ax, ay] = sp[ei]!, [bx, by] = sp[(ei + 1) % sp.length]!;
      if (ay >= fb.y0 - 1e-6 && ay <= fb.y1 + 1e-6) ysRaw.push(Math.max(fb.y0, Math.min(fb.y1, ay)));
      const ey0 = Math.min(ay, by), ey1 = Math.max(ay, by);
      if (Math.hypot(bx - ax, by - ay) <= 1e-9 || ey1 < fb.y0 - 1e-6 || ey0 > fb.y1 + 1e-6) continue;
      if (Math.abs(bx - ax) > 1e-9) {
        for (const xb of [fb.x0, fb.x1]) if ((ax < xb && bx > xb) || (bx < xb && ax > xb)) {
          const iy = ay + ((xb - ax) / (bx - ax)) * (by - ay);
          if (iy >= fb.y0 - 1e-6 && iy <= fb.y1 + 1e-6) ysRaw.push(Math.max(fb.y0, Math.min(fb.y1, iy)));
        }
      }
      allEdges.push({ ax, ay, bx, by, x0: Math.min(ax, bx), x1: Math.max(ax, bx), y0: ey0, y1: ey1 });
    }
    allEdges.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    let checked = 0, hitBudget = false;
    const activeEdges: typeof allEdges = [];
    for (const e1 of allEdges) {
      if (checked >= 50_000) {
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
        if (++checked > 50_000) {
          hitBudget = true;
          break;
        }
        const d1x = e1.bx - e1.ax, d1y = e1.by - e1.ay, d2x = e2.bx - e2.ax, d2y = e2.by - e2.ay;
        const denom = d1x * d2y - d1y * d2x;
        if (Math.abs(denom) <= 1e-9) continue;
        const t = ((e2.ax - e1.ax) * d2y - (e2.ay - e1.ay) * d2x) / denom;
        const u = ((e2.ax - e1.ax) * d1y - (e2.ay - e1.ay) * d1x) / denom;
        if (t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6) {
          const ix = e1.ax + t * d1x, iy = e1.ay + t * d1y;
          if (ix >= fb.x0 - 1e-6 && ix <= fb.x1 + 1e-6 && iy >= fb.y0 - 1e-6 && iy <= fb.y1 + 1e-6) ysRaw.push(Math.max(fb.y0, Math.min(fb.y1, iy)));
        }
      }
      activeEdges.push(e1);
    }
    if (hitBudget) {
      const dw = fb.x1 - fb.x0, dh = fb.y1 - fb.y0;
      if (subdivDepth < 8 && (dw > 0.2 || dh > 0.2)) {
        const subA = dh >= dw ? { ...fb, y1: (fb.y0 + fb.y1) * 0.5 } : { ...fb, x1: (fb.x0 + fb.x1) * 0.5 };
        const subB = dh >= dw ? { ...fb, y0: (fb.y0 + fb.y1) * 0.5 } : { ...fb, x0: (fb.x0 + fb.x1) * 0.5 };
        outAll.push(...evaluateCompoundPolygons(comp, rule, subA, truncatedFlag, subdivDepth + 1), ...evaluateCompoundPolygons(comp, rule, subB, truncatedFlag, subdivDepth + 1));
        continue;
      }
      if (truncatedFlag) truncatedFlag.value = true;
    }
    const ys: number[] = [];
    for (const yv of ysRaw.sort((a, b) => a - b)) if (ys.length === 0 || yv - ys.at(-1)! > 1e-6) ys.push(yv);
    const clampX = (xv: number) => Math.max(fb.x0, Math.min(fb.x1, xv));
    for (let j = 0; j + 1 < ys.length; j++) {
      const y0 = ys[j]!, y1 = ys[j + 1]!, yMid = (y0 + y1) * 0.5;
      if (y1 - y0 <= 1e-6) continue;
      const hits: Array<{ x0: number; x1: number; xMid: number; dir: 1 | -1 }> = [];
      for (const sp of comp) for (let ei = 0; ei < sp.length; ei++) {
        const [ax, ay] = sp[ei]!, [bx, by] = sp[(ei + 1) % sp.length]!;
        if (Math.abs(by - ay) <= 1e-9 || yMid < Math.min(ay, by) || yMid >= Math.max(ay, by)) continue;
        const x0 = ax + ((y0 - ay) / (by - ay)) * (bx - ax), x1 = ax + ((y1 - ay) / (by - ay)) * (bx - ax);
        hits.push({ x0, x1, xMid: (x0 + x1) * 0.5, dir: by > ay ? 1 : -1 });
      }
      if (hits.length < 2) continue;
      hits.sort((a, b) => (Math.abs(a.xMid - b.xMid) > 1e-9 ? a.xMid - b.xMid : a.x0 + a.x1 - (b.x0 + b.x1)));
      let acc = 0;
      for (let hi = 0; hi + 1 < hits.length; hi++) {
        const lE = hits[hi]!, rE = hits[hi + 1]!;
        acc += rule === 'evenodd' ? 1 : lE.dir;
        if (!(rule === 'evenodd' ? (acc & 1) === 1 : acc !== 0)) continue;
        if (Math.max(rE.x0, rE.x1) <= fb.x0 + 1e-6 || Math.min(lE.x0, lE.x1) >= fb.x1 - 1e-6) continue;
        const xL0 = clampX(lE.x0), xR0 = clampX(rE.x0), xL1 = clampX(lE.x1), xR1 = clampX(rE.x1);
        if (Math.max(xR0 - xL0, xR1 - xL1) <= 1e-6) continue;
        const trap: Point2D[] = [
          ...(xR0 - xL0 > 1e-6 ? [[xL0, y0], [xR0, y0]] as Point2D[] : [[(xL0 + xR0) * 0.5, y0]] as Point2D[]),
          ...(xR1 - xL1 > 1e-6 ? [[xR1, y1], [xL1, y1]] as Point2D[] : [[(xL1 + xR1) * 0.5, y1]] as Point2D[]),
        ];
        if (trap.length >= 3 && Math.abs(polygonSignedArea(trap)) > 1e-7) outAll.push(ensureCcwPolygon(trap));
      }
    }
  }
  return outAll;
}

function clipSegmentAgainstConvexPoly(a: Point2D, b: Point2D, poly: Poly): [number, number] | null {
  if (poly.length < 3) return null;
  const areaSign = polygonSignedArea(poly) >= 0 ? 1 : -1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  let t0 = 0, t1 = 1;
  for (let i = 0; i < poly.length; i++) {
    const p0 = poly[i]!, p1 = poly[(i + 1) % poly.length]!;
    const nx = -(p1[1] - p0[1]) * areaSign, ny = (p1[0] - p0[0]) * areaSign;
    const denom = nx * dx + ny * dy, num = nx * (p0[0] - a[0]) + ny * (p0[1] - a[1]);
    if (Math.abs(denom) <= 1e-12) { if (num > 1e-6) return null; }
    else if (denom > 0) t0 = Math.max(t0, num / denom);
    else t1 = Math.min(t1, num / denom);
    if (t0 > t1 + 1e-6) return null;
  }
  return t1 - t0 > 1e-4 ? [Math.max(0, t0), Math.min(1, t1)] : null;
}

function isSubpathTruncatedIntoMultipleComponents(rawPolyline: Poly, closed: boolean, clipPolys: ReadonlyArray<Point2D[]>): boolean {
  if (rawPolyline.length < 2 || clipPolys.length === 0) return false;
  if (clipPolys.length === 1) {
    const cp = clipPolys[0]!, areaSign = polygonSignedArea(cp) >= 0 ? 1 : -1;
    if (rawPolyline.every((pt) => cp.every((p0, i) => {
      const p1 = cp[(i + 1) % cp.length]!;
      return -(p1[1] - p0[1]) * areaSign * (pt[0] - p0[0]) + (p1[0] - p0[0]) * areaSign * (pt[1] - p0[1]) >= -1e-4;
    }))) return false;
  }
  const segCount = closed ? rawPolyline.length : rawPolyline.length - 1;
  let runs = 0, activeRun = false, firstStart = false, lastEnd = false;
  for (let s = 0; s < segCount; s++) {
    const ivs = clipPolys.map((cp) => clipSegmentAgainstConvexPoly(rawPolyline[s]!, rawPolyline[(s + 1) % rawPolyline.length]!, cp)).filter((v): v is [number,
      number] => v !== null).sort((u, v) => u[0] - v[0]);
    if (ivs.length === 0) {
      activeRun = false;
      continue;
    }
    const merged: Array<[number, number]> = [ivs[0]!];
    for (let k = 1; k < ivs.length; k++) {
      const last = merged.at(-1)!;
      if (ivs[k]![0] <= last[1] + 1e-4) last[1] = Math.max(last[1], ivs[k]![1]);
      else merged.push(ivs[k]!);
    }
    if (s === 0 && merged[0]![0] <= 1e-4) firstStart = true;
    for (const iv of merged) {
      if (iv[0] > 1e-4 || !activeRun) runs += 1;
      activeRun = iv[1] >= 1 - 1e-4;
    }
    if (s === segCount - 1 && activeRun) lastEnd = true;
  }
  if (closed && firstStart && lastEnd && runs >= 2) runs -= 1;
  return runs >= 2;
}

export function extractPageVisualBoxesFromOperatorList(
  opList: PageOperatorListLike,
  viewport: { width: number; height: number; transform?: ReadonlyArray<number> },
  pageLines?: PdfLines,
): PageVisualBoxesResult {
  const OPS = pdfjsLib.OPS;
  const pageW = Math.max(1, viewport.width), pageH = Math.max(1, viewport.height);
  const vpTransform: Matrix2D = viewport.transform && viewport.transform.length >= 6 ? toMatrix2D(viewport.transform) : [1, 0, 0, -1, 0, pageH];

  type IndexedPoly = BoxBounds & { poly: Point2D[] };
  interface ClipLayer { subpaths: Point2D[][]; rule: 'nonzero' | 'evenodd'; bbox?: BoxBounds; edgeCount?: number;
    cachedVisiblePolys?: IndexedPoly[]; localDomainCache?: Map<string, IndexedPoly[]>; cacheTruncated?: boolean }
  interface ClipState { visiblePolys: Point2D[][] | null; clipLayers: ClipLayer[]; hasHoles: boolean; clipPct: Box | null; clippedEmpty: boolean }
  interface GStateSnapshot { ctm: Matrix2D; lineWidth: number; lineCap: number; lineJoin: number; miterLimit: number; dashArray: number[]; dashPhase: number; clip: ClipState }
  interface FormFrame { savedDepth: number; bboxPct: Box | null; clippedEmpty: boolean; hadInnerClip: boolean;
    hadOwnBbox: boolean; hasImage: boolean; hasVector: boolean; hasShading: boolean; hasText: boolean; pendingStrokeCount: number;
    vectorBoxes: Box[]; imageBoxes: Box[] }

  const EMPTY_CLIP = (clipLayers: ClipLayer[]): ClipState => ({ visiblePolys: [], clipLayers, hasHoles: false, clipPct: null, clippedEmpty: true });
  const rawSingleFullPageImages: Box[] = [], rawNonFullRasterBoxes: Box[] = [], rawVectorBoxes: Box[] = [];
  const pendingStrokeBuckets: Array<{ pieces: Box[]; union: Box; isDashed: boolean; isClipTruncated: boolean; targetForm: FormFrame | null }> = [];
  const deferredForms: Array<{ frame: FormFrame; parent: FormFrame | null; clipHasHoles: boolean }> = [];
  const gStateStack: GStateSnapshot[] = [], frameDepthStack: Array<{ savedDepth: number; isGroup: boolean; hadOwnBbox: boolean }> = [], formStack: FormFrame[] = [];

  let ctm: Matrix2D = [1, 0, 0, 1, 0, 0], lineWidth = 1, lineCap = 0, lineJoin = 0, miterLimit = 10, dashArray: number[] = [], dashPhase = 0;
  let currentClipState: ClipState = { visiblePolys: null, clipLayers: [], hasHoles: false, clipPct: null, clippedEmpty: false };
  let pendingPathClip: 'nonzero' | 'evenodd' | null = null;

  const pushGState = () => gStateStack.push({ ctm: [...ctm], lineWidth, lineCap, lineJoin, miterLimit, dashArray: [...dashArray], dashPhase, clip: currentClipState });
  const popGState = () => {
    const s = gStateStack.pop();
    if (!s) return;
    ({ ctm, lineWidth, lineCap, lineJoin, miterLimit, dashArray, dashPhase, clip: currentClipState } = s);
  };
  const restoreTo = (depth: number) => { while (gStateStack.length > depth) popGState(); };

  const getLayerBBox = (layer: ClipLayer): BoxBounds => layer.bbox ?? (layer.bbox = rawPolyBBox(layer.subpaths.flat()));
  const getLayerEdgeCount = (layer: ClipLayer): number => layer.edgeCount ?? (layer.edgeCount = layer.subpaths.reduce((a, sp) => a + sp.length, 0));
  const indexPolys = (polys: Point2D[][]): IndexedPoly[] => polys.map((poly) => ({ poly, ...rawPolyBBox(poly) }));
  const evalLayerForDomain = (layer: ClipLayer, raw: BoxBounds): { polys: IndexedPoly[]; truncated: boolean } => {
    const q: BoxBounds = { x0: Math.floor(raw.x0 * 100) / 100, y0: Math.floor(raw.y0 * 100) / 100, x1: Math.ceil(raw.x1 * 100) / 100, y1: Math.ceil(raw.y1 * 100) / 100 };
    const key = `${q.x0.toFixed(2)},${q.y0.toFixed(2)},${q.x1.toFixed(2)},${q.y1.toFixed(2)}`;
    const hit = layer.localDomainCache?.get(key);
    if (hit) return { polys: hit, truncated: false };
    const trunc = { value: false };
    const built = indexPolys(evaluateCompoundPolygons(layer.subpaths, layer.rule, q, trunc));
    if (!trunc.value) {
      if (!layer.localDomainCache) layer.localDomainCache = new Map();
      if (layer.localDomainCache.size < 64) layer.localDomainCache.set(key, built);
    }
    return { polys: built, truncated: trunc.value };
  };

  const intersectRegion = (region: Point2D[][], parent: ClipState, extraLayer?: ClipLayer): ClipState => {
    const nextLayers = extraLayer ? [...parent.clipLayers, extraLayer] : parent.clipLayers;
    if (parent.visiblePolys === null && parent.clipLayers.length > 0) {
      const candPct = boundsToNormalizedBBox(rawPolyBBox(region.flat()));
      const mergedPct = candPct && parent.clipPct ? intersectBBox(candPct, parent.clipPct) : (candPct ?? parent.clipPct);
      return mergedPct ? { visiblePolys: null, clipLayers: nextLayers, hasHoles: true, clipPct: mergedPct, clippedEmpty: false } : EMPTY_CLIP(nextLayers);
    }
    const nextVisible = intersectPolySets(region, parent.visiblePolys ?? [VIEWPORT_POLY]);
    const bboxPct = nextVisible.length > 0 ? boundsToNormalizedBBox(rawPolyBBox(nextVisible.flat())) : null;
    return bboxPct ? { visiblePolys: nextVisible, clipLayers: nextLayers, hasHoles: parent.hasHoles, clipPct: bboxPct, clippedEmpty: false } : EMPTY_CLIP(nextLayers);
  };

  const applyClipBox = (rawBbox: ArrayLike<number> | null | undefined, clipCtm: Matrix2D, parent: ClipState): ClipState => {
    if (parent.clippedEmpty) return EMPTY_CLIP(parent.clipLayers);
    if (!isNumericArrayLike(rawBbox, 4)) return parent;
    const [bx0, by0, bx1, by1] = [Number(rawBbox[0]), Number(rawBbox[1]), Number(rawBbox[2]), Number(rawBbox[3])];
    if (![bx0, by0, bx1, by1].every(Number.isFinite) || bx1 === bx0 || by1 === by0) return EMPTY_CLIP(parent.clipLayers);
    const poly = rectToViewportPolygon(Math.min(bx0, bx1), Math.min(by0, by1), Math.max(bx0, bx1), Math.max(by0, by1), clipCtm, vpTransform, pageW, pageH);
    return poly ? intersectRegion([poly], parent, { subpaths: [poly], rule: 'nonzero' }) : EMPTY_CLIP(parent.clipLayers);
  };

  const applyClipSubpaths = (subpaths: Point2D[][], clipMode: 'nonzero' | 'evenodd', parent: ClipState): ClipState => {
    if (parent.clippedEmpty || subpaths.length === 0) return EMPTY_CLIP(parent.clipLayers);
    const valid = subpaths.filter(hasNonZeroExtentAndNonCollinear);
    if (valid.length === 0) return EMPTY_CLIP(parent.clipLayers);
    const nextLayers = [...parent.clipLayers, { subpaths: valid, rule: clipMode }];
    const outerBbox = boundsToNormalizedBBox(rawPolyBBox(valid.flat()));

    if (parent.visiblePolys !== null || parent.clipLayers.length === 0) {
      const gridSurv = evaluateParallelogramGridExact(valid, clipMode, [...VIEWPORT_POLY]);
      if (gridSurv !== null) {
        const combined = parent.visiblePolys === null ? gridSurv : intersectPolySets(parent.visiblePolys, gridSurv);
        const bboxPct = combined.length > 0 ? boundsToNormalizedBBox(rawPolyBBox(combined.flat())) : null;
        return bboxPct ? { visiblePolys: combined, clipLayers: nextLayers, hasHoles: parent.hasHoles || valid.length > 1
          || combined.length > 1, clipPct: bboxPct, clippedEmpty: false } : EMPTY_CLIP(nextLayers);
      }
      const edges: Array<[Point2D, Point2D]> = [];
      for (const sp of valid) for (let i = 0; i < sp.length; i++) {
        const a = sp[i]!, b = sp[(i + 1) % sp.length]!;
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-4) edges.push([a, b]);
      }
      if (edges.length <= 64) {
        const cells = splitCellsByEdges(parent.visiblePolys ? [...parent.visiblePolys] : [[...VIEWPORT_POLY]], edges, 512);
        if (cells !== null) {
          const surviving = cells.filter((c) => pointInsidePolys(polygonCentroid(c), valid, clipMode));
          const bboxPct = surviving.length > 0 ? boundsToNormalizedBBox(rawPolyBBox(surviving.flat())) : null;
          return bboxPct ? { visiblePolys: surviving, clipLayers: nextLayers, hasHoles: parent.hasHoles || valid.length > 1
            || !isConvexPolygon(valid[0]!), clipPct: bboxPct, clippedEmpty: false } : EMPTY_CLIP(nextLayers);
        }
      }
    }
    const deferredPct = outerBbox && parent.clipPct ? intersectBBox(outerBbox, parent.clipPct) : (outerBbox ?? parent.clipPct);
    return deferredPct ? { visiblePolys: null, clipLayers: nextLayers, hasHoles: true, clipPct: deferredPct, clippedEmpty: false } : EMPTY_CLIP(nextLayers);
  };

  const clampBoundsToLayers = (seed: BoxBounds): BoxBounds | null => {
    let eff = { ...seed };
    for (const l of currentClipState.clipLayers) {
      const lb = getLayerBBox(l);
      if (lb.x1 >= lb.x0 && lb.y1 >= lb.y0) eff = { x0: Math.max(eff.x0, lb.x0), y0: Math.max(eff.y0, lb.y0), x1: Math.min(eff.x1, lb.x1), y1: Math.min(eff.y1, lb.y1) };
      if (eff.x1 <= eff.x0 + 1e-6 || eff.y1 <= eff.y0 + 1e-6) return null;
    }
    return eff;
  };
  const evalLayerPolys = (l: ClipLayer, domain: BoxBounds): IndexedPoly[] | null => {
    if (getLayerEdgeCount(l) <= 96) {
      if (l.cachedVisiblePolys) return l.cachedVisiblePolys;
      const trunc = { value: false };
      const built = indexPolys(evaluateCompoundPolygons(l.subpaths, l.rule, { x0: 0, y0: 0, x1: 100, y1: 100 }, trunc));
      if (!trunc.value) l.cachedVisiblePolys = built;
      return trunc.value ? null : built;
    }
    const { polys, truncated } = evalLayerForDomain(l, domain);
    return truncated ? null : polys;
  };
  const clipPolyToActiveState = (poly: Point2D[] | null, override?: ReadonlyArray<IndexedPoly[] | null>): Box[] => {
    if (!poly || currentClipState.clippedEmpty) return [];
    if (currentClipState.clipLayers.length === 0 && poly.every(([px, py]) => px >= 0 && px <= 100 && py >= 0 && py <= 100)) {
      const b = polygonToNormalizedBBox(poly);
      return b ? [b] : [];
    }
    if (currentClipState.visiblePolys !== null) {
      return groupBoxesByConnectivity(intersectPolySets([poly], currentClipState.visiblePolys).map(polygonToNormalizedBBox).filter((b): b is Box => b !== null), 0.4);
    }
    const vpClipped = intersectConvexPolygons(poly, VIEWPORT_POLY);
    if (vpClipped.length < 3 || Math.abs(polygonSignedArea(vpClipped)) <= 1e-4) return [];
    if (currentClipState.clipLayers.length === 0) {
      const b = polygonToNormalizedBBox(vpClipped);
      return b ? [b] : [];
    }
    const eff = clampBoundsToLayers(rawPolyBBox(vpClipped));
    if (!eff) return [];
    let cells: Point2D[][] = [vpClipped];
    for (let li = 0; li < currentClipState.clipLayers.length && cells.length > 0; li++) {
      const layer = currentClipState.clipLayers[li]!;
      const preSolved = override?.[li] ?? null;
      const next: Point2D[][] = [];
      if (preSolved !== null) {
        for (const c of cells) {
          const cb = rawPolyBBox(c);
          for (const lp of preSolved) {
            if (lp.x1 < cb.x0 - 1e-4 || lp.x0 > cb.x1 + 1e-4 || lp.y1 < cb.y0 - 1e-4 || lp.y0 > cb.y1 + 1e-4) continue;
            const inter = intersectConvexPolygons(c, lp.poly);
            if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) next.push(inter);
          }
        }
      } else {
        const isTightened = eff.x0 > 1e-3 || eff.y0 > 1e-3 || eff.x1 < 100 - 1e-3 || eff.y1 < 100 - 1e-3;
        const useScoped = isTightened && getLayerEdgeCount(layer) > 96;
        if (!useScoped && !layer.cachedVisiblePolys && !layer.cacheTruncated) {
          const trunc = { value: false };
          const built = indexPolys(evaluateCompoundPolygons(layer.subpaths, layer.rule, { x0: 0, y0: 0, x1: 100, y1: 100 }, trunc));
          if (trunc.value) layer.cacheTruncated = true;
          else layer.cachedVisiblePolys = built;
        }
        for (const c of cells) {
          const cr = rawPolyBBox(c);
          const sc = isTightened ? { x0: Math.max(cr.x0, eff.x0), y0: Math.max(cr.y0, eff.y0), x1: Math.min(cr.x1, eff.x1), y1: Math.min(cr.y1, eff.y1) } : cr;
          if (sc.x1 <= sc.x0 + 1e-6 || sc.y1 <= sc.y0 + 1e-6) continue;
          const lPolys = !useScoped && !layer.cacheTruncated && layer.cachedVisiblePolys ? layer.cachedVisiblePolys : evalLayerForDomain(layer, sc).polys;
          for (const lp of lPolys) {
            if (lp.x1 < sc.x0 - 1e-4 || lp.x0 > sc.x1 + 1e-4 || lp.y1 < sc.y0 - 1e-4 || lp.y0 > sc.y1 + 1e-4) continue;
            const inter = intersectConvexPolygons(c, lp.poly);
            if (inter.length >= 3 && Math.abs(polygonSignedArea(inter)) > 1e-4) next.push(inter);
          }
        }
      }
      cells = next;
    }
    return groupBoxesByConnectivity(cells.map(polygonToNormalizedBBox).filter((b): b is Box => b !== null), 0.4);
  };

  const recordRasterBBox = (clipped: Box | null, allowThin = false) => {
    if (!clipped || clipped.w <= 0 || clipped.h <= 0) return;
    if (!allowThin && clipped.w < 5 && clipped.h < 5 && (clipped.w < 0.2 || clipped.h < 0.2)) return;
    if (clipped.w >= 90 && clipped.h >= 85) rawSingleFullPageImages.push(clipped);
    else {
      rawNonFullRasterBoxes.push(clipped);
      formStack.at(-1)?.imageBoxes.push(clipped);
    }
    for (const f of formStack) f.hasImage = true;
  };
  const recordImagePoly = (poly: Point2D[] | null) => {
    const ps = clipPolyToActiveState(poly);
    for (const b of ps) recordRasterBBox(b, ps.length >= 2);
  };
  const pushVecBox = (c: Box, af: FormFrame | undefined | null = formStack.at(-1)) => {
    if ((c.w < 0.05 && c.h < 0.05) || (c.w >= 95 && c.h >= 95)) return;
    if (af) {
      af.hasVector = true;
      af.vectorBoxes.push(c);
    } else rawVectorBoxes.push(c);
  };
  const recordVectorPoly = (poly: Point2D[] | null) => {
    const af = formStack.at(-1);
    for (const c of clipPolyToActiveState(poly)) pushVecBox(c, af);
  };

  const isCaptionOwnedByOther = (cap: PositionedPdfLine, cur: Box, others: Boxes, extras?: Boxes, skip = -1) => {
    const curD = Math.min(Math.abs(cap.y - (cur.y + cur.h)), Math.abs(cur.y - (cap.y + cap.h)));
    const closer = (ob: Box) => ob.w >= 6 && ob.h >= 4 && xOverlap(lineToBox(cap), ob) > 0 && Math.min(Math.abs(cap.y - (ob.y + ob.h)), Math.abs(ob.y - (cap.y + cap.h))) + 1 < curD;
    return others.some(closer) || Boolean(extras?.some((ob, i) => i !== skip && closer(ob)));
  };

  const splitStrokes = (pieces: Boxes, isDashed: boolean, isClipTrunc: boolean, others: Boxes, extras?: Boxes, skip = -1): Box[] => {
    const uAll = unionBBox(pieces);
    if (!uAll || !pageLines?.length || (isDashed && !isClipTrunc)) return uAll ? [uAll] : [];
    const rel = pageLines.filter((ln) => ln.text.trim() && ln.y >= uAll.y - 18 && ln.y <= uAll.y + uAll.h + 18 && ln.x + ln.w >= uAll.x - 10 && ln.x <= uAll.x + uAll.w + 10);
    if (rel.filter((ln) => IS_CAPTION_LINE(ln.text.trim())).length < 2 && !rel.some((ln) => ln.y + ln.h * 0.5 > uAll.y + 0.5 && ln.y + ln.h * 0.5 < uAll.y + uAll.h - 0.5)) return [uAll];
    const findGap = (axis: 'x' | 'y', valid: (gL: number, gR: number) => boolean) => {
      if (pieces.length < 2) return null;
      const s = [...pieces].sort((a, b) => (axis === 'x' ? a.x - b.x : a.y - b.y));
      let maxE = axis === 'x' ? s[0]!.x + s[0]!.w : s[0]!.y + s[0]!.h, bestMid: number | null = null, bestG = 0;
      for (let k = 1; k < s.length; k++) {
        const curS = axis === 'x' ? s[k]!.x : s[k]!.y, curE = curS + (axis === 'x' ? s[k]!.w : s[k]!.h);
        if (curS - maxE > 0.2 && curS - maxE > bestG && valid(maxE, curS)) {
          bestG = curS - maxE;
          bestMid = (maxE + curS) * 0.5;
        }
        maxE = Math.max(maxE, curE);
      }
      return bestMid;
    };
    const matchCap = (box: Box, pred: (cx: number) => boolean, exclude?: PositionedPdfLine) =>
      rel.find((ln) => ln !== exclude && IS_CAPTION_LINE(ln.text.trim()) && !isCaptionOwnedByOther(ln, uAll, others, extras, skip)
        && pred(ln.x + ln.w * 0.5) && Math.min(Math.abs(ln.y - (box.y + box.h)), Math.abs(box.y - (ln.y + ln.h))) <= 18
        && ln.x + ln.w >= box.x - 4 && ln.x <= box.x + box.w + 4);
    const trySplitAxis = (axis: 'x' | 'y', mid: number | null) => {
      if (mid === null) return null;
      const coord = (p: Box) => (axis === 'x' ? p.x + p.w * 0.5 : p.y + p.h * 0.5);
      const a = pieces.filter((p) => coord(p) < mid), b = pieces.filter((p) => coord(p) >= mid);
      const uA = unionBBox(a), uB = unionBBox(b);
      if (!uA || !uB || uA.w < 8 || uA.h < 6 || uB.w < 8 || uB.h < 6) return null;
      return [...splitStrokes(a, isDashed, isClipTrunc, others, extras, skip), ...splitStrokes(b, isDashed, isClipTrunc, others, extras, skip)];
    };
    const sx = findGap('x', (gL, gR) => {
      const mid = (gL + gR) * 0.5;
      const uL = unionBBox(pieces.filter((p) => p.x + p.w * 0.5 < mid)), uR = unionBBox(pieces.filter((p) => p.x + p.w * 0.5 >= mid));
      if (!uL || !uR || uL.w < 8 || uL.h < 6 || uR.w < 8 || uR.h < 6 || yOverlap(uL, uR) < Math.min(uL.h, uR.h) * 0.45) return false;
      const lc = matchCap(uL, (cx) => cx < mid);
      return Boolean(lc && matchCap(uR, (cx) => cx >= mid, lc));
    });
    const sy = sx === null ? findGap('y', (gL, gR) => hasInterveningCaptionOrProseBetween({ x: uAll.x, y: uAll.y,
      w: uAll.w, h: Math.max(0.1, gL - uAll.y) }, { x: uAll.x, y: gR, w: uAll.w, h: Math.max(0.1, uAll.y + uAll.h - gR) }, rel)) : null;
    return trySplitAxis('x', sx) ?? trySplitAxis('y', sy) ?? [uAll];
  };

  const finalizeForm = (frame: FormFrame, parent: FormFrame | null, clipHasHoles: boolean) => {
    if (frame.clippedEmpty || (!frame.hasVector && !frame.hasShading)) return;
    const vecUnion = unionBBox(frame.vectorBoxes);
    const tight = frame.bboxPct && frame.bboxPct.w >= 6 && frame.bboxPct.h >= 5 && !(frame.bboxPct.w >= 95 && frame.bboxPct.h >= 95);
    const largeChildren = [...clusterAndMergeVectorBoxes(frame.vectorBoxes, pageLines), ...clusterAndMergeVectorBoxes(frame.imageBoxes, pageLines)].filter((b) => b.w >= 18 && b.h >= 10);
    const disjoint = largeChildren.some((a, i) => largeChildren.slice(i + 1).some((b) => xOverlap(a, b) < 0 || yOverlap(a, b) < 0));
    const useForm = Boolean(tight && !disjoint && !frame.hadInnerClip && !clipHasHoles && (frame.hasShading || (vecUnion && vecUnion.w * vecUnion.h >= frame.bboxPct!.w * frame.bboxPct!.h * 0.15)));
    const push = useForm && frame.bboxPct ? [frame.bboxPct] : frame.vectorBoxes;
    if (push.length === 0) return;
    if (parent) {
      parent.hasVector = true;
      parent.vectorBoxes.push(...push);
    } else rawVectorBoxes.push(...push);
  };

  const applyDash = (d: unknown, p: unknown) => {
    dashArray = Array.isArray(d) ? d.map(Number).filter((v) => Number.isFinite(v) && v >= 0) : [];
    const ph = Number(p);
    dashPhase = Number.isFinite(ph) ? ph : 0;
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i], args = opList.argsArray[i];
    if (fn === OPS.save) pushGState();
    else if (fn === OPS.restore) {
      if (gStateStack.length > (frameDepthStack.at(-1) ? frameDepthStack.at(-1)!.savedDepth + 1 : 0)) popGState();
      pendingPathClip = null;
    } else if (fn === OPS.setLineWidth && Array.isArray(args) && Number.isFinite(Number(args[0])) && Number(args[0]) >= 0) lineWidth = Number(args[0]);
    else if (fn === OPS.setLineCap && Array.isArray(args) && [0, 1, 2].includes(Number(args[0]))) lineCap = Number(args[0]);
    else if (fn === OPS.setLineJoin && Array.isArray(args) && [0, 1, 2].includes(Number(args[0]))) lineJoin = Number(args[0]);
    else if (fn === OPS.setMiterLimit && Array.isArray(args) && Number.isFinite(Number(args[0])) && Number(args[0]) >= 1) miterLimit = Number(args[0]);
    else if (fn === OPS.setDash && Array.isArray(args) && args.length >= 2) applyDash(args[0], args[1]);
    else if (fn === OPS.setGState && Array.isArray(args) && Array.isArray(args[0])) {
      for (const entry of args[0]) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const [k, v] = entry;
        if (k === 'D' && Array.isArray(v) && v.length >= 2) applyDash(v[0], v[1]);
        else if (typeof v === 'number' && Number.isFinite(v)) {
          if (k === 'LW' && v >= 0) lineWidth = v;
          else if (k === 'LC' && [0, 1, 2].includes(v)) lineCap = v;
          else if (k === 'LJ' && [0, 1, 2].includes(v)) lineJoin = v;
          else if (k === 'ML' && v >= 1) miterLimit = v;
        }
      }
    } else if (fn === OPS.clip) pendingPathClip = 'nonzero';
    else if (fn === OPS.eoClip) pendingPathClip = 'evenodd';
    else if (fn === OPS.endPath) pendingPathClip = null;
    else if (fn === OPS.beginGroup) {
      const savedDepth = gStateStack.length;
      pushGState();
      pendingPathClip = null;
      const g = (Array.isArray(args) ? args[0] : args) as { bbox?: ArrayLike<number> | null; matrix?: ArrayLike<number> | null } | null | undefined;
      currentClipState = applyClipBox(g?.bbox, g && isNumericArrayLike(g.matrix, 6) ? multiplyMatrix2D(ctm, toMatrix2D(g.matrix)) : ctm, currentClipState);
      frameDepthStack.push({ savedDepth, isGroup: true, hadOwnBbox: isNumericArrayLike(g?.bbox, 4) });
    } else if (fn === OPS.endGroup) {
      pendingPathClip = null;
      if (frameDepthStack.at(-1)?.isGroup) {
        const f = frameDepthStack.pop()!;
        restoreTo(f.savedDepth);
        if (f.hadOwnBbox) for (const ff of formStack) ff.hadInnerClip = true;
      } else popGState();
    } else if (fn === OPS.transform && isNumericArrayLike(args, 6)) ctm = multiplyMatrix2D(ctm, toMatrix2D(args));
    else if (fn === OPS.paintFormXObjectBegin) {
      const savedDepth = gStateStack.length;
      pushGState();
      pendingPathClip = null;
      const fa = Array.isArray(args) ? args : [];
      if (isNumericArrayLike(fa[0], 6)) ctm = multiplyMatrix2D(ctm, toMatrix2D(fa[0]));
      const hadOwnBbox = isNumericArrayLike(fa[1], 4);
      currentClipState = applyClipBox(fa[1] as ArrayLike<number> | null | undefined, ctm, currentClipState);
      frameDepthStack.push({ savedDepth, isGroup: false, hadOwnBbox });
      formStack.push({ savedDepth, bboxPct: currentClipState.clipPct, clippedEmpty: currentClipState.clippedEmpty,
        hadInnerClip: false, hadOwnBbox, hasImage: false, hasVector: false, hasShading: false, hasText: false,
        pendingStrokeCount: 0, vectorBoxes: [], imageBoxes: [] });
    } else if (fn === OPS.paintFormXObjectEnd) {
      pendingPathClip = null;
      const frame = formStack.pop();
      if (frameDepthStack.at(-1) && !frameDepthStack.at(-1)!.isGroup) frameDepthStack.pop();
      if (frame) {
        restoreTo(frame.savedDepth);
        const parent = formStack.at(-1) ?? null;
        if (parent) {
          if (frame.hadInnerClip || frame.hadOwnBbox) parent.hadInnerClip = true;
          if (frame.imageBoxes.length > 0) parent.imageBoxes.push(...frame.imageBoxes);
          parent.pendingStrokeCount += frame.pendingStrokeCount;
        }
        if (frame.pendingStrokeCount > 0) deferredForms.push({ frame, parent, clipHasHoles: currentClipState.hasHoles });
        else finalizeForm(frame, parent, currentClipState.hasHoles);
      } else popGState();
    } else if (fn === OPS.showText || fn === OPS.showSpacedText || fn === OPS.nextLineShowText || fn === OPS.nextLineSetSpacingShowText) {
      for (const f of formStack) f.hasText = true;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
      recordImagePoly(rectToViewportPolygon(0, 0, 1, 1, ctm, vpTransform, pageW, pageH));
    } else if (fn === OPS.paintImageXObjectRepeat || fn === OPS.paintImageMaskXObjectRepeat) {
      const ra = Array.isArray(args) ? args : [], isMask = fn === OPS.paintImageMaskXObjectRepeat;
      const sx = Number(ra[1] ?? 1), kx = isMask ? Number(ra[2] ?? 0) : 0, ky = isMask ? Number(ra[3] ?? 0) : 0, sy = Number(ra[isMask ? 4 : 2] ?? 1);
      const posArr = ra[isMask ? 5 : 3];
      if (isNumericArrayLike(posArr, 2)) {
        const vis: Box[] = [];
        for (let p = 0; p + 1 < Math.min(posArr.length, 40_000); p += 2) {
          vis.push(...clipPolyToActiveState(rectToViewportPolygon(0, 0, 1, 1, multiplyMatrix2D(ctm, [sx, kx, ky, sy, Number(posArr[p] ?? 0), Number(posArr[p + 1] ?? 0)]), vpTransform, pageW, pageH)));
        }
        if (vis.length > 0) for (const mb of mergeAdjacentBoxes(vis, 1.5, 96)) recordRasterBBox(mb);
      } else recordImagePoly(rectToViewportPolygon(0, 0, 1, 1, ctm, vpTransform, pageW, pageH));
    } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 3) {
      const pathOp = Number(args[0]), rawSubpaths = args[1], minMax = args[2];
      const hasSub = Array.isArray(rawSubpaths) && rawSubpaths.length > 0;
      const pendingClip = pendingPathClip;
      pendingPathClip = null;

      if (PAINTING_PATH_OPS.has(pathOp)) {
        const isFill = pathOp !== OPS.stroke && pathOp !== OPS.closeStroke, isStroke = STROKE_PATH_OPS.has(pathOp);
        const rule: 'evenodd' | 'nonzero' = pathOp === OPS.eoFill || pathOp === OPS.eoFillStroke || pathOp === OPS.closeEOFillStroke ? 'evenodd' : 'nonzero';
        let handled = false;
        if (isFill && hasSub) {
          handled = true;
          const fillPolys = parseConstructPathSubpathsToViewportPolygons(rawSubpaths, ctm, vpTransform, pageW, pageH);
          if (fillPolys.length === 1 && isConvexPolygon(fillPolys[0]!)) recordVectorPoly(ensureCcwPolygon(fillPolys[0]!));
          else if (fillPolys.length > 0) {
            const cp = currentClipState.clipPct && !currentClipState.clippedEmpty ? currentClipState.clipPct : null;
            const clipped = evaluateCompoundPolygons(fillPolys, rule, cp ? { x0: cp.x, y0: cp.y, x1: cp.x + cp.w, y1: cp.y + cp.h } : undefined).flatMap((fc) => clipPolyToActiveState(fc));
            const af = formStack.at(-1);
            for (const comp of groupBoxesByConnectivity(clipped, 0.4)) pushVecBox(comp, af);
          }
        }
        if (isStroke && hasSub) {
          handled = true;
          const strokeGroups = parseConstructPathStrokeSubpathGroupsToViewportPolys(rawSubpaths, Math.max(0, lineWidth * 0.5),
            ctm, vpTransform, pageW, pageH, { lineCap, lineJoin, miterLimit, dashArray, dashPhase });
          let clipComps: Box[] | null = null;
          for (const grp of strokeGroups) {
            let grpLayerPolys: Array<IndexedPoly[] | null> | undefined;
            let grpEnv: BoxBounds | null = null;
            if (currentClipState.visiblePolys === null && currentClipState.clipLayers.length > 0) {
              const allPts = grp.isDashed && pageLines?.length ? [...grp.polys.flat(), ...grp.rawPolyline] : grp.polys.flat();
              const rawE = rawPolyBBox(allPts);
              const env = clampBoundsToLayers({ x0: Math.max(0, rawE.x0), y0: Math.max(0, rawE.y0), x1: Math.min(100, rawE.x1), y1: Math.min(100, rawE.y1) });
              if (!env) continue;
              grpEnv = env;
              grpLayerPolys = currentClipState.clipLayers.map((l) => evalLayerPolys(l, env));
            }
            const visBoxes = grp.polys.flatMap((q) => clipPolyToActiveState(q, grpLayerPolys));
            if (visBoxes.length === 0) continue;
            let isClipTrunc = false;
            if (grp.isDashed && pageLines?.length && grp.rawPolyline.length >= 2) {
              let activeClipPolys: Point2D[][];
              if (currentClipState.clipLayers.length === 0) activeClipPolys = [[...VIEWPORT_POLY]];
              else if (currentClipState.visiblePolys !== null) activeClipPolys = currentClipState.visiblePolys;
              else {
                let cells: Point2D[][] = [[...VIEWPORT_POLY]];
                const evEnv = grpEnv ?? { x0: 0, y0: 0, x1: 100, y1: 100 };
                for (let li = 0; li < currentClipState.clipLayers.length && cells.length > 0; li++) {
                  const l = currentClipState.clipLayers[li]!;
                  const lps = grpLayerPolys?.[li] ?? l.cachedVisiblePolys ?? indexPolys(evaluateCompoundPolygons(l.subpaths, l.rule, evEnv, { value: false }));
                  cells = intersectPolySets(cells, lps.map((p) => p.poly));
                }
                activeClipPolys = cells;
              }
              isClipTrunc = isSubpathTruncatedIntoMultipleComponents(grp.rawPolyline, grp.closed, activeClipPolys);
            }
            if (clipComps === null) clipComps = currentClipState.clipLayers.length > 0 ? clipPolyToActiveState([...VIEWPORT_POLY]) : [];
            const emitBucket = (pieces: Boxes) => {
              if (pieces.length === 0) return;
              const af = formStack.at(-1) ?? null;
              if (!pageLines?.length || pieces.length === 1) {
                const u = pieces.length === 1 ? pieces[0]! : unionBBox(pieces);
                if (u) pushVecBox(u, af);
                return;
              }
              const u = unionBBox(pieces);
              if (!u) return;
              pendingStrokeBuckets.push({ pieces: [...pieces], union: u, isDashed: grp.isDashed, isClipTruncated: isClipTrunc, targetForm: af });
              if (af) {
                af.hasVector = true;
                af.pendingStrokeCount += 1;
              }
            };
            if (clipComps.length >= 2) {
              const buckets = clipComps.map(() => [] as Box[]), unbucketed: Box[] = [];
              for (const vb of visBoxes) {
                const idx = clipComps.findIndex((cc) => xOverlap(vb, cc) > -0.05 && yOverlap(vb, cc) > -0.05);
                (idx >= 0 ? buckets[idx]! : unbucketed).push(vb);
              }
              for (const bkt of buckets) emitBucket(bkt);
              emitBucket(unbucketed);
            } else emitBucket(visBoxes);
          }
        }
        if (!handled && isNumericArrayLike(minMax, 4)) {
          const [x0, y0, x1, y1] = [Number(minMax[0]), Number(minMax[1]), Number(minMax[2]), Number(minMax[3])];
          if ([x0, y0, x1, y1].every(Number.isFinite) && (x1 !== x0 || y1 !== y0)) {
            const pad = isStroke ? Math.max(0, lineWidth * 0.5) : 0;
            recordVectorPoly(rectToViewportPolygon(Math.min(x0, x1) - pad, Math.min(y0, y1) - pad, Math.max(x0, x1) + pad, Math.max(y0, y1) + pad, ctm, vpTransform, pageW, pageH));
          }
        }
      }
      if (pendingClip) {
        for (const f of formStack) f.hadInnerClip = true;
        if (hasSub) {
          const subPolys = parseConstructPathSubpathsToViewportPolygons(rawSubpaths, ctm, vpTransform, pageW, pageH);
          currentClipState = subPolys.length > 0 ? applyClipSubpaths(subPolys, pendingClip, currentClipState) : EMPTY_CLIP(currentClipState.clipLayers);
        } else if (isNumericArrayLike(minMax, 4)) currentClipState = applyClipBox(minMax, ctm, currentClipState);
      }
    } else if (fn === OPS.shadingFill && !currentClipState.clippedEmpty && currentClipState.clipPct) {
      const shade = clipPolyToActiveState([...VIEWPORT_POLY]).filter((b) => !(b.w >= 95 && b.h >= 95) && b.w > 0.2 && b.h > 0.2);
      const af = formStack.at(-1);
      if (shade.length > 0) {
        if (af) {
          af.hasShading = af.hasVector = true;
          af.vectorBoxes.push(...shade);
        } else rawVectorBoxes.push(...shade);
      }
    }
  }

  if (pendingStrokeBuckets.length > 0) {
    const sharedBase = [...rawVectorBoxes, ...rawNonFullRasterBoxes, ...deferredForms.flatMap((df) => [...df.frame.vectorBoxes, ...df.frame.imageBoxes])];
    const unions = pendingStrokeBuckets.map((b) => b.union);
    for (let bi = 0; bi < pendingStrokeBuckets.length; bi++) {
      const bkt = pendingStrokeBuckets[bi]!;
      const split = splitStrokes(bkt.pieces, bkt.isDashed, bkt.isClipTruncated, sharedBase, unions, bi);
      for (const comp of split.length === 1 ? split : groupBoxesByConnectivity(split, 0.4)) {
        if ((comp.w < 0.05 && comp.h < 0.05) || (comp.w >= 95 && comp.h >= 95)) continue;
        if (bkt.targetForm) bkt.targetForm.vectorBoxes.push(comp);
        else rawVectorBoxes.push(comp);
      }
    }
  }
  for (const df of deferredForms) finalizeForm(df.frame, df.parent, df.clipHasHoles);

  const fullPageImageBoxes: Box[] = [];
  if (rawSingleFullPageImages.length > 0) {
    const bg = unionBBox(rawSingleFullPageImages);
    if (bg) fullPageImageBoxes.push(bg);
  }
  const { stitchedFullPages, stitchedMemberIndices } = stitchFullPageStripTiles(rawNonFullRasterBoxes);
  fullPageImageBoxes.push(...stitchedFullPages);
  const { scatterBoxes: rScatter, remaining: rNonScatter } = clusterTinyScatterMarkers(rawNonFullRasterBoxes.filter((_, i) => !stitchedMemberIndices.has(i)), pageLines);
  let imageBoxes = mergeAdjacentBoxes([...rScatter, ...clusterCoBaselineVectorBars(rNonScatter, pageLines)], 1.5, 96).filter((b) => b.w >= 5 && b.h >= 4).slice(0, 8);
  const rawVectors = clusterAndMergeVectorBoxes(rawVectorBoxes, pageLines).filter((b) => b.w >= 8 && b.h >= 6 && !(b.w >= 95 && b.h >= 95)).slice(0, 12);

  const vectorBoxes: Box[] = [], droppedImgs = new Set<number>();
  for (const vb of rawVectors) {
    const vbA = Math.max(1e-6, vb.w * vb.h);
    let subsumed = false;
    for (let idx = 0; idx < imageBoxes.length; idx++) {
      const ib = imageBoxes[idx]!, ibA = Math.max(1e-6, ib.w * ib.h), xo = xOverlap(vb, ib), yo = yOverlap(vb, ib);
      if (xo <= 0 || yo <= 0) continue;
      const inter = xo * yo;
      if (ibA >= vbA * 0.8 && inter / vbA > 0.65) {
        subsumed = true;
        break;
      }
      if (vbA > ibA * 1.6 && inter / ibA > 0.65) droppedImgs.add(idx);
    }
    if (!subsumed) vectorBoxes.push(vb);
  }
  if (droppedImgs.size > 0) imageBoxes = imageBoxes.filter((_, idx) => !droppedImgs.has(idx));
  return { imageBoxes, vectorBoxes: vectorBoxes.slice(0, 10), fullPageImageBoxes: fullPageImageBoxes.slice(0, 4) };
}

async function extractPdfPositionedPages(buffer: Buffer): Promise<{
  numPages: number;
  totalChars: number;
  pagesLines: PositionedPdfLine[][];
  pagesImageBoxes: Box[][];
  pagesVectorBoxes: Box[][];
  pagesFullPageImageBoxes: Box[][];
} | null> {
  try {
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer), disableFontFace: true, useSystemFonts: true, verbosity: 0 });
    const pdfDoc = await loadingTask.promise;
    const pagesLines: PositionedPdfLine[][] = [], pagesImageBoxes: Box[][] = [], pagesVectorBoxes: Box[][] = [], pagesFullPageImageBoxes: Box[][] = [];
    let totalChars = 0;
    try {
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const viewport = page.getViewport({ scale: 1.0 });
        const pageW = Math.max(1, viewport.width), pageH = Math.max(1, viewport.height);
        const vpTransform: Matrix2D = Array.isArray(viewport.transform) && viewport.transform.length >= 6 ? toMatrix2D(viewport.transform) : [1, 0, 0, -1, 0, pageH];
        const [textContent, opList] = await Promise.all([page.getTextContent(), page.getOperatorList().catch(() => null)]);
        const spans: PositionedPdfSpan[] = [];
        for (const rawItem of textContent.items) {
          if (!rawItem || typeof rawItem !== 'object' || !('str' in rawItem)) continue;
          const str = sanitizePdfTextSpan(String(rawItem.str ?? ''));
          if (!str.trim()) continue;
          totalChars += str.trim().length;
          const tf = Array.isArray(rawItem.transform) ? (rawItem.transform as number[]) : [1, 0, 0, 1, 0, 0];
          const [t0, t1, t2, t3, px, py] = [Number(tf[0] ?? 1), Number(tf[1] ?? 0), Number(tf[2] ?? 0), Number(tf[3] ?? 1), Number(tf[4] ?? 0), Number(tf[5] ?? 0)];
          const fontH = Math.max(4, Math.hypot(t2, t3) || Number(rawItem.height ?? 10));
          const itemW = Math.max(1, Number(rawItem.width ?? str.length * fontH * 0.45));
          const dN = Math.hypot(t0, t1) || 1, uN = Math.hypot(t2, t3) || 1;
          const [ux, uy, vx, vy] = [t0 / dN, t1 / dN, t2 / uN, t3 / uN];
          const bb = rawPolyBBox([
            applyMatrix2D(vpTransform, px - vx * fontH * 0.15, py - vy * fontH * 0.15),
            applyMatrix2D(vpTransform, px + ux * itemW - vx * fontH * 0.15, py + uy * itemW - vy * fontH * 0.15),
            applyMatrix2D(vpTransform, px + vx * fontH * 0.85, py + vy * fontH * 0.85),
            applyMatrix2D(vpTransform, px + ux * itemW + vx * fontH * 0.85, py + uy * itemW + vy * fontH * 0.85),
          ]);
          spans.push({ text: str, x: clampPct((bb.x0 / pageW) * 100), y: clampPct((bb.y0 / pageH) * 100),
            w: clampPct(((bb.x1 - bb.x0) / pageW) * 100), h: clampPct(Math.max(0.6, ((bb.y1 - bb.y0) / pageH) * 100)),
            fontSize: fontH });
        }
        const lines = assemblePositionedLines(p, spans);
        const vis = opList ? extractPageVisualBoxesFromOperatorList(opList, viewport, lines) : { imageBoxes: [], vectorBoxes: [], fullPageImageBoxes: [] };
        pagesLines.push(lines);
        pagesImageBoxes.push(vis.imageBoxes);
        pagesVectorBoxes.push(vis.vectorBoxes);
        pagesFullPageImageBoxes.push(vis.fullPageImageBoxes);
      }
    } finally {
      await pdfDoc.cleanup().catch(() => undefined);
      await loadingTask.destroy().catch(() => undefined);
    }
    return { numPages: pdfDoc.numPages, totalChars, pagesLines, pagesImageBoxes, pagesVectorBoxes, pagesFullPageImageBoxes };
  } catch {
    return null;
  }
}

const DEFAULT_LOCAL_PP_STRUCTURE_URL = 'http://127.0.0.1:8080';
const PP_STRUCTURE_HEALTH_TIMEOUT_MS = 2_500;
export const DEFAULT_PP_STRUCTURE_TIMEOUT_MS = 600_000;
export const DEFAULT_PP_STRUCTURE_BATCH_SIZE = 2;
const HOST_CLI_VISION_CACHE_TTL_MS = 10_000;
const LOCAL_PP_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0', 'pp-structure', 'host.docker.internal']);
const LOOPBACK_ENDPOINT_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const DEFAULT_BUILTIN_CAPABILITIES: ParserServiceStatus['capabilities'] = {
  layout: true, tableMarkdown: true, formulaLatex: true, figureCrop: false, page1CoverFilter: true,
};

export interface NodeHttpJsonPostOptions { url: string; headers?: Record<string, string>; body: string; timeoutMs: number; socketTimeoutMs?: number; signal?: AbortSignal }
export interface NodeHttpJsonPostResponse { ok: boolean; status: number; bodyText: string }

function createHttpAbortError(fallbackMessage: string, reason?: unknown): Error {
  const err = reason instanceof Error
    ? new Error(reason.message || fallbackMessage, { cause: (reason as { cause?: unknown }).cause })
    : new Error(typeof reason === 'string' && reason.trim() ? reason : fallbackMessage);
  err.name = 'AbortError';
  const code = reason instanceof Error ? (reason as NodeJS.ErrnoException).code : undefined;
  if (typeof code === 'string' && code.length > 0) (err as NodeJS.ErrnoException).code = code;
  return err;
}

function formatNetworkErrorDiagnostic(err: unknown): string {
  const desc = (item: unknown) => {
    if (!(item instanceof Error)) return String(item);
    const code = (item as NodeJS.ErrnoException).code;
    return `${item.name}${typeof code === 'string' ? `[${code}]` : ''}: ${item.message}`;
  };
  const cause = err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  return (cause !== undefined ? `${desc(err)} | cause=${desc(cause)}` : desc(err)).slice(0, 320);
}

export async function postJsonWithNodeHttp(opts: NodeHttpJsonPostOptions): Promise<NodeHttpJsonPostResponse> {
  if (opts.signal?.aborted) throw createHttpAbortError('PP-StructureV3 HTTP request aborted.', opts.signal.reason);
  const parsed = new URL(opts.url);
  const transport = parsed.protocol === 'https:' ? https : http;
  const bodyBuf = Buffer.from(opts.body, 'utf8');
  const effectiveTimeout = Math.max(opts.socketTimeoutMs ?? opts.timeoutMs, opts.timeoutMs, 1_000);

  return new Promise<NodeHttpJsonPostResponse>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    const cleanup = () => opts.signal?.removeEventListener('abort', onAbort);
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    const succeed = (res: NodeHttpJsonPostResponse) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(res);
      }
    };
    const onAbort = () => {
      const err = createHttpAbortError('PP-StructureV3 HTTP request aborted.', opts.signal?.reason);
      req?.destroy(err);
      fail(err);
    };

    req = transport.request(parsed, { method: 'POST', agent: false, timeout: effectiveTimeout, headers: { ...(opts.headers ?? {}), 'Content-Length': String(bodyBuf.byteLength) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer | string) => chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c));
      res.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))));
      res.on('aborted', () => fail(createHttpAbortError('PP-StructureV3 HTTP response stream aborted.')));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        succeed({ ok: status >= 200 && status < 300, status, bodyText: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.setTimeout(effectiveTimeout, () => {
      const err = Object.assign(new Error(`PP-StructureV3 HTTP request timed out after ${effectiveTimeout}ms.`), { code: 'ETIMEDOUT' });
      req?.destroy(err);
      fail(err);
    });
    req.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    req.end(bodyBuf);
  });
}

function isSafeParserHttpUrl(rawUrl: string): URL | null {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return (u.protocol === 'http:' || u.protocol === 'https:') && h !== '169.254.169.254' && h !== 'metadata.google.internal' ? u : null;
  } catch {
    return null;
  }
}

function resolveConfiguredPPStructureUrls(env: EnvMap = process.env) {
  const raw = (env.FIELDNOTES_PP_STRUCTURE_URL ?? '').trim() || (env.PP_STRUCTURE_V3_URL ?? '').trim();
  const explicit = raw.length > 0;
  if (explicit && DISABLED_PARSER_VALUES.has(raw.toLowerCase())) {
    return { disabled: true, explicit: true, baseUrl: '', healthUrl: '', parseUrl: '' };
  }
  const parsed = isSafeParserHttpUrl(explicit ? raw : DEFAULT_LOCAL_PP_STRUCTURE_URL);
  if (!parsed) return { disabled: true, explicit, baseUrl: '', healthUrl: '', parseUrl: '' };
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const hasSuffix = /\/(?:layout-parsing|parse)$/i.test(cleanPath);
  const baseUrl = `${parsed.origin}${hasSuffix ? cleanPath.replace(/\/(?:layout-parsing|parse)$/i, '') : cleanPath}`;
  return { disabled: false, explicit, baseUrl, healthUrl: `${baseUrl}/health`, parseUrl: hasSuffix ? `${parsed.origin}${cleanPath}` : `${baseUrl}/layout-parsing` };
}

function isRemotePPStructureUrl(baseUrl: string): boolean {
  try {
    return Boolean(baseUrl) && !LOCAL_PP_HOSTNAMES.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolvePPStructureAuth(env: EnvMap = process.env): { hasToken: boolean; authHeader: string | null } {
  const raw = (env.PP_STRUCTURE_V3_TOKEN ?? env.FIELDNOTES_PP_STRUCTURE_TOKEN ?? '').trim();
  return raw ? { hasToken: true, authHeader: /^(?:Bearer|token)\s+/i.test(raw) ? raw : `Bearer ${raw}` } : { hasToken: false, authHeader: null };
}

export function redactParserSecrets(text: string, env: EnvMap = process.env): string {
  if (!text) return text;
  const secrets = new Set<string>();
  const add = (raw: string | undefined) => {
    const t = (raw ?? '').trim();
    if (!t) return;
    if (t.length >= 3) secrets.add(t);
    const stripped = t.replace(/^(?:Bearer|token)\s+/i, '').trim();
    if (stripped.length >= 3) {
      secrets.add(stripped);
      try {
        const enc = encodeURIComponent(stripped);
        if (enc.length >= 3) secrets.add(enc);
      } catch { /* ignore */ }
    }
  };
  for (const src of env === process.env ? [env] : [env, process.env]) {
    add(src.PP_STRUCTURE_V3_TOKEN);
    add(src.FIELDNOTES_PP_STRUCTURE_TOKEN);
    add(src.FIELDNOTES_LOCAL_VLM_API_KEY);
  }
  let safe = text;
  for (const s of Array.from(secrets).sort((a, b) => b.length - a.length)) safe = redactSecret(safe, s);
  return safe;
}

const ACCELERATOR_ALIASES: Record<string, ParserAcceleratorMode> = {
  '': 'auto', auto: 'auto',
  pp_structure_gpu: 'pp_structure_gpu', gpu: 'pp_structure_gpu', docker_gpu: 'pp_structure_gpu',
  pp_structure_remote: 'pp_structure_remote', remote: 'pp_structure_remote', colab: 'pp_structure_remote',
  local_vlm: 'local_vlm', local_vlm_openai: 'local_vlm', vlm: 'local_vlm', mlx_vlm: 'local_vlm',
  host_cli_vision: 'host_cli_vision', cli_vision: 'host_cli_vision', cli: 'host_cli_vision',
  pp_structure_cpu: 'pp_structure_cpu', pp_structure_docker: 'pp_structure_cpu', pp_structure_v3_docker: 'pp_structure_cpu', cpu: 'pp_structure_cpu', docker: 'pp_structure_cpu',
  builtin: 'builtin', builtin_local: 'builtin', local: 'builtin',
};

export function resolveParserAcceleratorMode(env: EnvMap = process.env): ParserAcceleratorMode {
  return ACCELERATOR_ALIASES[(env.FIELDNOTES_PARSER_ACCELERATOR ?? '').trim().toLowerCase()] ?? 'auto';
}

export function getParserAcceleratorHealthSummary(env: EnvMap = process.env): NonNullable<HealthResponse['parserAccelerator']> {
  const ppUrls = resolveConfiguredPPStructureUrls(env);
  const rawVlm = (env.FIELDNOTES_LOCAL_VLM_URL ?? '').trim();
  const rawCli = (env.FIELDNOTES_VISION_CLI_HARNESS ?? env.FIELDNOTES_CLI_HARNESS ?? '').trim();
  return {
    requestedMode: resolveParserAcceleratorMode(env),
    ppStructureConfigured: !ppUrls.disabled,
    ppStructureEndpoint: ppUrls.disabled ? null : ppUrls.parseUrl,
    localVlmConfigured: rawVlm.length > 0 && !DISABLED_PARSER_VALUES.has(rawVlm.toLowerCase()),
    visionCliHint: rawCli.length > 0 && !DISABLED_PARSER_VALUES.has(rawCli.toLowerCase()) ? rawCli : null,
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

const makePpProbe = (overrides: Partial<PPStructureProbeResult> & Pick<PPStructureProbeResult, 'statusText'>): PPStructureProbeResult => ({
  configured: true, explicit: false, healthy: false, reachable: false, httpStatus: null, authError: false,
  endpoint: null, baseUrl: null, isRemote: false, device: 'cpu', gpuAvailable: false, gpuName: null,
  recommendedBatchSize: DEFAULT_PP_STRUCTURE_BATCH_SIZE, maxConcurrency: 1, authRequired: false,
  capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES }, ...overrides,
});

export async function probePPStructureHealth(env: EnvMap = process.env): Promise<PPStructureProbeResult> {
  const urls = resolveConfiguredPPStructureUrls(env);
  const auth = resolvePPStructureAuth(env);
  if (urls.disabled) {
    return makePpProbe({ configured: false, explicit: urls.explicit, authRequired: auth.hasToken, statusText: 'Built-in local PDF parser active (Docker PP-StructureV3 disabled).' });
  }
  const isRemote = isRemotePPStructureUrl(urls.baseUrl);
  const base: Partial<PPStructureProbeResult> = { explicit: urls.explicit, baseUrl: urls.baseUrl, isRemote, authRequired: auth.hasToken };
  const headers: Record<string, string> = { Accept: 'application/json', ...(auth.authHeader ? { Authorization: auth.authHeader } : {}) };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PP_STRUCTURE_HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(urls.healthUrl, { method: 'GET', headers, signal: controller.signal });
    const reached = { ...base, reachable: true, httpStatus: res.status, endpoint: urls.parseUrl };
    if (res.status === 401 || res.status === 403) {
      return makePpProbe({ ...reached, authError: true, authRequired: true, statusText: `PP-StructureV3 at ${urls.baseUrl} rejected authentication (HTTP ${res.status}); verify PP_STRUCTURE_V3_TOKEN.` });
    }
    if (!res.ok) return makePpProbe({ ...reached, statusText: `Docker PP-StructureV3 responded HTTP ${res.status}; using built-in local parser.` });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      ready?: boolean;
      version?: string;
      serviceVersion?: string;
      device?: string;
      gpuAvailable?: boolean;
      gpuName?: string | null;
      recommendedBatchSize?: number;
      maxConcurrency?: number;
      authRequired?: boolean;
      capabilities?: Partial<ParserServiceStatus['capabilities']>;
    } | null;
    const rawDev = typeof body?.device === 'string' ? body.device.trim().toLowerCase() : '';
    const isGpu = rawDev ? rawDev.startsWith('gpu') || rawDev.startsWith('cuda') : body?.gpuAvailable === true;
    const device: 'gpu' | 'cpu' = isGpu ? 'gpu' : 'cpu';
    const gpuAvailable = typeof body?.gpuAvailable === 'boolean' ? body.gpuAvailable : isGpu;
    const gpuName = typeof body?.gpuName === 'string' && body.gpuName.trim() ? redactParserSecrets(body.gpuName.trim(), env) : null;
    const posInt = (v: unknown, max: number, fb: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.min(max, Math.floor(v)) : fb);
    const parsedMeta = {
      ...reached, device, gpuAvailable, gpuName,
      recommendedBatchSize: posInt(body?.recommendedBatchSize, 24, isGpu ? 6 : DEFAULT_PP_STRUCTURE_BATCH_SIZE),
      maxConcurrency: posInt(body?.maxConcurrency, 16, isGpu ? 2 : 1),
      authRequired: typeof body?.authRequired === 'boolean' ? body.authRequired : auth.hasToken,
      serviceVersion: body?.serviceVersion ?? body?.version,
    };
    if (body && (body.ok === false || body.ready === false)) {
      return makePpProbe({ ...parsedMeta, statusText: `Docker PP-StructureV3 at ${urls.baseUrl} is starting up; using built-in local parser.` });
    }
    const gpuSuffix = gpuName ? ` (${gpuName})` : isGpu ? ' (GPU)' : '';
    const caps = body?.capabilities;
    return makePpProbe({
      ...parsedMeta, healthy: true, serviceVersion: parsedMeta.serviceVersion ?? '3.0.0-docker',
      capabilities: {
        layout: caps?.layout ?? true, tableMarkdown: caps?.tableMarkdown ?? true,
        formulaLatex: caps?.formulaLatex ?? true, figureCrop: caps?.figureCrop ?? true, page1CoverFilter: caps?.page1CoverFilter ?? true,
      },
      statusText: isRemote
        ? `Remote PP-StructureV3 ready at ${urls.baseUrl}${gpuSuffix}`
        : isGpu ? `Docker PP-StructureV3 GPU ready at ${urls.baseUrl}${gpuSuffix}` : `Docker PP-StructureV3 ready at ${urls.baseUrl}`,
    });
  } catch {
    return makePpProbe({ ...base, statusText: 'Built-in local PDF parser active (Docker PP-StructureV3 container not running).' });
  } finally {
    clearTimeout(timer);
  }
}

const isGlobalHostCliVisionDisabled = (env: EnvMap) =>
  DISABLED_PARSER_VALUES.has((env.FIELDNOTES_HOST_CLI_VISION ?? '').trim().toLowerCase());
const isHostCliVisionDisabled = (env: EnvMap, explicitHarnessId?: CliHarnessId | null) =>
  isGlobalHostCliVisionDisabled(env) || (!explicitHarnessId && DISABLED_PARSER_VALUES.has((env.FIELDNOTES_VISION_CLI_HARNESS ?? '').trim().toLowerCase()));
const makeEmptyHostCliStatus = (statusText: string, disabled: boolean): HostCliVisionStatus => ({
  available: false, ready: false, disabled, selectedHarness: null, selectedProtocol: null, pinnedHarness: null,
  harnesses: [], renderers: { pdftoppm: null, pymupdf: false, gs: null, preferredBackend: 'pure_js_fallback' }, statusText,
});

function buildEffectiveEnvForHostCliProbe(env: EnvMap, cliOpts?: CliHarnessOptions): EnvMap {
  const hasPath = Object.prototype.hasOwnProperty.call(env, 'PATH');
  const hasHints = Boolean(cliOpts?.codexPath || cliOpts?.agyPath || cliOpts?.piPath || cliOpts?.claudePath || cliOpts?.dshPath || env.FIELDNOTES_VISION_CLI_HARNESS || env.FIELDNOTES_CLI_HARNESS);
  return env !== process.env && !hasPath && !hasHints ? { ...env, PATH: '' } : env;
}

interface HostCliVisionRawCacheEntry {
  epoch: number;
  expiresAt: number;
  renderersExpiresAt?: number;
  harnessesCapturedAtMs?: number;
  value?: HostCliVisionRawProbe;
  inflight?: Promise<HostCliVisionRawProbe>;
}

const hostCliVisionStatusCache = new Map<string, HostCliVisionRawCacheEntry>();
let hostCliVisionCacheEpoch = 0;

export function invalidateHostCliVisionStatusCache(): void {
  hostCliVisionCacheEpoch += 1;
  hostCliVisionStatusCache.clear();
}

export function getHostCliVisionCacheGeneration(): number {
  return hostCliVisionCacheEpoch;
}

const hostCliVisionRawCacheKey = (env: EnvMap, opts?: CliHarnessOptions) => [
  env.PATH ?? '', env.HOME ?? '', env.FIELDNOTES_CLI_HARNESS ?? '', env.FIELDNOTES_VISION_CLI_HARNESS ?? '',
  env.FIELDNOTES_HOST_CLI_VISION ?? '', env.FIELDNOTES_VISION_BATCH_PAGES ?? '', env.FIELDNOTES_VISION_CONCURRENCY ?? '',
  opts?.codexPath ?? '', opts?.agyPath ?? '', opts?.piPath ?? '', opts?.claudePath ?? '', opts?.dshPath ?? '',
].join('||');

async function getHostCliVisionRaw(
  effectiveEnv: EnvMap,
  cliOpts?: CliHarnessOptions,
  precomputed?: { harnesses: ReadonlyArray<CliHarnessStatus>; generation?: number; capturedAtMs?: number },
): Promise<HostCliVisionRawProbe> {
  const cacheKey = hostCliVisionRawCacheKey(effectiveEnv, cliOpts);
  const epoch = hostCliVisionCacheEpoch, now = Date.now();
  const cached = hostCliVisionStatusCache.get(cacheKey);
  const reusable = cached && cached.epoch === epoch ? cached : undefined;
  const captured = precomputed && (precomputed.generation === undefined || precomputed.generation === epoch) ? precomputed : undefined;
  const capturedAtMs = captured?.capturedAtMs;
  const usable = captured && (capturedAtMs === undefined || now - capturedAtMs < HOST_CLI_VISION_CACHE_TTL_MS) &&
    (capturedAtMs === undefined || reusable?.harnessesCapturedAtMs === undefined || capturedAtMs >= reusable.harnessesCapturedAtMs)
    ? captured
    : undefined;

  if (!usable) {
    if (reusable?.value && reusable.expiresAt > now) {
      if (reusable.inflight) return reusable.inflight;
      if ((reusable.renderersExpiresAt ?? reusable.expiresAt) > now) return reusable.value;
      const refresh = (async () => {
        const value: HostCliVisionRawProbe = { harnesses: reusable.value!.harnesses, renderers: await detectAvailablePdfRenderers(effectiveEnv) };
        if (hostCliVisionCacheEpoch === epoch && hostCliVisionStatusCache.get(cacheKey) === reusable) {
          hostCliVisionStatusCache.set(cacheKey, { epoch, expiresAt: reusable.expiresAt, renderersExpiresAt: Date.now() + HOST_CLI_VISION_CACHE_TTL_MS,
            harnessesCapturedAtMs: reusable.harnessesCapturedAtMs, value });
        }
        return value;
      })();
      if (hostCliVisionStatusCache.get(cacheKey) === reusable) reusable.inflight = refresh;
      return refresh;
    }
    if (reusable?.inflight) return reusable.inflight;
  }

  const reuseRenderers = usable !== undefined && reusable?.value !== undefined && (reusable.renderersExpiresAt ?? reusable.expiresAt) > now;
  const probe = probeHostCliVisionRaw(effectiveEnv, cliOpts, {
    ...(usable ? { precomputedHarnesses: usable.harnesses } : {}),
    ...(reuseRenderers ? { precomputedRenderers: reusable!.value!.renderers } : {}),
  });
  const harnessesCapturedAtMs = usable ? (usable.capturedAtMs ?? now) : now;
  const entry: HostCliVisionRawCacheEntry = {
    epoch, expiresAt: harnessesCapturedAtMs + HOST_CLI_VISION_CACHE_TTL_MS,
    renderersExpiresAt: reuseRenderers ? (reusable!.renderersExpiresAt ?? reusable!.expiresAt) : now + HOST_CLI_VISION_CACHE_TTL_MS,
    harnessesCapturedAtMs, inflight: probe,
  };
  hostCliVisionStatusCache.set(cacheKey, entry);
  try {
    const value = await probe;
    if (hostCliVisionCacheEpoch === epoch && hostCliVisionStatusCache.get(cacheKey) === entry) {
      hostCliVisionStatusCache.set(cacheKey, { epoch, expiresAt: entry.expiresAt, renderersExpiresAt: entry.renderersExpiresAt, harnessesCapturedAtMs, value });
    }
    return value;
  } catch (err) {
    if (hostCliVisionStatusCache.get(cacheKey) === entry) hostCliVisionStatusCache.delete(cacheKey);
    throw err;
  }
}

async function getCachedHostCliVisionStatus(
  env: EnvMap,
  cliOpts?: CliHarnessOptions,
  request?: { preferredCliHarnessId?: CliHarnessId | null; explicitHarnessId?: CliHarnessId | null; precomputedHarnesses?: ReadonlyArray<CliHarnessStatus>;
    precomputedGeneration?: number; precomputedHarnessesCheckedAtMs?: number },
): Promise<HostCliVisionStatus> {
  const explicitHarnessId = request?.explicitHarnessId ?? undefined;
  if (isHostCliVisionDisabled(env, explicitHarnessId)) return makeEmptyHostCliStatus('Host CLI vision disabled.', true);
  const effectiveEnv = buildEffectiveEnvForHostCliProbe(env, cliOpts);
  const raw = await getHostCliVisionRaw(
    effectiveEnv,
    cliOpts,
    request?.precomputedHarnesses
      ? { harnesses: request.precomputedHarnesses, ...(request.precomputedGeneration !== undefined ? { generation: request.precomputedGeneration } : {}),
        ...(request.precomputedHarnessesCheckedAtMs !== undefined ? { capturedAtMs: request.precomputedHarnessesCheckedAtMs } : {}) }
      : undefined,
  );
  return deriveHostCliVisionStatus(raw, effectiveEnv, request?.preferredCliHarnessId, explicitHarnessId);
}

export interface UnifiedParserStatusOptions {
  cliHarnessOptions?: CliHarnessOptions;
  localVlmFetchFn?: typeof fetch;
  multimodalConfigured?: boolean;
  multimodalProviderLabel?: string | null;
  multimodalIsRemote?: boolean;
  preferredCliHarnessId?: CliHarnessId | null;
  precomputedCliHarnesses?: ReadonlyArray<CliHarnessStatus>;
  precomputedGeneration?: number;
  precomputedCliHarnessesCheckedAtMs?: number;
}

export function buildMultimodalPlanContext(slot: { configured: boolean; providerLabel?: string | null; baseUrl?: string | null }) {
  const endpoint = slot.baseUrl?.trim() || null;
  return { configured: slot.configured, providerLabel: slot.providerLabel ?? null, isRemote: slot.configured ? !(endpoint ? LOOPBACK_ENDPOINT_RE.test(endpoint) : false) : false };
}

const STATIC_PLANNED_ROUTES: Record<string, NonNullable<ParserServiceStatus['plannedRoute']>> = {
  pp_structure_remote: { mode: 'pp_structure_v3_remote', isGuaranteedOffline: false, mayUseRemoteModel: true,
    label: 'PP-StructureV3 Remote', reason: 'Documents are routed to the configured remote PP-StructureV3 server.' },
  pp_structure_gpu: { mode: 'pp_structure_v3_gpu', isGuaranteedOffline: true, mayUseRemoteModel: false, label: 'PP-StructureV3 Local (GPU)',
    reason: 'Runs locally via Docker PP-StructureV3 GPU acceleration.' },
  pp_structure_cpu: { mode: 'pp_structure_v3_docker', isGuaranteedOffline: true, mayUseRemoteModel: false,
    label: 'PP-StructureV3 Local (Docker CPU)', reason: 'Runs locally via Docker PP-StructureV3 CPU service.' },
  host_cli_vision: { mode: 'host_cli_vision', isGuaranteedOffline: false, mayUseRemoteModel: true, label: 'Host CLI Vision',
    reason: 'Uses the selected host CLI assistant for visual PDF extraction.' },
};

export function computePlannedParserRoute(
  status: Pick<ParserServiceStatus, 'mode' | 'endpoint' | 'requestedAccelerator' | 'activeAccelerator' | 'channels'>,
  multimodal?: { configured?: boolean; providerLabel?: string | null; isRemote?: boolean },
): NonNullable<ParserServiceStatus['plannedRoute']> {
  const { activeAccelerator: acc, mode } = status;
  if (acc === 'pp_structure_remote' || mode === 'pp_structure_v3_remote') return STATIC_PLANNED_ROUTES.pp_structure_remote!;
  if (acc === 'pp_structure_gpu' || mode === 'pp_structure_v3_gpu') return STATIC_PLANNED_ROUTES.pp_structure_gpu!;
  if (acc === 'pp_structure_cpu') return STATIC_PLANNED_ROUTES.pp_structure_cpu!;
  if (acc === 'local_vlm' || mode === 'local_vlm_openai') {
    const isLoopback = LOOPBACK_ENDPOINT_RE.test((status.channels?.localVlm?.endpoint ?? status.endpoint ?? '').trim());
    return {
      mode: 'local_vlm_openai', isGuaranteedOffline: isLoopback, mayUseRemoteModel: !isLoopback,
      label: isLoopback ? 'Local VLM (Offline)' : 'OpenAI-Compatible VLM',
      reason: isLoopback ? 'Runs locally via loopback OpenAI-compatible vision endpoint.' : 'Uses configured non-loopback OpenAI-compatible vision endpoint.',
    };
  }
  if (acc === 'host_cli_vision' || mode === 'host_cli_vision') return STATIC_PLANNED_ROUTES.host_cli_vision!;
  if (multimodal?.configured && status.requestedAccelerator !== 'builtin') {
    const isRemote = multimodal.isRemote !== false;
    return {
      mode: 'builtin_local', isGuaranteedOffline: !isRemote, mayUseRemoteModel: isRemote,
      label: multimodal.providerLabel ? `Local Layout + ${multimodal.providerLabel}` : 'Local Layout + Multimodal VLM',
      reason: 'Built-in PDF layout will be enriched with the configured multimodal model when needed.',
    };
  }
  return { mode: 'builtin_local', isGuaranteedOffline: true, mayUseRemoteModel: false, label: 'Built-in Local Parser (Offline)',
    reason: 'Uses local pdfjs-dist layout extraction with zero remote API calls.' };
}

export async function getUnifiedParserServiceStatus(
  env: EnvMap = process.env,
  opts?: UnifiedParserStatusOptions,
): Promise<ParserServiceStatus> {
  const requestedAccelerator = resolveParserAcceleratorMode(env);
  const probeErrors: string[] = [];
  const errMsg = (reason: unknown) => redactParserSecrets(reason instanceof Error ? reason.message : String(reason), env);
  const [ppSettled, vlmSettled, cliSettled] = await Promise.allSettled([
    probePPStructureHealth(env),
    getLocalVlmStatus(env, opts?.localVlmFetchFn),
    getCachedHostCliVisionStatus(env, opts?.cliHarnessOptions, {
      preferredCliHarnessId: opts?.preferredCliHarnessId,
      ...(opts?.precomputedCliHarnesses ? {
        precomputedHarnesses: opts.precomputedCliHarnesses,
        ...(opts.precomputedGeneration !== undefined ? { precomputedGeneration: opts.precomputedGeneration } : {}),
        ...(opts.precomputedCliHarnessesCheckedAtMs !== undefined ? { precomputedHarnessesCheckedAtMs: opts.precomputedCliHarnessesCheckedAtMs } : {}),
      } : {}),
    }),
  ]);

  const ppUrls = resolveConfiguredPPStructureUrls(env);
  const ppProbe = ppSettled.status === 'fulfilled' ? ppSettled.value : (() => {
    const msg = `PP-StructureV3 probe failed: ${errMsg(ppSettled.reason)}`;
    probeErrors.push(msg);
    return makePpProbe({ configured: !ppUrls.disabled, explicit: ppUrls.explicit, baseUrl: ppUrls.baseUrl, statusText: msg });
  })();
  const localVlm = vlmSettled.status === 'fulfilled' ? vlmSettled.value : (() => {
    const msg = `Local VLM probe failed: ${errMsg(vlmSettled.reason)}`;
    probeErrors.push(msg);
    const raw = (env.FIELDNOTES_LOCAL_VLM_URL ?? '').trim();
    return { configured: Boolean(raw), healthy: false, reachable: false, endpoint: raw || null, model: null, availableModels: [] as string[], statusText: msg };
  })();
  const hostCliDisabled = isHostCliVisionDisabled(env);
  const hostCli = cliSettled.status === 'fulfilled' ? cliSettled.value : (() => {
    const msg = `Host CLI vision probe failed: ${errMsg(cliSettled.reason)}`;
    probeErrors.push(msg);
    return makeEmptyHostCliStatus(msg, hostCliDisabled);
  })();

  if (ppProbe.authError || (ppProbe.explicit && !ppProbe.healthy)) probeErrors.push(ppProbe.statusText);
  if (localVlm.configured && !localVlm.healthy) probeErrors.push(localVlm.statusText);
  const probeError = probeErrors.length > 0 ? Array.from(new Set(probeErrors)).join(' | ') : null;
  const hostCliReady = !hostCliDisabled && hostCli.ready;

  const channels: ParserServiceChannels = {
    ppStructure: {
      configured: ppProbe.configured, healthy: ppProbe.healthy, reachable: ppProbe.reachable, endpoint: ppProbe.endpoint,
      isRemote: ppProbe.isRemote, device: ppProbe.device, gpuAvailable: ppProbe.gpuAvailable, gpuName: ppProbe.gpuName,
      recommendedBatchSize: ppProbe.recommendedBatchSize, maxConcurrency: ppProbe.maxConcurrency, authRequired: ppProbe.authRequired, statusText: ppProbe.statusText,
    },
    localVlm: { ...localVlm },
    hostCliVision: {
      ready: hostCliReady,
      ...(opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'preferredCliHarnessId') && opts.preferredCliHarnessId !== undefined ? { preferredHarness: opts.preferredCliHarnessId } : {}),
      selectedHarness: hostCliDisabled ? null : hostCli.selectedHarness,
      protocol: hostCliDisabled ? null : hostCli.selectedProtocol,
      rasterizerBackend: hostCli.renderers.preferredBackend,
      availableHarnesses: hostCliDisabled ? [] : hostCli.harnesses.filter((h) => h.ready).map((h) => h.id),
      ...(!hostCliDisabled && hostCli.defaultBatchPages !== undefined ? { defaultBatchPages: hostCli.defaultBatchPages } : {}),
      ...(!hostCliDisabled && hostCli.defaultConcurrency !== undefined ? { defaultConcurrency: hostCli.defaultConcurrency } : {}),
      statusText: hostCliDisabled ? 'Host CLI vision disabled.' : hostCli.statusText,
    },
    builtin: { ready: true, statusText: 'Built-in local pdfjs-dist XY-cut layout parser ready.' },
  };

  const ppActiveKind: Exclude<ParserAcceleratorMode, 'auto'> = ppProbe.isRemote
    ? 'pp_structure_remote'
    : ppProbe.device === 'gpu' || ppProbe.gpuAvailable ? 'pp_structure_gpu' : 'pp_structure_cpu';
  const availableAccelerators: Array<Exclude<ParserAcceleratorMode, 'auto'>> = [];
  if (ppProbe.healthy) availableAccelerators.push(ppActiveKind);
  if (localVlm.configured && localVlm.healthy) availableAccelerators.push('local_vlm');
  if (hostCliReady) availableAccelerators.push('host_cli_vision');
  availableAccelerators.push('builtin');

  let activeAccelerator: Exclude<ParserAcceleratorMode, 'auto'> = 'builtin';
  if (requestedAccelerator === 'pp_structure_remote') activeAccelerator = ppProbe.healthy ? 'pp_structure_remote' : 'builtin';
  else if (requestedAccelerator === 'pp_structure_gpu' || requestedAccelerator === 'pp_structure_cpu') activeAccelerator = ppProbe.healthy ? ppActiveKind : 'builtin';
  else if (requestedAccelerator === 'local_vlm') activeAccelerator = localVlm.configured && localVlm.healthy ? 'local_vlm' : ppProbe.healthy ? ppActiveKind : 'builtin';
  else if (requestedAccelerator === 'host_cli_vision') activeAccelerator = hostCliReady ? 'host_cli_vision' : ppProbe.healthy ? ppActiveKind : 'builtin';
  else if (requestedAccelerator === 'auto') {
    if (ppProbe.healthy && (ppProbe.device === 'gpu' || ppProbe.gpuAvailable)) activeAccelerator = ppActiveKind;
    else if (localVlm.configured && localVlm.healthy) activeAccelerator = 'local_vlm';
    else if (ppProbe.healthy) activeAccelerator = ppActiveKind;
    else if (hostCliReady && !opts?.multimodalConfigured) activeAccelerator = 'host_cli_vision';
  }

  const base = { requestedAccelerator, activeAccelerator, channels, availableAccelerators, probeError };
  const ppActive = activeAccelerator === 'pp_structure_gpu' || activeAccelerator === 'pp_structure_remote' || activeAccelerator === 'pp_structure_cpu';
  const statusObj: ParserServiceStatus = ppActive
    ? {
      ...base, mode: 'pp_structure_v3_docker', endpoint: ppProbe.endpoint, healthy: true, reachable: true,
      serviceVersion: ppProbe.serviceVersion, capabilities: ppProbe.capabilities, statusText: ppProbe.statusText,
      device: ppProbe.device, gpuAvailable: ppProbe.gpuAvailable, gpuName: ppProbe.gpuName,
      recommendedBatchSize: ppProbe.recommendedBatchSize, maxConcurrency: ppProbe.maxConcurrency, authRequired: ppProbe.authRequired,
    }
    : activeAccelerator === 'local_vlm'
      ? {
        ...base, mode: 'local_vlm_openai', endpoint: localVlm.endpoint, healthy: true, reachable: true,
        capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES }, statusText: localVlm.statusText, device: 'vlm',
        gpuAvailable: false, gpuName: null, authRequired: Boolean((env.FIELDNOTES_LOCAL_VLM_API_KEY ?? '').trim()),
      }
      : activeAccelerator === 'host_cli_vision'
        ? {
          ...base, mode: 'host_cli_vision', endpoint: null, healthy: true, reachable: true,
          capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES }, statusText: channels.hostCliVision!.statusText,
          device: 'cli_vision', gpuAvailable: false, gpuName: null, authRequired: false,
          ...(hostCli.defaultBatchPages !== undefined ? { recommendedBatchSize: hostCli.defaultBatchPages } : {}),
          ...(hostCli.defaultConcurrency !== undefined ? { maxConcurrency: hostCli.defaultConcurrency } : {}),
        }
        : {
          ...base, mode: 'builtin_local', endpoint: ppProbe.reachable ? ppProbe.endpoint : null,
          healthy: false, reachable: ppProbe.reachable,
          ...(ppProbe.serviceVersion ? { serviceVersion: ppProbe.serviceVersion } : {}),
          capabilities: { ...DEFAULT_BUILTIN_CAPABILITIES }, statusText: ppProbe.statusText,
          device: 'builtin', gpuAvailable: ppProbe.gpuAvailable, gpuName: ppProbe.gpuName,
          recommendedBatchSize: ppProbe.recommendedBatchSize, maxConcurrency: ppProbe.maxConcurrency, authRequired: ppProbe.authRequired,
        };

  statusObj.plannedRoute = computePlannedParserRoute(statusObj, { configured: opts?.multimodalConfigured, providerLabel: opts?.multimodalProviderLabel, isRemote: opts?.multimodalIsRemote });
  return statusObj;
}

export async function getPPStructureServiceStatus(env: EnvMap = process.env, opts?: UnifiedParserStatusOptions): Promise<ParserServiceStatus> {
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
  pdfExtractionStats?: PdfExtractionStats;
}
export interface RemotePPStructureCallOptions { preProbedHealth?: PPStructureProbeResult; onFailure?: (reason: string) => void }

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
  prunedResult?: { width?: number; height?: number; parsing_res_list?: RemoteLayoutBlockItem[] };
}
interface RemoteLayoutParsingResponse {
  ok?: boolean;
  totalPages?: number;
  parsedPages?: number[];
  provenance?: string;
  result?: { layoutParsingResults?: RemoteLayoutPageEntry[] };
}

const parseOptionalPositiveInt = (raw: string | undefined): number | null => {
  const num = Number((raw ?? '').trim());
  return (raw ?? '').trim() && Number.isFinite(num) && num >= 1 ? Math.floor(num) : null;
};

export async function tryRemotePaddleXPStructureV3(
  input: ModalityParseInput,
  ctx: ModalityParserContext,
  env: EnvMap = process.env,
  opts?: RemotePPStructureCallOptions,
): Promise<RemotePPStructureResult | null> {
  if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
  const startedAt = Date.now();
  if (!input.buffer || input.buffer.byteLength === 0) return null;
  const urls = resolveConfiguredPPStructureUrls(env);
  if (urls.disabled) {
    opts?.onFailure?.('PP-StructureV3 endpoint disabled.');
    return null;
  }

  const health = opts?.preProbedHealth ?? (await probePPStructureHealth(env));
  const allowLegacy = urls.explicit && health.httpStatus === 404;
  if (health.authError || !health.reachable || (!health.healthy && !allowLegacy)) {
    opts?.onFailure?.(redactParserSecrets(health.statusText, env));
    return null;
  }
  const targetUrl = health.endpoint ?? urls.parseUrl;
  if (!targetUrl) {
    opts?.onFailure?.('PP-StructureV3 endpoint unavailable.');
    return null;
  }

  const isImage = inferSourceModality(input.mimeType, input.filename, input.modality) === 'image';
  const isGpu = health.healthy && (health.device === 'gpu' || health.gpuAvailable === true);
  const timeoutRaw = Number(env.FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 1_000 ? Math.floor(timeoutRaw) : DEFAULT_PP_STRUCTURE_TIMEOUT_MS;
  const explicitBatch = parseOptionalPositiveInt(env.FIELDNOTES_PP_STRUCTURE_BATCH_SIZE);
  const batchSize = explicitBatch !== null ? Math.min(24, explicitBatch) : isGpu ? Math.min(24, Math.max(6, health.recommendedBatchSize ?? 6)) : DEFAULT_PP_STRUCTURE_BATCH_SIZE;
  const explicitConc = parseOptionalPositiveInt(env.FIELDNOTES_PP_STRUCTURE_CONCURRENCY);
  const concurrency = explicitConc !== null ? Math.min(6, Math.max(1, explicitConc)) : isGpu ? Math.min(4, Math.max(2, health.maxConcurrency ?? 2)) : 1;

  ctx.emitStep?.(`Calling ${health.isRemote ? 'remote' : isGpu ? 'GPU' : 'local'} PP-StructureV3 service for "${input.filename}"…`);
  const auth = resolvePPStructureAuth(env);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json', ...(auth.authHeader ? { Authorization: auth.authHeader } : {}) };
  const fileBase64 = input.buffer.toString('base64');
  let lastFailure: string | null = null;

  const fetchBatch = async (startPage?: number, endPage?: number): Promise<RemoteLayoutParsingResponse | null> => {
    if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 batch cancelled by caller AbortSignal.', ctx.signal.reason);
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(createHttpAbortError('PP-StructureV3 batch cancelled by caller AbortSignal.', ctx.signal?.reason));
    ctx.signal?.addEventListener('abort', onCallerAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(Object.assign(new Error(`PP-StructureV3 batch timed out after ${timeoutMs}ms.`), { name: 'AbortError', code: 'ETIMEDOUT' }));
    }, timeoutMs);
    const label = startPage !== undefined && endPage !== undefined ? `pages ${startPage}-${endPage}` : startPage !== undefined ? `page ${startPage}+` : 'full-document';
    try {
      const res = await postJsonWithNodeHttp({
        url: targetUrl, headers, timeoutMs, socketTimeoutMs: Math.max(timeoutMs, DEFAULT_PP_STRUCTURE_TIMEOUT_MS), signal: controller.signal,
        body: JSON.stringify({
          file: fileBase64, fileType: isImage ? 1 : 0,
          ...(startPage !== undefined ? { startPage } : {}), ...(endPage !== undefined ? { endPage } : {}),
          useDocOrientationClassify: true, useDocUnwarping: false, useTextlineOrientation: true,
          useTableRecognition: true, useFormulaRecognition: true, useChartRecognition: true, useSealRecognition: true,
        }),
      });
      if (!res.ok) {
        const safeSnippet = redactParserSecrets(res.bodyText.replace(/\s+/g, ' ').trim().slice(0, 240), env);
        const detail = safeSnippet ? ` (${safeSnippet})` : '';
        lastFailure = `PP-StructureV3 HTTP ${res.status} on ${label}${detail}`;
        console.warn(`[PP-StructureV3] HTTP ${res.status} from ${targetUrl} for "${input.filename}" [${label}]${detail}`);
        ctx.emitStep?.(`PP-StructureV3 returned HTTP ${res.status} for "${input.filename}" (${label})${detail}; falling back cleanly…`);
        return null;
      }
      return JSON.parse(res.bodyText) as RemoteLayoutParsingResponse;
    } catch (err) {
      if (ctx.signal?.aborted || (err instanceof Error && err.name === 'AbortError' && !timedOut)) {
        throw createHttpAbortError('PP-StructureV3 batch cancelled by caller AbortSignal.', ctx.signal?.reason ?? err);
      }
      const errMsg = redactParserSecrets(formatNetworkErrorDiagnostic(err), env);
      lastFailure = `PP-StructureV3 request failed on ${label}: ${errMsg}`;
      console.warn(`[PP-StructureV3] Request failed for ${targetUrl} on "${input.filename}" [${label}]: ${errMsg}`);
      ctx.emitStep?.(`PP-StructureV3 request failed for "${input.filename}" (${label}): ${errMsg}; falling back cleanly…`);
      return null;
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onCallerAbort);
    }
  };

  try {
    const extractEntries = (json: RemoteLayoutParsingResponse, fallbackStart: number) => {
      const parsedPages = Array.isArray(json.parsedPages) ? json.parsedPages : null;
      let maxPageNo = fallbackStart - 1;
      const entries = (json.result?.layoutParsingResults ?? []).map((entry, idx) => {
        const pageNo = typeof entry.pageNo === 'number' && entry.pageNo >= 1 ? entry.pageNo : parsedPages
          && typeof parsedPages[idx] === 'number' && parsedPages[idx]! >= 1 ? parsedPages[idx]! : fallbackStart + idx;
        if (pageNo > maxPageNo) maxPageNo = pageNo;
        return { pageNo, entry };
      });
      return { entries, maxPageNo };
    };

    const firstJson = await fetchBatch(isImage ? undefined : 1, isImage ? undefined : batchSize);
    if (!firstJson?.result?.layoutParsingResults?.length) {
      opts?.onFailure?.(lastFailure ?? 'PP-StructureV3 returned empty layoutParsingResults.');
      return null;
    }
    const reportedTotalPages = typeof firstJson.totalPages === 'number' && firstJson.totalPages >= 1 ? firstJson.totalPages : null;
    const firstExtracted = extractEntries(firstJson, 1);
    let pageSeq = 0;
    const allPages = firstExtracted.entries.map((it) => ({ ...it, seq: pageSeq++ }));
    const remoteFailedPages: Array<{ pageNo: number; reason: string }> = [];

    if (!isImage && reportedTotalPages !== null && reportedTotalPages > firstExtracted.maxPageNo) {
      const ranges: Array<{ start: number; end: number }> = [];
      for (let s = firstExtracted.maxPageNo + 1; s <= reportedTotalPages; s += batchSize) {
        ranges.push({ start: s, end: Math.min(reportedTotalPages, s + batchSize - 1) });
      }
      const fetchRange = async (r: { start: number; end: number }) => {
        ctx.emitStep?.(`Parsing pages ${r.start}–${r.end} of ${reportedTotalPages} via PP-StructureV3…`);
        const prevFailure = lastFailure;
        const bj = await fetchBatch(r.start, r.end);
        if (bj?.result?.layoutParsingResults?.length) {
          return { ok: true as const, ...extractEntries(bj, r.start) };
        }
        const rawReason = (lastFailure && lastFailure !== prevFailure ? lastFailure : lastFailure) || `PP-StructureV3 failed on pages ${r.start}-${r.end}.`;
        return { ok: false as const, reason: redactParserSecrets(rawReason, env).slice(0, 200) };
      };
      if (concurrency <= 1 || ranges.length <= 1) {
        for (let ri = 0; ri < ranges.length; ri++) {
          const r = ranges[ri]!;
          const ex = await fetchRange(r);
          if (!ex.ok) {
            for (let rem = ri; rem < ranges.length; rem++) {
              const rr = ranges[rem]!;
              const reason = rem === ri
                ? ex.reason
                : `Skipped after earlier batch failure: ${ex.reason}`.slice(0, 200);
              for (let p = rr.start; p <= rr.end; p++) remoteFailedPages.push({ pageNo: p, reason });
            }
            break;
          }
          for (const it of ex.entries) allPages.push({ ...it, seq: pageSeq++ });
          if (ex.maxPageNo < r.start) {
            const reason = `PP-StructureV3 returned invalid page numbers for pages ${r.start}-${r.end}.`;
            for (let rem = ri + 1; rem < ranges.length; rem++) {
              const rr = ranges[rem]!;
              for (let p = rr.start; p <= rr.end; p++) remoteFailedPages.push({ pageNo: p, reason });
            }
            break;
          }
        }
      } else {
        const batchOuts = await runWithConcurrency(ranges, concurrency, async (r) => ({ r, res: await fetchRange(r) }));
        for (const { r, res } of batchOuts) {
          if (res.ok) {
            for (const it of res.entries) allPages.push({ ...it, seq: pageSeq++ });
          } else {
            for (let p = r.start; p <= r.end; p++) remoteFailedPages.push({ pageNo: p, reason: res.reason });
          }
        }
      }
    }

    allPages.sort((a, b) => a.pageNo - b.pageNo || a.seq - b.seq);
    const blocks: PPStructureLayoutBlock[] = [];
    const captionOnlyIndices = new Set<number>();
    const tableCaptionIndices = new Set<number>();
    let currentSection: string | null = 'Overview', proseAcc = '', prosePage = 1;
    let proseBoxes: Array<Box | null> = [];
    const pushPp = (
      pageNo: number, kind: SourceAnchorKind, label: string, bbox: Box | null, rawText: string,
      extra?: Partial<AnchorStructuredPayloadJson>,
    ) => blocks.push({
      pageNo, kind, sectionTitle: currentSection, locator: `Page ${pageNo} · ${label}`,
      bbox, rawText, structuredPayload: extra ? { ...extra, ...PP_PROV } : PP_PROV,
    });
    const flushProse = () => {
      const clean = proseAcc.trim();
      const box = unionBBox(proseBoxes);
      proseAcc = '';
      proseBoxes = [];
      if (clean.length < 24) return;
      pushPp(prosePage, 'paragraph', currentSection ? currentSection.slice(0, 44) : 'Overview', box, clean);
    };
    const pushProse = (pageNo: number, content: string, bbox: Box | null) => {
      if (prosePage !== pageNo || proseAcc.length + content.length > TARGET_PROSE_MAX_CHARS) flushProse();
      prosePage = pageNo;
      proseAcc = proseAcc ? `${proseAcc} ${content}` : content;
      proseBoxes.push(bbox);
    };

    for (const { pageNo, entry } of allPages) {
      const pageW = Math.max(1, Number(entry.prunedResult?.width ?? 1000));
      const pageH = Math.max(1, Number(entry.prunedResult?.height ?? 1400));
      const list = Array.isArray(entry.prunedResult?.parsing_res_list)
        ? [...entry.prunedResult.parsing_res_list].sort((a, b) => (a.block_order ?? 9999) - (b.block_order ?? 9999))
        : [];
      for (const blk of list) {
        const label = (blk.block_label ?? 'text').toLowerCase();
        const content = sanitizePdfTextSpan(blk.block_content ?? '').trim();
        const cropUri = (blk.crop_uri ?? blk.cropUri ?? '').trim() || undefined;
        const explicitMd = (blk.markdown_table ?? blk.markdownTable ?? '').trim();
        const explicitLatex = (blk.latex ?? '').trim();
        const explicitCap = sanitizePdfTextSpan(blk.figure_caption ?? blk.figureCaption ?? '').trim();
        if ((!content && !explicitMd && !explicitLatex && !explicitCap && !cropUri) || ['header', 'footer', 'number', 'page_number'].includes(label)) continue;
        const rb = Array.isArray(blk.block_bbox) && blk.block_bbox.length >= 4 ? blk.block_bbox : null;
        const bbox = rb ? normalizeBBox0To100({ x: (Number(rb[0]) / pageW) * 100, y: (Number(rb[1]) / pageH) * 100,
          w: ((Number(rb[2]) - Number(rb[0])) / pageW) * 100, h: ((Number(rb[3]) - Number(rb[1])) / pageH) * 100 }) : null;

        if (label === 'doc_title' || label === 'paragraph_title') {
          flushProse();
          if (content) currentSection = content.replace(/^#+\s*/, '').slice(0, 80);
          continue;
        }
        if (label === 'reference') {
          flushProse();
          continue;
        }
        if (label === 'table' || explicitMd || (label === 'chart' && (content.includes('<table') || content.includes('|')))) {
          flushProse();
          const md = convertHtmlTableToMarkdown(explicitMd || content);
          if (md && !/Extracted Table Region/i.test(md)) {
            pushPp(pageNo, 'table', label === 'chart' ? 'Chart Table' : 'Table', bbox, md, { markdownTable: md });
          }
          continue;
        }
        if (label.includes('formula')) {
          const cleanLatex = (explicitLatex || content).replace(/^\$\$|\$\$$/g, '').trim();
          if (!isValidFormulaExpression(cleanLatex)) {
            if (content.length >= 24) pushProse(pageNo, content, bbox);
            continue;
          }
          flushProse();
          pushPp(pageNo, 'formula', 'Formula', bbox, cleanLatex, { latex: cleanLatex, displayMode: true });
          continue;
        }
        if (label === 'table_title') {
          flushProse();
          if (content) {
            tableCaptionIndices.add(blocks.length);
            pushPp(pageNo, 'paragraph', 'Table Title', bbox, content);
          }
          continue;
        }
        if (['image', 'figure', 'chart', 'seal'].includes(label) || label.endsWith('_title')) {
          flushProse();
          const caption = explicitCap || content || `Figure on Page ${pageNo}`;
          if (!isImage && isPage1CoverOrLogoFigure(pageNo, bbox, caption, EXPLICIT_FIGURE_NUM_RE.test(caption) || label.endsWith('_title'))) continue;
          if (label.endsWith('_title')) captionOnlyIndices.add(blocks.length);
          pushPp(pageNo, 'figure', label === 'seal' ? 'Seal' : 'Figure', bbox, caption, { figureCaption: caption, ...(cropUri ? { cropUri } : {}) });
          continue;
        }
        if (label.includes('footnote')) {
          flushProse();
          pushPp(pageNo, 'footnote', 'Footnote', bbox, content, { footnoteMarker: '*' });
          continue;
        }
        pushProse(pageNo, content, bbox);
      }
      flushProse();
    }

    const dedupedBlocks = deduplicatePageFigureBlocks(blocks, { captionOnlyIndices, tableCaptionIndices });
    if (dedupedBlocks.length === 0) {
      opts?.onFailure?.('PP-StructureV3 returned 0 extractable document blocks.');
      return null;
    }
    const resolvedTotalPages = reportedTotalPages ?? allPages.length;
    const pagesWithBlocks = new Set(dedupedBlocks.map((b) => b.pageNo));
    const failedPageSet = new Set(remoteFailedPages.map((fp) => fp.pageNo));
    const remoteEmptyPages = Array.from(new Set(allPages.map((p) => p.pageNo)))
      .filter((p) => !pagesWithBlocks.has(p) && !failedPageSet.has(p))
      .sort((a, b) => a - b);
    const sortedFailed = [...remoteFailedPages].sort((a, b) => a.pageNo - b.pageNo);
    const pdfExtractionStats: PdfExtractionStats | undefined = isImage
      ? undefined
      : {
          totalPages: resolvedTotalPages,
          renderedPages: resolvedTotalPages,
          extractedPages: Math.max(0, resolvedTotalPages - sortedFailed.length),
          emptyPages: remoteEmptyPages,
          failedPages: sortedFailed,
          retriedPages: [],
          locallyBackfilledPages: [],
          blockCount: dedupedBlocks.length,
        };
    return { blocks: dedupedBlocks, numPages: resolvedTotalPages,
      provenance: 'pp_structure_v3_docker', device: isGpu ? 'gpu' : 'cpu', isRemote: health.isRemote, batchSizeUsed: batchSize,
      concurrencyUsed: concurrency, elapsedMs: Math.max(1, Date.now() - startedAt),
      ...(pdfExtractionStats ? { pdfExtractionStats } : {}) };
  } catch (err) {
    opts?.onFailure?.(redactParserSecrets(formatNetworkErrorDiagnostic(err), env));
    return null;
  }
}

function buildLayoutScaffoldSummary(
  extracted: { numPages: number; pagesLines: PositionedPdfLine[][]; pagesImageBoxes: Box[][] },
  heuristicBlocks: LayoutBlocks,
): string {
  const lines = [`PDF Page Count: ${extracted.numPages}`];
  const imgs = extracted.pagesImageBoxes.flatMap((boxes, idx) => boxes.map((b, bi) => `Page ${idx + 1} ImageBox#${bi + 1}: bbox={x:${b.x}, y:${b.y}, w:${b.w}, h:${b.h}}`));
  if (imgs.length > 0) lines.push(`Detected Embedded PDF Image Regions (${imgs.length}):`, ...imgs.slice(0, 24));
  const hints = heuristicBlocks
    .filter((b) => b.kind !== 'paragraph')
    .slice(0, 20)
    .map((b) => `- [${b.kind}] ${b.locator}${b.bbox ? ` bbox={x:${b.bbox.x},y:${b.bbox.y},w:${b.bbox.w},h:${b.bbox.h}}` : ''}: ${b.rawText.replace(/\s+/g, ' ').slice(0, 140)}`);
  if (hints.length > 0) lines.push('Coordinate-Detected Structural Candidates (refine with visual inspection):', ...hints);

  const snippets: string[] = [];
  let charBudget = 0;
  for (let p = 0; p < extracted.pagesLines.length && charBudget < 18_000; p++) {
    const text = orderPageLinesByXYCut(extracted.pagesLines[p]!).flatMap((z) => z.lines.map((l) => l.text)).join('\n').trim();
    if (!text) continue;
    const clipped = text.slice(0, Math.max(900, Math.floor(18_000 / Math.max(1, extracted.numPages))));
    snippets.push(`[Page ${p + 1} XY-Cut Text]:\n${clipped}`);
    charBudget += clipped.length;
  }
  if (snippets.length > 0) lines.push('XY-Cut Reading-Order Text Scaffold:', ...snippets);
  return lines.join('\n');
}

async function runHybridVlmPdfCuration(
  input: ModalityParseInput,
  ctx: ModalityParserContext,
  extracted: { numPages: number; totalChars: number; pagesLines: PositionedPdfLine[][]; pagesImageBoxes: Box[][] },
  heuristicBlocks: LayoutBlocks,
  onFailure?: (reason: string) => void,
): Promise<{ blocks: PPStructureLayoutBlock[]; providerId: string | null; modelId: string | null; summaryOverride: string | null } | null> {
  if (!input.buffer || input.buffer.byteLength > 50 * 1024 * 1024) return null;
  ctx.emitStep?.(`Running PP-StructureV3 + VLM multimodal layout & formula/figure curation on "${input.filename}"…`);

  const systemInstruction = [
    'You are the PP-StructureV3 + Vision-Language Document Curation Engine for qualitative & scientific research.',
    'Inspect BOTH the attached PDF pages visually AND the XY-Cut layout coordinate scaffold to decompose the PDF into clean, high-precision structural anchors in natural reading order.',
    'STRICT EXTRACTION RULES BY ANCHOR KIND:',
    '1. `paragraph`: Group body text by logical section (350–1100 chars) in the document\'s ORIGINAL language; exclude headers/footers, author affiliations, table rows, and bibliographies. Set `pageNo`, `locator`, and `[0..100]` `bbox`.',
    '2. `figure`: Identify EVERY visual figure, chart, diagram, or photo—even if uncaptioned. Set full `bbox`, `figureCaption`, and `rawText` with concrete visual findings.',
    '3. `formula`: Identify standalone display equations. Emit clean LaTeX in `latex` (no surrounding `$$`) plus equation label and variable meanings in `rawText`.',
    '4. `table`: Reconstruct data tables as complete Markdown pipe tables in `markdownTable` plus title/takeaways in `rawText`.',
    '5. `footnote`: Capture substantive explanatory footnotes (`footnoteMarker`, `pageNo`, `rawText`).',
    'TOKEN BUDGET RULE: Emit at most 20 anchors total. On multi-page papers (>4 pages), prioritize `figure`, `formula`, and `table` blocks FIRST, then core `paragraph` blocks. Never invent content absent from the PDF.',
  ].join('\n');

  const userPrompt = [
    `Document Title: ${input.title}`,
    `Filename: ${input.filename}`,
    buildLayoutScaffoldSummary(extracted, heuristicBlocks),
    '',
    'Return structured JSON matching the schema with `summary`, `meta`, `dateRecorded`, `durationSec: null`, and `anchors`.',
  ].join('\n');
  const rawTimeout = Number(process.env.FIELDNOTES_VLM_PDF_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 10_000 ? Math.floor(rawTimeout) : extracted.numPages > 5 ? 180_000 : 120_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  if (ctx.signal?.aborted) throw createHttpAbortError('Hybrid VLM PDF curation cancelled by caller AbortSignal.', ctx.signal.reason);
  try {
    const generated = await Promise.race([
      ctx.modelRouter.generateStructured({
        slot: 'multimodal_ingest', schemaName: 'gemini_modality_parse', outputSchema: GeminiModalityParseSchema, systemInstruction, userPrompt,
        signal: ctx.signal,
        attachments: [{ buffer: input.buffer, mimeType: input.mimeType || 'application/pdf', filename: input.filename, ...(input.localPath ? { localPath: input.localPath } : {}) }],
      }),
      new Promise<never>((_r, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Hybrid VLM PDF curation timed out'));
        }, timeoutMs);
      }),
    ]);
    const payload: GeminiModalityParsePayload = generated.data;
    const allowed = new Set<SourceAnchorKind>(['paragraph', 'speaker_turn', 'table', 'formula', 'figure', 'footnote']);
    const vlmBlocks: PPStructureLayoutBlock[] = [];
    const usedImgPerPage = new Map<number, Set<number>>();

    for (const rawAnc of payload.anchors) {
      if (!allowed.has(rawAnc.anchorKind)) continue;
      const pageNo = rawAnc.pageNo !== null && rawAnc.pageNo >= 1 && rawAnc.pageNo <= extracted.numPages ? rawAnc.pageNo : 1;
      let bbox = normalizeBBox0To100(rawAnc.bbox);
      const kind = rawAnc.anchorKind;
      if (kind === 'figure') {
        const pageImgs = extracted.pagesImageBoxes[pageNo - 1] ?? [];
        const usedSet = usedImgPerPage.get(pageNo) ?? new Set<number>();
        if ((!bbox || bbox.h < 6) && pageImgs.length > 0) {
          const idx = pageImgs.findIndex((_, i) => !usedSet.has(i));
          if (idx >= 0) {
            usedSet.add(idx);
            usedImgPerPage.set(pageNo, usedSet);
            bbox = bbox ? unionBBox([pageImgs[idx]!, bbox]) : pageImgs[idx]!;
          }
        } else if (bbox) {
          pageImgs.forEach((ib, i) => {
            if (xOverlap(bbox!, ib) > 0 && yOverlap(bbox!, ib) > 0) {
              usedSet.add(i);
              usedImgPerPage.set(pageNo, usedSet);
            }
          });
        }
      }
      const structured: AnchorStructuredPayloadJson = {};
      if (rawAnc.markdownTable?.trim()) structured.markdownTable = convertHtmlTableToMarkdown(rawAnc.markdownTable);
      if (rawAnc.latex?.trim()) {
        structured.latex = rawAnc.latex.replace(/^\$\$|\$\$$/g, '').trim();
        structured.displayMode = true;
      }
      if (rawAnc.figureCaption?.trim()) structured.figureCaption = sanitizePdfTextSpan(rawAnc.figureCaption).trim();
      if (rawAnc.footnoteMarker?.trim()) structured.footnoteMarker = sanitizePdfTextSpan(rawAnc.footnoteMarker).trim();
      const cleanRawText = sanitizePdfTextSpan(String(rawAnc.rawText?.trim() || structured.figureCaption || structured.latex || structured.markdownTable || '')).trim();
      if (!cleanRawText) continue;
      if (kind === 'figure' && isPage1CoverOrLogoFigure(
        pageNo, bbox, structured.figureCaption || cleanRawText,
        Boolean(structured.figureCaption && EXPLICIT_FIGURE_NUM_RE.test(structured.figureCaption)),
      )) continue;
      const idx1 = vlmBlocks.length + 1;
      const labelMap: Record<string, string> = {
        paragraph: 'Section', figure: 'Figure', formula: 'Formula',
        table: 'Table', footnote: 'Footnote', speaker_turn: 'Turn',
      };
      vlmBlocks.push({
        pageNo, kind, sectionTitle: null,
        locator: sanitizePdfTextSpan(rawAnc.locator ?? '').trim() || `Page ${pageNo} · ${labelMap[kind] ?? 'Block'} ${idx1}`,
        bbox, rawText: cleanRawText, structuredPayload: Object.keys(structured).length > 0 ? structured : null,
      });
    }

    const coalesced = [
      ...vlmBlocks.filter((b) => b.kind !== 'paragraph'),
      ...coalesceAcademicProseBlocks(vlmBlocks.filter((b) => b.kind === 'paragraph' && !ACADEMIC_NOISE_FRAGMENT_RE.test(b.rawText)
        && (/[\u4E00-\u9FFF]/.test(b.rawText) || b.rawText.length >= 55 || heuristicBlocks.length === 0))),
    ];
    if (coalesced.length === 0) {
      onFailure?.('Hybrid VLM returned 0 extractable blocks; fell back to built-in local parser.');
      return null;
    }

    const kindGroup = (k: SourceAnchorKind) => (k === 'paragraph' || k === 'speaker_turn' ? 'prose' : k);
    const normalizeCoverageText = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
    const tokenizeCoverage = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]/g) ?? []);
    const blockCompareText = (b: PPStructureLayoutBlock) => [
      b.rawText,
      b.structuredPayload?.figureCaption,
      b.structuredPayload?.latex,
      b.structuredPayload?.markdownTable,
    ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0).join(' ');
    const extractCaptionNum = (b: PPStructureLayoutBlock): string | null => {
      if (b.kind === 'figure') {
        const cap = b.structuredPayload?.figureCaption || b.rawText || b.locator;
        return (FIGURE_CAPTION_RE.exec(cap.trim())?.[1] ?? /Figure\s+([A-Za-z0-9.-]+)/i.exec(b.locator)?.[1] ?? null)?.toLowerCase() ?? null;
      }
      if (b.kind === 'table') {
        const cap = b.rawText || b.locator;
        return (TABLE_CAPTION_RE.exec(cap.trim())?.[1] ?? /Table\s+([A-Za-z0-9.-]+)/i.exec(b.locator)?.[1] ?? null)?.toLowerCase() ?? null;
      }
      if (b.kind === 'formula') {
        const eq = EQUATION_TRAILER_RE.exec(b.rawText.trim())?.[1]
          ?? EQUATION_TRAILER_RE.exec((b.structuredPayload?.latex ?? '').trim())?.[1]
          ?? /Formula\s*\(?(\d{1,2}[a-z]?)\)?/i.exec(b.locator)?.[1]
          ?? null;
        return eq ? eq.toLowerCase() : null;
      }
      return null;
    };
    const vlmFigCountByPage = new Map<number, number>();
    for (const mb of coalesced) {
      if (mb.kind === 'figure') vlmFigCountByPage.set(mb.pageNo, (vlmFigCountByPage.get(mb.pageNo) ?? 0) + 1);
    }
    const isCoveredByModel = (hb: PPStructureLayoutBlock): boolean => {
      const hbGroup = kindGroup(hb.kind);
      const hbNorm = normalizeCoverageText(blockCompareText(hb));
      const hbTokens = tokenizeCoverage(hbNorm);
      const hbCapNum = extractCaptionNum(hb);
      if (
        hb.kind === 'figure'
        && /^Embedded Visual Figure #/i.test(hb.rawText)
        && (vlmFigCountByPage.get(hb.pageNo) ?? 0) >= Math.max(1, (extracted.pagesImageBoxes[hb.pageNo - 1] ?? []).length)
      ) {
        return true;
      }
      for (const mb of coalesced) {
        if (mb.pageNo !== hb.pageNo || kindGroup(mb.kind) !== hbGroup) continue;
        if ((hb.kind === 'figure' || hb.kind === 'table' || hb.kind === 'formula') && hb.bbox && mb.bbox && bboxesOverlapSignificantly(hb.bbox, mb.bbox)) {
          return true;
        }
        if (hbCapNum && extractCaptionNum(mb) === hbCapNum) {
          return true;
        }
        const mbNorm = normalizeCoverageText(blockCompareText(mb));
        if (hbNorm && mbNorm) {
          if (mbNorm.includes(hbNorm)) return true;
          if (hbNorm.includes(mbNorm) && mbNorm.length >= hbNorm.length * 0.65) return true;
        }
        if (hbTokens.size > 0) {
          const mbTokens = tokenizeCoverage(mbNorm);
          if (mbTokens.size > 0) {
            let hits = 0;
            for (const tok of hbTokens) if (mbTokens.has(tok)) hits += 1;
            if (hits / hbTokens.size >= 0.6) return true;
          }
        }
      }
      return false;
    };
    const supplemented = [...coalesced];
    for (const hb of heuristicBlocks) {
      if (!isCoveredByModel(hb)) supplemented.push(hb);
    }
    return { blocks: sortPPStructureBlocks(deduplicatePageFigureBlocks(supplemented)), providerId: generated.providerId ?? null,
      modelId: generated.modelId ?? null, summaryOverride: sanitizePdfTextSpan(payload.summary ?? '').trim()
      || null };
  } catch (err) {
    if (err instanceof ModelNotConfiguredError) throw err;
    if (ctx.signal?.aborted || (err instanceof Error && err.name === 'AbortError' && !timedOut)) {
      throw createHttpAbortError('Hybrid VLM PDF curation cancelled by caller AbortSignal.', ctx.signal?.reason ?? err);
    }
    onFailure?.(`Hybrid VLM PDF curation failed (${err instanceof Error ? err.message : String(err)}); fell back to built-in local parser.`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildMinimalLocalPdfBlocks(
  input: ModalityParseInput,
  extracted: { numPages: number; pagesLines: PositionedPdfLine[][]; pagesImageBoxes: Box[][]; pagesVectorBoxes?: Box[][]; pagesFullPageImageBoxes?: Box[][] } | null,
): PPStructureLayoutBlock[] {
  const blocks: PPStructureLayoutBlock[] = [];
  if (extracted) {
    for (let i = 0; i < extracted.pagesLines.length; i++) {
      const pageNo = i + 1, lines = extracted.pagesLines[i] ?? [], text = joinPdfProseStrings(lines.map((l) => l.text));
      const vecs = extracted.pagesVectorBoxes?.[i] ?? [];
      const { trueFullImgs: fullImgs, foregroundImgs: imgs } = partitionFullPageAndForegroundImages(lines, extracted.pagesImageBoxes[i] ?? [], extracted.pagesFullPageImageBoxes?.[i] ?? []);
      if (isScannedOrImageSlidePage(lines, fullImgs, imgs, pageNo, vecs)) {
        blocks.push(makeFigureBlock(pageNo, 'Visual Content', `#${pageNo}`, fullImgs[0]!, text ? `Page ${pageNo}: ${text.slice(0, 600)}` : `Scanned Visual Page #${pageNo}`, LOCAL_PROV));
        continue;
      }
      if (lines.some((l, li) => Boolean(matchAcademicCaptionLine('figure', l, lines[li + 1])))) {
        const structured = extractPPStructureBlocksFromPages([lines], [imgs], [vecs], [fullImgs]);
        if (structured.some((b) => b.kind === 'figure')) {
          for (const sb of structured) {
            blocks.push({ ...sb, pageNo, structuredPayload: { ...(sb.structuredPayload ?? {}), parserProvenance: 'builtin_local' } });
          }
          continue;
        }
      }
      if (text) {
        blocks.push({
          pageNo, kind: 'paragraph', sectionTitle: 'Document Content', locator: `Page ${pageNo} · Content`,
          bbox: unionBBox(lines.map(lineToBox)) ?? { x: 5, y: 5, w: 90, h: 90 }, rawText: text, structuredPayload: LOCAL_PROV,
        });
      }
      const isTextless = text.length < 90;
      const emittedImgs: Box[] = [];
      imgs.forEach((ib, idx) => {
        if ((fullImgs.length > 0 && isSmallCornerOrEdgeBadge(ib)) || (!(isTextless && isHeroPhotoOnTextlessPage(ib))
          && isPage1CoverOrLogoFigure(pageNo, ib, '', false))) return;
        emittedImgs.push(ib);
        blocks.push(makeFigureBlock(pageNo, 'Visual Content', `#${idx + 1}`, ib, `Embedded Visual Figure #${idx + 1} on Page ${pageNo}`, LOCAL_PROV));
      });
      if (isTextless) {
        const sigVecs = getSignificantUncaptionedVectorBoxes(vecs).filter((vb) => !emittedImgs.some((ib) => bboxOverlapRatioOfSmaller(vb, ib) > 0.65));
        sigVecs.forEach((vb, vi) => {
          const cap = text ? `Page ${pageNo}: ${text.slice(0, 180)}` : `Vector Diagram #${vi + 1} on Page ${pageNo}`;
          blocks.push(makeFigureBlock(pageNo, 'Visual Content', `#${emittedImgs.length + vi + 1}`, vb, cap, LOCAL_PROV));
        });
      }
    }
  }
  if (blocks.length === 0) {
    const pagesNote = extracted?.numPages ? ` (${extracted.numPages} pages)` : '';
    blocks.push({
      pageNo: 1, kind: 'paragraph', sectionTitle: 'Document Overview', locator: 'Page 1 · Document Overview',
      bbox: { x: 5, y: 5, w: 90, h: 90 }, structuredPayload: LOCAL_PROV,
      rawText: `Uploaded PDF "${input.title || input.filename}"${pagesNote}. Local layout parser found minimal embedded text; start the local Docker PP-StructureV3 service or connect a vision model for full OCR.`,
    });
  }
  return deduplicatePageFigureBlocks(blocks);
}

async function backfillFailedVisionPages(
  input: ModalityParseInput,
  visionBlocks: LayoutBlocks,
  stats?: PdfExtractionStats,
): Promise<{ blocks: PPStructureLayoutBlock[]; pdfExtractionStats?: PdfExtractionStats }> {
  const sortedVision = sortPPStructureBlocks(visionBlocks);
  if (!stats || stats.failedPages.length === 0) {
    return {
      blocks: sortedVision,
      ...(stats ? { pdfExtractionStats: { ...stats, blockCount: sortedVision.length } } : {}),
    };
  }
  const failedPageSet = new Set(stats.failedPages.map((fp) => fp.pageNo));
  let extracted: Awaited<ReturnType<typeof extractPdfPositionedPages>> = null;
  try {
    if (input.buffer && input.buffer.byteLength > 0) {
      extracted = await extractPdfPositionedPages(input.buffer);
    }
  } catch {
    extracted = null;
  }
  if (!extracted) {
    return {
      blocks: sortedVision,
      pdfExtractionStats: { ...stats, locallyBackfilledPages: [], blockCount: sortedVision.length },
    };
  }

  const localBlocks = extractPPStructureBlocksFromPages(
    extracted.pagesLines,
    extracted.pagesImageBoxes,
    extracted.pagesVectorBoxes,
    extracted.pagesFullPageImageBoxes,
  ).filter((b) => failedPageSet.has(b.pageNo));

  const coveredFailedPages = new Set(localBlocks.map((b) => b.pageNo));
  for (const pageNo of Array.from(failedPageSet).sort((a, b) => a - b)) {
    if (coveredFailedPages.has(pageNo)) continue;
    const lines = extracted.pagesLines[pageNo - 1] ?? [];
    const text = joinPdfProseStrings(lines.map((l) => l.text));
    if (text) {
      localBlocks.push({
        pageNo,
        kind: 'paragraph',
        sectionTitle: 'Document Content',
        locator: `Page ${pageNo} · Content`,
        bbox: unionBBox(lines.map(lineToBox)) ?? { x: 5, y: 5, w: 90, h: 90 },
        rawText: text,
        structuredPayload: LOCAL_PROV,
      });
    }
  }

  const taggedBackfill: PPStructureLayoutBlock[] = localBlocks.map((b) => ({
    ...b,
    structuredPayload: {
      ...(b.structuredPayload ?? {}),
      parserProvenance: 'builtin_local',
      fallbackUsed: true,
      fallbackOccurred: true,
      fallbackReason: `Vision failed on page ${b.pageNo}`,
    },
  }));
  const locallyBackfilledPages = Array.from(new Set(taggedBackfill.map((b) => b.pageNo))).sort((a, b) => a - b);
  const merged = sortPPStructureBlocks([...sortedVision, ...taggedBackfill]);
  return {
    blocks: merged,
    pdfExtractionStats: {
      ...stats,
      locallyBackfilledPages,
      blockCount: merged.length,
    },
  };
}

export interface PPStructureV3ParserOptions {
  env?: EnvMap;
  localVlmOptions?: LocalVlmParseOptions;
  hostCliVisionOptions?: HostCliVisionParseOptions;
}

const makeTelemetryFields = (
  parserMode: string,
  accelerator: Exclude<ParserAcceleratorMode, 'auto'> | 'hybrid_vlm',
  elapsedMs: number,
  fallbackUsed: boolean,
  fallbackReason: string | null,
  attemptedChain: ReadonlyArray<string>,
  actualParserSource = parserMode,
) => ({
  parserMode,
  accelerator,
  elapsedMs,
  fallbackUsed,
  fallbackOccurred: fallbackUsed,
  fallbackReason,
  attemptedChain: [...attemptedChain],
  actualParserSource,
});

const pushUnique = (arr: string[], tag: string) => {
  if (!arr.includes(tag)) arr.push(tag);
};

export class PPStructureV3DocumentParser implements ModalityParserAdapter {
  public readonly id = 'pp-structure-v3';
  private readonly fallbackMultimodalParser = new GeminiNativeModalityParser();
  constructor(private readonly options?: PPStructureV3ParserOptions) {}

  canParse(desc: ModalityParserDescriptor): boolean {
    return desc.hasBinaryBuffer && desc.modality === 'document' && (desc.mimeType.toLowerCase().includes('pdf') || desc.filename.toLowerCase().endsWith('.pdf'));
  }

  private async resolveSidekickPreferredHarness(ctx: ModalityParserContext): Promise<CliHarnessId | null> {
    try {
      const router = ctx.modelRouter;
      if (router && typeof router.resolveActiveCliHarnessId === 'function') return (await router.resolveActiveCliHarnessId()) ?? null;
      const deepKind = await router?.getSlotProviderKind?.('deep_reasoning');
      if (deepKind && isCliProviderKind(deepKind)) return harnessIdForProviderKind(deepKind);
      const fastKind = await router?.getSlotProviderKind?.('fast_extract');
      return fastKind && isCliProviderKind(fastKind) ? harnessIdForProviderKind(fastKind) : null;
    } catch {
      return null;
    }
  }

  async parse(input: ModalityParseInput, ctx: ModalityParserContext): Promise<ModalityParseResult> {
    if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
    if (!input.buffer || input.buffer.byteLength === 0) throw new Error(`Binary buffer is required to parse "${input.filename}".`);
    const startedAt = Date.now();
    const env = this.options?.env ?? process.env;
    const requestedMode = resolveParserAcceleratorMode(env);
    const multimodalConfigured = await ctx.modelRouter.isSlotConfigured('multimodal_ingest');
    const attemptedChain: string[] = [], failureReasons: string[] = [];
    let fallbackUsed = false;

    const explicitHarnessId = this.options?.hostCliVisionOptions?.harnessId;
    const hostCliBaseEnv = (this.options?.hostCliVisionOptions?.env ?? env) as EnvMap;
    const isHostVisionOff = () => isGlobalHostCliVisionDisabled(env) || isHostCliVisionDisabled(hostCliBaseEnv, explicitHarnessId);
    const hasExplicitHarness = explicitHarnessId !== undefined || this.options?.hostCliVisionOptions?.preferredHarnessId !== undefined;
    let sidekickPromise: Promise<CliHarnessId | null> | null = null;
    const getSidekickPreferred = () => hasExplicitHarness ? Promise.resolve(null) : (sidekickPromise ??= this.resolveSidekickPreferredHarness(ctx));
    const recordFailure = (reason: string) => {
      const clean = redactParserSecrets(reason.trim(), env);
      if (clean && !failureReasons.includes(clean)) failureReasons.push(clean);
      fallbackUsed = true;
    };
    const currentReason = () => (fallbackUsed && failureReasons.length > 0 ? failureReasons.join(' -> ') : null);
    const finish = (
      blocks: LayoutBlocks, numPages: number | null,
      provenance: 'pp_structure_v3_docker' | 'pp_structure_v3_gpu' | 'pp_structure_v3_remote' | 'local_vlm_openai' | 'host_cli_vision' | 'builtin_local' | 'hybrid_vlm',
      accelerator: Exclude<ParserAcceleratorMode, 'auto'> | 'hybrid_vlm',
      extra?: { modelId?: string | null; providerId?: string | null; summaryOverride?: string | null; pdfExtractionStats?: PdfExtractionStats },
    ) => this.buildParseResult(input, blocks, numPages, {
      ...extra, provenance, parserMode: provenance, accelerator, elapsedMs: Math.max(1, Date.now() - startedAt),
      fallbackUsed, fallbackReason: currentReason(), attemptedChain, actualParserSource: provenance,
    });

    const tryPp = async (pre?: PPStructureProbeResult, hint?: 'pp_structure_gpu' | 'pp_structure_remote' | 'pp_structure_cpu') => {
      if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
      const health = pre ?? (await probePPStructureHealth(env));
      const urls = resolveConfiguredPPStructureUrls(env);
      const isRemote = health.isRemote || hint === 'pp_structure_remote';
      const isGpu = health.healthy && (health.device === 'gpu' || health.gpuAvailable === true);
      const effAcc: Exclude<ParserAcceleratorMode, 'auto'> = isRemote ? 'pp_structure_remote' : isGpu ? 'pp_structure_gpu' : 'pp_structure_cpu';
      pushUnique(attemptedChain, hint ?? effAcc);
      if (!health.healthy && !(urls.explicit && health.httpStatus === 404)) {
        recordFailure(health.statusText);
        return null;
      }
      if (hint === 'pp_structure_gpu' && !isGpu && health.healthy) {
        recordFailure('Requested PP-StructureV3 GPU, but endpoint is running on CPU.');
        pushUnique(attemptedChain, effAcc);
      }
      let remoteFailure = '';
      const remote = await tryRemotePaddleXPStructureV3(input, ctx, env, { preProbedHealth: health, onFailure: (r) => { remoteFailure = r; } });
      if (!remote?.blocks.length) {
        recordFailure(remoteFailure || 'PP-StructureV3 returned no extractable blocks.');
        return null;
      }
      return finish(remote.blocks, remote.numPages, isRemote ? 'pp_structure_v3_remote' : remote.device === 'gpu' ? 'pp_structure_v3_gpu' : 'pp_structure_v3_docker', effAcc, {
        ...(remote.pdfExtractionStats ? { pdfExtractionStats: remote.pdfExtractionStats } : {}),
      });
    };

    const tryVlm = async () => {
      if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
      pushUnique(attemptedChain, 'local_vlm');
      const res = await parsePdfWithLocalVlm(input, ctx, { ...this.options?.localVlmOptions, env, signal: ctx.signal });
      if (!res.ok || res.blocks.length === 0) {
        recordFailure(res.ok ? 'Local VLM returned 0 extractable blocks.' : res.reason);
        return null;
      }
      const { blocks: finalBlocks, pdfExtractionStats } = await backfillFailedVisionPages(input, res.blocks, res.pdfExtractionStats);
      return finish(finalBlocks, res.numPages, 'local_vlm_openai', 'local_vlm', {
        modelId: res.modelId,
        ...(pdfExtractionStats ? { pdfExtractionStats } : {}),
      });
    };

    const tryCli = async () => {
      if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
      pushUnique(attemptedChain, 'host_cli_vision');
      if (isHostVisionOff()) {
        recordFailure('Host CLI vision disabled via environment configuration.');
        return null;
      }
      const pref = await getSidekickPreferred();
      if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
      const res = await parsePdfWithHostCliVision(input, ctx, {
        ...this.options?.hostCliVisionOptions,
        env: buildEffectiveEnvForHostCliProbe(hostCliBaseEnv, this.options?.hostCliVisionOptions?.harnessOptions),
        signal: ctx.signal,
        ...(pref !== null ? { preferredHarnessId: pref } : {}),
      });
      if (!res.ok || res.blocks.length === 0) {
        recordFailure(res.ok ? 'Host CLI vision returned 0 extractable blocks.' : res.reason);
        return null;
      }
      const { blocks: finalBlocks, pdfExtractionStats } = await backfillFailedVisionPages(input, res.blocks, res.pdfExtractionStats);
      return finish(finalBlocks, res.numPages, 'host_cli_vision', 'host_cli_vision', {
        modelId: res.harnessId,
        ...(pdfExtractionStats ? { pdfExtractionStats } : {}),
      });
    };

    const telemetry = {
      startedAt,
      attemptedChain,
      get fallbackUsed() { return fallbackUsed; },
      get fallbackReason() { return currentReason(); },
      recordFailure,
      currentFallbackReason: currentReason,
    };
    if (requestedMode === 'builtin') return this.runBuiltinLocalPipeline(input, ctx, false, { startedAt, attemptedChain,
      fallbackUsed: false, fallbackReason: null, recordFailure, currentFallbackReason: currentReason });

    if (requestedMode === 'local_vlm' || requestedMode === 'host_cli_vision') {
      const first = requestedMode === 'local_vlm' ? await tryVlm() : await tryCli();
      if (first) return first;
      const ppHealth = await probePPStructureHealth(env);
      if (ppHealth.healthy) {
        const pp = await tryPp(ppHealth);
        if (pp) return pp;
      }
    } else if (requestedMode === 'pp_structure_gpu' || requestedMode === 'pp_structure_remote' || requestedMode === 'pp_structure_cpu') {
      const pp = await tryPp(await probePPStructureHealth(env), requestedMode);
      if (pp) return pp;
    } else {
      const ppUrls = resolveConfiguredPPStructureUrls(env);
      const ppHealth = await probePPStructureHealth(env);
      const ppIsGpu = ppHealth.healthy && (ppHealth.device === 'gpu' || ppHealth.gpuAvailable === true);
      const allowLegacy = ppUrls.explicit && ppHealth.httpStatus === 404;
      if (ppHealth.authError) {
        attemptedChain.push(ppHealth.isRemote ? 'pp_structure_remote' : 'pp_structure_cpu');
        recordFailure(ppHealth.statusText);
      }
      if (ppIsGpu) {
        const gpu = await tryPp(ppHealth);
        if (gpu) return gpu;
      }
      else {
        const vlmStatus = await getLocalVlmStatus(env, this.options?.localVlmOptions?.fetchFn);
        if (vlmStatus.configured && vlmStatus.healthy) {
          const vlm = await tryVlm();
          if (vlm) return vlm;
          if (ppHealth.healthy || allowLegacy) {
            const pp = await tryPp(ppHealth);
            if (pp) return pp;
          }
        } else if (ppHealth.healthy || allowLegacy) {
          const cpu = await tryPp(ppHealth);
          if (cpu) return cpu;
        } else if (!multimodalConfigured && !isHostVisionOff()) {
          const pref = await getSidekickPreferred();
          const hostStatus = await getCachedHostCliVisionStatus(hostCliBaseEnv, this.options?.hostCliVisionOptions?.harnessOptions, {
            preferredCliHarnessId: this.options?.hostCliVisionOptions?.preferredHarnessId ?? pref, explicitHarnessId,
          });
          if (hostStatus.ready) {
            const cli = await tryCli();
            if (cli) return cli;
          }
        }
      }
    }
    return this.runBuiltinLocalPipeline(input, ctx, multimodalConfigured, telemetry);
  }

  private async runBuiltinLocalPipeline(
    input: ModalityParseInput,
    ctx: ModalityParserContext,
    multimodalConfigured: boolean,
    telemetry: { startedAt: number; attemptedChain: string[]; fallbackUsed: boolean; fallbackReason: string | null;
      recordFailure?: (reason: string) => void; currentFallbackReason?: () => string | null },
  ): Promise<ModalityParseResult> {
    const extracted = await extractPdfPositionedPages(input.buffer!);
    const totalLines = extracted ? extracted.pagesLines.reduce((acc, pl) => acc + pl.length, 0) : 0;
    const avgChars = extracted && extracted.numPages > 0 ? extracted.totalChars / extracted.numPages : 0;
    const getFb = () => ({ fallbackUsed: telemetry.currentFallbackReason ? Boolean(telemetry.currentFallbackReason())
      || telemetry.fallbackUsed : telemetry.fallbackUsed, fallbackReason: telemetry.currentFallbackReason ? telemetry.currentFallbackReason() : telemetry.fallbackReason });
    const tryExternalVlm = async (): Promise<ModalityParseResult | null> => {
      if (ctx.signal?.aborted) throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal.reason);
      try {
        const res = await this.fallbackMultimodalParser.parse(input, ctx);
        const elapsedMs = Math.max(1, Date.now() - telemetry.startedAt);
        const chain = telemetry.attemptedChain.includes('hybrid_vlm') ? [...telemetry.attemptedChain] : [...telemetry.attemptedChain, 'hybrid_vlm'];
        const parserMode = res.provenance ?? 'hybrid_vlm';
        const acc = parserMode === 'hybrid_vlm' ? 'hybrid_vlm' : 'builtin';
        const fb = getFb();
        const tel = makeTelemetryFields(parserMode, acc, elapsedMs, fb.fallbackUsed, fb.fallbackReason, chain);
        return {
          ...res,
          ...tel,
          anchors: res.anchors.map((anc) => ({
            ...anc,
            structuredPayloadJson: {
              ...(anc.structuredPayloadJson ?? {}),
              parserProvenance: anc.structuredPayloadJson?.parserProvenance ?? parserMode,
              ...tel,
            },
          })),
        };
      } catch (err) {
        if (ctx.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw createHttpAbortError('PP-StructureV3 parse cancelled by caller AbortSignal.', ctx.signal?.reason ?? err);
        }
        pushUnique(telemetry.attemptedChain, 'hybrid_vlm');
        telemetry.recordFailure?.(`Multimodal VLM parse failed (${err instanceof Error ? err.message : String(err)}); fell back to built-in local parser.`);
        return null;
      }
    };

    const finishBuiltin = (
      blocks: LayoutBlocks, numPages: number,
      provenance: 'builtin_local' | 'hybrid_vlm', accelerator: 'builtin' | 'hybrid_vlm',
      extra?: { providerId?: string | null; modelId?: string | null; summaryOverride?: string | null },
    ) => this.buildParseResult(input, blocks, numPages, {
      ...extra, provenance, parserMode: provenance, accelerator,
      elapsedMs: Math.max(1, Date.now() - telemetry.startedAt), ...getFb(),
      attemptedChain: telemetry.attemptedChain, actualParserSource: provenance,
    });
    if (!extracted || (extracted.numPages <= 2 && totalLines < 12) || avgChars < 90) {
      if (multimodalConfigured) {
        const ext = await tryExternalVlm();
        if (ext) return ext;
      }
      pushUnique(telemetry.attemptedChain, 'builtin_local');
      return finishBuiltin(buildMinimalLocalPdfBlocks(input, extracted), extracted?.numPages ?? 1, 'builtin_local', 'builtin');
    }

    ctx.emitStep?.(`Running PP-StructureV3 layout & XY-cut sub-pipelines across ${extracted.numPages} pages of "${input.filename}"…`);
    const heuristic = extractPPStructureBlocksFromPages(extracted.pagesLines, extracted.pagesImageBoxes, extracted.pagesVectorBoxes, extracted.pagesFullPageImageBoxes);
    if (multimodalConfigured) {
      let hybridFailure = '';
      const hybrid = await runHybridVlmPdfCuration(input, ctx, extracted, heuristic, (r) => { hybridFailure = r; });
      if (hybrid?.blocks.length) {
        pushUnique(telemetry.attemptedChain, 'hybrid_vlm');
        return finishBuiltin(hybrid.blocks, extracted.numPages, 'hybrid_vlm', 'hybrid_vlm', {
          providerId: hybrid.providerId, modelId: hybrid.modelId, summaryOverride: hybrid.summaryOverride,
        });
      }
      if (hybridFailure) {
        pushUnique(telemetry.attemptedChain, 'hybrid_vlm');
        telemetry.recordFailure?.(hybridFailure);
      }
      else if (heuristic.length < 2) {
        const ext = await tryExternalVlm();
        if (ext) return ext;
      }
    }
    pushUnique(telemetry.attemptedChain, 'builtin_local');
    return finishBuiltin(heuristic.length > 0 ? heuristic : buildMinimalLocalPdfBlocks(input, extracted), extracted.numPages, 'builtin_local', 'builtin');
  }

  private buildParseResult(
    input: ModalityParseInput,
    blocks: LayoutBlocks,
    numPages: number | null,
    metaOpts?: {
      providerId?: string | null;
      modelId?: string | null;
      summaryOverride?: string | null;
      provenance?: 'pp_structure_v3_docker' | 'pp_structure_v3_gpu' | 'pp_structure_v3_remote' | 'local_vlm_openai' | 'host_cli_vision' | 'builtin_local' | 'hybrid_vlm';
      parserMode?: string;
      accelerator?: Exclude<ParserAcceleratorMode, 'auto'> | 'hybrid_vlm';
      elapsedMs?: number;
      fallbackUsed?: boolean;
      fallbackReason?: string | null;
      attemptedChain?: ReadonlyArray<string>;
      actualParserSource?: string;
      pdfExtractionStats?: PdfExtractionStats;
    },
  ): ModalityParseResult {
    const provenance = metaOpts?.provenance ?? 'builtin_local';
    const parserMode = metaOpts?.parserMode ?? provenance;
    const accelerator = metaOpts?.accelerator ?? (parserMode === 'hybrid_vlm' ? 'hybrid_vlm' : 'builtin');
    const actualParserSource = metaOpts?.actualParserSource ?? parserMode;
    const elapsedMs = Math.max(1, metaOpts?.elapsedMs ?? 1);
    const fallbackUsed = metaOpts?.fallbackUsed ?? false;
    const fallbackReason = metaOpts?.fallbackReason ?? null;
    const attemptedChain = metaOpts?.attemptedChain ? [...metaOpts.attemptedChain] : [parserMode];

    const tel = makeTelemetryFields(parserMode, accelerator, elapsedMs, fallbackUsed, fallbackReason, attemptedChain, actualParserSource);
    const anchors: ParsedAnchorDraft[] = blocks.map((blk, idx) => {
      const blkPayload = blk.structuredPayload ?? {};
      const isBlockLocalBackfill = blkPayload.fallbackUsed === true && blkPayload.parserProvenance === 'builtin_local';
      return {
        id: `${input.sourceId}-anc-${String(idx + 1).padStart(2, '0')}`,
        anchorKind: blk.kind, pageNo: blk.pageNo, locator: blk.locator, startSec: null, endSec: null, bboxJson: blk.bbox, speaker: null, rawText: blk.rawText, sortOrder: idx,
        structuredPayloadJson: isBlockLocalBackfill
          ? {
              ...tel,
              ...blkPayload,
              parserProvenance: blkPayload.parserProvenance,
              parserMode: 'builtin_local',
              actualParserSource: 'builtin_local',
              fallbackUsed: true,
              fallbackOccurred: true,
              fallbackReason: blkPayload.fallbackReason ?? fallbackReason,
            }
          : {
              ...blkPayload,
              parserProvenance: metaOpts?.provenance ?? blkPayload.parserProvenance ?? provenance,
              ...tel,
            },
      };
    });

    const countKind = (k: SourceAnchorKind) => anchors.filter((a) => a.anchorKind === k).length;
    const breakdown = [`${countKind('paragraph')} sections`];
    for (const [k, label] of [['table', 'tables'], ['formula', 'formulas'], ['figure', 'figures']] as const) {
      const c = countKind(k);
      if (c > 0) breakdown.push(`${c} ${label}`);
    }
    const engineLabel = provenance === 'local_vlm_openai'
      ? `Local VLM${metaOpts?.modelId ? ` (${metaOpts.modelId})` : ''}`
      : provenance === 'host_cli_vision'
        ? `Host CLI Vision${metaOpts?.modelId ? ` (${metaOpts.modelId})` : ''}`
        : `PP-StructureV3${
          metaOpts?.modelId
            ? ` + ${metaOpts.modelId}`
            : provenance === 'pp_structure_v3_gpu' ? ' (GPU)'
            : provenance === 'pp_structure_v3_remote' ? ' (Remote)'
            : provenance === 'pp_structure_v3_docker' ? ' (Docker)' : ''
        }`;
    const firstProse = metaOpts?.summaryOverride || anchors.find((a) => a.anchorKind === 'paragraph')?.rawText || anchors[0]?.rawText || input.title;
    return {
      modality: 'document', mimeType: input.mimeType || 'application/pdf',
      summary: firstProse.replace(/\s+/g, ' ').trim().slice(0, 280) || `${input.title} (${anchors.length} PP-StructureV3 anchors)`,
      meta: `${engineLabel} · ${numPages ? `${numPages}p · ` : ''}${anchors.length} anchors (${breakdown.join(', ')})`,
      dateRecorded: input.dateRecorded?.trim() || new Date().toISOString().slice(0, 10),
      durationSec: null, waveform: null, anchors, parserId: this.id,
      providerId: metaOpts?.providerId ?? null, modelId: metaOpts?.modelId ?? null,
      provenance, ...tel,
      ...(metaOpts?.pdfExtractionStats ? { pdfExtractionStats: metaOpts.pdfExtractionStats } : {}),
    };
  }
}

import type { AnchorBBoxJson, AnchorStructuredPayloadJson } from '../../src/domain/apiTypes';
import type { ParsedAnchorDraft } from './modalityParser';
import { normalizeBBox } from './parserShared';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';

export const OVERLAP_RATIO_SMALLER_THRESHOLD = 0.45;
export const OVERLAP_IOU_THRESHOLD = 0.35;
const CAPTION_MAX_VERTICAL_GAP = 8;
const CAPTION_MIN_SIGNED_GAP = -6;
const CAPTION_MIN_X_OVERLAP_RATIO = 0.3;
const TABLE_CAPTION_MAX_VERTICAL_GAP = 12;

const FLEX_TABLE_CAPTION_RE =
  /^(?:table|tab\.?|表)\s*\.?\s*([0-9]+|[IVX]+)(?:\s*\(\s*([a-zA-Z])\s*\)|([a-zA-Z])(?![a-zA-Z]))?(.*)$/i;
const FLEX_FIGURE_CAPTION_RE =
  /^(?:fig(?:ure)?\.?|chart|scheme|plate|图)\s*\.?\s*([0-9]+|[IVX]+)(?:\s*\(\s*([a-zA-Z])\s*\)|([a-zA-Z])(?![a-zA-Z]))?(.*)$/i;
const LOCATOR_EXPLICIT_FIGURE_RE =
  /\b(?:fig(?:ure)?\.?|chart|scheme|plate|图)\s*\.?\s*([0-9]+|[IVX]+)(?:\s*\(\s*([a-zA-Z])\s*\)|([a-zA-Z])(?![a-zA-Z]))?\b/i;
const LOCATOR_SYNTHETIC_FIGURE_RE =
  /\b(?:fig(?:ure)?\.?|chart|scheme|plate|图)\s*#\s*\d+/i;
const LOCATOR_EXPLICIT_TABLE_RE =
  /\b(?:table|tab\.?|表)\s*\.?\s*([0-9]+|[IVX]+)(?:\s*\(\s*([a-zA-Z])\s*\)|([a-zA-Z])(?![a-zA-Z]))?\b/i;
const PROSE_REF_VERB_RE =
  /^(?:summarizes|summarise[sd]?|shows?|presents?|lists?|compares?|reports?|illustrates?|depicts?|demonstrates?|describes?|provides?|gives?|contains?|displays?|indicates?|reveals?|outlines?|details?|evaluates?|is|are|was|were|has|have|can|may|will)\b/i;
const PLACEHOLDER_FIGURE_TEXT_RE =
  /^(?:embedded\s+visual\s+figure\s*#?\d+(?:\s+on\s+page\s+\d+(?:\s*\([^)]*\))?)?|scanned\s+visual\s+page\s*#?\d+|vector\s+diagram(?:\s+page)?\s*#?\d+(?:\s+on\s+page\s+\d+)?|(?:figure|chart|image|seal)\s+on\s+page\s+\d+|page\s+\d+\s*:\s*)$/i;

interface ParsedFigureNumber {
  full: string;
  base: string;
  sub: string;
  display: string;
}

interface ParsedTableCaption {
  num: string;
  display: string;
  text: string;
  isProseRef: boolean;
}

export interface FigureDedupOptions {
  /** Block indices originally emitted with `type: "caption"` (or remote `figure_title` / `chart_title`). */
  captionOnlyIndices?: ReadonlySet<number>;
  /** Block indices explicitly tagged as table captions (e.g., remote `table_title`). */
  tableCaptionIndices?: ReadonlySet<number>;
  /** Optional true graphic bbox per block index (before caption union) so wide text captions do not cause false overlap merges with adjacent independent figures. */
  visualBoxByIndex?: ReadonlyMap<number, AnchorBBoxJson>;
}

const xOverlap = (a: AnchorBBoxJson, b: AnchorBBoxJson): number =>
  Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
const yOverlap = (a: AnchorBBoxJson, b: AnchorBBoxJson): number =>
  Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
const boxArea = (b: AnchorBBoxJson | null | undefined): number =>
  b && b.w > 0 && b.h > 0 ? b.w * b.h : 0;

function computeOverlapMetrics(
  a: AnchorBBoxJson,
  b: AnchorBBoxJson,
): { interArea: number; ratioOfSmaller: number; iou: number } {
  const xo = xOverlap(a, b);
  const yo = yOverlap(a, b);
  if (xo <= 0 || yo <= 0) return { interArea: 0, ratioOfSmaller: 0, iou: 0 };
  const interArea = xo * yo;
  const areaA = Math.max(1e-6, a.w * a.h);
  const areaB = Math.max(1e-6, b.w * b.h);
  const ratioOfSmaller = interArea / Math.min(areaA, areaB);
  const iou = interArea / Math.max(1e-6, areaA + areaB - interArea);
  return { interArea, ratioOfSmaller, iou };
}

/** True when two bounding boxes overlap substantially (nested, Form XObject, subpanel, or inferred-box duplicate). */
export function bboxesOverlapSignificantly(a: AnchorBBoxJson, b: AnchorBBoxJson): boolean {
  const { ratioOfSmaller, iou } = computeOverlapMetrics(a, b);
  return ratioOfSmaller >= OVERLAP_RATIO_SMALLER_THRESHOLD || iou >= OVERLAP_IOU_THRESHOLD;
}

function unionBBoxes(boxes: ReadonlyArray<AnchorBBoxJson | null | undefined>): AnchorBBoxJson | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of boxes) {
    if (!b || b.w <= 0 || b.h <= 0) continue;
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  return Number.isFinite(minX) && maxX > minX && maxY > minY
    ? normalizeBBox({ x: minX, y: minY, w: maxX - minX, h: maxY - minY })
    : null;
}

const normalizeWsLower = (text: string): string =>
  text.replace(/\s+/g, ' ').trim().toLowerCase();

const firstNonEmptyLine = (text: string): string =>
  text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';

function isPlaceholderFigureText(text: string): boolean {
  const clean = text.replace(/\s+/g, ' ').trim();
  return !clean || PLACEHOLDER_FIGURE_TEXT_RE.test(clean);
}

function buildParsedFigureNumber(baseRaw: string, subRaw?: string): ParsedFigureNumber {
  const base = baseRaw.toLowerCase();
  const sub = (subRaw ?? '').toLowerCase();
  const display = sub ? `${baseRaw}(${sub})` : baseRaw;
  return { full: `${base}${sub}`, base, sub, display };
}

function matchFigureNumberInStart(text: string): ParsedFigureNumber | null {
  const clean = text.trim();
  if (!clean) return null;
  const m = FLEX_FIGURE_CAPTION_RE.exec(clean);
  if (!m) return null;
  return buildParsedFigureNumber(m[1]!, m[2] || m[3]);
}

function parseTableCaptionText(text: string): ParsedTableCaption | null {
  const clean = text.trim();
  if (!clean || FLEX_FIGURE_CAPTION_RE.test(clean)) return null;
  const m = FLEX_TABLE_CAPTION_RE.exec(clean);
  if (!m) return null;
  const base = m[1]!;
  const sub = (m[2] || m[3] || '').toLowerCase();
  const rest = m[4] ?? '';
  const hasDelimiter = /^\s*[:：.。、\-–—]/.test(rest);
  const restAfterDelim = rest.replace(/^\s*[:：.。、\-–—]?\s*/, '');
  // Require delimiter or clean caption tail (avoid matching words like "tablets" or "tabulate")
  if (!hasDelimiter && rest.length > 0 && !/^\s/.test(rest)) return null;
  const isProseRef = !hasDelimiter && PROSE_REF_VERB_RE.test(restAfterDelim);
  return {
    num: `${base.toLowerCase()}${sub}`,
    display: sub ? `${base}${sub}` : base,
    text: clean,
    isProseRef,
  };
}

/** True when the trimmed text starts with a table caption (`Table N`, `Tab. N`, `表 N`) and not a figure caption. */
export function isTableCaptionText(text: string): boolean {
  return parseTableCaptionText(text) !== null;
}

function extractTableCaptionFromBlock(block: PPStructureLayoutBlock): ParsedTableCaption | null {
  const cap = typeof block.structuredPayload?.figureCaption === 'string'
    ? block.structuredPayload.figureCaption.trim()
    : '';
  const raw = block.rawText.trim();
  const firstLine = firstNonEmptyLine(raw);
  // If caption explicitly starts with a figure number (e.g. "Fig. 1. Comparison of Table 1"), it is a figure, not a table caption.
  if (matchFigureNumberInStart(cap) || matchFigureNumberInStart(firstLine)) return null;
  if (cap) {
    const capHit = parseTableCaptionText(cap);
    if (capHit) {
      const fullText = raw && !raw.includes('|') && raw.length <= 320 && normalizeWsLower(raw).includes(normalizeWsLower(cap))
        ? raw
        : capHit.text;
      return { ...capHit, text: fullText };
    }
  }
  if (!firstLine) return null;
  const lineHit = parseTableCaptionText(firstLine);
  if (!lineHit) return null;
  const fullText = raw && !raw.includes('|') && raw.length <= 320 ? raw : lineHit.text;
  return { ...lineHit, text: fullText };
}

function extractExplicitTableNumber(block: PPStructureLayoutBlock): string | null {
  const firstLine = firstNonEmptyLine(block.rawText);
  if (firstLine && !firstLine.startsWith('|')) {
    const hit = parseTableCaptionText(firstLine);
    if (hit && !hit.isProseRef) return hit.num;
  }
  if (block.locator && !/#\s*\d+/.test(block.locator)) {
    const locMatch = LOCATOR_EXPLICIT_TABLE_RE.exec(block.locator);
    if (locMatch) {
      return `${locMatch[1]!.toLowerCase()}${(locMatch[2] || locMatch[3] || '').toLowerCase()}`;
    }
  }
  return null;
}

function extractExplicitFigureNumber(block: PPStructureLayoutBlock): ParsedFigureNumber | null {
  const cap = typeof block.structuredPayload?.figureCaption === 'string'
    ? block.structuredPayload.figureCaption.trim()
    : '';
  if (cap && !isPlaceholderFigureText(cap)) {
    const capNum = matchFigureNumberInStart(cap);
    if (capNum) return capNum;
  }
  const firstLine = firstNonEmptyLine(block.rawText);
  if (firstLine && !isPlaceholderFigureText(firstLine)) {
    const textNum = matchFigureNumberInStart(firstLine);
    if (textNum) return textNum;
  }
  const loc = (block.locator ?? '').trim();
  if (loc && !LOCATOR_SYNTHETIC_FIGURE_RE.test(loc) && !isPlaceholderFigureText(block.rawText)) {
    const afterDot = loc.includes('·') ? loc.slice(loc.indexOf('·') + 1).trim() : loc;
    const locMatch = LOCATOR_EXPLICIT_FIGURE_RE.exec(afterDot);
    if (locMatch) return buildParsedFigureNumber(locMatch[1]!, locMatch[2] || locMatch[3]);
  }
  return null;
}

function areFigureNumsCompatible(
  a: ParsedFigureNumber | null,
  b: ParsedFigureNumber | null,
): boolean {
  if (!a || !b) return true;
  if (a.full === b.full) return true;
  // Allow parent figure ("3") to absorb its subpanel ("3a" / "3(a)") when overlapping.
  if (a.base === b.base && ((!a.sub && Boolean(b.sub)) || (Boolean(a.sub) && !b.sub))) {
    return true;
  }
  return false;
}

function isCaptionLikeFigureBlock(
  block: PPStructureLayoutBlock,
  explicitCaptionOnly: boolean,
): boolean {
  if (explicitCaptionOnly) return true;
  const cap = typeof block.structuredPayload?.figureCaption === 'string'
    ? block.structuredPayload.figureCaption.trim()
    : '';
  const raw = block.rawText.trim();
  const hasExplicitFigStart = Boolean(matchFigureNumberInStart(cap) || matchFigureNumberInStart(firstNonEmptyLine(raw)));
  if (!hasExplicitFigStart) return false;
  if (raw.length > 520) return false;
  if (!block.bbox) return true;
  if (block.bbox.h <= 6) return true;
  return block.bbox.h <= 9 && block.bbox.w >= 12 && block.bbox.h < block.bbox.w * 0.25;
}

function signedVerticalGap(a: AnchorBBoxJson, b: AnchorBBoxJson): number {
  if (a.y + a.h <= b.y) return b.y - (a.y + a.h);
  if (b.y + b.h <= a.y) return a.y - (b.y + b.h);
  return -Math.min(a.y + a.h - b.y, b.y + b.h - a.y);
}

function isCaptionSpatiallyAdjacent(
  capBox: AnchorBBoxJson,
  figBox: AnchorBBoxJson,
  maxVerticalGap = CAPTION_MAX_VERTICAL_GAP,
): { ok: boolean; score: number } {
  const { ratioOfSmaller } = computeOverlapMetrics(capBox, figBox);
  const gap = signedVerticalGap(capBox, figBox);
  const xo = xOverlap(capBox, figBox);
  const minW = Math.max(1e-6, Math.min(capBox.w, figBox.w));
  const xRatio = xo / minW;

  if (ratioOfSmaller >= 0.35) {
    return { ok: true, score: -2 + (1 - ratioOfSmaller) };
  }
  if (gap >= CAPTION_MIN_SIGNED_GAP && gap <= maxVerticalGap && xRatio >= CAPTION_MIN_X_OVERLAP_RATIO) {
    return { ok: true, score: Math.max(0, gap) - xRatio * 2 };
  }
  return { ok: false, score: Infinity };
}

function withoutFigureCaption(
  payload: AnchorStructuredPayloadJson | null,
): AnchorStructuredPayloadJson | null {
  if (!payload) return null;
  if (!('figureCaption' in payload)) return payload;
  const { figureCaption: _dropped, ...rest } = payload;
  return Object.keys(rest).length > 0 ? rest : null;
}

function mergeTwoTexts(preferredText: string, otherText: string): string {
  const pref = preferredText.trim();
  const other = otherText.trim();
  if (!pref || isPlaceholderFigureText(pref)) return other || pref;
  if (!other || isPlaceholderFigureText(other)) return pref;
  const nPref = normalizeWsLower(pref);
  const nOther = normalizeWsLower(other);
  if (nPref === nOther || nPref.includes(nOther)) return pref;
  if (nOther.includes(nPref)) return other;
  return `${pref}\n${other}`;
}

function chooseRicherCaption(a: PPStructureLayoutBlock, b: PPStructureLayoutBlock): string {
  const capA = (a.structuredPayload?.figureCaption ?? '').trim();
  const capB = (b.structuredPayload?.figureCaption ?? '').trim();
  const cleanA = isPlaceholderFigureText(capA) ? '' : capA;
  const cleanB = isPlaceholderFigureText(capB) ? '' : capB;
  const expA = Boolean(cleanA && matchFigureNumberInStart(cleanA));
  const expB = Boolean(cleanB && matchFigureNumberInStart(cleanB));

  if (expA && !expB) return cleanA;
  if (expB && !expA) return cleanB;
  if (cleanA && cleanB) {
    // Prefer a concise real explicit caption over a duplicated wall of prose, or the longer caption if both are captions.
    const aNorm = normalizeWsLower(cleanA);
    const bNorm = normalizeWsLower(cleanB);
    if (aNorm.includes(bNorm)) return cleanA;
    if (bNorm.includes(aNorm)) return cleanB;
    return cleanA.length >= cleanB.length ? cleanA : cleanB;
  }
  if (cleanA) return cleanA;
  if (cleanB) return cleanB;

  const txtA = isPlaceholderFigureText(a.rawText) ? '' : a.rawText.trim();
  const txtB = isPlaceholderFigureText(b.rawText) ? '' : b.rawText.trim();
  if (txtA && matchFigureNumberInStart(firstNonEmptyLine(txtA))) return txtA.slice(0, 320);
  if (txtB && matchFigureNumberInStart(firstNonEmptyLine(txtB))) return txtB.slice(0, 320);
  return capA || capB || txtA.slice(0, 240) || txtB.slice(0, 240);
}

function pickPreferredFigure(
  a: PPStructureLayoutBlock,
  b: PPStructureLayoutBlock,
  aCapOnly: boolean,
  bCapOnly: boolean,
  aOrder: number,
  bOrder: number,
): [PPStructureLayoutBlock, PPStructureLayoutBlock] {
  const numA = extractExplicitFigureNumber(a);
  const numB = extractExplicitFigureNumber(b);
  const aIsParent = Boolean(numA && !numA.sub);
  const bIsParent = Boolean(numB && !numB.sub);
  const aPlaceholder = isPlaceholderFigureText(a.rawText) && isPlaceholderFigureText(a.structuredPayload?.figureCaption ?? '');
  const bPlaceholder = isPlaceholderFigureText(b.rawText) && isPlaceholderFigureText(b.structuredPayload?.figureCaption ?? '');

  // 1. Prefer real (non-placeholder) non-caption-only visual over placeholder.
  if (!aPlaceholder && bPlaceholder) return [a, b];
  if (!bPlaceholder && aPlaceholder) return [b, a];
  // 2. Prefer parent figure number over subpanel letter when merging e.g. "3" + "3(a)".
  if (aIsParent && numB?.sub && numA!.base === numB.base) return [a, b];
  if (bIsParent && numA?.sub && numB!.base === numA.base) return [b, a];
  // 3. Prefer non-caption graphic block over thin caption-only block.
  if (!aCapOnly && bCapOnly) return [a, b];
  if (!bCapOnly && aCapOnly) return [b, a];
  // 4. Prefer explicit figure number over unnumbered.
  if (numA && !numB) return [a, b];
  if (numB && !numA) return [b, a];
  // 5. Prefer larger visual bbox area (outer figure container over inner subpanel/Form XObject).
  const areaA = boxArea(a.bbox);
  const areaB = boxArea(b.bbox);
  if (Math.abs(areaA - areaB) > 1) return areaA >= areaB ? [a, b] : [b, a];
  return aOrder <= bOrder ? [a, b] : [b, a];
}

interface WorkingItem {
  block: PPStructureLayoutBlock;
  orderIdx: number;
  captionOnly: boolean;
  tableCaption: boolean;
  /** True visual graphic bbox if known (before unioning with a wide text caption). */
  visualBox: AnchorBBoxJson | null;
  removed: boolean;
}

function mergeWorkingFigures(target: WorkingItem, other: WorkingItem): void {
  const [primary, secondary] = pickPreferredFigure(
    target.block,
    other.block,
    target.captionOnly,
    other.captionOnly,
    target.orderIdx,
    other.orderIdx,
  );
  const primaryNum = extractExplicitFigureNumber(primary);
  const secondaryNum = extractExplicitFigureNumber(secondary);
  const resolvedNum = primaryNum && !primaryNum.sub
    ? primaryNum
    : secondaryNum && !secondaryNum.sub
      ? secondaryNum
      : primaryNum ?? secondaryNum;

  const mergedBBox = unionBBoxes([primary.bbox, secondary.bbox]);
  const mergedCaption = chooseRicherCaption(primary, secondary);
  // Lead with explicit caption when present, then append unique descriptive lines from both blocks.
  const captionLead = mergedCaption && matchFigureNumberInStart(mergedCaption) ? mergedCaption : '';
  const mergedRawText = captionLead
    ? mergeTwoTexts(mergeTwoTexts(captionLead, primary.rawText), secondary.rawText)
    : mergeTwoTexts(primary.rawText, secondary.rawText);

  const mergedPayload: AnchorStructuredPayloadJson = {
    ...(secondary.structuredPayload ?? {}),
    ...(primary.structuredPayload ?? {}),
    ...(primary.structuredPayload?.cropUri || secondary.structuredPayload?.cropUri
      ? { cropUri: primary.structuredPayload?.cropUri ?? secondary.structuredPayload?.cropUri }
      : {}),
    ...(mergedCaption ? { figureCaption: mergedCaption } : {}),
  };

  target.block = {
    ...primary,
    sectionTitle: primary.sectionTitle ?? secondary.sectionTitle,
    locator: resolvedNum ? `Page ${primary.pageNo} · Figure ${resolvedNum.display}` : primary.locator,
    bbox: mergedBBox,
    rawText: mergedRawText || mergedCaption,
    structuredPayload: Object.keys(mergedPayload).length > 0 ? mergedPayload : null,
  };
  target.captionOnly = target.captionOnly && other.captionOnly;
  target.visualBox = unionBBoxes([target.visualBox, other.visualBox]);
  target.orderIdx = Math.min(target.orderIdx, other.orderIdx);
  other.removed = true;
}

function attachTableCaptionToPageTables(
  capItem: WorkingItem,
  capInfo: ParsedTableCaption,
  pageTables: WorkingItem[],
): boolean {
  if (pageTables.length === 0) return false;
  const capBlock = capItem.block;
  const capBox = capBlock.bbox;

  let bestTable: WorkingItem | null = null;
  let bestScore = Infinity;

  for (const tblItem of pageTables) {
    if (tblItem.removed) continue;
    const tbl = tblItem.block;
    const tblExplicitNum = extractExplicitTableNumber(tbl);
    const sameNum = tblExplicitNum !== null && tblExplicitNum === capInfo.num;
    const hasDifferentExplicitNum = tblExplicitNum !== null && tblExplicitNum !== capInfo.num;
    if (hasDifferentExplicitNum && tbl.rawText.trim() && !tbl.rawText.trim().startsWith('|') && parseTableCaptionText(firstNonEmptyLine(tbl.rawText))) {
      // Table already explicitly owns a different printed table caption — do not overwrite.
      continue;
    }

    if (capBox && tbl.bbox) {
      const { ratioOfSmaller } = computeOverlapMetrics(capBox, tbl.bbox);
      const gap = signedVerticalGap(capBox, tbl.bbox);
      const xo = xOverlap(capBox, tbl.bbox);
      const minW = Math.max(1e-6, Math.min(capBox.w, tbl.bbox.w));
      const xRatio = xo / minW;
      const capAbove = capBox.y + capBox.h * 0.5 <= tbl.bbox.y + tbl.bbox.h * 0.5;
      const adjacent = ratioOfSmaller >= 0.25 || (gap >= -6 && gap <= TABLE_CAPTION_MAX_VERTICAL_GAP && xRatio >= 0.2);
      if (!sameNum && !adjacent) continue;
      const score = (sameNum ? -100 : 0) + (capAbove ? 0 : 3) + Math.max(0, gap) - xRatio * 2;
      if (score < bestScore) {
        bestScore = score;
        bestTable = tblItem;
      }
    } else if (sameNum) {
      const score = -50 + Math.abs(capItem.orderIdx - tblItem.orderIdx);
      if (score < bestScore) {
        bestScore = score;
        bestTable = tblItem;
      }
    } else if (pageTables.filter((t) => !t.removed).length === 1 && !hasDifferentExplicitNum) {
      const score = Math.abs(capItem.orderIdx - tblItem.orderIdx);
      if (score < bestScore) {
        bestScore = score;
        bestTable = tblItem;
      }
    }
  }

  if (!bestTable) return false;
  const tbl = bestTable.block;
  const capText = capInfo.text.trim();
  const nTbl = normalizeWsLower(tbl.rawText);
  const nCap = normalizeWsLower(capText);
  const mergedRawText = !nCap || nTbl.includes(nCap)
    ? tbl.rawText
    : `${capText}\n${tbl.rawText}`;

  bestTable.block = {
    ...tbl,
    locator: `Page ${tbl.pageNo} · Table ${capInfo.display}`,
    bbox: unionBBoxes([tbl.bbox, capBox]),
    rawText: mergedRawText,
  };
  capItem.removed = true;
  return true;
}

function demoteToParagraph(item: WorkingItem): void {
  const b = item.block;
  const text = b.rawText.trim() || (b.structuredPayload?.figureCaption ?? '').trim();
  if (text.length < 6 || /^(?:table|tab\.?|表)\s*\.?\s*[0-9IVX]+[a-zA-Z]?[.:\-–—]?$/i.test(text)) {
    item.removed = true;
    return;
  }
  item.block = {
    ...b,
    kind: 'paragraph',
    locator: b.sectionTitle ? `Page ${b.pageNo} · ${b.sectionTitle.slice(0, 52)}` : `Page ${b.pageNo}`,
    rawText: text,
    structuredPayload: withoutFigureCaption(b.structuredPayload),
  };
  item.captionOnly = false;
  item.tableCaption = false;
}

function deduplicateSinglePage(items: WorkingItem[]): void {
  const pageTables = items.filter((it) => !it.removed && it.block.kind === 'table');

  // Pass 1: Table-caption non-figure guard.
  for (const item of items) {
    if (item.removed) continue;
    if (!item.tableCaption && item.block.kind !== 'figure') continue;
    const tblCap = extractTableCaptionFromBlock(item.block);
    if (!tblCap && !item.tableCaption) continue;

    if (tblCap && !tblCap.isProseRef) {
      const attached = attachTableCaptionToPageTables(item, tblCap, pageTables);
      if (!attached) demoteToParagraph(item);
    } else {
      demoteToParagraph(item);
    }
  }

  const getActiveFigures = () => items.filter((it) => !it.removed && it.block.kind === 'figure');

  // Pass 2: Same-page identical explicit figure number fusion (e.g., two "Fig. 1" / "Figure 1" blocks).
  let changed = true;
  for (let iter = 0; iter < 16 && changed; iter++) {
    changed = false;
    const figs = getActiveFigures();
    for (let i = 0; i < figs.length; i++) {
      const a = figs[i]!;
      if (a.removed) continue;
      const numA = extractExplicitFigureNumber(a.block);
      if (!numA) continue;
      for (let j = i + 1; j < figs.length; j++) {
        const b = figs[j]!;
        if (b.removed) continue;
        const numB = extractExplicitFigureNumber(b.block);
        if (!numB || numA.full !== numB.full) continue;
        mergeWorkingFigures(a, b);
        changed = true;
      }
    }
  }

  // Pass 3: Same-page caption-to-figure attachment (e.g. graphic + separate thin "Fig. 1..." caption block).
  const capFigures = getActiveFigures().filter((it) => isCaptionLikeFigureBlock(it.block, it.captionOnly));
  for (const capItem of capFigures) {
    if (capItem.removed) continue;
    const capNum = extractExplicitFigureNumber(capItem.block);
    const nonCapFigures = getActiveFigures().filter(
      (cand) => cand !== capItem && !cand.removed && !isCaptionLikeFigureBlock(cand.block, cand.captionOnly),
    );
    if (nonCapFigures.length === 0) continue;

    let best: WorkingItem | null = null;
    let bestScore = Infinity;

    for (const cand of nonCapFigures) {
      const candNum = extractExplicitFigureNumber(cand.block);
      if (!areFigureNumsCompatible(capNum, candNum)) continue;

      if (capItem.block.bbox && cand.block.bbox) {
        const adj = isCaptionSpatiallyAdjacent(capItem.block.bbox, cand.block.bbox);
        if (!adj.ok) continue;
        const numBonus = capNum && candNum && capNum.base === candNum.base ? -10 : 0;
        const score = adj.score + numBonus;
        if (score < bestScore) {
          bestScore = score;
          best = cand;
        }
      } else if (
        nonCapFigures.length === 1 ||
        Math.abs(capItem.orderIdx - cand.orderIdx) === 1
      ) {
        const score = Math.abs(capItem.orderIdx - cand.orderIdx);
        if (score < bestScore) {
          bestScore = score;
          best = cand;
        }
      }
    }

    if (best) {
      mergeWorkingFigures(best, capItem);
    }
  }

  // Pass 4: Nested / overlapping multi-scale, subpanel, Form XObject & inferred-box fusion.
  changed = true;
  for (let iter = 0; iter < 24 && changed; iter++) {
    changed = false;
    const figs = getActiveFigures();
    for (let i = 0; i < figs.length && !changed; i++) {
      const a = figs[i]!;
      if (a.removed || !a.block.bbox) continue;
      const numA = extractExplicitFigureNumber(a.block);
      for (let j = i + 1; j < figs.length; j++) {
        const b = figs[j]!;
        if (b.removed || !b.block.bbox) continue;
        const numB = extractExplicitFigureNumber(b.block);
        if (!areFigureNumsCompatible(numA, numB)) continue;
        const boxA = a.visualBox ?? a.block.bbox;
        const boxB = b.visualBox ?? b.block.bbox;
        if (!bboxesOverlapSignificantly(boxA, boxB)) continue;
        mergeWorkingFigures(a, b);
        changed = true;
        break;
      }
    }
  }

  // Clean up any orphan bare stub caption blocks that had no graphic to attach to.
  for (const item of getActiveFigures()) {
    if (!item.captionOnly) continue;
    const text = item.block.rawText.trim();
    if (text.length < 8 || !matchFigureNumberInStart(firstNonEmptyLine(text))) {
      if (text.length >= 6) demoteToParagraph(item);
      else item.removed = true;
    }
  }
}

/**
 * Unified per-page figure deduplication, caption attachment, table-caption non-figure guard,
 * and nested/overlapping multi-scale visual box fusion across all PDF parsers.
 */
export function deduplicatePageFigureBlocks(
  blocks: ReadonlyArray<PPStructureLayoutBlock>,
  options?: FigureDedupOptions,
): PPStructureLayoutBlock[] {
  if (blocks.length === 0) return [];
  const items: WorkingItem[] = blocks.map((block, idx) => ({
    block,
    orderIdx: idx,
    captionOnly: Boolean(options?.captionOnlyIndices?.has(idx)),
    tableCaption: Boolean(options?.tableCaptionIndices?.has(idx)),
    visualBox: options?.visualBoxByIndex?.get(idx) ?? null,
    removed: false,
  }));

  const byPage = new Map<number, WorkingItem[]>();
  for (const item of items) {
    const list = byPage.get(item.block.pageNo);
    if (list) list.push(item);
    else byPage.set(item.block.pageNo, [item]);
  }
  for (const pageItems of byPage.values()) {
    deduplicateSinglePage(pageItems);
  }

  return items
    .filter((it) => !it.removed)
    .sort((a, b) => a.orderIdx - b.orderIdx)
    .map((it) => it.block);
}

/** Applies unified per-page figure dedup/caption/table-caption rules to `ParsedAnchorDraft[]` (e.g. GeminiNativeModalityParser). */
export function deduplicateDocumentAnchorDrafts(
  anchors: ReadonlyArray<ParsedAnchorDraft>,
): ParsedAnchorDraft[] {
  if (anchors.length === 0) return [];
  const layoutBlocks: PPStructureLayoutBlock[] = anchors.map((anc) => ({
    pageNo: anc.pageNo ?? 1,
    kind: anc.anchorKind,
    sectionTitle: null,
    locator: anc.locator,
    bbox: anc.bboxJson,
    rawText: anc.rawText,
    structuredPayload: anc.structuredPayloadJson,
  }));

  const draftByKey = new Map<string, ParsedAnchorDraft>();
  for (const anc of anchors) {
    const k = `${anc.pageNo ?? 1}::${anc.anchorKind}::${anc.rawText.slice(0, 80)}`;
    if (!draftByKey.has(k)) draftByKey.set(k, anc);
  }

  const deduped = deduplicatePageFigureBlocks(layoutBlocks);
  const usedIds = new Set<string>();
  const idPrefix = anchors[0]!.id.replace(/-anc-\d+$/, '');
  return deduped.map((blk, outIdx) => {
    const direct =
      draftByKey.get(`${blk.pageNo}::${blk.kind}::${blk.rawText.slice(0, 80)}`) ??
      anchors.find(
        (anc) =>
          !usedIds.has(anc.id) &&
          (anc.pageNo ?? 1) === blk.pageNo &&
          (anc.rawText === blk.rawText ||
            (anc.rawText.length >= 12 && blk.rawText.includes(anc.rawText)) ||
            (blk.rawText.length >= 12 && anc.rawText.includes(blk.rawText))),
      );
    const id = direct && !usedIds.has(direct.id)
      ? direct.id
      : `${idPrefix}-anc-${String(outIdx + 1).padStart(2, '0')}`;
    usedIds.add(id);
    return {
      id,
      anchorKind: blk.kind,
      pageNo: direct?.pageNo ?? blk.pageNo,
      locator: blk.locator,
      startSec: direct?.startSec ?? null,
      endSec: direct?.endSec ?? null,
      bboxJson: blk.bbox,
      speaker: direct?.speaker ?? null,
      rawText: blk.rawText,
      structuredPayloadJson: blk.structuredPayload,
      sortOrder: outIdx,
    };
  });
}

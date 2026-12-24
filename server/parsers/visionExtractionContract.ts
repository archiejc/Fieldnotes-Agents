import type { SourceAnchorKind } from '../../src/domain/data';
import type { AnchorStructuredPayloadJson } from '../../src/domain/apiTypes';
import { extractJsonPayload } from '../providers/crypto';
import { deduplicatePageFigureBlocks, isTableCaptionText } from './figureDedup';
import type { ModalityParseInput, ModalityParserContext, PdfExtractionStats } from './modalityParser';
import {
  renderPdfPagesToPng,
  type PdfRenderBackend,
  type RenderedPdfPage,
} from './pdfPageRenderer';
import {
  BOILERPLATE_HEADER_FOOTER_RE,
  FIGURE_CAPTION_RE,
  TABLE_CAPTION_RE,
  convertHtmlTableToMarkdown,
  isPage1CoverOrLogoFigure,
  isValidFormulaExpression,
  normalizeBBox,
  redactSecret,
  runWithConcurrency,
  sanitizeControlChars,
} from './parserShared';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';

export type { PdfExtractionStats };

export const VISION_EXTRACTION_SYSTEM_INSTRUCTION = [
  'You are a high-precision academic & field-research PDF vision layout parser.',
  'Inspect each provided PDF page image carefully and output ONLY a single valid JSON object adhering strictly to the requested schema.',
  'Never invent content not visible in the page image, never emit placeholder stubs such as "Extracted Table Region", and never tag ordinary prose sentences as mathematical formulas.',
].join(' ');

export interface VisionPageExtractionPromptInput { filename: string; pageNumbers: ReadonlyArray<number>; totalPages?: number }
export interface VisionExtractionMeta { provenance: string; parserMode?: string; accelerator?: string; elapsedMs?: number; fallbackUsed?: boolean; fallbackReason?: string | null; attemptedChain?: string[] }

export function buildVisionPageExtractionPrompt(input: VisionPageExtractionPromptInput): string {
  const cleanFilename = (input.filename || 'document.pdf').trim();
  const pageList = input.pageNumbers.join(', ');
  const totalNote = input.totalPages && input.totalPages > 0 ? ` of ${input.totalPages}` : '';
  return [
    `Document: ${cleanFilename} (Pages: [${pageList}]${totalNote})`,
    '',
    'Extract all meaningful content blocks in natural reading order (left column top-to-bottom, then right column top-to-bottom for multi-column layouts) and return ONLY strict JSON with this exact schema:',
    '{ "pages": [ { "pageNo": <int>, "blocks": [ { "type": "heading" | "text" | "table" | "formula" | "figure" | "caption", "content": "<string>", "markdownTable": "<GFM pipe table string or null>", "latex": "<LaTeX formula string or null>", "figureCaption": "<string or null>", "bbox": { "x": 0-100, "y": 0-100, "w": 0-100, "h": 0-100 } | null } ] } ] }',
    '',
    'MANDATORY EXTRACTION RULES:',
    '1. TABLES (`type: "table"`): Emit complete, accurate GFM Markdown pipe tables in `markdownTable` preserving every header, row, column, unit, and numeric value. Attach each table caption (`Table N`, `Tab. N`, `表 N`) directly to its `type: "table"` block (`content` + `bbox`). NEVER emit a `type: "figure"` or standalone `type: "caption"` block for a table caption. NEVER emit "Extracted Table Region" or any placeholder stub.',
    '2. FORMULAS (`type: "formula"`): Emit valid LaTeX equations (`$$...$$` or `$...$`) in `latex` ONLY for genuine mathematical equations or symbolic expressions. NEVER tag ordinary English or Chinese prose sentences as formulas.',
    '3. CHARTS & FIGURES (`type: "figure"`): Provide high-fidelity transcription of visual figures, plots, diagrams, and charts in `content` and `figureCaption`, explicitly transcribing tiny labels, axis titles, units, legend entries, sub-panel tags (a)/(b)/(c), and numeric callouts so CPU OCR noise is eliminated. Attach each figure caption (`Fig. N`, `Figure N`, `图 N`) directly onto its corresponding `type: "figure"` block (ONE block combining graphic + caption `bbox` and complete `figureCaption`) rather than splitting graphic and caption into separate `figure` + `caption` blocks. Do NOT emit duplicate overlapping or nested sub-panel boxes when the whole multi-panel figure is already extracted.',
    '4. PAGE-1 EXCLUSIONS: Exclude Page-1 journal cover thumbnails, publisher logos (Elsevier, ScienceDirect, Springer, IEEE, ACM, Wiley, MDPI, Nature, etc.), CrossMark / Check for Updates badges, open-access icons, running headers, and page-number footers.',
    '5. BOUNDING BOXES: Express `bbox` coordinates in normalized 0..100 percentages of page width/height (`x`, `y`, `w`, `h`), or `null` if uncertain.',
    '6. Output ONLY raw JSON (no prose preamble or trailing commentary).',
  ].join('\n');
}

const STUB_TABLE_RE = /^(?:extracted\s+table\s+region|table\s+region|\[?\s*table(?:\s+placeholder)?\s*\]?|placeholder\s+table)$/i;

function isStubTableText(raw: string): boolean {
  const cleaned = raw.replace(/\|/g, ' ').replace(/[-:]+/g, ' ').replace(/\s+/g, ' ').trim();
  return !cleaned || STUB_TABLE_RE.test(cleaned) || /\bextracted\s+table\s+region\b/i.test(cleaned);
}

function buildMetaPayload(meta?: VisionExtractionMeta): AnchorStructuredPayloadJson {
  const base: AnchorStructuredPayloadJson = { parserProvenance: meta?.provenance ?? 'vision_vlm' };
  for (const k of ['parserMode', 'accelerator', 'elapsedMs', 'fallbackUsed', 'fallbackReason'] as const) {
    if (meta?.[k] !== undefined) (base as Record<string, unknown>)[k] = meta[k];
  }
  if (meta?.attemptedChain !== undefined) base.attemptedChain = [...meta.attemptedChain];
  return base;
}

interface RawVisionBlock { type?: unknown; content?: unknown; markdownTable?: unknown; latex?: unknown; figureCaption?: unknown; bbox?: unknown }

function asBlockList(raw: unknown): RawVisionBlock[] {
  return Array.isArray(raw) ? raw.filter((b): b is RawVisionBlock => Boolean(b && typeof b === 'object')) : [];
}

function normalizeParsedPages(
  parsed: unknown,
  defaultPageNumbers: ReadonlyArray<number>,
): Array<{ pageNo: number; blocks: RawVisionBlock[] }> {
  const fallbackPage = defaultPageNumbers[0] ?? 1;
  const mapPageItems = (items: ReadonlyArray<unknown>, requireBlocksArray: boolean) => {
    const out: Array<{ pageNo: number; blocks: RawVisionBlock[] }> = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object') continue;
      const pageObj = item as { pageNo?: unknown; blocks?: unknown };
      if (requireBlocksArray && !Array.isArray(pageObj.blocks)) continue;
      const pNo = Number(pageObj.pageNo);
      out.push({
        pageNo: Number.isInteger(pNo) && pNo > 0 ? pNo : (defaultPageNumbers[i] ?? fallbackPage),
        blocks: asBlockList(pageObj.blocks),
      });
    }
    return out;
  };
  if (Array.isArray(parsed)) return mapPageItems(parsed, true);
  if (!parsed || typeof parsed !== 'object') return [];
  const root = parsed as Record<string, unknown>;
  if (Array.isArray(root.pages)) return mapPageItems(root.pages, false);
  if (Array.isArray(root.blocks)) return [{ pageNo: fallbackPage, blocks: asBlockList(root.blocks) }];
  return [];
}

const cleanStr = (v: unknown) => sanitizeControlChars(typeof v === 'string' ? v.trim() : '');

interface VisionExtractionParseDetail {
  validStructure: boolean;
  blocks: PPStructureLayoutBlock[];
  mentionedPages: Set<number>;
  allPagesEmpty: boolean;
}

function hasValidVisionPayloadStructure(parsed: unknown): boolean {
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && parsed.some((item) => Boolean(item && typeof item === 'object' && Array.isArray((item as { blocks?: unknown }).blocks)));
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const root = parsed as Record<string, unknown>;
  if (Array.isArray(root.pages)) {
    return root.pages.length === 0 || root.pages.some((item) => Boolean(item && typeof item === 'object' && Array.isArray((item as { blocks?: unknown }).blocks)));
  }
  return Array.isArray(root.blocks);
}

function parseVisionExtractionDetailed(
  rawText: string,
  pageNumbers: ReadonlyArray<number>,
  meta?: VisionExtractionMeta,
): VisionExtractionParseDetail {
  const emptyInvalid: VisionExtractionParseDetail = { validStructure: false, blocks: [], mentionedPages: new Set(), allPagesEmpty: false };
  if (!rawText?.trim()) return emptyInvalid;
  let parsed: unknown;
  try {
    parsed = extractJsonPayload(rawText);
  } catch {
    return emptyInvalid;
  }
  if (!hasValidVisionPayloadStructure(parsed)) return emptyInvalid;
  const pages = normalizeParsedPages(parsed, pageNumbers);
  const mentionedPages = new Set(pages.map((p) => p.pageNo));
  if (pages.length === 0) {
    return { validStructure: true, blocks: [], mentionedPages, allPagesEmpty: true };
  }

  const blocks: PPStructureLayoutBlock[] = [];
  const captionOnlyIndices = new Set<number>();
  const tableCaptionIndices = new Set<number>();
  const syntheticTableIndices = new Set<number>();
  let currentSectionTitle: string | null = null;
  let tableCounter = 0;
  let formulaCounter = 0;
  let figureCounter = 0;

  const sectionLocator = (pageNo: number) =>
    currentSectionTitle ? `Page ${pageNo} · ${currentSectionTitle.slice(0, 52)}` : `Page ${pageNo}`;
  const isPage1Boilerplate = (pageNo: number, text: string) =>
    pageNo === 1 && BOILERPLATE_HEADER_FOOTER_RE.test(text);

  for (const page of pages) {
    const { pageNo } = page;
    for (const rawBlock of page.blocks) {
      const rawType = typeof rawBlock.type === 'string' ? rawBlock.type.trim().toLowerCase() : 'text';
      const content = cleanStr(rawBlock.content);
      const rawMarkdownTable = cleanStr(rawBlock.markdownTable);
      const rawLatex = cleanStr(rawBlock.latex);
      const rawFigureCaption = cleanStr(rawBlock.figureCaption);
      const bbox = normalizeBBox(rawBlock.bbox);
      const baseMeta = buildMetaPayload(meta);

      if (rawType === 'heading') {
        if (!content || isPage1Boilerplate(pageNo, content)) continue;
        currentSectionTitle = content.slice(0, 120);
        blocks.push({ pageNo, kind: 'paragraph', sectionTitle: currentSectionTitle, locator: sectionLocator(pageNo), bbox, rawText: content, structuredPayload: baseMeta });
        continue;
      }

      if (rawType === 'table') {
        let mdTable = rawMarkdownTable && !isStubTableText(rawMarkdownTable)
          ? convertHtmlTableToMarkdown(rawMarkdownTable)
          : '';
        if (!mdTable && content && !isStubTableText(content) && (/<table[\s>]/i.test(content) || (content.includes('|') && content.includes('\n')))) {
          mdTable = convertHtmlTableToMarkdown(content);
        }
        if (!mdTable || isStubTableText(mdTable)) continue;
        tableCounter += 1;
        const cleanCaption = content && !isStubTableText(content) && content !== mdTable && !content.startsWith('|') && !/<table[\s>]/i.test(content)
          ? content
          : '';
        const capMatch = cleanCaption ? TABLE_CAPTION_RE.exec(cleanCaption) : null;
        if (!capMatch) syntheticTableIndices.add(blocks.length);
        blocks.push({
          pageNo,
          kind: 'table',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · ${capMatch ? `Table ${capMatch[1]}` : `Table #${tableCounter}`}`,
          bbox,
          rawText: cleanCaption ? `${cleanCaption}\n${mdTable}` : mdTable,
          structuredPayload: { ...baseMeta, markdownTable: mdTable },
        });
        continue;
      }

      if (rawType === 'formula' || rawType === 'equation') {
        const candidateLatex = rawLatex || content;
        if (!candidateLatex) continue;
        if (!isValidFormulaExpression(candidateLatex)) {
          const prose = content || candidateLatex;
          if (prose && !isPage1Boilerplate(pageNo, prose)) {
            blocks.push({ pageNo, kind: 'paragraph', sectionTitle: currentSectionTitle, locator: sectionLocator(pageNo), bbox, rawText: prose, structuredPayload: baseMeta });
          }
          continue;
        }
        formulaCounter += 1;
        const displayLatex = `$$${candidateLatex.replace(/^(?:\$\$|\$)\s*/, '').replace(/\s*(?:\$\$|\$)$/, '').trim()}$$`;
        blocks.push({
          pageNo,
          kind: 'formula',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · Formula ${formulaCounter}`,
          bbox,
          rawText: content && content !== candidateLatex ? `${content}\n${displayLatex}` : displayLatex,
          structuredPayload: { ...baseMeta, latex: displayLatex, displayMode: true },
        });
        continue;
      }

      if (rawType === 'figure' || rawType === 'caption' || rawType === 'chart') {
        if (!rawFigureCaption && !content) continue;
        const captionStr = rawFigureCaption || content.slice(0, 240);
        const rawTextOut = rawFigureCaption && content && content !== rawFigureCaption
          ? (content.includes(rawFigureCaption) ? content : `${rawFigureCaption}\n${content}`)
          : content || rawFigureCaption;
        const figMatch = FIGURE_CAPTION_RE.exec(captionStr) ?? FIGURE_CAPTION_RE.exec(content);
        const looksLikeTableCap = !figMatch && (
          isTableCaptionText(rawFigureCaption) || isTableCaptionText(content)
        );
        if (!looksLikeTableCap && isPage1CoverOrLogoFigure(pageNo, bbox, [rawFigureCaption, content].filter(Boolean).join(' '))) {
          continue;
        }
        const blockIdx = blocks.length;
        if (looksLikeTableCap) {
          tableCaptionIndices.add(blockIdx);
          blocks.push({
            pageNo,
            kind: 'paragraph',
            sectionTitle: currentSectionTitle,
            locator: sectionLocator(pageNo),
            bbox,
            rawText: rawTextOut,
            structuredPayload: baseMeta,
          });
          continue;
        }
        if (rawType === 'caption') captionOnlyIndices.add(blockIdx);
        figureCounter += 1;
        blocks.push({
          pageNo,
          kind: 'figure',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · ${figMatch ? `Figure ${figMatch[1]}` : `Figure #${figureCounter}`}`,
          bbox,
          rawText: rawTextOut,
          structuredPayload: { ...baseMeta, figureCaption: captionStr },
        });
        continue;
      }

      if (!content || isPage1Boilerplate(pageNo, content) || isStubTableText(content)) continue;
      const kind: SourceAnchorKind = rawType === 'footnote' ? 'footnote' : 'paragraph';
      blocks.push({ pageNo, kind, sectionTitle: currentSectionTitle, locator: sectionLocator(pageNo), bbox, rawText: content, structuredPayload: baseMeta });
    }
  }
  const deduped = deduplicatePageFigureBlocks(blocks, {
    captionOnlyIndices,
    tableCaptionIndices,
    syntheticTableIndices,
  });
  const finalBlocks = deduped.map((blk) =>
    blk.kind === 'table' && /^Page\s+\d+\s*·\s*Table\s+#\d+$/.test(blk.locator)
      ? { ...blk, locator: blk.locator.replace(/Table\s+#(\d+)$/, 'Table $1') }
      : blk,
  );
  return { validStructure: true, blocks: finalBlocks, mentionedPages, allPagesEmpty: finalBlocks.length === 0 };
}

/** Parses vision JSON output into canonical `PPStructureLayoutBlock[]` blocks. */
export function parseVisionExtractionToBlocks(
  rawText: string,
  pageNumbers: ReadonlyArray<number>,
  meta?: VisionExtractionMeta,
): PPStructureLayoutBlock[] {
  return parseVisionExtractionDetailed(rawText, pageNumbers, meta).blocks;
}

function redactVisionSecrets(raw: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const secrets = new Set<string>();
  const add = (val: string | undefined) => {
    const trimmed = (val ?? '').trim();
    if (!trimmed) return;
    if (trimmed.length >= 3) secrets.add(trimmed);
    const stripped = trimmed.replace(/^(?:Bearer|token)\s+/i, '').trim();
    if (stripped.length >= 3) secrets.add(stripped);
  };
  for (const src of env === process.env ? [env] : [env, process.env]) {
    add(src.PP_STRUCTURE_V3_TOKEN);
    add(src.FIELDNOTES_PP_STRUCTURE_TOKEN);
    add(src.FIELDNOTES_LOCAL_VLM_API_KEY);
  }
  let safe = sanitizeControlChars(raw).replace(/\s+/g, ' ').trim();
  for (const secret of Array.from(secrets).sort((a, b) => b.length - a.length)) {
    safe = redactSecret(safe, secret);
  }
  return safe.slice(0, 200) || 'Vision extraction failed.';
}

export interface VisionPdfPipelineConfig {
  input: Pick<ModalityParseInput, 'buffer' | 'filename' | 'title' | 'localPath'>;
  ctx?: Partial<ModalityParserContext>;
  signal?: AbortSignal;
  startedAt: number; env: NodeJS.ProcessEnv | Record<string, string | undefined>; keepFiles: boolean;
  allowPureJsFallback?: boolean; maxPages?: number; dpi?: number; forceRenderBackend?: PdfRenderBackend;
  concurrency: number; batchPages: number; provenance: string; parserMode: string; accelerator: string;
  emitStepMessage: string; missingBufferError: string; noNativeRasterizerError: string;
  emptyOutputError: (pageNumbers: number[]) => string; emptyBlocksError: (pageNumbers: number[]) => string;
  defaultFailureReason: string;
  dispatchBatch: (batch: RenderedPdfPage[], prompt: string, pageNumbers: number[]) => Promise<string>;
  formatError?: (err: unknown) => string;
}

/** Shared rasterize -> concurrent batch dispatch -> single retry -> block parse -> cleanup pipeline for Local VLM & Host CLI vision. */
export async function runVisionPdfPipeline(
  cfg: VisionPdfPipelineConfig,
): Promise<
  | { ok: true; blocks: PPStructureLayoutBlock[]; numPages: number; elapsedMs: number; renderBackend: PdfRenderBackend; pdfExtractionStats: PdfExtractionStats }
  | { ok: false; reason: string; elapsedMs: number }
> {
  const signal = cfg.signal ?? cfg.ctx?.signal;
  const checkCancelled = () => {
    if (signal?.aborted) throw new DOMException('PDF extraction cancelled.', 'AbortError');
  };
  checkCancelled();
  let pdfBuffer = cfg.input.buffer;
  if ((!pdfBuffer || pdfBuffer.byteLength === 0) && cfg.input.localPath) {
    const fs = await import('node:fs/promises');
    try {
      pdfBuffer = await fs.readFile(cfg.input.localPath, { signal });
    } catch (err) {
      checkCancelled();
      return { ok: false, reason: `Failed to read PDF file: ${err instanceof Error ? err.message : String(err)}`, elapsedMs: Math.max(1, Date.now() - cfg.startedAt) };
    }
  }
  if (!pdfBuffer || pdfBuffer.byteLength === 0) {
    return { ok: false, reason: cfg.missingBufferError, elapsedMs: Math.max(1, Date.now() - cfg.startedAt) };
  }

  cfg.ctx?.emitStep?.(cfg.emitStepMessage);
  let rendered: Awaited<ReturnType<typeof renderPdfPagesToPng>>;
  try {
    rendered = await renderPdfPagesToPng(pdfBuffer, {
      signal,
      maxPages: cfg.maxPages,
      dpi: cfg.dpi,
      env: cfg.env,
      keepFiles: cfg.keepFiles,
      forceBackend: cfg.forceRenderBackend,
    });
  } catch (err) {
    checkCancelled();
    return { ok: false, reason: `PDF rasterization failed: ${err instanceof Error ? err.message : String(err)}`, elapsedMs: Math.max(1, Date.now() - cfg.startedAt) };
  }

  try {
    checkCancelled();
    if (rendered.backend === 'pure_js_fallback' && !cfg.allowPureJsFallback) {
      return { ok: false, reason: cfg.noNativeRasterizerError, elapsedMs: Math.max(1, Date.now() - cfg.startedAt) };
    }
    const batches: RenderedPdfPage[][] = [];
    for (let i = 0; i < rendered.pages.length; i += cfg.batchPages) {
      batches.push(rendered.pages.slice(i, i + cfg.batchPages));
    }
    const filename = cfg.input.filename || cfg.input.title || 'document.pdf';
    const meta = { provenance: cfg.provenance, parserMode: cfg.parserMode, accelerator: cfg.accelerator };
    const sanitizeReason = (raw: string) => redactVisionSecrets(raw, cfg.env);

    interface BatchOutcome {
      blocks: PPStructureLayoutBlock[];
      succeededPageNos: number[];
      emptyPageNos: number[];
      failedPages: Array<{ page: RenderedPdfPage; reason: string }>;
    }

    const executeBatch = async (batch: RenderedPdfPage[]): Promise<BatchOutcome> => {
      checkCancelled();
      const pageNumbers = batch.map((p) => p.pageNo);
      const prompt = buildVisionPageExtractionPrompt({ filename, pageNumbers, totalPages: rendered.totalPages });
      try {
        const replyText = await cfg.dispatchBatch(batch, prompt, pageNumbers);
        checkCancelled();
        if (!replyText.trim()) {
          const reason = sanitizeReason(cfg.emptyOutputError(pageNumbers));
          return { blocks: [], succeededPageNos: [], emptyPageNos: [], failedPages: batch.map((page) => ({ page, reason })) };
        }
        const detail = parseVisionExtractionDetailed(replyText, pageNumbers, meta);
        if (!detail.validStructure) {
          const reason = sanitizeReason(cfg.emptyBlocksError(pageNumbers));
          return { blocks: [], succeededPageNos: [], emptyPageNos: [], failedPages: batch.map((page) => ({ page, reason })) };
        }
        if (batch.length === 1) {
          return detail.blocks.length > 0
            ? { blocks: detail.blocks, succeededPageNos: pageNumbers, emptyPageNos: [], failedPages: [] }
            : { blocks: [], succeededPageNos: [], emptyPageNos: pageNumbers, failedPages: [] };
        }
        const pagesWithBlocks = new Set(detail.blocks.map((b) => b.pageNo));
        const succeededPageNos: number[] = [];
        const emptyPageNos: number[] = [];
        const failedPages: Array<{ page: RenderedPdfPage; reason: string }> = [];
        for (const page of batch) {
          if (pagesWithBlocks.has(page.pageNo)) succeededPageNos.push(page.pageNo);
          else if (detail.mentionedPages.has(page.pageNo) || detail.allPagesEmpty) emptyPageNos.push(page.pageNo);
          else failedPages.push({ page, reason: sanitizeReason(`Vision output omitted page ${page.pageNo}.`) });
        }
        if (succeededPageNos.length === 0 && detail.blocks.length > 0) {
          return { blocks: detail.blocks, succeededPageNos: pageNumbers, emptyPageNos: [], failedPages: [] };
        }
        return { blocks: detail.blocks, succeededPageNos, emptyPageNos, failedPages };
      } catch (err) {
        checkCancelled();
        const rawErr = cfg.formatError ? cfg.formatError(err) : (err instanceof Error ? err.message : String(err));
        const reason = sanitizeReason(rawErr);
        return { blocks: [], succeededPageNos: [], emptyPageNos: [], failedPages: batch.map((page) => ({ page, reason })) };
      }
    };

    const mainOutcomes = await runWithConcurrency(batches, cfg.concurrency, executeBatch);
    checkCancelled();

    const rawBlocks: PPStructureLayoutBlock[] = [];
    const succeededPageSet = new Set<number>();
    const emptyPageSet = new Set<number>();
    const mainFailedMap = new Map<number, { page: RenderedPdfPage; reason: string }>();

    for (const o of mainOutcomes) {
      rawBlocks.push(...o.blocks);
      for (const p of o.succeededPageNos) succeededPageSet.add(p);
      for (const p of o.emptyPageNos) emptyPageSet.add(p);
      for (const fp of o.failedPages) mainFailedMap.set(fp.page.pageNo, fp);
    }

    const finalFailedMap = new Map<number, string>();
    const renderedPageSet = new Set(rendered.pages.map((p) => p.pageNo));
    const expectedEndPage = cfg.maxPages !== undefined && Number.isFinite(cfg.maxPages) && cfg.maxPages > 0
      ? Math.min(rendered.totalPages, Math.floor(cfg.maxPages))
      : rendered.totalPages;
    for (let p = 1; p <= expectedEndPage; p++) {
      if (!renderedPageSet.has(p)) finalFailedMap.set(p, 'Page failed to rasterize to PNG.');
    }

    const retriedPages: number[] = [];
    const hasMainSuccess = succeededPageSet.size > 0 || emptyPageSet.size > 0;
    if (hasMainSuccess && mainFailedMap.size > 0) {
      const sortedFailedEntries = Array.from(mainFailedMap.values()).sort((a, b) => a.page.pageNo - b.page.pageNo);
      const retryBatches: RenderedPdfPage[][] = [];
      for (let i = 0; i < sortedFailedEntries.length; i += cfg.batchPages) {
        retryBatches.push(sortedFailedEntries.slice(i, i + cfg.batchPages).map((e) => e.page));
      }
      for (const e of sortedFailedEntries) retriedPages.push(e.page.pageNo);

      const retryOutcomes = await runWithConcurrency(retryBatches, cfg.concurrency, executeBatch);
      checkCancelled();
      for (const o of retryOutcomes) {
        rawBlocks.push(...o.blocks);
        for (const p of o.succeededPageNos) succeededPageSet.add(p);
        for (const p of o.emptyPageNos) emptyPageSet.add(p);
        for (const fp of o.failedPages) finalFailedMap.set(fp.page.pageNo, fp.reason);
      }
    } else {
      for (const [pageNo, fp] of mainFailedMap.entries()) {
        finalFailedMap.set(pageNo, fp.reason);
      }
    }

    const elapsedMs = Math.max(1, Date.now() - cfg.startedAt);
    const sortedFailed = Array.from(finalFailedMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([pageNo, reason]) => ({ pageNo, reason }));

    if (rawBlocks.length === 0) {
      return { ok: false, reason: sortedFailed[0]?.reason || cfg.defaultFailureReason, elapsedMs };
    }

    const stampedBlocks = rawBlocks.map((blk) => ({
      ...blk,
      structuredPayload: { ...(blk.structuredPayload ?? {}), parserProvenance: cfg.provenance, parserMode: cfg.parserMode, accelerator: cfg.accelerator, elapsedMs },
    }));
    const dedupedBlocks = deduplicatePageFigureBlocks(stampedBlocks);
    const sortedEmpty = Array.from(emptyPageSet)
      .filter((p) => !succeededPageSet.has(p) && !finalFailedMap.has(p))
      .sort((a, b) => a - b);
    const pdfExtractionStats: PdfExtractionStats = {
      totalPages: rendered.totalPages,
      renderedPages: rendered.pages.length,
      extractedPages: succeededPageSet.size + sortedEmpty.length,
      emptyPages: sortedEmpty,
      failedPages: sortedFailed,
      retriedPages,
      locallyBackfilledPages: [],
      blockCount: dedupedBlocks.length,
    };
    return { ok: true, blocks: dedupedBlocks, numPages: rendered.totalPages, elapsedMs, renderBackend: rendered.backend, pdfExtractionStats };
  } finally {
    await rendered.cleanup();
  }
}

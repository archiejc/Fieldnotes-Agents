import type { SourceAnchorKind } from '../../src/domain/data';
import type { AnchorStructuredPayloadJson } from '../../src/domain/apiTypes';
import { extractJsonPayload } from '../providers/crypto';
import { deduplicatePageFigureBlocks, isTableCaptionText } from './figureDedup';
import type { ModalityParseInput, ModalityParserContext } from './modalityParser';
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
  runWithConcurrency,
  sanitizeControlChars,
} from './parserShared';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';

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

/** Parses vision JSON output into canonical `PPStructureLayoutBlock[]` blocks. */
export function parseVisionExtractionToBlocks(
  rawText: string,
  pageNumbers: ReadonlyArray<number>,
  meta?: VisionExtractionMeta,
): PPStructureLayoutBlock[] {
  if (!rawText?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = extractJsonPayload(rawText);
  } catch {
    return [];
  }
  const pages = normalizeParsedPages(parsed, pageNumbers);
  if (pages.length === 0) return [];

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
  return deduped.map((blk) =>
    blk.kind === 'table' && /^Page\s+\d+\s*·\s*Table\s+#\d+$/.test(blk.locator)
      ? { ...blk, locator: blk.locator.replace(/Table\s+#(\d+)$/, 'Table $1') }
      : blk,
  );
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

/** Shared rasterize -> concurrent batch dispatch -> block parse -> cleanup pipeline for Local VLM & Host CLI vision. */
export async function runVisionPdfPipeline(
  cfg: VisionPdfPipelineConfig,
): Promise<
  | { ok: true; blocks: PPStructureLayoutBlock[]; numPages: number; elapsedMs: number; renderBackend: PdfRenderBackend }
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

    const outcomes = await runWithConcurrency(batches, cfg.concurrency, async (batch) => {
      checkCancelled();
      const pageNumbers = batch.map((p) => p.pageNo);
      const prompt = buildVisionPageExtractionPrompt({ filename, pageNumbers, totalPages: rendered.totalPages });
      try {
        const replyText = await cfg.dispatchBatch(batch, prompt, pageNumbers);
        if (!replyText.trim()) return { ok: false as const, error: cfg.emptyOutputError(pageNumbers) };
        const blocks = parseVisionExtractionToBlocks(replyText, pageNumbers, meta);
        if (blocks.length === 0) return { ok: false as const, error: cfg.emptyBlocksError(pageNumbers) };
        return { ok: true as const, blocks };
      } catch (err) {
        return { ok: false as const, error: cfg.formatError ? cfg.formatError(err) : err instanceof Error ? err.message : String(err) };
      }
    });

    checkCancelled();
    const elapsedMs = Math.max(1, Date.now() - cfg.startedAt);
    const allBlocks: PPStructureLayoutBlock[] = [];
    const errors: string[] = [];
    for (const o of outcomes) {
      if (o.ok) {
        for (const blk of o.blocks) {
          allBlocks.push({
            ...blk,
            structuredPayload: { ...(blk.structuredPayload ?? {}), parserProvenance: cfg.provenance, parserMode: cfg.parserMode, accelerator: cfg.accelerator, elapsedMs },
          });
        }
      } else {
        errors.push(o.error);
      }
    }
    if (allBlocks.length === 0) return { ok: false, reason: errors[0] || cfg.defaultFailureReason, elapsedMs };
    const dedupedBlocks = deduplicatePageFigureBlocks(allBlocks);
    return { ok: true, blocks: dedupedBlocks, numPages: rendered.totalPages, elapsedMs, renderBackend: rendered.backend };
  } finally {
    await rendered.cleanup();
  }
}

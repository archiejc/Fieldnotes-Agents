import type { SourceAnchorKind } from '../../src/domain/data';
import type {
  AnchorBBoxJson,
  AnchorStructuredPayloadJson,
} from '../../src/domain/apiTypes';
import { extractJsonPayload } from '../providers/crypto';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';

export const VISION_EXTRACTION_SYSTEM_INSTRUCTION = [
  'You are a high-precision academic & field-research PDF vision layout parser.',
  'Inspect each provided PDF page image carefully and output ONLY a single valid JSON object adhering strictly to the requested schema.',
  'Never invent content not visible in the page image, never emit placeholder stubs such as "Extracted Table Region", and never tag ordinary prose sentences as mathematical formulas.',
].join(' ');

export interface VisionPageExtractionPromptInput {
  filename: string;
  pageNumbers: ReadonlyArray<number>;
  totalPages?: number;
}

export interface VisionExtractionMeta {
  provenance: string;
  parserMode?: string;
  accelerator?: string;
  elapsedMs?: number;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  attemptedChain?: string[];
}

export function buildVisionPageExtractionPrompt(
  input: VisionPageExtractionPromptInput,
): string {
  const cleanFilename = (input.filename || 'document.pdf').trim();
  const pageList = input.pageNumbers.join(', ');
  const totalNote =
    input.totalPages && input.totalPages > 0 ? ` of ${input.totalPages}` : '';

  return [
    `Document: ${cleanFilename} (Pages: [${pageList}]${totalNote})`,
    '',
    'Extract all meaningful content blocks in natural reading order (left column top-to-bottom, then right column top-to-bottom for multi-column layouts) and return ONLY strict JSON with this exact schema:',
    '{',
    '  "pages": [',
    '    {',
    '      "pageNo": <int>,',
    '      "blocks": [',
    '        {',
    '          "type": "heading" | "text" | "table" | "formula" | "figure" | "caption",',
    '          "content": "<string>",',
    '          "markdownTable": "<GFM pipe table string or null>",',
    '          "latex": "<LaTeX formula string or null>",',
    '          "figureCaption": "<string or null>",',
    '          "bbox": { "x": 0-100, "y": 0-100, "w": 0-100, "h": 0-100 } | null',
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}',
    '',
    'MANDATORY EXTRACTION RULES:',
    '1. TABLES (`type: "table"`): Emit complete, accurate GFM Markdown pipe tables (`| Col A | Col B |\\n| --- | --- |\\n| ... |`) in `markdownTable` preserving every header, row, column, unit, and numeric value. NEVER emit "Extracted Table Region" or any placeholder stub.',
    '2. FORMULAS (`type: "formula"`): Emit valid LaTeX equations (`$$...$$` or `$...$`) in `latex` ONLY for genuine mathematical equations or symbolic expressions. NEVER tag ordinary English or Chinese prose sentences as formulas.',
    '3. CHARTS & FIGURES (`type: "figure"` / `"caption"`): Provide high-fidelity transcription of visual figures, plots, diagrams, and charts in `content` and `figureCaption`, explicitly transcribing tiny labels, axis titles, units, legend entries, sub-panel tags (a)/(b)/(c), and numeric callouts so CPU OCR noise is eliminated.',
    '4. PAGE-1 EXCLUSIONS: Exclude Page-1 journal cover thumbnails, publisher logos (Elsevier, ScienceDirect, Springer, IEEE, ACM, Wiley, MDPI, Nature, etc.), CrossMark / Check for Updates badges, open-access icons, running headers, and page-number footers.',
    '5. BOUNDING BOXES: Express `bbox` coordinates in normalized 0..100 percentages of page width/height (`x`, `y`, `w`, `h`), or `null` if uncertain.',
    '6. Output ONLY raw JSON (no prose preamble or trailing commentary).',
  ].join('\n');
}

// --- Pure validation & normalization helpers (zero runtime import from ppStructureV3Parser) ---

const STUB_TABLE_RE =
  /^(?:extracted\s+table\s+region|table\s+region|\[?\s*table(?:\s+placeholder)?\s*\]?|placeholder\s+table)$/i;

const TABLE_CAPTION_RE = /^(?:Table|TABLE|Tab\.|表)\s*([0-9IVX]+[a-zA-Z]?)(.*)$/;
const FIGURE_CAPTION_RE =
  /^(?:Fig(?:ure)?\.?|FIG(?:URE)?\.?|Chart|Scheme|Plate|图)\s*([0-9IVX]+[a-zA-Z]?)(.*)$/;
const EXPLICIT_FIGURE_NUM_RE = /^(?:fig(?:ure)?\.?|chart|scheme|plate|图)\s*[0-9IVX]+/i;

const PAGE1_PUBLISHER_LOGO_RE =
  /\b(?:elsevier|sciencedirect|springer|ieee|acm|wiley|nature\s+portfolio|taylor\s*&\s*francis|sage\s+publications|oxford\s+university\s+press|cambridge\s+university\s+press|mdpi|frontiers\s+in|crossmark|check\s+for\s+updates|open\s+access|creative\s+commons|cc\s+by|orcid|journal\s+cover|journal\s+logo|publisher\s+logo|contents\s+lists\s+available|journal\s+homepage)\b/i;

const BOILERPLATE_HEADER_FOOTER_RE =
  /^(?:contents\s+lists\s+available\s+at\s+sciencedirect|journal\s+homepage\s*:|preprint\s+submitted\s+to|https?:\/\/doi\.org\/|©\s*\d{4}|all\s+rights\s+reserved|page\s+\d+(?:\s+of\s+\d+)?$|\d{1,3}$)/i;

const EQUATION_TRAILER_RE = /\((\d{1,2}[a-z]?)\)\s*$/;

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

function sanitizeControlChars(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      '\uFFFD',
    );
}

function normalizeBBox(raw: unknown): AnchorBBoxJson | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const x = Number(obj.x);
  const y = Number(obj.y);
  const w = Number(obj.w);
  const h = Number(obj.h);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h)
  ) {
    return null;
  }
  const cx = Math.max(0, Math.min(100, Math.round(x * 100) / 100));
  const cy = Math.max(0, Math.min(100, Math.round(y * 100) / 100));
  const cw = Math.max(0, Math.min(100 - cx, Math.round(w * 100) / 100));
  const ch = Math.max(0, Math.min(100 - cy, Math.round(h * 100) / 100));
  if (cw <= 0 || ch <= 0) return null;
  return { x: cx, y: cy, w: cw, h: ch };
}

function convertHtmlTableToMarkdown(htmlOrMd: string): string {
  const trimmed = htmlOrMd.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('|') && trimmed.includes('|')) {
    return trimmed;
  }
  if (!/<table[\s>]/i.test(trimmed)) {
    return trimmed;
  }

  const rowMatches = Array.from(trimmed.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi));
  if (rowMatches.length === 0) {
    return trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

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

function isStubTableText(raw: string): boolean {
  const cleaned = raw
    .replace(/\|/g, ' ')
    .replace(/[-:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return true;
  if (STUB_TABLE_RE.test(cleaned)) return true;
  if (/\bextracted\s+table\s+region\b/i.test(cleaned)) return true;
  return false;
}

function isValidVisionFormula(raw: string): boolean {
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
  const unicodeMathHits = (
    cleaned.match(/[∑∏∫√±×÷∈∉⊂⊆∪∩≈≠≤≥∞∂∇⊕⊗⊤⊥⟨⟩α-ωΑ-Ω→←↔∀∃]/g) ?? []
  ).length;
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

  if (cjkChars >= 6 && !hasStrongLatex && !hasRelation) return false;
  if (cjkChars >= 12 && !hasStrongLatex) return false;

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

function isPage1CoverOrLogo(
  pageNo: number,
  bbox: AnchorBBoxJson | null,
  captionText: string,
): boolean {
  if (pageNo !== 1) return false;

  const caption = captionText.trim();
  const hasExplicitNum = EXPLICIT_FIGURE_NUM_RE.test(caption);
  if (caption && PAGE1_PUBLISHER_LOGO_RE.test(caption) && !hasExplicitNum) {
    return true;
  }

  if (hasExplicitNum) {
    if (bbox && bbox.w * bbox.h < 150) {
      return true;
    }
    return false;
  }

  if (!bbox) return false;

  if (bbox.y < 26) return true;
  if (bbox.y >= 88 && bbox.h < 12) return true;
  if (bbox.w < 24 && bbox.h < 24 && (bbox.x < 18 || bbox.x + bbox.w > 82)) {
    return true;
  }
  if (bbox.w * bbox.h < 320) return true;

  return false;
}

function buildMetaPayload(meta?: VisionExtractionMeta): AnchorStructuredPayloadJson {
  const base: AnchorStructuredPayloadJson = {
    parserProvenance: meta?.provenance ?? 'vision_vlm',
  };
  if (meta?.parserMode !== undefined) {
    base.parserMode = meta.parserMode;
  }
  if (meta?.accelerator !== undefined) {
    base.accelerator = meta.accelerator;
  }
  if (meta?.elapsedMs !== undefined) {
    base.elapsedMs = meta.elapsedMs;
  }
  if (meta?.fallbackUsed !== undefined) {
    base.fallbackUsed = meta.fallbackUsed;
  }
  if (meta?.fallbackReason !== undefined) {
    base.fallbackReason = meta.fallbackReason;
  }
  if (meta?.attemptedChain !== undefined) {
    base.attemptedChain = [...meta.attemptedChain];
  }
  return base;
}

interface RawVisionBlock {
  type?: unknown;
  content?: unknown;
  markdownTable?: unknown;
  latex?: unknown;
  figureCaption?: unknown;
  bbox?: unknown;
}

interface RawVisionPage {
  pageNo?: unknown;
  blocks?: unknown;
}

function normalizeParsedPages(
  parsed: unknown,
  defaultPageNumbers: ReadonlyArray<number>,
): Array<{ pageNo: number; blocks: RawVisionBlock[] }> {
  const fallbackPage = defaultPageNumbers[0] ?? 1;

  if (Array.isArray(parsed)) {
    const out: Array<{ pageNo: number; blocks: RawVisionBlock[] }> = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== 'object') continue;
      const pageObj = item as RawVisionPage;
      if (Array.isArray(pageObj.blocks)) {
        const pNo = Number(pageObj.pageNo);
        out.push({
          pageNo:
            Number.isInteger(pNo) && pNo > 0
              ? pNo
              : (defaultPageNumbers[i] ?? fallbackPage),
          blocks: pageObj.blocks.filter(
            (b): b is RawVisionBlock => Boolean(b && typeof b === 'object'),
          ),
        });
      }
    }
    return out;
  }

  if (!parsed || typeof parsed !== 'object') {
    return [];
  }

  const root = parsed as Record<string, unknown>;
  if (Array.isArray(root.pages)) {
    const out: Array<{ pageNo: number; blocks: RawVisionBlock[] }> = [];
    for (let i = 0; i < root.pages.length; i++) {
      const item = root.pages[i];
      if (!item || typeof item !== 'object') continue;
      const pageObj = item as RawVisionPage;
      const pNo = Number(pageObj.pageNo);
      const blocks = Array.isArray(pageObj.blocks)
        ? pageObj.blocks.filter(
            (b): b is RawVisionBlock => Boolean(b && typeof b === 'object'),
          )
        : [];
      out.push({
        pageNo:
          Number.isInteger(pNo) && pNo > 0
            ? pNo
            : (defaultPageNumbers[i] ?? fallbackPage),
        blocks,
      });
    }
    return out;
  }

  if (Array.isArray(root.blocks)) {
    return [
      {
        pageNo: fallbackPage,
        blocks: root.blocks.filter(
          (b): b is RawVisionBlock => Boolean(b && typeof b === 'object'),
        ),
      },
    ];
  }

  return [];
}

/**
 * Parses model vision JSON output into canonical `PPStructureLayoutBlock[]` blocks
 * with table stub rejection, HTML-to-Markdown table conversion, LaTeX formula validation
 * (downgrading prose to `paragraph`), Page-1 cover/logo exclusion, and telemetry metadata.
 */
export function parseVisionExtractionToBlocks(
  rawText: string,
  pageNumbers: ReadonlyArray<number>,
  meta?: VisionExtractionMeta,
): PPStructureLayoutBlock[] {
  if (!rawText || !rawText.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = extractJsonPayload(rawText);
  } catch {
    return [];
  }

  const pages = normalizeParsedPages(parsed, pageNumbers);
  if (pages.length === 0) {
    return [];
  }

  const blocks: PPStructureLayoutBlock[] = [];
  let currentSectionTitle: string | null = null;
  let tableCounter = 0;
  let formulaCounter = 0;
  let figureCounter = 0;

  for (const page of pages) {
    const pageNo = page.pageNo;

    for (const rawBlock of page.blocks) {
      const rawType =
        typeof rawBlock.type === 'string' ? rawBlock.type.trim().toLowerCase() : 'text';
      const content = sanitizeControlChars(
        typeof rawBlock.content === 'string' ? rawBlock.content.trim() : '',
      );
      const rawMarkdownTable = sanitizeControlChars(
        typeof rawBlock.markdownTable === 'string' ? rawBlock.markdownTable.trim() : '',
      );
      const rawLatex = sanitizeControlChars(
        typeof rawBlock.latex === 'string' ? rawBlock.latex.trim() : '',
      );
      const rawFigureCaption = sanitizeControlChars(
        typeof rawBlock.figureCaption === 'string' ? rawBlock.figureCaption.trim() : '',
      );
      const bbox = normalizeBBox(rawBlock.bbox);
      const baseMeta = buildMetaPayload(meta);

      if (rawType === 'heading') {
        if (!content) continue;
        if (pageNo === 1 && BOILERPLATE_HEADER_FOOTER_RE.test(content)) continue;
        currentSectionTitle = content.slice(0, 120);
        blocks.push({
          pageNo,
          kind: 'paragraph',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · ${currentSectionTitle.slice(0, 52)}`,
          bbox,
          rawText: content,
          structuredPayload: {
            ...baseMeta,
          },
        });
        continue;
      }

      if (rawType === 'table') {
        let mdTable = '';
        if (rawMarkdownTable && !isStubTableText(rawMarkdownTable)) {
          mdTable = convertHtmlTableToMarkdown(rawMarkdownTable);
        }
        if (!mdTable && content && !isStubTableText(content)) {
          if (/<table[\s>]/i.test(content) || (content.includes('|') && content.includes('\n'))) {
            mdTable = convertHtmlTableToMarkdown(content);
          }
        }
        if (!mdTable || isStubTableText(mdTable)) {
          // Drop stub or empty table regions completely (never emit "Extracted Table Region").
          continue;
        }

        tableCounter += 1;
        const cleanCaption =
          content &&
          !isStubTableText(content) &&
          content !== mdTable &&
          !content.startsWith('|') &&
          !/<table[\s>]/i.test(content)
            ? content
            : '';
        const rawTableText = cleanCaption ? `${cleanCaption}\n${mdTable}` : mdTable;
        const captionMatch = cleanCaption ? TABLE_CAPTION_RE.exec(cleanCaption) : null;
        const tableLabel = captionMatch
          ? `Table ${captionMatch[1]}`
          : `Table ${tableCounter}`;

        blocks.push({
          pageNo,
          kind: 'table',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · ${tableLabel}`,
          bbox,
          rawText: rawTableText,
          structuredPayload: {
            ...baseMeta,
            markdownTable: mdTable,
          },
        });
        continue;
      }

      if (rawType === 'formula' || rawType === 'equation') {
        const candidateLatex = rawLatex || content;
        if (!candidateLatex) continue;

        if (!isValidVisionFormula(candidateLatex)) {
          // Downgrade prose falsely tagged as formula into a normal paragraph block.
          const proseText = content || candidateLatex;
          if (!proseText || (pageNo === 1 && BOILERPLATE_HEADER_FOOTER_RE.test(proseText))) {
            continue;
          }
          blocks.push({
            pageNo,
            kind: 'paragraph',
            sectionTitle: currentSectionTitle,
            locator: currentSectionTitle
              ? `Page ${pageNo} · ${currentSectionTitle.slice(0, 52)}`
              : `Page ${pageNo}`,
            bbox,
            rawText: proseText,
            structuredPayload: {
              ...baseMeta,
            },
          });
          continue;
        }

        formulaCounter += 1;
        const normalizedLatex = candidateLatex
          .replace(/^(?:\$\$|\$)\s*/, '')
          .replace(/\s*(?:\$\$|\$)$/, '')
          .trim();
        const displayLatex = `$$${normalizedLatex}$$`;
        const formulaRawText =
          content && content !== candidateLatex ? `${content}\n${displayLatex}` : displayLatex;

        blocks.push({
          pageNo,
          kind: 'formula',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · Formula ${formulaCounter}`,
          bbox,
          rawText: formulaRawText,
          structuredPayload: {
            ...baseMeta,
            latex: displayLatex,
            displayMode: true,
          },
        });
        continue;
      }

      if (rawType === 'figure' || rawType === 'caption' || rawType === 'chart') {
        const combinedCaption = rawFigureCaption || content;
        if (!combinedCaption && !content) continue;

        const filterText = [rawFigureCaption, content].filter(Boolean).join(' ');
        if (isPage1CoverOrLogo(pageNo, bbox, filterText)) {
          continue;
        }

        figureCounter += 1;
        const captionStr = rawFigureCaption || content.slice(0, 240);
        const figureRawText =
          rawFigureCaption && content && content !== rawFigureCaption
            ? content.includes(rawFigureCaption)
              ? content
              : `${rawFigureCaption}\n${content}`
            : content || rawFigureCaption;

        const figMatch = FIGURE_CAPTION_RE.exec(captionStr);
        const figLabel = figMatch ? `Figure ${figMatch[1]}` : `Figure ${figureCounter}`;

        blocks.push({
          pageNo,
          kind: 'figure',
          sectionTitle: currentSectionTitle,
          locator: `Page ${pageNo} · ${figLabel}`,
          bbox,
          rawText: figureRawText,
          structuredPayload: {
            ...baseMeta,
            figureCaption: captionStr,
          },
        });
        continue;
      }

      // Default: text / paragraph / footnote
      if (!content) continue;
      if (pageNo === 1 && BOILERPLATE_HEADER_FOOTER_RE.test(content)) continue;
      if (isStubTableText(content)) continue;

      const kind: SourceAnchorKind = rawType === 'footnote' ? 'footnote' : 'paragraph';
      blocks.push({
        pageNo,
        kind,
        sectionTitle: currentSectionTitle,
        locator: currentSectionTitle
          ? `Page ${pageNo} · ${currentSectionTitle.slice(0, 52)}`
          : `Page ${pageNo}`,
        bbox,
        rawText: content,
        structuredPayload: {
          ...baseMeta,
        },
      });
    }
  }

  return blocks;
}

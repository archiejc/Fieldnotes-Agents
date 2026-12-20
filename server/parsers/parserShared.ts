import type { AnchorBBoxJson } from '../../src/domain/apiTypes';

export const DISABLED_PARSER_VALUES = new Set(['disabled', 'off', 'false', 'none', '0']);

export const BOILERPLATE_HEADER_FOOTER_RE =
  /^(?:contents\s+lists\s+available\s+at\s+sciencedirect|journal\s+homepage\s*:|preprint\s+submitted\s+to|https?:\/\/doi\.org\/|©\s*\d{4}|all\s+rights\s+reserved|received\s+\d+\s+[a-z]+|revised\s+\d+\s+[a-z]+|accepted\s+\d+\s+[a-z]+|available\s+online\s+\d+|article\s+info\b|article\s+history\b|corresponding\s+authors?\b|e-?mail\s+address(?:es)?\s*:|\d{1,3}$|page\s+\d+(?:\s+of\s+\d+)?$)/i;

// Full hierarchical chapter numbers (e.g. 2.1, 2-1, 3.1.2, S1.2, A.1) plus strictly uppercase word-bounded Roman numerals.
const CAPTION_NUM_TOKEN =
  '(?:(?:[SA][.-]?)?[0-9]+(?:[.-][0-9]+)*[a-zA-Z]?(?![A-Za-z0-9]|-[A-Za-z])|(?<=[\\s.图表])[IVX]+(?![A-Za-z0-9]|-[A-Za-z]))';

export const TABLE_CAPTION_RE = new RegExp(
  `^(?:Table|TABLE|Tab\\.|表)\\s*(${CAPTION_NUM_TOKEN})(.*)$`,
);
export const FIGURE_CAPTION_RE = new RegExp(
  `^(?:Fig(?:ure)?\\.?|FIG(?:URE)?\\.?|Chart|Scheme|Plate|图)\\s*(${CAPTION_NUM_TOKEN})(.*)$`,
);
export const EXPLICIT_FIGURE_NUM_RE = new RegExp(
  `^(?:[Ff][Ii][Gg](?:[Uu][Rr][Ee])?\\.?|[Cc][Hh][Aa][Rr][Tt]|[Ss][Cc][Hh][Ee][Mm][Ee]|[Pp][Ll][Aa][Tt][Ee]|图)\\s*${CAPTION_NUM_TOKEN}`,
);
export const EQUATION_TRAILER_RE = /\((\d{1,2}[a-z]?)\)\s*$/;

export const PAGE1_PUBLISHER_LOGO_RE =
  /\b(?:elsevier|sciencedirect|springer|ieee|acm|wiley|nature\s+portfolio|taylor\s*&\s*francis|sage\s+publications|oxford\s+university\s+press|cambridge\s+university\s+press|mdpi|frontiers\s+in|crossmark|check\s+for\s+updates|open\s+access|creative\s+commons|cc\s+by|orcid|journal\s+cover|journal\s+logo|publisher\s+logo|contents\s+lists\s+available|journal\s+homepage)\b/i;

export const STRONG_LATEX_CMD_RE =
  /\\(?:frac|dfrac|tfrac|sum|prod|int|iint|oint|sqrt|alpha|beta|gamma|delta|epsilon|varepsilon|theta|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|psi|omega|Gamma|Delta|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|cdot|times|div|pm|mp|leq|geq|neq|approx|equiv|sim|propto|in|notin|subset|subseteq|cup|cap|partial|nabla|infty|lim|arg|min|max|mathbf|mathcal|mathbb|mathrm|boldsymbol|hat|bar|tilde|vec|overline|underline|left|right|begin|end|to|rightarrow|leftarrow|forall|exists)\b/;

export const MATH_IDENT_WORDS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'min', 'max', 'arg',
  'argmin', 'argmax', 'sup', 'inf', 'det', 'dim', 'mod', 'var', 'cov', 'std',
  'sum', 'prod', 'erf', 'sgn', 'abs', 'ndvi', 'nir', 'rgb', 'iou', 'mse',
  'mae', 'rmse', 'relu', 'softmax', 'sigmoid', 'theta', 'alpha', 'beta',
  'gamma', 'delta', 'sigma', 'lambda', 'omega', 'phi', 'psi', 'eps',
  'where', 'and', 'for', 'with', 'subject', 'otherwise', 'if', 'else', 'let',
]);

export function isDisabledFlagValue(raw: string | undefined): boolean {
  const clean = (raw ?? '').trim().toLowerCase();
  return !clean || DISABLED_PARSER_VALUES.has(clean);
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function clampPct(val: number): number {
  return Number.isFinite(val) ? Math.max(0, Math.min(100, Math.round(val * 100) / 100)) : 0;
}

export function clampInt(
  raw: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = typeof raw === 'number'
    ? raw
    : raw !== undefined && raw.trim() !== ''
      ? Number(raw.trim())
      : NaN;
  return Number.isFinite(num) ? Math.max(min, Math.min(max, Math.floor(num))) : fallback;
}

export function sanitizeControlChars(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

export function normalizeBBox(raw: unknown): AnchorBBoxJson | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const [x, y, w, h] = [Number(o.x), Number(o.y), Number(o.w), Number(o.h)];
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const cx = clampPct(x);
  const cy = clampPct(y);
  const cw = Math.max(0, Math.min(100 - cx, Math.round(w * 100) / 100));
  const ch = Math.max(0, Math.min(100 - cy, Math.round(h * 100) / 100));
  return cw > 0 && ch > 0 ? { x: cx, y: cy, w: cw, h: ch } : null;
}

export function redactSecret(text: string, secret?: string): string {
  return secret && secret.length >= 3 ? text.split(secret).join('[REDACTED]') : text;
}

export function convertHtmlTableToMarkdown(htmlOrMd: string): string {
  const trimmed = htmlOrMd.trim();
  if (!trimmed || (trimmed.startsWith('|') && trimmed.includes('|')) || !/<table[\s>]/i.test(trimmed)) {
    return trimmed;
  }
  const stripHtml = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const rowMatches = Array.from(trimmed.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi));
  if (rowMatches.length === 0) return stripHtml(trimmed);

  const parsedRows: string[][] = [];
  let maxCols = 0;
  for (const rm of rowMatches) {
    const cells: string[] = [];
    for (const cm of (rm[1] ?? '').matchAll(/<(?:td|th)([^>]*)>([\s\S]*?)<\/(?:td|th)>/gi)) {
      const cell = (cm[2] ?? '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\|/g, '\\|')
        .replace(/\s+/g, ' ')
        .trim();
      const spanMatch = /colspan=["']?(\d+)/i.exec(cm[1] ?? '');
      const colspan = spanMatch ? Math.min(8, Math.max(1, Number(spanMatch[1]))) : 1;
      cells.push(cell || '—');
      for (let c = 1; c < colspan; c++) cells.push('');
    }
    if (cells.length > 0) {
      maxCols = Math.max(maxCols, cells.length);
      parsedRows.push(cells);
    }
  }
  if (parsedRows.length === 0 || maxCols === 0) return stripHtml(trimmed);

  const normalized = parsedRows.map((row) => {
    const copy = row.slice(0, maxCols);
    while (copy.length < maxCols) copy.push('');
    return copy;
  });
  const header = `| ${normalized[0]!.map((c, i) => c || `Col ${i + 1}`).join(' | ')} |`;
  const sep = `| ${new Array<string>(maxCols).fill('---').join(' | ')} |`;
  const body = normalized.slice(1).map((r) => `| ${r.join(' | ')} |`).join('\n');
  return body ? `${header}\n${sep}\n${body}` : `${header}\n${sep}`;
}

export function isValidFormulaExpression(raw: string): boolean {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/^(?:\$\$|\$|\\\[|\\\()\s*/, '')
    .replace(/\s*(?:\$\$|\$|\\\]|\\\))$/, '')
    .replace(EQUATION_TRAILER_RE, '')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 600) return false;
  if (/(?:https?:\/\/|doi\.org|mailto:|\bdoi:)/i.test(cleaned)) return false;
  if (TABLE_CAPTION_RE.test(cleaned) || FIGURE_CAPTION_RE.test(cleaned)) return false;

  const hasStrongLatex = STRONG_LATEX_CMD_RE.test(cleaned);
  const hasAnyLatex = /\\[a-zA-Z]{2,}/.test(cleaned);
  const unicodeMathHits = (cleaned.match(/[∑∏∫√±×÷∈∉⊂⊆∪∩≈≠≤≥∞∂∇⊕⊗⊤⊥⟨⟩α-ωΑ-Ω→←↔∀∃]/g) ?? []).length;
  const hasRelation = /[=≈≠≤≥<>∈∉⊂⊆∝≡∼]/.test(cleaned);
  const hasSubOrSup = /(?:[_^]\{|[A-Za-z0-9)][_^][A-Za-z0-9(])/.test(cleaned);
  const hasMathArith =
    /(?:[A-Za-z0-9)\]}]\s*[+*/÷×±]\s*[A-Za-z0-9(\[{])|(?:[A-Za-z0-9)\]}]\s+-\s+[A-Za-z0-9(\[{])/.test(cleaned);

  const withoutLatex = cleaned.replace(/\\[a-zA-Z]{2,}/g, ' ');
  const proseWords = (withoutLatex.match(/\b[A-Za-z]{3,}\b/g) ?? []).filter(
    (w) => !MATH_IDENT_WORDS.has(w.toLowerCase()),
  );
  const cjkChars = (withoutLatex.match(/[\u4E00-\u9FFF]/g) ?? []).length;

  if ((cjkChars >= 6 && !hasStrongLatex && !hasRelation) || (cjkChars >= 12 && !hasStrongLatex)) return false;
  if (/[.!?。！？]$/.test(cleaned) && proseWords.length >= 4 && !hasStrongLatex) return false;
  if (proseWords.length >= 6 && !hasStrongLatex) return false;
  if (proseWords.length >= 4 && !(hasRelation || hasAnyLatex || unicodeMathHits >= 2)) return false;

  return hasStrongLatex || hasRelation || unicodeMathHits >= 1 || hasSubOrSup || hasMathArith || (hasAnyLatex && proseWords.length <= 2);
}

export function isPage1CoverOrLogoFigure(
  pageNo: number,
  bbox: AnchorBBoxJson | null | undefined,
  captionText?: string | null,
  hasExplicitCaption = false,
): boolean {
  if (pageNo !== 1) return false;
  const caption = (captionText ?? '').trim();
  const hasExplicitNum = EXPLICIT_FIGURE_NUM_RE.test(caption);
  if (caption && PAGE1_PUBLISHER_LOGO_RE.test(caption) && !hasExplicitNum) return true;

  if (hasExplicitCaption || hasExplicitNum) {
    if (bbox && bbox.w * bbox.h < 150) {
      const isCorner = (bbox.x < 12 || bbox.x + bbox.w > 88) && (bbox.y < 10 || bbox.y + bbox.h > 90);
      if (!hasExplicitNum || isCorner) return true;
    }
    return false;
  }
  if (!bbox) return false;
  if (bbox.w >= 70 && bbox.h >= 60) return false;
  if (bbox.y < 26 || (bbox.y >= 88 && bbox.h < 12)) return true;
  if (bbox.w < 24 && bbox.h < 24 && (bbox.x < 18 || bbox.x + bbox.w > 82)) return true;
  return bbox.w * bbox.h < 320;
}

export async function runWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, runWorker));
  return results;
}

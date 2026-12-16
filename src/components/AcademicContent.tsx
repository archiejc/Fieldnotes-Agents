import katex from 'katex';
import React, { useState } from 'react';
import { Code2 } from 'lucide-react';
import { formatExcerptChipLabel, useLocale } from '../domain/i18n';

export interface MathSegment {
  type: 'text' | 'inline_math' | 'display_math';
  value: string;
}

export interface ParsedMarkdownTable {
  headers: string[];
  rows: string[][];
}

export function isValidLatex(latex: string, displayMode = false): boolean {
  const trimmed = latex.trim();
  if (!trimmed) return false;
  try {
    katex.renderToString(trimmed, {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Renders a LaTeX expression to HTML string via KaTeX with safe fallback (never throws).
 */
export function renderLatexToHtml(latex: string, displayMode = false): string {
  const trimmed = latex.trim();
  if (!trimmed) return '';
  try {
    return katex.renderToString(trimmed, {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    });
  } catch {
    return trimmed
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}

export interface GraphRefLookupItem {
  id: string;
  kind: 'node' | 'edge';
  label: string;
  shortLabel?: string;
  isTension?: boolean;
  tooltip?: string;
}

/**
 * Splits prose containing `$$...$$` / `\[...\]` display math and `$...$` / `\(...\)` inline math.
 * Escaped `\$` and unmatched currency signs (e.g. `$100`) remain plain text.
 */
export function splitMathSegments(input: string): MathSegment[] {
  if (!input) return [];
  const segments: MathSegment[] = [];
  let cursor = 0;
  let textBuf = '';

  const flushText = () => {
    if (textBuf) {
      segments.push({ type: 'text', value: textBuf });
      textBuf = '';
    }
  };

  while (cursor < input.length) {
    // Escaped dollar \$ -> literal $
    if (input[cursor] === '\\' && input[cursor + 1] === '$') {
      textBuf += '$';
      cursor += 2;
      continue;
    }

    // LaTeX display math \[...\]
    if (input[cursor] === '\\' && input[cursor + 1] === '[') {
      const closeIdx = input.indexOf('\\]', cursor + 2);
      if (closeIdx !== -1) {
        const inner = input.slice(cursor + 2, closeIdx).trim();
        if (inner.length > 0) {
          flushText();
          segments.push({ type: 'display_math', value: inner });
          cursor = closeIdx + 2;
          continue;
        }
      }
    }

    // LaTeX inline math \(...\)
    if (input[cursor] === '\\' && input[cursor + 1] === '(') {
      const closeIdx = input.indexOf('\\)', cursor + 2);
      if (closeIdx !== -1 && !input.slice(cursor + 2, closeIdx).includes('\n')) {
        const inner = input.slice(cursor + 2, closeIdx).trim();
        if (inner.length > 0) {
          flushText();
          segments.push({ type: 'inline_math', value: inner });
          cursor = closeIdx + 2;
          continue;
        }
      }
    }

    // Display math $$...$$
    if (input[cursor] === '$' && input[cursor + 1] === '$') {
      const closeIdx = input.indexOf('$$', cursor + 2);
      if (closeIdx !== -1) {
        const inner = input.slice(cursor + 2, closeIdx).trim();
        if (inner.length > 0) {
          flushText();
          segments.push({ type: 'display_math', value: inner });
          cursor = closeIdx + 2;
          continue;
        }
      }
    }

    // Inline math $...$ (single line, non-empty, no leading/trailing space right next to $)
    if (input[cursor] === '$' && input[cursor + 1] !== '$') {
      let closeIdx = cursor + 1;
      let found = -1;
      while (closeIdx < input.length) {
        if (input[closeIdx] === '\\' && input[closeIdx + 1] === '$') {
          closeIdx += 2;
          continue;
        }
        if (input[closeIdx] === '\n') break;
        if (input[closeIdx] === '$') {
          found = closeIdx;
          break;
        }
        closeIdx += 1;
      }
      if (found > cursor + 1) {
        const inner = input.slice(cursor + 1, found);
        const looksLikeCurrency =
          /^\d[\d,.]*(\s|$)/.test(inner.trim()) &&
          !/[\\^_{}=+\-*/()a-zA-Z]/.test(inner.replace(/[,\d.\s]/g, ''));
        if (
          inner.trim().length > 0 &&
          !inner.startsWith(' ') &&
          !inner.endsWith(' ') &&
          !looksLikeCurrency
        ) {
          flushText();
          segments.push({ type: 'inline_math', value: inner.trim() });
          cursor = found + 1;
          continue;
        }
      }
    }

    textBuf += input[cursor];
    cursor += 1;
  }

  flushText();
  return segments;
}

/**
 * Parses a GitHub-Flavored Markdown table string into header cells and body rows.
 */
export function parseMarkdownTable(markdown: string): ParsedMarkdownTable | null {
  const lines = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /(?<!\\)\|/.test(line));
  if (lines.length < 2) return null;

  const parseRow = (line: string): string[] =>
    line
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((cell) => cell.replace(/\\\|/g, '|').trim());

  const headers = parseRow(lines[0]!);
  if (headers.length === 0) return null;

  const isSeparator = (line: string) =>
    parseRow(line).every((cell) => /^:?-{2,}:?$/.test(cell));
  const bodyLines = isSeparator(lines[1]!) ? lines.slice(2) : lines.slice(1);
  if (bodyLines.length === 0) return null;

  const rows = bodyLines.map((line) => {
    const cells = parseRow(line);
    while (cells.length < headers.length) cells.push('');
    return cells.slice(0, headers.length);
  });

  return { headers, rows };
}

function resolveGraphRef(
  graphRefs: ReadonlyMap<string, GraphRefLookupItem> | undefined,
  rawId: string,
): GraphRefLookupItem | undefined {
  if (!graphRefs || graphRefs.size === 0) return undefined;
  return graphRefs.get(rawId) ?? graphRefs.get(rawId.toLowerCase());
}

/**
 * Extracts recognized inline `node-*` / `rel-*` / `REL-*` IDs present in prose text.
 */
export function extractInlineGraphRefIds(
  text: string,
  graphRefs: ReadonlyMap<string, GraphRefLookupItem> | undefined,
): { nodeIds: string[]; edgeIds: string[] } {
  const nodeIds: string[] = [];
  const edgeIds: string[] = [];
  if (!text || !graphRefs || graphRefs.size === 0) {
    return { nodeIds, edgeIds };
  }
  const seenNodes = new Set<string>();
  const seenEdges = new Set<string>();
  const matches = text.matchAll(/(?<![A-Za-z0-9_/-])((?:node|rel|REL)-[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g);
  for (const m of matches) {
    const token = m[1];
    if (!token) continue;
    const item = resolveGraphRef(graphRefs, token);
    if (!item) continue;
    if (item.kind === 'node') {
      if (!seenNodes.has(item.id)) {
        seenNodes.add(item.id);
        nodeIds.push(item.id);
      }
    } else {
      if (!seenEdges.has(item.id)) {
        seenEdges.add(item.id);
        edgeIds.push(item.id);
      }
    }
  }
  return { nodeIds, edgeIds };
}

function renderCitationOrGraphChip(
  rawId: string,
  key: string,
  onClickSliceCitation?: (sliceId: string) => void,
  graphRefs?: ReadonlyMap<string, GraphRefLookupItem>,
  onClickGraphRef?: (itemId: string) => void,
  isEn = false,
): React.ReactNode | null {
  if (/^(?:SLC|SL)-[A-Za-z0-9_-]+$/.test(rawId)) {
    const displayLabel = formatExcerptChipLabel(rawId, isEn);
    if (onClickSliceCitation) {
      return (
        <button
          key={key}
          type="button"
          onClick={() => onClickSliceCitation(rawId)}
          data-testid={`report-slice-citation-${rawId}`}
          title={isEn ? `Jump to ${displayLabel}` : `跳转到原文${displayLabel}`}
          className="inline mx-0.5 px-1.5 py-0.5 rounded-[4px] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 border border-[var(--accent-border)] text-[var(--accent-text)] text-[0.86em] font-medium tabular-nums transition-colors cursor-pointer align-baseline"
        >
          {displayLabel}
        </button>
      );
    }
    return (
      <span
        key={key}
        className="inline mx-0.5 px-1.5 py-0.5 rounded-[4px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] text-[0.86em] font-medium tabular-nums align-baseline"
      >
        {displayLabel}
      </span>
    );
  }

  const refItem = resolveGraphRef(graphRefs, rawId);
  if (!refItem) return null;

  const displayLabel = refItem.shortLabel ?? refItem.label;
  const chipTestId =
    refItem.kind === 'node'
      ? `report-node-citation-${refItem.id}`
      : `report-edge-citation-${refItem.id}`;
  const isTension = refItem.kind === 'edge' && Boolean(refItem.isTension);

  const inlineCiteStyle: React.CSSProperties = isTension
    ? {
        display: 'inline',
        background: 'transparent',
        border: 0,
        borderBottom: '1px solid var(--tension)',
        color: 'var(--tension)',
        padding: '0 3px 1px',
        borderRadius: '2px',
      }
    : {
        display: 'inline',
        background: 'var(--inline-cite-bg)',
        border: 0,
        borderBottom: '1px solid var(--inline-cite-border)',
        color: 'var(--accent-text)',
        padding: '0 3px 1px',
        borderRadius: '2px',
      };

  if (onClickGraphRef) {
    return (
      <button
        key={key}
        type="button"
        onClick={() => onClickGraphRef(refItem.id)}
        data-testid={`synthesis-inline-cite-${refItem.id}`}
        title={refItem.tooltip ?? `${refItem.label} (${refItem.id})`}
        style={inlineCiteStyle}
        className="inline mx-0.5 font-medium transition-colors cursor-pointer align-baseline hover:bg-[var(--accent-tint)]"
      >
        <span data-testid={chipTestId}>{displayLabel}</span>
        <sup
          aria-hidden="true"
          className="text-[9.5px] leading-none opacity-75 ml-0.5"
        >
          ↗
        </sup>
      </button>
    );
  }

  return (
    <span
      key={key}
      data-testid={`synthesis-inline-cite-${refItem.id}`}
      title={refItem.tooltip ?? `${refItem.label} (${refItem.id})`}
      style={inlineCiteStyle}
      className="inline mx-0.5 font-medium align-baseline"
    >
      <span data-testid={chipTestId}>{displayLabel}</span>
      <sup
        aria-hidden="true"
        className="text-[9.5px] leading-none opacity-75 ml-0.5"
      >
        ↗
      </sup>
    </span>
  );
}

function renderInlinePlainSegment(
  value: string,
  keyPrefix: string,
  onClickSliceCitation?: (sliceId: string) => void,
  graphRefs?: ReadonlyMap<string, GraphRefLookupItem>,
  onClickGraphRef?: (itemId: string) => void,
  allowBold = true,
  isEn = false,
): React.ReactNode {
  const tokenRe = allowBold
    ? /(\[(?:SLC|SL|node|rel|REL)-[A-Za-z0-9_-]+\]|`[^`]+`|\*\*[^*]+\*\*|(?<![A-Za-z0-9_/-])(?:node|rel|REL)-[A-Za-z0-9_-]+(?![A-Za-z0-9_-]))/g
    : /(\[(?:SLC|SL|node|rel|REL)-[A-Za-z0-9_-]+\]|`[^`]+`|(?<![A-Za-z0-9_/-])(?:node|rel|REL)-[A-Za-z0-9_-]+(?![A-Za-z0-9_-]))/g;

  const parts = value.split(tokenRe);
  return parts.map((part, pIdx) => {
    if (!part) return null;

    // Bracketed citation: [SLC-*], [node-*], [rel-*], [REL-*]
    const bracketMatch = part.match(/^\[((?:SLC|SL|node|rel|REL)-[A-Za-z0-9_-]+)\]$/);
    if (bracketMatch) {
      const rendered = renderCitationOrGraphChip(
        bracketMatch[1]!,
        `${keyPrefix}-bc-${pIdx}`,
        onClickSliceCitation,
        graphRefs,
        onClickGraphRef,
        isEn,
      );
      if (rendered) return rendered;
      return <React.Fragment key={`${keyPrefix}-p-${pIdx}`}>{part}</React.Fragment>;
    }

    // Inline code `...`: promote recognized slice/graph IDs into human-readable links
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const inner = part.slice(1, -1).trim();
      const rendered = renderCitationOrGraphChip(
        inner,
        `${keyPrefix}-cc-${pIdx}`,
        onClickSliceCitation,
        graphRefs,
        onClickGraphRef,
        isEn,
      );
      if (rendered) return rendered;
      return (
        <code
          key={`${keyPrefix}-c-${pIdx}`}
          className="px-1 py-0.5 rounded-[4px] bg-[var(--subtle)] text-[var(--ink)] font-mono text-[0.9em]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }

    // Bold **...** (recursively formats citations inside bold text)
    if (allowBold && part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={`${keyPrefix}-b-${pIdx}`} className="font-semibold text-[var(--ink)]">
          {renderInlinePlainSegment(
            part.slice(2, -2),
            `${keyPrefix}-bi-${pIdx}`,
            onClickSliceCitation,
            graphRefs,
            onClickGraphRef,
            false,
            isEn,
          )}
        </strong>
      );
    }

    // Bare node-* / rel-* / REL-* token
    if (/^(?:node|rel|REL)-[A-Za-z0-9_-]+$/.test(part)) {
      const rendered = renderCitationOrGraphChip(
        part,
        `${keyPrefix}-gc-${pIdx}`,
        onClickSliceCitation,
        graphRefs,
        onClickGraphRef,
        isEn,
      );
      if (rendered) return rendered;
    }

    return <React.Fragment key={`${keyPrefix}-p-${pIdx}`}>{part}</React.Fragment>;
  });
}

/**
 * Renders inline text with KaTeX math (`$...$` / `$$...$$` / `\(...\)` / `\[...\]`),
 * bold (`**...**`), inline code (`` `...` ``), clickable `[SLC-*]` citations,
 * and human-readable clickable `node-*` / `rel-*` graph provenance chips.
 */
export function InlineAcademicText({
  text,
  onClickSliceCitation,
  graphRefs,
  onClickGraphRef,
}: {
  text: string;
  onClickSliceCitation?: (sliceId: string) => void;
  graphRefs?: ReadonlyMap<string, GraphRefLookupItem>;
  onClickGraphRef?: (itemId: string) => void;
}) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const segments = splitMathSegments(text);
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.type === 'display_math') {
          return (
            <span
              key={`dm-${idx}`}
              className="block my-2 overflow-x-auto fn-scroll py-1"
              dangerouslySetInnerHTML={{ __html: renderLatexToHtml(seg.value, true) }}
            />
          );
        }
        if (seg.type === 'inline_math') {
          return (
            <span
              key={`im-${idx}`}
              className="inline-block align-baseline mx-0.5"
              dangerouslySetInnerHTML={{ __html: renderLatexToHtml(seg.value, false) }}
            />
          );
        }

        return (
          <React.Fragment key={`txt-${idx}`}>
            {renderInlinePlainSegment(
              seg.value,
              `seg-${idx}`,
              onClickSliceCitation,
              graphRefs,
              onClickGraphRef,
              true,
              isEn,
            )}
          </React.Fragment>
        );
      })}
    </>
  );
}

/**
 * Cool-neutral Sheet & Biro KaTeX Formula surface (`#F4F5F7`, 8px radius, `#E8EAEE` hairline)
 * with optional controlled or inline LaTeX source toggle.
 */
export function FormulaBlock({
  id,
  latex,
  displayMode = true,
  testId,
  showSource: controlledShowSource,
  onToggleSource,
  hideInlineToggle = false,
}: {
  id: string;
  latex: string;
  displayMode?: boolean;
  testId?: string;
  showSource?: boolean;
  onToggleSource?: () => void;
  hideInlineToggle?: boolean;
}) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [uncontrolledShowSource, setUncontrolledShowSource] = useState(false);

  const effectiveShowSource =
    controlledShowSource !== undefined ? controlledShowSource : uncontrolledShowSource;
  const handleToggle = () => {
    if (onToggleSource) {
      onToggleSource();
    } else {
      setUncontrolledShowSource((v) => !v);
    }
  };

  const renderedHtml = renderLatexToHtml(latex, displayMode);

  return (
    <div
      data-testid={testId ?? `slice-formula-${id}`}
      className="relative rounded-[8px] bg-[var(--subtle)] border border-[var(--border)] py-[28px] px-[24px] overflow-x-auto fn-scroll"
    >
      {!hideInlineToggle && (
        <button
          type="button"
          onClick={handleToggle}
          data-testid={`toggle-latex-source-${id}`}
          aria-pressed={effectiveShowSource}
          className="absolute top-2.5 right-3 h-[26px] px-2.5 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
        >
          <Code2 className="w-3 h-3" aria-hidden="true" />
          {effectiveShowSource
            ? isEn
              ? 'Rendered Math'
              : '查看渲染公式'
            : isEn
              ? 'Raw LaTeX'
              : '查看 LaTeX'}
        </button>
      )}

      {effectiveShowSource ? (
        <pre
          data-testid={`latex-source-${id}`}
          className="m-0 font-mono text-[13.5px] leading-[1.65] text-[var(--ink)] whitespace-pre-wrap break-all text-left"
        >
          {latex}
        </pre>
      ) : (
        <div
          className="w-full flex justify-center text-center text-[var(--ink)] text-[16px] leading-relaxed"
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      )}
    </div>
  );
}

/**
 * Academic Three-Line Table (三线表) rendered directly on the page without outer wrapper box.
 */
export function AcademicMarkdownTable({
  markdown,
  testId,
  onClickSliceCitation,
  graphRefs,
  onClickGraphRef,
}: {
  markdown: string;
  testId?: string;
  onClickSliceCitation?: (sliceId: string) => void;
  graphRefs?: ReadonlyMap<string, GraphRefLookupItem>;
  onClickGraphRef?: (itemId: string) => void;
}) {
  const parsed = parseMarkdownTable(markdown);
  if (!parsed) {
    return (
      <pre
        data-testid={testId}
        className="overflow-x-auto fn-scroll rounded-[8px] bg-[var(--subtle)] border border-[var(--border)] p-4 font-mono text-[13px] leading-[1.6] text-[var(--ink)] whitespace-pre-wrap"
      >
        {markdown}
      </pre>
    );
  }

  return (
    <div
      data-testid={testId}
      className="w-full overflow-x-auto fn-scroll"
    >
      <table className="fn-academic-table">
        <thead>
          <tr>
            {parsed.headers.map((head, idx) => (
              <th key={`th-${idx}`}>
                <InlineAcademicText
                  text={head}
                  onClickSliceCitation={onClickSliceCitation}
                  graphRefs={graphRefs}
                  onClickGraphRef={onClickGraphRef}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {parsed.rows.map((cells, rIdx) => (
            <tr key={`tr-${rIdx}`}>
              {cells.map((cell, cIdx) => (
                <td key={`td-${rIdx}-${cIdx}`}>
                  <InlineAcademicText
                    text={cell}
                    onClickSliceCitation={onClickSliceCitation}
                    graphRefs={graphRefs}
                    onClickGraphRef={onClickGraphRef}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface MarkdownBlock {
  type: 'paragraph' | 'heading' | 'list' | 'table' | 'formula' | 'blockquote';
  level?: number;
  content: string;
  items?: string[];
}

function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Display math block $$...$$ or \[...\]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const isBracket = trimmed.startsWith('\\[');
      const openLen = 2;
      const closeMarker = isBracket ? '\\]' : '$$';
      if (trimmed.length > openLen * 2 && trimmed.endsWith(closeMarker)) {
        blocks.push({ type: 'formula', content: trimmed.slice(openLen, -openLen).trim() });
        i += 1;
        continue;
      }
      const mathLines: string[] = [trimmed.slice(openLen)];
      i += 1;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim().endsWith(closeMarker)) {
          mathLines.push(l.trim().slice(0, -openLen));
          i += 1;
          break;
        }
        mathLines.push(l);
        i += 1;
      }
      blocks.push({ type: 'formula', content: mathLines.join('\n').trim() });
      continue;
    }

    // Heading ## / ###
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1]!.length,
        content: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // Table block (line with | followed by separator row)
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\|?[\s:|-]+\|?$/.test(lines[i + 1]!.trim()) &&
      lines[i + 1]!.includes('-')
    ) {
      const tableLines: string[] = [raw];
      i += 1;
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        tableLines.push(lines[i]!);
        i += 1;
      }
      blocks.push({ type: 'table', content: tableLines.join('\n') });
      continue;
    }

    // Bullet / ordered list
    if (/^([-*+]|\d+\.)\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^([-*+]|\d+\.)\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^([-*+]|\d+\.)\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', content: '', items });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', content: quoteLines.join(' ') });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,4}\s+|\$\$|\\\[|>|[-*+]\s+|\d+\.\s+)/.test(lines[i]!.trim()) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1]!.trim()))
    ) {
      paraLines.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', content: paraLines.join(' ') });
  }

  return blocks;
}

/**
 * Full academic Markdown prose renderer supporting KaTeX display/inline math,
 * three-line tables, blockquotes, lists, clickable `[SLC-*]` citations,
 * and clickable human-readable `node-*` / `rel-*` graph provenance chips.
 */
export function AcademicProse({
  content,
  idPrefix = 'prose',
  onClickSliceCitation,
  graphRefs,
  onClickGraphRef,
}: {
  content: string;
  idPrefix?: string;
  onClickSliceCitation?: (sliceId: string) => void;
  graphRefs?: ReadonlyMap<string, GraphRefLookupItem>;
  onClickGraphRef?: (itemId: string) => void;
}) {
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className="space-y-4 text-[15.5px] md:text-[16px] leading-[1.88] text-[var(--ink-body)]">
      {blocks.map((block, idx) => {
        if (block.type === 'heading') {
          const HeadingTag = block.level && block.level <= 2 ? 'h3' : 'h4';
          return (
            <HeadingTag
              key={`${idPrefix}-h-${idx}`}
              className="text-[17px] font-semibold text-[var(--ink)] pt-2"
            >
              <InlineAcademicText
                text={block.content}
                onClickSliceCitation={onClickSliceCitation}
                graphRefs={graphRefs}
                onClickGraphRef={onClickGraphRef}
              />
            </HeadingTag>
          );
        }
        if (block.type === 'formula') {
          return (
            <FormulaBlock
              key={`${idPrefix}-f-${idx}`}
              id={`${idPrefix}-formula-${idx}`}
              latex={block.content}
              displayMode
            />
          );
        }
        if (block.type === 'table') {
          return (
            <AcademicMarkdownTable
              key={`${idPrefix}-t-${idx}`}
              markdown={block.content}
              onClickSliceCitation={onClickSliceCitation}
              graphRefs={graphRefs}
              onClickGraphRef={onClickGraphRef}
            />
          );
        }
        if (block.type === 'list' && block.items) {
          return (
            <ul
              key={`${idPrefix}-l-${idx}`}
              className="list-disc pl-5 space-y-1.5 text-[15.5px] md:text-[16px] leading-[1.88] text-[var(--ink-body)]"
            >
              {block.items.map((item, iIdx) => (
                <li key={`${idPrefix}-li-${idx}-${iIdx}`}>
                  <InlineAcademicText
                    text={item}
                    onClickSliceCitation={onClickSliceCitation}
                    graphRefs={graphRefs}
                    onClickGraphRef={onClickGraphRef}
                  />
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'blockquote') {
          return (
            <blockquote
              key={`${idPrefix}-q-${idx}`}
              className="font-serif border-l-2 border-[var(--accent)] bg-transparent pl-4 py-0.5 text-[15.5px] leading-[1.8] text-[var(--ink-secondary)]"
            >
              <InlineAcademicText
                text={block.content}
                onClickSliceCitation={onClickSliceCitation}
                graphRefs={graphRefs}
                onClickGraphRef={onClickGraphRef}
              />
            </blockquote>
          );
        }
        return (
          <p key={`${idPrefix}-p-${idx}`} className="m-0">
            <InlineAcademicText
              text={block.content}
              onClickSliceCitation={onClickSliceCitation}
              graphRefs={graphRefs}
              onClickGraphRef={onClickGraphRef}
            />
          </p>
        );
      })}
    </div>
  );
}

import katex from 'katex';
import React, { useState } from 'react';
import { Code2, Sigma } from 'lucide-react';
import { useLocale } from '../domain/i18n';

export interface MathSegment {
  type: 'text' | 'inline_math' | 'display_math';
  value: string;
}

export interface ParsedMarkdownTable {
  headers: string[];
  rows: string[][];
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
      throwOnError: false,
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

/**
 * Splits prose containing `$$...$$` display math and `$...$` inline math into structured segments.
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

/**
 * Renders inline text with KaTeX math (`$...$` / `$$...$$`), bold (`**...**`),
 * inline code (`` `...` ``), and clickable `[SLC-...]` slice citations.
 */
export function InlineAcademicText({
  text,
  onClickSliceCitation,
}: {
  text: string;
  onClickSliceCitation?: (sliceId: string) => void;
}) {
  const segments = splitMathSegments(text);
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.type === 'display_math') {
          return (
            <span
              key={`dm-${idx}`}
              className="block my-2 overflow-x-auto py-1"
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

        // Plain text segment: render [SLC-*] citations, **bold**, and `code`
        const tokenRe = /(\[(?:SLC|SL)-[A-Za-z0-9_-]+\]|\*\*[^*]+\*\*|`[^`]+`)/g;
        const parts = seg.value.split(tokenRe);
        return (
          <React.Fragment key={`txt-${idx}`}>
            {parts.map((part, pIdx) => {
              if (!part) return null;
              const citeMatch = part.match(/^\[((?:SLC|SL)-[A-Za-z0-9_-]+)\]$/);
              if (citeMatch) {
                const sliceId = citeMatch[1]!;
                if (onClickSliceCitation) {
                  return (
                    <button
                      key={`cite-${pIdx}`}
                      type="button"
                      onClick={() => onClickSliceCitation(sliceId)}
                      data-testid={`report-slice-citation-${sliceId}`}
                      className="inline-flex items-center mx-0.5 px-1.5 py-0.5 rounded-[4px] border border-[#C5D5E0] bg-[#EBF1F5] text-[#2C5877] font-mono text-[12px] font-medium hover:bg-[#DCE7EF] transition-colors cursor-pointer align-baseline"
                    >
                      {sliceId}
                    </button>
                  );
                }
                return (
                  <span
                    key={`cite-${pIdx}`}
                    className="inline-flex items-center mx-0.5 px-1.5 py-0.5 rounded-[4px] border border-[#D5CFC3] bg-[#E6E2D9] text-[#1D2530] font-mono text-[12px]"
                  >
                    {sliceId}
                  </span>
                );
              }
              if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
                return (
                  <strong key={`b-${pIdx}`} className="font-semibold text-[#1D2530]">
                    {part.slice(2, -2)}
                  </strong>
                );
              }
              if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
                return (
                  <code
                    key={`c-${pIdx}`}
                    className="px-1 py-0.5 rounded-[4px] bg-[#E6E2D9]/80 text-[#1D2530] font-mono text-[0.9em]"
                  >
                    {part.slice(1, -1)}
                  </code>
                );
              }
              return <React.Fragment key={`p-${pIdx}`}>{part}</React.Fragment>;
            })}
          </React.Fragment>
        );
      })}
    </>
  );
}

/**
 * KaTeX Formula Card with one-click toggle between rendered math and raw LaTeX source.
 */
export function FormulaBlock({
  id,
  latex,
  displayMode = true,
  testId,
}: {
  id: string;
  latex: string;
  displayMode?: boolean;
  testId?: string;
}) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [showSource, setShowSource] = useState(false);

  const renderedHtml = renderLatexToHtml(latex, displayMode);

  return (
    <div
      data-testid={testId ?? `slice-formula-${id}`}
      className="rounded-[6px] border border-[#D5CFC3] bg-[#FBFAF7] overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[#E3DED4] bg-[#F3F1EC]">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[#525A66]">
          <Sigma className="w-3.5 h-3.5 text-[#2C5877]" aria-hidden="true" />
          {isEn ? 'Formula (KaTeX)' : '数学公式 (KaTeX)'}
        </span>
        <button
          type="button"
          onClick={() => setShowSource((v) => !v)}
          data-testid={`toggle-latex-source-${id}`}
          aria-pressed={showSource}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] border border-[#D5CFC3] bg-[#FBFAF7] text-[12px] font-medium text-[#3D4654] hover:bg-[#E6E2D9] hover:text-[#1D2530] transition-colors cursor-pointer"
        >
          <Code2 className="w-3 h-3" aria-hidden="true" />
          {showSource
            ? isEn
              ? 'Rendered Math'
              : '查看渲染公式'
            : isEn
              ? 'Raw LaTeX'
              : '查看 LaTeX 源码'}
        </button>
      </div>
      <div className="px-3.5 py-2.5 overflow-x-auto">
        {showSource ? (
          <pre
            data-testid={`latex-source-${id}`}
            className="m-0 font-mono text-[13px] leading-[1.6] text-[#1D2530] whitespace-pre-wrap break-all"
          >
            {latex}
          </pre>
        ) : (
          <div
            className="text-[#1D2530] text-[15px] leading-relaxed"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Academic Three-Line Table (三线表) with horizontal scroll protection and KaTeX cell rendering.
 */
export function AcademicMarkdownTable({
  markdown,
  testId,
  onClickSliceCitation,
}: {
  markdown: string;
  testId?: string;
  onClickSliceCitation?: (sliceId: string) => void;
}) {
  const parsed = parseMarkdownTable(markdown);
  if (!parsed) {
    return (
      <pre
        data-testid={testId}
        className="overflow-x-auto rounded-[6px] border border-[#D5CFC3] bg-[#FBFAF7] p-3 font-mono text-[12.5px] leading-[1.55] text-[#1D2530] whitespace-pre-wrap"
      >
        {markdown}
      </pre>
    );
  }

  return (
    <div
      data-testid={testId}
      className="w-full overflow-x-auto rounded-[6px] border border-[#E3DED4] bg-[#FBFAF7]"
    >
      <table className="fn-academic-table">
        <thead>
          <tr>
            {parsed.headers.map((head, idx) => (
              <th key={`th-${idx}`}>
                <InlineAcademicText
                  text={head}
                  onClickSliceCitation={onClickSliceCitation}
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

    // Display math block $$...$$
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blocks.push({ type: 'formula', content: trimmed.slice(2, -2).trim() });
        i += 1;
        continue;
      }
      const mathLines: string[] = [trimmed.slice(2)];
      i += 1;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim().endsWith('$$')) {
          mathLines.push(l.trim().slice(0, -2));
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
      !/^(#{1,4}\s+|$$|>|[-*+]\s+|\d+\.\s+)/.test(lines[i]!.trim()) &&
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
 * three-line tables, blockquotes, lists, and clickable `[SLC-*]` citations.
 */
export function AcademicProse({
  content,
  idPrefix = 'prose',
  onClickSliceCitation,
}: {
  content: string;
  idPrefix?: string;
  onClickSliceCitation?: (sliceId: string) => void;
}) {
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className="space-y-3.5 text-[16px] leading-[1.72] text-[#1D2530]">
      {blocks.map((block, idx) => {
        if (block.type === 'heading') {
          const HeadingTag = block.level && block.level <= 2 ? 'h3' : 'h4';
          return (
            <HeadingTag
              key={`${idPrefix}-h-${idx}`}
              className="text-[17px] font-semibold text-[#1D2530] pt-2"
            >
              <InlineAcademicText
                text={block.content}
                onClickSliceCitation={onClickSliceCitation}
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
            />
          );
        }
        if (block.type === 'list' && block.items) {
          return (
            <ul
              key={`${idPrefix}-l-${idx}`}
              className="list-disc pl-5 space-y-1.5 text-[15.5px] leading-[1.68] text-[#1D2530]"
            >
              {block.items.map((item, iIdx) => (
                <li key={`${idPrefix}-li-${idx}-${iIdx}`}>
                  <InlineAcademicText
                    text={item}
                    onClickSliceCitation={onClickSliceCitation}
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
              className="border-l-2 border-[#2C5877] pl-3.5 py-0.5 text-[15px] leading-[1.68] text-[#3D4654] italic"
            >
              <InlineAcademicText
                text={block.content}
                onClickSliceCitation={onClickSliceCitation}
              />
            </blockquote>
          );
        }
        return (
          <p key={`${idPrefix}-p-${idx}`} className="m-0">
            <InlineAcademicText
              text={block.content}
              onClickSliceCitation={onClickSliceCitation}
            />
          </p>
        );
      })}
    </div>
  );
}

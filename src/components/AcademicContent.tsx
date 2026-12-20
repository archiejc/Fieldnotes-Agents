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

export interface GraphRefLookupItem {
  id: string;
  kind: 'node' | 'edge';
  label: string;
  shortLabel?: string;
  isTension?: boolean;
  tooltip?: string;
}

const KATEX_OPTS = { throwOnError: true, strict: 'ignore', trust: false, output: 'htmlAndMathml' } as const;

export function isValidLatex(latex: string, displayMode = false): boolean {
  const trimmed = latex.trim();
  if (!trimmed) return false;
  try {
    katex.renderToString(trimmed, { ...KATEX_OPTS, displayMode });
    return true;
  } catch {
    return false;
  }
}

export function renderLatexToHtml(latex: string, displayMode = false): string {
  const trimmed = latex.trim();
  if (!trimmed) return '';
  try {
    return katex.renderToString(trimmed, { ...KATEX_OPTS, displayMode });
  } catch {
    return trimmed.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}

export function splitMathSegments(input: string): MathSegment[] {
  if (!input) return [];
  const segments: MathSegment[] = [];
  let cursor = 0;
  let textBuf = '';
  const flush = () => {
    if (!textBuf) return;
    segments.push({ type: 'text', value: textBuf });
    textBuf = '';
  };
  const tryDelimited = (open: string, close: string, type: 'display_math' | 'inline_math', singleLine: boolean): boolean => {
    if (!input.startsWith(open, cursor)) return false;
    const closeIdx = input.indexOf(close, cursor + open.length);
    if (closeIdx === -1) return false;
    const raw = input.slice(cursor + open.length, closeIdx);
    if (singleLine && raw.includes('\n')) return false;
    const inner = raw.trim();
    if (!inner) return false;
    flush();
    segments.push({ type, value: inner });
    cursor = closeIdx + close.length;
    return true;
  };

  while (cursor < input.length) {
    if (input[cursor] === '\\' && input[cursor + 1] === '$') {
      textBuf += '$';
      cursor += 2;
      continue;
    }
    if (
      tryDelimited('\\[', '\\]', 'display_math', false) ||
      tryDelimited('\\(', '\\)', 'inline_math', true) ||
      tryDelimited('$$', '$$', 'display_math', false)
    ) continue;

    if (input[cursor] === '$' && input[cursor + 1] !== '$') {
      let idx = cursor + 1;
      let found = -1;
      while (idx < input.length) {
        if (input[idx] === '\\' && input[idx + 1] === '$') {
          idx += 2;
          continue;
        }
        if (input[idx] === '\n') break;
        if (input[idx] === '$') {
          found = idx;
          break;
        }
        idx += 1;
      }
      if (found > cursor + 1) {
        const inner = input.slice(cursor + 1, found);
        const isCurrency = /^\d[\d,.]*(\s|$)/.test(inner.trim()) && !/[\\^_{}=+\-*/()a-zA-Z]/.test(inner.replace(/[,\d.\s]/g, ''));
        if (inner.trim() && !inner.startsWith(' ') && !inner.endsWith(' ') && !isCurrency) {
          flush();
          segments.push({ type: 'inline_math', value: inner.trim() });
          cursor = found + 1;
          continue;
        }
      }
    }
    textBuf += input[cursor];
    cursor += 1;
  }
  flush();
  return segments;
}

export function parseMarkdownTable(markdown: string): ParsedMarkdownTable | null {
  const lines = markdown.split(/\r?\n/).map((l) => l.trim()).filter((l) => /(?<!\\)\|/.test(l));
  if (lines.length < 2) return null;
  const parseRow = (line: string) =>
    line.replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
  const headers = parseRow(lines[0]!);
  if (headers.length === 0) return null;
  const bodyLines = parseRow(lines[1]!).every((c) => /^:?-{2,}:?$/.test(c)) ? lines.slice(2) : lines.slice(1);
  if (bodyLines.length === 0) return null;
  return {
    headers,
    rows: bodyLines.map((line) => {
      const cells = parseRow(line);
      while (cells.length < headers.length) cells.push('');
      return cells.slice(0, headers.length);
    }),
  };
}

const resolveGraphRef = (refs: ReadonlyMap<string, GraphRefLookupItem> | undefined, rawId: string) =>
  refs && refs.size > 0 ? (refs.get(rawId) ?? refs.get(rawId.toLowerCase())) : undefined;

export function extractInlineGraphRefIds(
  text: string,
  graphRefs: ReadonlyMap<string, GraphRefLookupItem> | undefined,
): { nodeIds: string[]; edgeIds: string[] } {
  const nodeIds: string[] = [];
  const edgeIds: string[] = [];
  if (!text || !graphRefs || graphRefs.size === 0) return { nodeIds, edgeIds };
  const seenN = new Set<string>(), seenE = new Set<string>();
  for (const m of text.matchAll(/(?<![A-Za-z0-9_/-])((?:node|rel|REL)-[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g)) {
    const item = m[1] ? resolveGraphRef(graphRefs, m[1]) : undefined;
    if (!item) continue;
    const [seen, list] = item.kind === 'node' ? [seenN, nodeIds] : [seenE, edgeIds];
    if (!seen.has(item.id)) {
      seen.add(item.id);
      list.push(item.id);
    }
  }
  return { nodeIds, edgeIds };
}

function renderCitationChip(
  rawId: string,
  key: string,
  onClickSliceCitation?: (sliceId: string) => void,
  graphRefs?: ReadonlyMap<string, GraphRefLookupItem>,
  onClickGraphRef?: (itemId: string) => void,
  isEn = false,
): React.ReactNode | null {
  if (/^(?:SLC|SL)-[A-Za-z0-9_-]+$/.test(rawId)) {
    const label = formatExcerptChipLabel(rawId, isEn);
    const cls = 'inline mx-0.5 px-1.5 py-0.5 rounded-[4px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] text-[0.86em] font-medium tabular-nums align-baseline';
    return onClickSliceCitation ? (
      <button key={key} type="button" onClick={() => onClickSliceCitation(rawId)} data-testid={`report-slice-citation-${rawId}`} title={isEn ? `Jump to ${label}` : `跳转到原文${label}`} className={`${cls} hover:bg-[var(--accent-border)]/70 transition-colors cursor-pointer`}>
        {label}
      </button>
    ) : <span key={key} className={cls}>{label}</span>;
  }

  const refItem = resolveGraphRef(graphRefs, rawId);
  if (!refItem) return null;
  const label = refItem.shortLabel ?? refItem.label;
  const isTension = refItem.kind === 'edge' && Boolean(refItem.isTension);
  const style: React.CSSProperties = {
    display: 'inline',
    background: isTension ? 'transparent' : 'var(--inline-cite-bg)',
    border: 0,
    borderBottom: `1px solid ${isTension ? 'var(--tension)' : 'var(--inline-cite-border)'}`,
    color: isTension ? 'var(--tension-text)' : 'var(--accent-text)',
    padding: '0 3px 1px',
    borderRadius: '2px',
  };
  const inner = (
    <>
      <span data-testid={refItem.kind === 'node' ? `report-node-citation-${refItem.id}` : `report-edge-citation-${refItem.id}`}>{label}</span>
      <sup aria-hidden="true" className="text-[9.5px] leading-none ml-0.5">↗</sup>
    </>
  );
  const title = refItem.tooltip ?? `${refItem.label} (${refItem.id})`;
  return onClickGraphRef ? (
    <button key={key} type="button" onClick={() => onClickGraphRef(refItem.id)} data-testid={`synthesis-inline-cite-${refItem.id}`} title={title} style={style} className="inline mx-0.5 font-medium transition-colors cursor-pointer align-baseline hover:bg-[var(--accent-tint)]">
      {inner}
    </button>
  ) : (
    <span key={key} data-testid={`synthesis-inline-cite-${refItem.id}`} title={title} style={style} className="inline mx-0.5 font-medium align-baseline">{inner}</span>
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

  return value.split(tokenRe).map((part, pIdx) => {
    if (!part) return null;
    const bracket = part.match(/^\[((?:SLC|SL|node|rel|REL)-[A-Za-z0-9_-]+)\]$/);
    if (bracket) {
      return renderCitationChip(bracket[1]!, `${keyPrefix}-bc-${pIdx}`, onClickSliceCitation, graphRefs, onClickGraphRef, isEn)
        ?? <React.Fragment key={`${keyPrefix}-p-${pIdx}`}>{part}</React.Fragment>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const inner = part.slice(1, -1);
      return renderCitationChip(inner.trim(), `${keyPrefix}-cc-${pIdx}`, onClickSliceCitation, graphRefs, onClickGraphRef, isEn)
        ?? <code key={`${keyPrefix}-c-${pIdx}`} className="px-1 py-0.5 rounded-[4px] bg-[var(--subtle)] text-[var(--ink)] font-mono text-[0.9em]">{inner}</code>;
    }
    if (allowBold && part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={`${keyPrefix}-b-${pIdx}`} className="font-semibold text-[var(--ink)]">
          {renderInlinePlainSegment(part.slice(2, -2), `${keyPrefix}-bi-${pIdx}`, onClickSliceCitation, graphRefs, onClickGraphRef, false, isEn)}
        </strong>
      );
    }
    if (/^(?:node|rel|REL)-[A-Za-z0-9_-]+$/.test(part)) {
      const chip = renderCitationChip(part, `${keyPrefix}-gc-${pIdx}`, onClickSliceCitation, graphRefs, onClickGraphRef, isEn);
      if (chip) return chip;
    }
    return <React.Fragment key={`${keyPrefix}-p-${pIdx}`}>{part}</React.Fragment>;
  });
}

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
  const isEn = useLocale().locale === 'en';
  return (
    <>
      {splitMathSegments(text).map((seg, idx) =>
        seg.type === 'display_math' ? (
          <span key={`dm-${idx}`} className="block my-2 overflow-x-auto fn-scroll py-1" dangerouslySetInnerHTML={{ __html: renderLatexToHtml(seg.value, true) }} />
        ) : seg.type === 'inline_math' ? (
          <span key={`im-${idx}`} className="inline-block align-baseline mx-0.5" dangerouslySetInnerHTML={{ __html: renderLatexToHtml(seg.value, false) }} />
        ) : (
          <React.Fragment key={`txt-${idx}`}>
            {renderInlinePlainSegment(seg.value, `seg-${idx}`, onClickSliceCitation, graphRefs, onClickGraphRef, true, isEn)}
          </React.Fragment>
        ),
      )}
    </>
  );
}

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
  const isEn = useLocale().locale === 'en';
  const [localShow, setLocalShow] = useState(false);
  const show = controlledShowSource !== undefined ? controlledShowSource : localShow;
  const toggle = () => (onToggleSource ? onToggleSource() : setLocalShow((v) => !v));

  return (
    <div data-testid={testId ?? `slice-formula-${id}`} className="relative rounded-[8px] bg-[var(--subtle)] border border-[var(--border)] py-[28px] px-[24px] overflow-x-auto fn-scroll">
      {!hideInlineToggle && (
        <button
          type="button"
          onClick={toggle}
          data-testid={`toggle-latex-source-${id}`}
          aria-pressed={show}
          className="absolute top-2.5 right-3 h-[26px] px-2.5 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
        >
          <Code2 className="w-3 h-3" aria-hidden="true" />
          {show ? (isEn ? 'Rendered Math' : '查看渲染公式') : (isEn ? 'Raw LaTeX' : '查看 LaTeX')}
        </button>
      )}
      {show ? (
        <pre data-testid={`latex-source-${id}`} className="m-0 font-mono text-[13.5px] leading-[1.65] text-[var(--ink)] whitespace-pre-wrap break-all text-left">{latex}</pre>
      ) : (
        <div className="w-full flex justify-center text-center text-[var(--ink)] text-[16px] leading-relaxed" dangerouslySetInnerHTML={{ __html: renderLatexToHtml(latex, displayMode) }} />
      )}
    </div>
  );
}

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
    return <pre data-testid={testId} className="overflow-x-auto fn-scroll rounded-[8px] bg-[var(--subtle)] border border-[var(--border)] p-4 font-mono text-[13px] leading-[1.6] text-[var(--ink)] whitespace-pre-wrap">{markdown}</pre>;
  }
  const inline = { onClickSliceCitation, graphRefs, onClickGraphRef };
  return (
    <div data-testid={testId} className="w-full overflow-x-auto fn-scroll">
      <table className="fn-academic-table">
        <thead><tr>{parsed.headers.map((h, i) => <th key={`th-${i}`}><InlineAcademicText text={h} {...inline} /></th>)}</tr></thead>
        <tbody>{parsed.rows.map((cells, r) => <tr key={`tr-${r}`}>{cells.map((c, ci) => <td key={`td-${r}-${ci}`}><InlineAcademicText text={c} {...inline} /></td>)}</tr>)}</tbody>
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

    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const close = trimmed.startsWith('\\[') ? '\\]' : '$$';
      if (trimmed.length > 4 && trimmed.endsWith(close)) {
        blocks.push({ type: 'formula', content: trimmed.slice(2, -2).trim() });
        i += 1;
        continue;
      }
      const math = [trimmed.slice(2)];
      i += 1;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trim().endsWith(close)) {
          math.push(l.trim().slice(0, -2));
          i += 1;
          break;
        }
        math.push(l);
        i += 1;
      }
      blocks.push({ type: 'formula', content: math.join('\n').trim() });
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1]!.length, content: heading[2]!.trim() });
      i += 1;
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1]!.trim()) && lines[i + 1]!.includes('-')) {
      const table = [raw];
      i += 1;
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        table.push(lines[i]!);
        i += 1;
      }
      blocks.push({ type: 'table', content: table.join('\n') });
      continue;
    }

    if (/^([-*+]|\d+\.)\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^([-*+]|\d+\.)\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^([-*+]|\d+\.)\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', content: '', items });
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quote.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', content: quote.join(' ') });
      continue;
    }

    const para = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,4}\s+|\$\$|\\\[|>|[-*+]\s+|\d+\.\s+)/.test(lines[i]!.trim()) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1]!.trim()))
    ) {
      para.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', content: para.join(' ') });
  }
  return blocks;
}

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
  const inline = { onClickSliceCitation, graphRefs, onClickGraphRef };
  return (
    <div className="space-y-4 text-[15.5px] md:text-[16px] leading-[1.88] text-[var(--ink-body)]">
      {parseMarkdownBlocks(content).map((b, idx) => {
        if (b.type === 'heading') {
          const Tag = b.level && b.level <= 2 ? 'h3' : 'h4';
          return <Tag key={`${idPrefix}-h-${idx}`} className="text-[17px] font-semibold text-[var(--ink)] pt-2"><InlineAcademicText text={b.content} {...inline} /></Tag>;
        }
        if (b.type === 'formula') return <FormulaBlock key={`${idPrefix}-f-${idx}`} id={`${idPrefix}-formula-${idx}`} latex={b.content} displayMode />;
        if (b.type === 'table') return <AcademicMarkdownTable key={`${idPrefix}-t-${idx}`} markdown={b.content} {...inline} />;
        if (b.type === 'list' && b.items) {
          return (
            <ul key={`${idPrefix}-l-${idx}`} className="list-disc pl-5 space-y-1.5 text-[15.5px] md:text-[16px] leading-[1.88] text-[var(--ink-body)]">
              {b.items.map((item, i) => <li key={`${idPrefix}-li-${idx}-${i}`}><InlineAcademicText text={item} {...inline} /></li>)}
            </ul>
          );
        }
        if (b.type === 'blockquote') {
          return (
            <blockquote key={`${idPrefix}-q-${idx}`} className="font-serif border-l-2 border-[var(--accent)] bg-transparent pl-4 py-0.5 text-[15.5px] leading-[1.8] text-[var(--ink-secondary)]">
              <InlineAcademicText text={b.content} {...inline} />
            </blockquote>
          );
        }
        return <p key={`${idPrefix}-p-${idx}`} className="m-0"><InlineAcademicText text={b.content} {...inline} /></p>;
      })}
    </div>
  );
}

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, TomlDate } from 'smol-toml';

/** Atomically writes `content` to `filePath` via a same-directory temp file + rename. */
export async function writeFileAtomic(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode });
    await fs.chmod(tmpPath, mode).catch(() => undefined);
    await fs.rename(tmpPath, filePath);
    await fs.chmod(filePath, mode).catch(() => undefined);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

const stripBomCheckNul = (raw: string, kind: string, filePath: string): string => {
  if (raw.includes('\0')) throw new Error(`Invalid NUL byte detected in ${kind} file: ${filePath}`);
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
};
const skipToEol = (s: string, i: number, end = s.length): number => {
  while (i < end && s[i] !== '\n') i += 1;
  return i;
};
const readTextOrEmpty = async (filePath: string): Promise<string | null> => {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw err;
  }
};
/** Strips `//` and `/* *\/` comments plus trailing commas outside JSON strings. */
function stripJsoncCommentsAndTrailingCommas(input: string, filePath: string): string {
  const withoutComments: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      withoutComments.push(ch);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments.push(ch);
    } else if (ch === '/' && input[i + 1] === '/') {
      i = skipToEol(input, i + 2);
      if (i < input.length) withoutComments.push('\n');
    } else if (ch === '/' && input[i + 1] === '*') {
      const closeIdx = input.indexOf('*/', i + 2);
      if (closeIdx === -1) throw new SyntaxError(`Unterminated block comment in JSONC config file: ${filePath}`);
      for (const bch of input.slice(i + 2, closeIdx)) if (bch === '\n') withoutComments.push('\n');
      withoutComments.push(' ');
      i = closeIdx + 1;
    } else {
      withoutComments.push(ch);
    }
  }
  if (inString) throw new SyntaxError(`Unterminated string literal in JSONC config file: ${filePath}`);

  const stripped = withoutComments.join('');
  if (!stripped.trim()) return '';
  let out = '';
  let lastNonWs = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        lastNonWs = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let nextIdx = i + 1;
      while (nextIdx < stripped.length && /\s/.test(stripped[nextIdx]!)) nextIdx += 1;
      const next = stripped[nextIdx] ?? '';
      if (lastNonWs && !'{[,:'.includes(lastNonWs) && (next === '}' || next === ']')) continue;
    }
    out += ch;
    if (!/\s/.test(ch)) lastNonWs = ch;
  }
  return out;
}

/** Losslessly parses JSON/JSONC expecting a top-level plain object; never masks syntax errors. */
export function parseJsoncObjectOrThrow(raw: string, filePath: string): Record<string, unknown> {
  const clean = stripBomCheckNul(raw, 'JSON/JSONC', filePath);
  if (!clean.trim()) return {};
  const sanitized = stripJsoncCommentsAndTrailingCommas(clean, filePath);
  if (!sanitized.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(sanitized);
  } catch (err) {
    throw new Error(`Refusing to overwrite invalid JSON/JSONC config (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Refusing to overwrite JSON/JSONC config (${filePath}): top-level value must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof TomlDate));

export async function mergeMcpJsonConfigFile(
  filePath: string,
  patch: Record<string, unknown>,
  opts: { dryRun?: boolean; onDryRun?: (targetPath: string) => void } = {},
): Promise<Record<string, unknown>> {
  const raw = await readTextOrEmpty(filePath);
  const current = raw === null ? {} : parseJsoncObjectOrThrow(raw, filePath);
  const next: Record<string, unknown> = { ...current };
  for (const [key, val] of Object.entries(patch)) {
    const existing = current[key];
    if (isPlainObject(val)) {
      if (existing !== undefined && !isPlainObject(existing)) {
        throw new Error(`Refusing to overwrite config (${filePath}): existing "${key}" field is not an object.`);
      }
      next[key] = { ...(isPlainObject(existing) ? existing : {}), ...val };
    } else if (Array.isArray(val) && Array.isArray(existing)) {
      next[key] = [...existing, ...val.filter((item) => !existing.includes(item))];
    } else {
      next[key] = val;
    }
  }
  if (opts.dryRun) {
    opts.onDryRun?.(filePath);
    return next;
  }
  await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  return next;
}

/** Validates TOML v1.0 syntax using `smol-toml` and returns the parsed object tree. */
export function validateTomlSyntaxOrThrow(raw: string, filePath: string): Record<string, unknown> {
  const clean = stripBomCheckNul(raw, 'TOML', filePath);
  if (!clean.trim()) return {};
  try {
    return parseToml(clean) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Refusing to overwrite invalid TOML config (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface ScannedTomlTable {
  headerLineStart: number;
  endOffset: number;
  ownEndOffset: number;
  isArrayOfTables: boolean;
  segments: string[];
}

const skipHorizontalSpace = (source: string, idx: number, end = source.length): number => {
  let cursor = idx;
  while (cursor < end && (source[cursor] === ' ' || source[cursor] === '\t')) cursor += 1;
  return cursor;
};

function decodeTomlQuotedKeySegment(rawQuoted: string): string {
  const keys = Object.keys(parseToml(`${rawQuoted} = 1`) as Record<string, unknown>);
  if (keys.length !== 1) throw new Error(`Malformed TOML quoted table key segment: ${rawQuoted}`);
  return keys[0]!;
}

/** Advances past a TOML basic/literal string (single- or multi-line). Returns null if not a quote. */
function skipTomlStringAt(source: string, i: number, end: number): number | null {
  const ch = source[i];
  if (ch !== '"' && ch !== "'") return null;
  const isBasic = ch === '"';
  const isTriple = i + 2 < end && source[i + 1] === ch && source[i + 2] === ch;
  let cursor = i + (isTriple ? 3 : 1);
  while (cursor < end) {
    if (isBasic && source[cursor] === '\\') {
      cursor += cursor + 1 < end ? 2 : 1;
      continue;
    }
    if (!isTriple) {
      if (source[cursor] === ch) return cursor + 1;
    } else if (cursor + 2 < end && source[cursor] === ch && source[cursor + 1] === ch && source[cursor + 2] === ch) {
      let run = 3;
      while (run < 5 && cursor + run < end && source[cursor + run] === ch) run += 1;
      return cursor + run;
    }
    cursor += 1;
  }
  return end;
}

interface TomlDepth { array: number; inline: number }
function stepTomlDepth(ch: string, depth: TomlDepth): void {
  if (ch === '[') depth.array += 1;
  else if (ch === ']' && depth.array > 0) depth.array -= 1;
  else if (ch === '{') depth.inline += 1;
  else if (ch === '}' && depth.inline > 0) depth.inline -= 1;
}

/** Reads a TOML dotted key starting at `start` up to `end`. */
function readDottedTomlKey(source: string, start: number, end: number, strict: boolean) {
  const segments: string[] = [];
  let cursor = start;
  while (cursor < end) {
    cursor = skipHorizontalSpace(source, cursor, end);
    const ch = source[cursor];
    if (ch === '"') {
      const segStart = cursor++;
      let escaped = false;
      let closed = false;
      while (cursor < end) {
        const c = source[cursor++]!;
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) {
        if (strict) throw new Error('Unterminated double-quoted TOML table key.');
        return { segments, nextOffset: cursor, valid: false };
      }
      segments.push(decodeTomlQuotedKeySegment(source.slice(segStart, cursor)));
    } else if (ch === "'") {
      const closeIdx = source.indexOf("'", cursor + 1);
      if (closeIdx === -1 || closeIdx >= end) {
        if (strict) throw new Error('Unterminated single-quoted TOML table key.');
        return { segments, nextOffset: cursor, valid: false };
      }
      segments.push(source.slice(cursor + 1, closeIdx));
      cursor = closeIdx + 1;
    } else {
      const segStart = cursor;
      while (cursor < end && /[A-Za-z0-9_-]/.test(source[cursor]!)) cursor += 1;
      if (cursor === segStart) {
        if (strict) throw new Error(`Invalid TOML table header segment near offset ${segStart}.`);
        return { segments, nextOffset: cursor, valid: false };
      }
      segments.push(source.slice(segStart, cursor));
    }
    cursor = skipHorizontalSpace(source, cursor, end);
    if (cursor < end && source[cursor] === '.') cursor += 1;
    else break;
  }
  return { segments, nextOffset: cursor, valid: true };
}

function parseTopLevelTableHeaderAt(source: string, bracketOffset: number) {
  const isArrayOfTables = source[bracketOffset + 1] === '[';
  const key = readDottedTomlKey(source, bracketOffset + (isArrayOfTables ? 2 : 1), source.length, true);
  let cursor = skipHorizontalSpace(source, key.nextOffset);
  if (isArrayOfTables) {
    if (source[cursor] !== ']' || source[cursor + 1] !== ']') throw new Error('Unclosed TOML array-of-tables header "]]".');
    cursor += 2;
  } else {
    if (source[cursor] !== ']') throw new Error('Unclosed TOML table header "]".');
    cursor += 1;
  }
  cursor = skipHorizontalSpace(source, cursor);
  if (source[cursor] === '#') cursor = skipToEol(source, cursor);
  else {
    if (source[cursor] === '\r') cursor += 1;
    if (cursor < source.length && source[cursor] !== '\n') throw new Error('Unexpected trailing tokens after TOML table header.');
  }
  return { isArrayOfTables, segments: key.segments, nextOffset: cursor };
}

/** Lexical scanner for top-level TOML `[table]` and `[[array.of.tables]]` headers. */
export function scanTopLevelTomlTables(source: string): ScannedTomlTable[] {
  const tables: ScannedTomlTable[] = [];
  const n = source.length;
  const depth: TomlDepth = { array: 0, inline: 0 };
  let i = 0;
  let currentLineStart = 0;
  let atLineStart = true;
  let lineHasContent = false;

  while (i < n) {
    const ch = source[i]!;
    if (ch === '\n') {
      if (tables.length && lineHasContent && depth.array === 0 && depth.inline === 0) tables[tables.length - 1]!.ownEndOffset = i + 1;
      i += 1;
      currentLineStart = i;
      atLineStart = true;
      lineHasContent = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      atLineStart = false;
      i = skipToEol(source, i, n);
      continue;
    }
    const strEnd = skipTomlStringAt(source, i, n);
    if (strEnd !== null) {
      atLineStart = false;
      lineHasContent = true;
      i = strEnd;
      continue;
    }
    if (atLineStart && depth.array === 0 && depth.inline === 0 && ch === '[') {
      const header = parseTopLevelTableHeaderAt(source, i);
      tables.push({
        headerLineStart: currentLineStart,
        endOffset: n,
        ownEndOffset: header.nextOffset < n && source[header.nextOffset] === '\n' ? header.nextOffset + 1 : header.nextOffset,
        isArrayOfTables: header.isArrayOfTables,
        segments: header.segments,
      });
      atLineStart = false;
      lineHasContent = false;
      i = header.nextOffset;
      continue;
    }
    atLineStart = false;
    lineHasContent = true;
    stepTomlDepth(ch, depth);
    i += 1;
  }
  if (tables.length && lineHasContent && depth.array === 0 && depth.inline === 0) tables[tables.length - 1]!.ownEndOffset = n;
  for (let idx = 0; idx < tables.length - 1; idx += 1) tables[idx]!.endOffset = tables[idx + 1]!.headerLineStart;
  return tables;
}

function normalizeTomlValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof TomlDate || value instanceof Date) return `date:${value.toISOString()}`;
  if (Array.isArray(value)) return value.map(normalizeTomlValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = normalizeTomlValue((value as Record<string, unknown>)[key]);
  return out;
}

function stripFieldnotesMcpSubtree(tree: Record<string, unknown>): Record<string, unknown> {
  const normalized = normalizeTomlValue(tree) as Record<string, unknown>;
  if (isPlainObject(normalized.mcp_servers)) {
    delete normalized.mcp_servers.fieldnotes;
    if (!Object.keys(normalized.mcp_servers).length) delete normalized.mcp_servers;
  }
  return normalized;
}

const isFieldnotesMcpTable = (table: ScannedTomlTable) =>
  !table.isArrayOfTables && table.segments.length >= 2 && table.segments[0] === 'mcp_servers' && table.segments[1] === 'fieldnotes';

function findInlineOrDottedFieldnotesRangesInSlice(
  source: string,
  rangeStart: number,
  rangeEnd: number,
  matchRoot: 'preamble' | 'mcp_servers',
  allowWholeMcpServersRemoval: boolean,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let i = rangeStart;
  let currentLineStart = rangeStart;
  while (i < rangeEnd) {
    while (i < rangeEnd && (source[i] === ' ' || source[i] === '\t' || source[i] === '\r')) i += 1;
    if (i >= rangeEnd) break;
    if (source[i] === '\n') {
      currentLineStart = ++i;
      continue;
    }
    if (source[i] === '#') {
      i = skipToEol(source, i, rangeEnd);
      if (i < rangeEnd && source[i] === '\n') currentLineStart = ++i;
      continue;
    }
    const stmtStart = currentLineStart;
    const key = readDottedTomlKey(source, i, rangeEnd, false);
    i = skipHorizontalSpace(source, key.nextOffset, rangeEnd);
    const keyValid = key.valid && i < rangeEnd && source[i++] === '=';
    const depth: TomlDepth = { array: 0, inline: 0 };
    let stmtEnd = rangeEnd;
    while (i < rangeEnd) {
      const ch = source[i]!;
      if (ch === '\n') {
        i += 1;
        if (depth.array === 0 && depth.inline === 0) {
          stmtEnd = i;
          currentLineStart = i;
          break;
        }
        continue;
      }
      if (ch === '#') {
        i = skipToEol(source, i, rangeEnd);
        continue;
      }
      const strEnd = skipTomlStringAt(source, i, rangeEnd);
      if (strEnd !== null) {
        i = strEnd;
        continue;
      }
      stepTomlDepth(ch, depth);
      i += 1;
    }
    if (keyValid) {
      const segs = key.segments;
      const matches = matchRoot === 'preamble'
        ? (segs.length >= 2 && segs[0] === 'mcp_servers' && segs[1] === 'fieldnotes') || (allowWholeMcpServersRemoval && segs.length === 1 && segs[0] === 'mcp_servers')
        : segs.length >= 1 && segs[0] === 'fieldnotes';
      if (matches) ranges.push({ start: stmtStart, end: stmtEnd });
    }
  }
  return ranges;
}

/** Updates or appends `[mcp_servers.fieldnotes]` in Codex `config.toml` with round-trip verification. */
export async function upsertValidatedCodexTomlFile(
  filePath: string,
  tomlSnippet: string,
  opts: { dryRun?: boolean; onDryRun?: (targetPath: string) => void; preserveExistingSection?: boolean } = {},
): Promise<'created' | 'updated' | 'skipped'> {
  const existing = (await readTextOrEmpty(filePath)) ?? '';

  const existingParsed = validateTomlSyntaxOrThrow(existing, filePath);
  const bom = existing.charCodeAt(0) === 0xfeff ? '\uFEFF' : '';
  const cleanExisting = bom ? existing.slice(1) : existing;
  const eol = cleanExisting.includes('\r\n') ? '\r\n' : '\n';
  const body = tomlSnippet.replace(/^(?:#[^\n]*\r?\n)+/, '').trim().replace(/\r?\n/g, eol);
  const snippetParsed = validateTomlSyntaxOrThrow(body, `${filePath}#snippet`);

  const tables = cleanExisting.trim() ? scanTopLevelTomlTables(cleanExisting) : [];
  const existingMcpServers = isPlainObject(existingParsed.mcp_servers) ? existingParsed.mcp_servers : undefined;
  const hasFieldnotesSection =
    tables.some(isFieldnotesMcpTable) ||
    Boolean(existingMcpServers && Object.prototype.hasOwnProperty.call(existingMcpServers, 'fieldnotes'));
  if (hasFieldnotesSection && opts.preserveExistingSection) return 'skipped';

  const fieldnotesRuns: Array<{ start: number; end: number }> = [];
  for (let idx = 0; idx < tables.length; idx += 1) {
    if (!isFieldnotesMcpTable(tables[idx]!)) continue;
    const startIdx = idx;
    while (idx + 1 < tables.length && isFieldnotesMcpTable(tables[idx + 1]!)) idx += 1;
    fieldnotesRuns.push({ start: tables[startIdx]!.headerLineStart, end: tables[idx]!.ownEndOffset });
  }

  const removals: Array<{ start: number; end: number }> = [];
  if (hasFieldnotesSection) {
    const allowWholeRemoval = Boolean(
      existingMcpServers && Object.keys(existingMcpServers).length === 1 && Object.prototype.hasOwnProperty.call(existingMcpServers, 'fieldnotes'),
    );
    removals.push(...findInlineOrDottedFieldnotesRangesInSlice(cleanExisting, 0, tables.length ? tables[0]!.headerLineStart : cleanExisting.length, 'preamble', allowWholeRemoval));
    for (const table of tables) {
      if (!table.isArrayOfTables && table.segments.length === 1 && table.segments[0] === 'mcp_servers') {
        const nlIdx = cleanExisting.indexOf('\n', table.headerLineStart);
        const start = nlIdx === -1 ? table.ownEndOffset : Math.min(nlIdx + 1, table.ownEndOffset);
        removals.push(...findInlineOrDottedFieldnotesRangesInSlice(cleanExisting, start, table.ownEndOffset, 'mcp_servers', false));
      }
    }
  }

  let next: string;
  if (fieldnotesRuns.length) {
    const edits = [
      { ...fieldnotesRuns[0]!, replacement: `${body}${eol}` },
      ...fieldnotesRuns.slice(1).map((r) => ({ ...r, replacement: '' })),
      ...removals.map((r) => ({ ...r, replacement: '' })),
    ].sort((a, b) => b.start - a.start);
    let working = cleanExisting;
    for (const e of edits) working = working.slice(0, e.start) + e.replacement + working.slice(e.end);
    next = `${bom}${working}`;
  } else {
    let working = cleanExisting;
    for (const r of [...removals].sort((a, b) => b.start - a.start)) working = working.slice(0, r.start) + working.slice(r.end);
    const sep = working.endsWith('\r\n\r\n') || working.endsWith('\n\n') ? '' : working.endsWith('\r\n') || working.endsWith('\n') ? eol : `${eol}${eol}`;
    next = !working.trim() ? `${bom}${body}${eol}` : `${bom}${working}${sep}${body}${eol}`;
  }

  const nextParsed = validateTomlSyntaxOrThrow(next, filePath);
  const expectedFn = normalizeTomlValue(isPlainObject(snippetParsed.mcp_servers) ? snippetParsed.mcp_servers.fieldnotes : undefined);
  const actualFn = normalizeTomlValue(isPlainObject(nextParsed.mcp_servers) ? nextParsed.mcp_servers.fieldnotes : undefined);
  if (!isDeepStrictEqual(actualFn, expectedFn)) {
    throw new Error(`Refusing to write Codex TOML config (${filePath}): round-trip check failed for [mcp_servers.fieldnotes].`);
  }
  if (!isDeepStrictEqual(stripFieldnotesMcpSubtree(nextParsed), stripFieldnotesMcpSubtree(existingParsed))) {
    throw new Error(`Refusing to write Codex TOML config (${filePath}): round-trip check detected unintended modification to existing sections.`);
  }
  if (opts.dryRun) {
    opts.onDryRun?.(filePath);
    return hasFieldnotesSection ? 'updated' : 'created';
  }
  await writeFileAtomic(filePath, next, 0o600);
  return hasFieldnotesSection ? 'updated' : 'created';
}

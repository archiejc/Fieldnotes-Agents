import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml, TomlDate } from 'smol-toml';

/**
 * Atomically writes `content` to `filePath` via a same-directory temp file + rename.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );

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

function stripJsoncComments(input: string, filePath: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      if (i < input.length && input[i] === '\n') {
        out += '\n';
      }
      continue;
    }

    if (ch === '/' && input[i + 1] === '*') {
      const closeIdx = input.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        throw new SyntaxError(
          `Unterminated block comment in JSONC config file: ${filePath}`,
        );
      }
      const blockBody = input.slice(i + 2, closeIdx);
      for (let j = 0; j < blockBody.length; j += 1) {
        if (blockBody[j] === '\n') {
          out += '\n';
        }
      }
      out += ' ';
      i = closeIdx + 1;
      continue;
    }

    out += ch;
  }

  if (inString) {
    throw new SyntaxError(
      `Unterminated string literal in JSONC config file: ${filePath}`,
    );
  }

  return out;
}

function stripTrailingCommasOutsideStrings(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let lastNonWs = '';

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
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
      while (nextIdx < input.length && /\s/.test(input[nextIdx]!)) {
        nextIdx += 1;
      }
      const nextNonWs = nextIdx < input.length ? input[nextIdx]! : '';
      const prevWasValueEnd =
        lastNonWs !== '' &&
        lastNonWs !== '{' &&
        lastNonWs !== '[' &&
        lastNonWs !== ',' &&
        lastNonWs !== ':';
      if (prevWasValueEnd && (nextNonWs === '}' || nextNonWs === ']')) {
        continue;
      }
    }

    out += ch;
    if (!/\s/.test(ch)) {
      lastNonWs = ch;
    }
  }

  return out;
}

/**
 * Losslessly parses JSON or JSONC (`//` comments, `/* * /` block comments, trailing commas)
 * expecting a top-level plain object.
 * - Whitespace-only input yields `{}`.
 * - Never masks syntax errors or non-object roots; throws descriptively so caller never overwrites corrupt user configs.
 */
export function parseJsoncObjectOrThrow(
  raw: string,
  filePath: string,
): Record<string, unknown> {
  if (raw.includes('\0')) {
    throw new Error(`Invalid NUL byte detected in JSON/JSONC file: ${filePath}`);
  }
  const cleanBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (cleanBom.trim() === '') {
    return {};
  }

  const withoutComments = stripJsoncComments(cleanBom, filePath);
  if (withoutComments.trim() === '') {
    return {};
  }
  const withoutTrailingCommas = stripTrailingCommasOutsideStrings(withoutComments);

  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutTrailingCommas);
  } catch (err) {
    throw new Error(
      `Refusing to overwrite invalid JSON/JSONC config (${filePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite JSON/JSONC config (${filePath}): top-level value must be a JSON object.`,
    );
  }

  return parsed as Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !(value instanceof TomlDate),
  );
}

export async function mergeMcpJsonConfigFile(
  filePath: string,
  patch: Record<string, unknown>,
  opts: { dryRun?: boolean; onDryRun?: (targetPath: string) => void } = {},
): Promise<Record<string, unknown>> {
  let current: Record<string, unknown> = {};
  let fileExisted = false;

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    fileExisted = true;
    current = parseJsoncObjectOrThrow(raw, filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const next: Record<string, unknown> = { ...current };
  for (const [key, val] of Object.entries(patch)) {
    if (isPlainObject(val)) {
      const existingVal = current[key];
      if (existingVal !== undefined && !isPlainObject(existingVal)) {
        throw new Error(
          `Refusing to overwrite config (${filePath}): existing "${key}" field is not an object.`,
        );
      }
      next[key] = {
        ...(isPlainObject(existingVal) ? existingVal : {}),
        ...val,
      };
    } else if (Array.isArray(val) && Array.isArray(current[key])) {
      const merged = [...(current[key] as unknown[])];
      for (const item of val) {
        if (!merged.includes(item)) merged.push(item);
      }
      next[key] = merged;
    } else {
      next[key] = val;
    }
  }

  if (opts.dryRun) {
    opts.onDryRun?.(filePath);
    return next;
  }

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (fileExisted) {
    // Keep file untouched only on parse error; normal update replaces atomically.
    await writeFileAtomic(filePath, serialized, 0o600);
  } else {
    await writeFileAtomic(filePath, serialized, 0o600);
  }
  return next;
}

/**
 * Validates TOML v1.0 syntax using `smol-toml` before attempting any update
 * and returns the parsed object tree (or `{}` for empty/whitespace-only files).
 */
export function validateTomlSyntaxOrThrow(
  raw: string,
  filePath: string,
): Record<string, unknown> {
  if (raw.includes('\0')) {
    throw new Error(`Invalid NUL byte detected in TOML file: ${filePath}`);
  }
  const cleanBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!cleanBom.trim()) {
    return {};
  }

  try {
    return parseToml(cleanBom) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Refusing to overwrite invalid TOML config (${filePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export interface ScannedTomlTable {
  headerLineStart: number;
  endOffset: number;
  ownEndOffset: number;
  isArrayOfTables: boolean;
  segments: string[];
}

function skipHorizontalSpace(source: string, idx: number): number {
  let cursor = idx;
  while (
    cursor < source.length &&
    (source[cursor] === ' ' || source[cursor] === '\t')
  ) {
    cursor += 1;
  }
  return cursor;
}

function decodeTomlQuotedKeySegment(rawQuoted: string): string {
  const parsed = parseToml(`${rawQuoted} = 1`) as Record<string, unknown>;
  const keys = Object.keys(parsed);
  if (keys.length !== 1) {
    throw new Error(`Malformed TOML quoted table key segment: ${rawQuoted}`);
  }
  return keys[0]!;
}

function parseTopLevelTableHeaderAt(
  source: string,
  bracketOffset: number,
): {
  isArrayOfTables: boolean;
  segments: string[];
  nextOffset: number;
} {
  const isArrayOfTables = source[bracketOffset + 1] === '[';
  let cursor = bracketOffset + (isArrayOfTables ? 2 : 1);
  const segments: string[] = [];

  while (cursor < source.length) {
    cursor = skipHorizontalSpace(source, cursor);
    const ch = source[cursor];
    if (ch === '"') {
      const start = cursor;
      cursor += 1;
      let escaped = false;
      let closed = false;
      while (cursor < source.length) {
        const c = source[cursor]!;
        if (escaped) {
          escaped = false;
          cursor += 1;
          continue;
        }
        if (c === '\\') {
          escaped = true;
          cursor += 1;
          continue;
        }
        if (c === '"') {
          cursor += 1;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (!closed) {
        throw new Error('Unterminated double-quoted TOML table key.');
      }
      segments.push(decodeTomlQuotedKeySegment(source.slice(start, cursor)));
    } else if (ch === "'") {
      const start = cursor + 1;
      const closeIdx = source.indexOf("'", start);
      if (closeIdx === -1) {
        throw new Error('Unterminated single-quoted TOML table key.');
      }
      segments.push(source.slice(start, closeIdx));
      cursor = closeIdx + 1;
    } else {
      const start = cursor;
      while (
        cursor < source.length &&
        /[A-Za-z0-9_-]/.test(source[cursor]!)
      ) {
        cursor += 1;
      }
      if (cursor === start) {
        throw new Error(`Invalid TOML table header segment near offset ${start}.`);
      }
      segments.push(source.slice(start, cursor));
    }

    cursor = skipHorizontalSpace(source, cursor);
    if (source[cursor] === '.') {
      cursor += 1;
      continue;
    }
    break;
  }

  cursor = skipHorizontalSpace(source, cursor);
  if (isArrayOfTables) {
    if (source[cursor] !== ']' || source[cursor + 1] !== ']') {
      throw new Error('Unclosed TOML array-of-tables header "]]".');
    }
    cursor += 2;
  } else {
    if (source[cursor] !== ']') {
      throw new Error('Unclosed TOML table header "]".');
    }
    cursor += 1;
  }

  cursor = skipHorizontalSpace(source, cursor);
  if (source[cursor] === '#') {
    while (cursor < source.length && source[cursor] !== '\n') {
      cursor += 1;
    }
  } else {
    if (source[cursor] === '\r') cursor += 1;
    if (cursor < source.length && source[cursor] !== '\n') {
      throw new Error('Unexpected trailing tokens after TOML table header.');
    }
  }

  return {
    isArrayOfTables,
    segments,
    nextOffset: cursor,
  };
}

/**
 * Lexical scanner for top-level TOML `[table]` and `[[array.of.tables]]` headers.
 * Tracks multiline basic/literal strings, single-line strings, comments, multiline array depth,
 * inline table depth, and quoted path segments (e.g. `[projects."/p/[abc]"]`).
 */
export function scanTopLevelTomlTables(source: string): ScannedTomlTable[] {
  const tables: ScannedTomlTable[] = [];
  const n = source.length;
  let i = 0;
  let currentLineStart = 0;
  let atLineStart = true;
  let lineHasContent = false;
  let arrayDepth = 0;
  let inlineTableDepth = 0;

  while (i < n) {
    const ch = source[i]!;

    if (ch === '\n') {
      if (
        tables.length > 0 &&
        lineHasContent &&
        arrayDepth === 0 &&
        inlineTableDepth === 0
      ) {
        tables[tables.length - 1]!.ownEndOffset = i + 1;
      }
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
      while (i < n && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
      atLineStart = false;
      lineHasContent = true;
      i += 3;
      while (i < n) {
        if (source[i] === '\\') {
          i += i + 1 < n ? 2 : 1;
          continue;
        }
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          let run = 3;
          while (run < 5 && source[i + run] === '"') {
            run += 1;
          }
          i += run;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (source[i] === "'" && source[i + 1] === "'" && source[i + 2] === "'") {
      atLineStart = false;
      lineHasContent = true;
      i += 3;
      while (i < n) {
        if (source[i] === "'" && source[i + 1] === "'" && source[i + 2] === "'") {
          let run = 3;
          while (run < 5 && source[i + run] === "'") {
            run += 1;
          }
          i += run;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      atLineStart = false;
      lineHasContent = true;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += i + 1 < n ? 2 : 1;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      atLineStart = false;
      lineHasContent = true;
      i += 1;
      while (i < n) {
        if (source[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (
      atLineStart &&
      arrayDepth === 0 &&
      inlineTableDepth === 0 &&
      ch === '['
    ) {
      const header = parseTopLevelTableHeaderAt(source, i);
      const headerEndWithBreak =
        header.nextOffset < n && source[header.nextOffset] === '\n'
          ? header.nextOffset + 1
          : header.nextOffset;
      tables.push({
        headerLineStart: currentLineStart,
        endOffset: n,
        ownEndOffset: headerEndWithBreak,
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
    if (ch === '[') {
      arrayDepth += 1;
    } else if (ch === ']') {
      if (arrayDepth > 0) arrayDepth -= 1;
    } else if (ch === '{') {
      inlineTableDepth += 1;
    } else if (ch === '}') {
      if (inlineTableDepth > 0) inlineTableDepth -= 1;
    }
    i += 1;
  }

  if (
    tables.length > 0 &&
    lineHasContent &&
    arrayDepth === 0 &&
    inlineTableDepth === 0
  ) {
    tables[tables.length - 1]!.ownEndOffset = n;
  }

  for (let idx = 0; idx < tables.length - 1; idx += 1) {
    tables[idx]!.endOffset = tables[idx + 1]!.headerLineStart;
  }

  return tables;
}

function normalizeTomlValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof TomlDate || value instanceof Date) {
    return `date:${value.toISOString()}`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeTomlValue(item));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = normalizeTomlValue((value as Record<string, unknown>)[key]);
  }
  return out;
}

function stripFieldnotesMcpSubtree(
  tree: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = normalizeTomlValue(tree) as Record<string, unknown>;
  const mcpServers = normalized.mcp_servers;
  if (isPlainObject(mcpServers)) {
    if (Object.prototype.hasOwnProperty.call(mcpServers, 'fieldnotes')) {
      delete mcpServers.fieldnotes;
    }
    if (Object.keys(mcpServers).length === 0) {
      delete normalized.mcp_servers;
    }
  }
  return normalized;
}

function isFieldnotesMcpTable(table: ScannedTomlTable): boolean {
  return (
    !table.isArrayOfTables &&
    table.segments.length >= 2 &&
    table.segments[0] === 'mcp_servers' &&
    table.segments[1] === 'fieldnotes'
  );
}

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
    while (
      i < rangeEnd &&
      (source[i] === ' ' || source[i] === '\t' || source[i] === '\r')
    ) {
      i += 1;
    }
    if (i >= rangeEnd) {
      break;
    }
    if (source[i] === '\n') {
      i += 1;
      currentLineStart = i;
      continue;
    }
    if (source[i] === '#') {
      while (i < rangeEnd && source[i] !== '\n') {
        i += 1;
      }
      if (i < rangeEnd && source[i] === '\n') {
        i += 1;
        currentLineStart = i;
      }
      continue;
    }

    const stmtStart = currentLineStart;
    const segments: string[] = [];
    let keyValid = true;

    while (i < rangeEnd) {
      i = skipHorizontalSpace(source, i);
      const ch = source[i];
      if (ch === '"') {
        const start = i;
        i += 1;
        let escaped = false;
        let closed = false;
        while (i < rangeEnd) {
          const c = source[i]!;
          if (escaped) {
            escaped = false;
            i += 1;
            continue;
          }
          if (c === '\\') {
            escaped = true;
            i += 1;
            continue;
          }
          if (c === '"') {
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          keyValid = false;
          break;
        }
        segments.push(decodeTomlQuotedKeySegment(source.slice(start, i)));
      } else if (ch === "'") {
        const start = i + 1;
        const closeIdx = source.indexOf("'", start);
        if (closeIdx === -1 || closeIdx >= rangeEnd) {
          keyValid = false;
          break;
        }
        segments.push(source.slice(start, closeIdx));
        i = closeIdx + 1;
      } else {
        const start = i;
        while (i < rangeEnd && /[A-Za-z0-9_-]/.test(source[i]!)) {
          i += 1;
        }
        if (i === start) {
          keyValid = false;
          break;
        }
        segments.push(source.slice(start, i));
      }

      i = skipHorizontalSpace(source, i);
      if (i < rangeEnd && source[i] === '.') {
        i += 1;
        continue;
      }
      break;
    }

    i = skipHorizontalSpace(source, i);
    if (i < rangeEnd && source[i] === '=') {
      i += 1;
    } else {
      keyValid = false;
    }

    let arrayDepth = 0;
    let inlineTableDepth = 0;
    let stmtEnd = rangeEnd;

    while (i < rangeEnd) {
      const ch = source[i]!;
      if (ch === '\n') {
        i += 1;
        if (arrayDepth === 0 && inlineTableDepth === 0) {
          stmtEnd = i;
          currentLineStart = i;
          break;
        }
        continue;
      }
      if (ch === '#') {
        while (i < rangeEnd && source[i] !== '\n') {
          i += 1;
        }
        continue;
      }
      if (
        i + 2 < rangeEnd &&
        source[i] === '"' &&
        source[i + 1] === '"' &&
        source[i + 2] === '"'
      ) {
        i += 3;
        while (i < rangeEnd) {
          if (source[i] === '\\') {
            i += i + 1 < rangeEnd ? 2 : 1;
            continue;
          }
          if (
            i + 2 < rangeEnd &&
            source[i] === '"' &&
            source[i + 1] === '"' &&
            source[i + 2] === '"'
          ) {
            let run = 3;
            while (run < 5 && i + run < rangeEnd && source[i + run] === '"') {
              run += 1;
            }
            i += run;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (
        i + 2 < rangeEnd &&
        source[i] === "'" &&
        source[i + 1] === "'" &&
        source[i + 2] === "'"
      ) {
        i += 3;
        while (i < rangeEnd) {
          if (
            i + 2 < rangeEnd &&
            source[i] === "'" &&
            source[i + 1] === "'" &&
            source[i + 2] === "'"
          ) {
            let run = 3;
            while (run < 5 && i + run < rangeEnd && source[i + run] === "'") {
              run += 1;
            }
            i += run;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < rangeEnd) {
          if (source[i] === '\\') {
            i += i + 1 < rangeEnd ? 2 : 1;
            continue;
          }
          if (source[i] === '"') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "'") {
        i += 1;
        while (i < rangeEnd) {
          if (source[i] === "'") {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '[') {
        arrayDepth += 1;
      } else if (ch === ']') {
        if (arrayDepth > 0) arrayDepth -= 1;
      } else if (ch === '{') {
        inlineTableDepth += 1;
      } else if (ch === '}') {
        if (inlineTableDepth > 0) inlineTableDepth -= 1;
      }
      i += 1;
    }

    if (keyValid) {
      const matches =
        matchRoot === 'preamble'
          ? (segments.length >= 2 &&
              segments[0] === 'mcp_servers' &&
              segments[1] === 'fieldnotes') ||
            (allowWholeMcpServersRemoval &&
              segments.length === 1 &&
              segments[0] === 'mcp_servers')
          : segments.length >= 1 && segments[0] === 'fieldnotes';
      if (matches) {
        ranges.push({ start: stmtStart, end: stmtEnd });
      }
    }
  }

  return ranges;
}

/**
 * Updates or appends `[mcp_servers.fieldnotes]` (and `[mcp_servers.fieldnotes.env]`)
 * inside Codex `config.toml` while losslessly preserving UTF-8 BOM, EOL style (CRLF/LF),
 * inter-section comments, all other TOML tables, array-of-tables, quoted section keys, and multiline arrays.
 * Throws without modifying disk if existing TOML is malformed or round-trip verification fails.
 */
export async function upsertValidatedCodexTomlFile(
  filePath: string,
  tomlSnippet: string,
  opts: {
    dryRun?: boolean;
    onDryRun?: (targetPath: string) => void;
    preserveExistingSection?: boolean;
  } = {},
): Promise<'created' | 'updated' | 'skipped'> {
  let existing = '';
  try {
    existing = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const existingParsed = validateTomlSyntaxOrThrow(existing, filePath);
  const bom = existing.charCodeAt(0) === 0xfeff ? '\uFEFF' : '';
  const cleanExisting = bom ? existing.slice(1) : existing;

  const eol = cleanExisting.includes('\r\n') ? '\r\n' : '\n';
  const rawBody = tomlSnippet.replace(/^(?:#[^\n]*\r?\n)+/, '').trim();
  const body = rawBody.replace(/\r?\n/g, eol);
  const snippetParsed = validateTomlSyntaxOrThrow(body, `${filePath}#snippet`);

  const tables = cleanExisting.trim() ? scanTopLevelTomlTables(cleanExisting) : [];
  const existingMcpServers = isPlainObject(existingParsed.mcp_servers)
    ? existingParsed.mcp_servers
    : undefined;
  const hasFieldnotesSection =
    tables.some((t) => isFieldnotesMcpTable(t)) ||
    Boolean(
      existingMcpServers &&
        Object.prototype.hasOwnProperty.call(existingMcpServers, 'fieldnotes'),
    );

  if (hasFieldnotesSection && opts.preserveExistingSection) {
    return 'skipped';
  }

  const fieldnotesRuns: Array<{ start: number; end: number }> = [];
  for (let idx = 0; idx < tables.length; idx += 1) {
    if (!isFieldnotesMcpTable(tables[idx]!)) {
      continue;
    }
    const startIdx = idx;
    while (idx + 1 < tables.length && isFieldnotesMcpTable(tables[idx + 1]!)) {
      idx += 1;
    }
    fieldnotesRuns.push({
      start: tables[startIdx]!.headerLineStart,
      end: tables[idx]!.ownEndOffset,
    });
  }

  const inlineOrDottedRemovals: Array<{ start: number; end: number }> = [];
  if (hasFieldnotesSection) {
    const allowWholeMcpServersRemoval = Boolean(
      existingMcpServers &&
        Object.keys(existingMcpServers).length === 1 &&
        Object.prototype.hasOwnProperty.call(existingMcpServers, 'fieldnotes'),
    );
    const preambleEnd =
      tables.length > 0 ? tables[0]!.headerLineStart : cleanExisting.length;
    inlineOrDottedRemovals.push(
      ...findInlineOrDottedFieldnotesRangesInSlice(
        cleanExisting,
        0,
        preambleEnd,
        'preamble',
        allowWholeMcpServersRemoval,
      ),
    );
    for (const table of tables) {
      if (
        !table.isArrayOfTables &&
        table.segments.length === 1 &&
        table.segments[0] === 'mcp_servers'
      ) {
        const nlIdx = cleanExisting.indexOf('\n', table.headerLineStart);
        const tableBodyStart =
          nlIdx === -1
            ? table.ownEndOffset
            : Math.min(nlIdx + 1, table.ownEndOffset);
        inlineOrDottedRemovals.push(
          ...findInlineOrDottedFieldnotesRangesInSlice(
            cleanExisting,
            tableBodyStart,
            table.ownEndOffset,
            'mcp_servers',
            false,
          ),
        );
      }
    }
  }

  let next: string;
  if (fieldnotesRuns.length > 0) {
    const edits: Array<{ start: number; end: number; replacement: string }> = [
      {
        start: fieldnotesRuns[0]!.start,
        end: fieldnotesRuns[0]!.end,
        replacement: `${body}${eol}`,
      },
      ...fieldnotesRuns.slice(1).map((run) => ({
        start: run.start,
        end: run.end,
        replacement: '',
      })),
      ...inlineOrDottedRemovals.map((rem) => ({
        start: rem.start,
        end: rem.end,
        replacement: '',
      })),
    ].sort((a, b) => b.start - a.start);

    let nextBody = cleanExisting;
    for (const edit of edits) {
      nextBody =
        nextBody.slice(0, edit.start) +
        edit.replacement +
        nextBody.slice(edit.end);
    }
    next = `${bom}${nextBody}`;
  } else {
    let working = cleanExisting;
    if (inlineOrDottedRemovals.length > 0) {
      const sortedRemovals = [...inlineOrDottedRemovals].sort(
        (a, b) => b.start - a.start,
      );
      for (const rem of sortedRemovals) {
        working = working.slice(0, rem.start) + working.slice(rem.end);
      }
    }
    if (!working.trim()) {
      next = `${bom}${body}${eol}`;
    } else {
      const sep =
        working.endsWith('\r\n\r\n') || working.endsWith('\n\n')
          ? ''
          : working.endsWith('\r\n') || working.endsWith('\n')
            ? eol
            : `${eol}${eol}`;
      next = `${bom}${working}${sep}${body}${eol}`;
    }
  }

  // Round-trip verification via spec-compliant `smol-toml` before writing disk:
  // 1) next TOML must parse cleanly;
  // 2) `mcp_servers.fieldnotes` must match the intended snippet;
  // 3) every unrelated key, table, and `[[array.of.tables]]` must remain 100% intact.
  const nextParsed = validateTomlSyntaxOrThrow(next, filePath);
  const expectedFieldnotes = normalizeTomlValue(
    isPlainObject(snippetParsed.mcp_servers)
      ? snippetParsed.mcp_servers.fieldnotes
      : undefined,
  );
  const actualFieldnotes = normalizeTomlValue(
    isPlainObject(nextParsed.mcp_servers)
      ? nextParsed.mcp_servers.fieldnotes
      : undefined,
  );
  if (!isDeepStrictEqual(actualFieldnotes, expectedFieldnotes)) {
    throw new Error(
      `Refusing to write Codex TOML config (${filePath}): round-trip check failed for [mcp_servers.fieldnotes].`,
    );
  }
  const expectedRest = stripFieldnotesMcpSubtree(existingParsed);
  const actualRest = stripFieldnotesMcpSubtree(nextParsed);
  if (!isDeepStrictEqual(actualRest, expectedRest)) {
    throw new Error(
      `Refusing to write Codex TOML config (${filePath}): round-trip check detected unintended modification to existing sections.`,
    );
  }

  if (opts.dryRun) {
    opts.onDryRun?.(filePath);
    return hasFieldnotesSection ? 'updated' : 'created';
  }

  await writeFileAtomic(filePath, next, 0o600);
  return hasFieldnotesSection ? 'updated' : 'created';
}

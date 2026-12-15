import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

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
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
 * Validates TOML structural integrity enough to catch corrupt/truncated configs
 * (NUL bytes, unclosed `[section` headers, unclosed strings, unclosed arrays, or invalid non-key/value lines)
 * before attempting an update.
 */
export function validateTomlSyntaxOrThrow(raw: string, filePath: string): void {
  if (raw.includes('\0')) {
    throw new Error(`Invalid NUL byte detected in TOML file: ${filePath}`);
  }
  const cleanBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!cleanBom.trim()) {
    return;
  }

  const lines = cleanBom.split(/\r?\n/);
  let arrayBracketDepth = 0;
  let multilineQuote: '"""' | "'''" | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    let line = lines[idx]!;
    const lineNo = idx + 1;

    if (multilineQuote) {
      let searchIdx = 0;
      while (searchIdx < line.length) {
        const endPos = line.indexOf(multilineQuote, searchIdx);
        if (endPos === -1) {
          searchIdx = line.length;
          break;
        }
        if (multilineQuote === '"""' && endPos > 0 && line[endPos - 1] === '\\') {
          searchIdx = endPos + 1;
          continue;
        }
        multilineQuote = null;
        line = line.slice(endPos + 3);
        break;
      }
      if (multilineQuote) {
        continue;
      }
    }

    // Strip inline comments outside quotes and validate quote closures
    let stripped = '';
    let quote: '"' | "'" | null = null;
    let escaped = false;
    let openMultilineOnLine = false;

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (quote) {
        stripped += ch;
        if (quote === '"' && escaped) {
          escaped = false;
        } else if (quote === '"' && ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }

      if (ch === '#') {
        break;
      }

      if (
        (ch === '"' && line.slice(i, i + 3) === '"""') ||
        (ch === "'" && line.slice(i, i + 3) === "'''")
      ) {
        const marker = ch === '"' ? '"""' : "'''";
        const restIdx = line.indexOf(marker, i + 3);
        if (restIdx === -1) {
          multilineQuote = marker;
          openMultilineOnLine = true;
          stripped += line.slice(i);
          break;
        }
        stripped += line.slice(i, restIdx + 3);
        i = restIdx + 2;
        continue;
      }

      if (ch === '"' || ch === "'") {
        quote = ch;
        stripped += ch;
        continue;
      }

      if (ch === '[') {
        arrayBracketDepth += 1;
      } else if (ch === ']') {
        arrayBracketDepth -= 1;
        if (arrayBracketDepth < 0) {
          throw new Error(
            `Refusing to overwrite invalid TOML config (${filePath}): unmatched "]" at line ${lineNo}.`,
          );
        }
      }
      stripped += ch;
    }

    if (quote !== null && !openMultilineOnLine) {
      throw new Error(
        `Refusing to overwrite invalid TOML config (${filePath}): unterminated string literal at line ${lineNo}.`,
      );
    }

    const trimmed = stripped.trim();
    if (!trimmed || openMultilineOnLine) {
      continue;
    }

    // Inside multiline array value: elements don't require `=`
    if (arrayBracketDepth > 0 && !trimmed.startsWith('[')) {
      continue;
    }

    if (trimmed.startsWith('[')) {
      const isArrayTable = trimmed.startsWith('[[');
      const validClose = isArrayTable
        ? trimmed.endsWith(']]') && trimmed.length > 4
        : trimmed.endsWith(']') && trimmed.length > 2;
      if (!validClose) {
        throw new Error(
          `Refusing to overwrite invalid TOML config (${filePath}): unclosed section header at line ${lineNo}.`,
        );
      }
      // Section header closes its own brackets on the same line
      if (arrayBracketDepth !== 0) {
        throw new Error(
          `Refusing to overwrite invalid TOML config (${filePath}): malformed section header brackets at line ${lineNo}.`,
        );
      }
      continue;
    }

    if (arrayBracketDepth === 0 && !trimmed.includes('=')) {
      throw new Error(
        `Refusing to overwrite invalid TOML config (${filePath}): expected key = value at line ${lineNo}.`,
      );
    }
  }

  if (multilineQuote) {
    throw new Error(
      `Refusing to overwrite invalid TOML config (${filePath}): unterminated multiline string.`,
    );
  }
  if (arrayBracketDepth !== 0) {
    throw new Error(
      `Refusing to overwrite invalid TOML config (${filePath}): unclosed array bracket "[".`,
    );
  }
}

/**
 * Updates or appends `[mcp_servers.fieldnotes]` (and `[mcp_servers.fieldnotes.env]`)
 * inside Codex `config.toml` while preserving all other TOML sections and settings.
 * Throws without modifying disk if the existing file is malformed.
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

  validateTomlSyntaxOrThrow(existing, filePath);

  const body = tomlSnippet.replace(/^#.*\n/, '').trim();
  const hasFieldnotesSection = /^\s*\[mcp_servers\.fieldnotes(?:\.env)?\]\s*(?:#.*)?$/m.test(
    existing,
  );

  if (hasFieldnotesSection && opts.preserveExistingSection) {
    return 'skipped';
  }

  let next: string;
  if (hasFieldnotesSection) {
    const lines = existing.split(/\r?\n/);
    const keptLines: string[] = [];
    let skippingFieldnotes = false;

    for (const line of lines) {
      const sectionMatch = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
      if (sectionMatch) {
        const secName = sectionMatch[1]!.trim();
        if (
          secName === 'mcp_servers.fieldnotes' ||
          secName.startsWith('mcp_servers.fieldnotes.')
        ) {
          skippingFieldnotes = true;
          continue;
        }
        skippingFieldnotes = false;
      }
      if (!skippingFieldnotes) {
        keptLines.push(line);
      }
    }

    const prefix = keptLines.join('\n').trimEnd();
    next = prefix ? `${prefix}\n\n${body}\n` : `${body}\n`;
  } else {
    next = existing.trim()
      ? `${existing.trimEnd()}\n\n${body}\n` : `${body}\n`;
  }

  if (opts.dryRun) {
    opts.onDryRun?.(filePath);
    return hasFieldnotesSection ? 'updated' : 'created';
  }

  await writeFileAtomic(filePath, next, 0o600);
  return hasFieldnotesSection ? 'updated' : 'created';
}

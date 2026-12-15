import util from 'node:util';

export type McpFrameStyle = 'content-length' | 'ndjson';

export interface ParsedMcpFrame {
  payload: unknown;
  framing: McpFrameStyle;
}

export interface McpFrameParser {
  push(chunk: Buffer | Uint8Array | string): void;
  flush(): void;
}

interface ConsoleMethodsSnapshot {
  log: typeof console.log;
  info: typeof console.info;
  warn: typeof console.warn;
  debug: typeof console.debug;
}

let activeStdoutGuardSnapshot: ConsoleMethodsSnapshot | null = null;

/**
 * Redirects `console.log`, `console.info`, `console.warn`, and `console.debug`
 * to stderr so stdout remains 100% reserved for MCP JSON-RPC frames.
 */
export function installStdoutLogGuard(
  stderrWriter: { write(chunk: string): unknown } = process.stderr,
): () => void {
  if (!activeStdoutGuardSnapshot) {
    activeStdoutGuardSnapshot = {
      log: console.log.bind(console),
      info: console.info.bind(console),
      warn: console.warn.bind(console),
      debug: console.debug.bind(console),
    };
  }

  const writeLine = (...args: unknown[]) => {
    try {
      stderrWriter.write(`${util.format(...args)}\n`);
    } catch {
      // Ignore broken stderr pipe during process teardown.
    }
  };

  console.log = writeLine;
  console.info = writeLine;
  console.warn = writeLine;
  console.debug = writeLine;

  return () => {
    if (!activeStdoutGuardSnapshot) {
      return;
    }
    console.log = activeStdoutGuardSnapshot.log;
    console.info = activeStdoutGuardSnapshot.info;
    console.warn = activeStdoutGuardSnapshot.warn;
    console.debug = activeStdoutGuardSnapshot.debug;
    activeStdoutGuardSnapshot = null;
  };
}

export function encodeMcpFrame(
  payload: unknown,
  framing: McpFrameStyle = 'content-length',
): string {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (framing === 'ndjson') {
    return `${json}\n`;
  }
  const byteLength = Buffer.byteLength(json, 'utf8');
  return `Content-Length: ${byteLength}\r\n\r\n${json}`;
}

const CRLF_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const LF_LF = Buffer.from('\n\n', 'ascii');

function trimLeadingAsciiWhitespace(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length) {
    const byte = buf[start]!;
    if (byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a) {
      start += 1;
    } else {
      break;
    }
  }
  return start === 0 ? buf : buf.subarray(start);
}

function findHeaderTerminator(buf: Buffer): { index: number; length: number } | null {
  const crlfIdx = buf.indexOf(CRLF_CRLF);
  const lfIdx = buf.indexOf(LF_LF);
  if (crlfIdx === -1 && lfIdx === -1) {
    return null;
  }
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
    return { index: crlfIdx, length: 4 };
  }
  return { index: lfIdx, length: 2 };
}

function parseContentLengthHeader(headerBlock: string): number | null {
  const lines = headerBlock.split(/\r?\n/);
  for (const line of lines) {
    const match = /^content-length\s*:\s*(\d+)\s*$/i.exec(line.trim());
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
      return null;
    }
  }
  return null;
}

/**
 * Byte-exact MCP stdio parser supporting both LSP-style `Content-Length` headers
 * (UTF-8 byte offsets safe across split multi-byte characters) and newline-delimited
 * JSON-RPC (`\n`), avoiding premature UTF-16 string conversion on `stdin`.
 */
export function createMcpFrameParser(
  onFrame: (frame: ParsedMcpFrame) => void,
  onParseError?: (error: Error, rawText: string) => void,
): McpFrameParser {
  let buffer: Buffer = Buffer.alloc(0);

  const emitJsonText = (rawText: string, framing: McpFrameStyle) => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return;
    }
    try {
      const payload = JSON.parse(trimmed);
      onFrame({ payload, framing });
    } catch (error) {
      onParseError?.(
        error instanceof Error ? error : new Error(String(error)),
        trimmed,
      );
    }
  };

  const drain = (isFlush: boolean) => {
    while (buffer.length > 0) {
      buffer = trimLeadingAsciiWhitespace(buffer);
      if (buffer.length === 0) {
        break;
      }

      const firstByte = buffer[0]!;
      if (firstByte === 0x7b || firstByte === 0x5b) {
        // Starts with '{' or '[' -> NDJSON frame
        const nlIndex = buffer.indexOf(0x0a);
        if (nlIndex === -1) {
          if (isFlush) {
            const rawText = buffer.toString('utf8');
            buffer = Buffer.alloc(0);
            emitJsonText(rawText, 'ndjson');
          }
          break;
        }
        const rawLine = buffer.subarray(0, nlIndex).toString('utf8');
        buffer = buffer.subarray(nlIndex + 1);
        emitJsonText(rawLine, 'ndjson');
        continue;
      }

      const headerSep = findHeaderTerminator(buffer);
      const nlIndex = buffer.indexOf(0x0a);

      // Determine whether the head of the buffer is a header block or malformed NDJSON line
      const firstLineEnd =
        nlIndex !== -1 ? nlIndex : Math.min(buffer.length, 256);
      const firstLinePrefix = buffer
        .subarray(0, firstLineEnd)
        .toString('utf8')
        .trim();

      const looksLikeHeaderStart =
        nlIndex === -1
          ? /^[a-zA-Z0-9-]*$/.test(firstLinePrefix) ||
            /^[a-zA-Z0-9-]+\s*:/.test(firstLinePrefix)
          : /^[a-zA-Z0-9-]+\s*:/.test(firstLinePrefix);

      if (looksLikeHeaderStart) {
        if (!headerSep) {
          if (isFlush) {
            const leftover = buffer.toString('utf8');
            buffer = Buffer.alloc(0);
            onParseError?.(
              new Error('Incomplete MCP Content-Length header at EOF'),
              leftover,
            );
          }
          break;
        }

        const headerText = buffer.subarray(0, headerSep.index).toString('ascii');
        const contentLength = parseContentLengthHeader(headerText);
        if (contentLength === null) {
          buffer = buffer.subarray(headerSep.index + headerSep.length);
          onParseError?.(
            new Error('Missing or invalid Content-Length header'),
            headerText,
          );
          continue;
        }

        const bodyStart = headerSep.index + headerSep.length;
        const frameEnd = bodyStart + contentLength;
        if (buffer.length < frameEnd) {
          if (isFlush) {
            const partial = buffer.subarray(bodyStart).toString('utf8');
            buffer = Buffer.alloc(0);
            onParseError?.(
              new Error(
                `Truncated MCP Content-Length body (expected ${contentLength} bytes, got ${frameEnd - bodyStart > 0 ? buffer.length : 0})`,
              ),
              partial,
            );
          }
          break;
        }

        const bodyBuffer = buffer.subarray(bodyStart, frameEnd);
        buffer = buffer.subarray(frameEnd);
        emitJsonText(bodyBuffer.toString('utf8'), 'content-length');
        continue;
      }

      // Non-JSON, non-header input line
      if (nlIndex === -1) {
        if (isFlush) {
          const leftover = buffer.toString('utf8');
          buffer = Buffer.alloc(0);
          emitJsonText(leftover, 'ndjson');
        }
        break;
      }
      const badLine = buffer.subarray(0, nlIndex).toString('utf8');
      buffer = buffer.subarray(nlIndex + 1);
      emitJsonText(badLine, 'ndjson');
    }
  };

  return {
    push(chunk: Buffer | Uint8Array | string) {
      const next = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk);
      if (next.length === 0) {
        return;
      }
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}

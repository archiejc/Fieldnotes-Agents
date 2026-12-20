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

type ConsoleKey = 'log' | 'info' | 'warn' | 'debug';
const GUARDED_CONSOLE_KEYS: readonly ConsoleKey[] = ['log', 'info', 'warn', 'debug'];
let activeStdoutGuardSnapshot: Record<ConsoleKey, typeof console.log> | null = null;

/** Redirects console output to stderr so stdout remains reserved for MCP JSON-RPC frames. */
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
    try { stderrWriter.write(`${util.format(...args)}\n`); } catch { /* ignore broken stderr pipe */ }
  };
  for (const key of GUARDED_CONSOLE_KEYS) console[key] = writeLine;
  return () => {
    if (!activeStdoutGuardSnapshot) return;
    for (const key of GUARDED_CONSOLE_KEYS) console[key] = activeStdoutGuardSnapshot[key];
    activeStdoutGuardSnapshot = null;
  };
}

export function encodeMcpFrame(payload: unknown, framing: McpFrameStyle = 'content-length'): string {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return framing === 'ndjson' ? `${json}\n` : `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
}

const CRLF_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const LF_LF = Buffer.from('\n\n', 'ascii');

function trimLeadingAsciiWhitespace(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)) start += 1;
  return start === 0 ? buf : buf.subarray(start);
}

function findHeaderTerminator(buf: Buffer): { index: number; length: number } | null {
  const crlf = buf.indexOf(CRLF_CRLF);
  const lf = buf.indexOf(LF_LF);
  if (crlf === -1 && lf === -1) return null;
  return crlf !== -1 && (lf === -1 || crlf <= lf) ? { index: crlf, length: 4 } : { index: lf, length: 2 };
}

function parseContentLengthHeader(headerBlock: string): number | null {
  for (const line of headerBlock.split(/\r?\n/)) {
    const match = /^content-length\s*:\s*(\d+)\s*$/i.exec(line.trim());
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    }
  }
  return null;
}

/**
 * Byte-exact MCP stdio parser supporting both LSP-style `Content-Length` headers
 * (UTF-8 byte offsets safe across split multi-byte characters) and NDJSON (`\n`).
 */
export function createMcpFrameParser(
  onFrame: (frame: ParsedMcpFrame) => void,
  onParseError?: (error: Error, rawText: string) => void,
): McpFrameParser {
  let buffer: Buffer = Buffer.alloc(0);

  const emitJsonText = (rawText: string, framing: McpFrameStyle) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    try {
      onFrame({ payload: JSON.parse(trimmed), framing });
    } catch (error) {
      onParseError?.(error instanceof Error ? error : new Error(String(error)), trimmed);
    }
  };

  const emitLineOrWait = (nlIndex: number, isFlush: boolean): boolean => {
    if (nlIndex === -1) {
      if (isFlush) {
        const raw = buffer.toString('utf8');
        buffer = Buffer.alloc(0);
        emitJsonText(raw, 'ndjson');
      }
      return false;
    }
    const rawLine = buffer.subarray(0, nlIndex).toString('utf8');
    buffer = buffer.subarray(nlIndex + 1);
    emitJsonText(rawLine, 'ndjson');
    return true;
  };

  const drain = (isFlush: boolean) => {
    while (buffer.length > 0) {
      buffer = trimLeadingAsciiWhitespace(buffer);
      if (buffer.length === 0) break;

      const nlIndex = buffer.indexOf(0x0a);
      if (buffer[0] === 0x7b || buffer[0] === 0x5b) {
        if (!emitLineOrWait(nlIndex, isFlush)) break;
        continue;
      }

      const headerSep = findHeaderTerminator(buffer);
      const firstLineEnd = nlIndex !== -1 ? nlIndex : Math.min(buffer.length, 256);
      const firstLinePrefix = buffer.subarray(0, firstLineEnd).toString('utf8').trim();
      const looksLikeHeader =
        nlIndex === -1
          ? /^[a-zA-Z0-9-]*$/.test(firstLinePrefix) || /^[a-zA-Z0-9-]+\s*:/.test(firstLinePrefix)
          : /^[a-zA-Z0-9-]+\s*:/.test(firstLinePrefix);

      if (!looksLikeHeader) {
        if (!emitLineOrWait(nlIndex, isFlush)) break;
        continue;
      }
      if (!headerSep) {
        if (isFlush) {
          const leftover = buffer.toString('utf8');
          buffer = Buffer.alloc(0);
          onParseError?.(new Error('Incomplete MCP Content-Length header at EOF'), leftover);
        }
        break;
      }

      const headerText = buffer.subarray(0, headerSep.index).toString('ascii');
      const contentLength = parseContentLengthHeader(headerText);
      if (contentLength === null) {
        buffer = buffer.subarray(headerSep.index + headerSep.length);
        onParseError?.(new Error('Missing or invalid Content-Length header'), headerText);
        continue;
      }

      const bodyStart = headerSep.index + headerSep.length;
      const frameEnd = bodyStart + contentLength;
      if (buffer.length < frameEnd) {
        if (isFlush) {
          const partial = buffer.subarray(bodyStart).toString('utf8');
          const got = frameEnd - bodyStart > 0 ? buffer.length : 0;
          buffer = Buffer.alloc(0);
          onParseError?.(
            new Error(`Truncated MCP Content-Length body (expected ${contentLength} bytes, got ${got})`),
            partial,
          );
        }
        break;
      }

      const body = buffer.subarray(bodyStart, frameEnd).toString('utf8');
      buffer = buffer.subarray(frameEnd);
      emitJsonText(body, 'content-length');
    }
  };

  return {
    push(chunk) {
      const next = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk);
      if (next.length === 0) return;
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}

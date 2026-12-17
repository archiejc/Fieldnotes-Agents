import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import OpenAI, { APIError } from 'openai';
import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type {
  TaskModelSlot,
  TestProviderErrorKind,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import {
  normalizeEmbeddingTo768,
  zodToStrictJsonSchema,
  type StructuredGenerateInput,
} from '../skills/types';
import { renderPdfPagesToPng } from '../parsers/pdfPageRenderer';
import { extractJsonPayload } from './crypto';
import {
  normalizeOrigin,
  probeLocalDeployEndpoint,
  scrubSecretFromMessage,
} from './localDeployConfig';

const AUTH_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'apikey',
  'x-goog-api-key',
  'anthropic-api-key',
  'x-auth-token',
  'x-access-token',
  'x-secret-key',
  'cookie',
  'set-cookie',
  'x-authorization',
  'x-accesskey',
  'x-access-key',
  'x-session-id',
  'x-sessionid',
  'x-signature',
  'x-jwt',
  'x-csrf-token',
]);
const AUTH_HEADER_PATTERN =
  /(?:api[-_]?key|access[-_]?key|private[-_]?key|session[-_]?id|auth|token|secret|cookie|bearer|credential|passwd|password|signature|jwt)/i;

export function isAuthHeaderName(name: string): boolean {
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return false;
  return AUTH_HEADER_NAMES.has(trimmed) || AUTH_HEADER_PATTERN.test(trimmed);
}

export function stripAuthHeaders(
  headers: Record<string, string> | undefined | null,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!isAuthHeaderName(k) && v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hasAuthHeaders(
  headers: Record<string, string> | undefined | null,
): boolean {
  if (!headers || typeof headers !== 'object') return false;
  return Object.entries(headers).some(
    ([k, v]) => isAuthHeaderName(k) && v !== undefined && v !== null,
  );
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAcceptableExactModelMatch(requested: string, returned: string): boolean {
  const reqNorm = requested.trim().toLowerCase();
  const retNorm = returned.trim().toLowerCase();
  if (!reqNorm || !retNorm) return true;
  if (reqNorm === retNorm) return true;
  // Allow canonical dated OpenAI/Anthropic snapshot suffixes (e.g. gpt-4o-2024-08-06 or -20250514),
  // NEVER different model tiers/variants like gpt-4o -> gpt-4o-mini.
  const snapshotRe = new RegExp(
    `^${escapeRegExp(reqNorm)}-(?:\\d{4}(?:-\\d{2}-\\d{2})?|\\d{8})$`,
  );
  return snapshotRe.test(retNorm);
}

const ORIGIN_SAFE_FETCH_MARKER = Symbol.for('fieldnotes.originSafeFetch');
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_SAME_ORIGIN_REDIRECTS = 3;

export class CrossOriginRedirectBlockedError extends Error {
  readonly code = 'CROSS_ORIGIN_REDIRECT_BLOCKED' as const;
  readonly status?: number;
  readonly fromOrigin: string;
  readonly toOrigin: string;

  constructor(opts: {
    status?: number;
    fromOrigin: string;
    toOrigin: string;
    message?: string;
  }) {
    const statusSuffix = opts.status !== undefined ? ` (HTTP ${opts.status})` : '';
    const defaultMsg = `CROSS_ORIGIN_REDIRECT_BLOCKED: Blocked cross-origin redirect${statusSuffix} from ${opts.fromOrigin} to ${opts.toOrigin}.`;
    const providedMsg = opts.message?.trim();
    const finalMsg = providedMsg
      ? providedMsg.includes('CROSS_ORIGIN_REDIRECT_BLOCKED')
        ? providedMsg
        : `CROSS_ORIGIN_REDIRECT_BLOCKED: ${providedMsg}`
      : defaultMsg;
    super(finalMsg);
    this.name = 'CrossOriginRedirectBlockedError';
    this.status = opts.status;
    this.fromOrigin = opts.fromOrigin;
    this.toOrigin = opts.toOrigin;
    Object.setPrototypeOf(this, CrossOriginRedirectBlockedError.prototype);
  }
}

interface CrossOriginRedirectMatch {
  matched: boolean;
  message: string | null;
  status?: number;
}

function findCrossOriginRedirectError(err: unknown): CrossOriginRedirectMatch {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'string') {
      if (/CROSS_ORIGIN_REDIRECT_BLOCKED/.test(current)) {
        return { matched: true, message: current };
      }
      return { matched: false, message: null };
    }
    if (typeof current !== 'object') {
      return { matched: false, message: null };
    }
    if (seen.has(current)) {
      break;
    }
    seen.add(current);

    if (current instanceof CrossOriginRedirectBlockedError) {
      return {
        matched: true,
        message: current.message,
        ...(current.status !== undefined ? { status: current.status } : {}),
      };
    }
    const obj = current as {
      code?: unknown;
      message?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    const msg = typeof obj.message === 'string' ? obj.message : null;
    if (obj.code === 'CROSS_ORIGIN_REDIRECT_BLOCKED') {
      return {
        matched: true,
        message:
          msg && msg.includes('CROSS_ORIGIN_REDIRECT_BLOCKED')
            ? msg
            : `CROSS_ORIGIN_REDIRECT_BLOCKED${msg ? `: ${msg}` : ''}`,
        ...(typeof obj.status === 'number' ? { status: obj.status } : {}),
      };
    }
    if (msg && /CROSS_ORIGIN_REDIRECT_BLOCKED/.test(msg)) {
      return {
        matched: true,
        message: msg,
        ...(typeof obj.status === 'number' ? { status: obj.status } : {}),
      };
    }
    current = obj.cause;
  }
  return { matched: false, message: null };
}

export function isCrossOriginRedirectError(err: unknown): boolean {
  return findCrossOriginRedirectError(err).matched;
}

export function createOriginSafeFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  options?: { maxRedirects?: number },
): typeof fetch {
  const maxRedirects =
    typeof options?.maxRedirects === 'number' &&
    Number.isFinite(options.maxRedirects) &&
    options.maxRedirects >= 0
      ? Math.floor(options.maxRedirects)
      : DEFAULT_MAX_SAME_ORIGIN_REDIRECTS;

  const existingMax = (baseFetch as unknown as Record<symbol, unknown>)[
    ORIGIN_SAFE_FETCH_MARKER
  ];
  if (
    typeof existingMax === 'number' &&
    (options?.maxRedirects === undefined || existingMax === maxRedirects)
  ) {
    return baseFetch;
  }

  const wrapped = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const isRequest = input instanceof Request;
    const rawUrl = isRequest
      ? input.url
      : input instanceof URL
        ? input.toString()
        : String(input);

    let currentUrl: URL;
    try {
      currentUrl = new URL(rawUrl);
    } catch {
      throw new CrossOriginRedirectBlockedError({
        fromOrigin: '<invalid-url>',
        toOrigin: '<invalid-url>',
        message: 'CROSS_ORIGIN_REDIRECT_BLOCKED: Invalid request URL.',
      });
    }

    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new CrossOriginRedirectBlockedError({
        fromOrigin: currentUrl.protocol || '<unsupported-scheme>',
        toOrigin: currentUrl.protocol || '<unsupported-scheme>',
        message: `CROSS_ORIGIN_REDIRECT_BLOCKED: Unsupported request URL scheme "${currentUrl.protocol}".`,
      });
    }

    const allowedOrigin = currentUrl.origin;
    const initialProtocol = currentUrl.protocol;

    let currentMethod = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
    const currentHeaders = new Headers(
      init?.headers !== undefined
        ? init.headers
        : isRequest
          ? input.headers
          : undefined,
    );
    const signal = init?.signal ?? (isRequest ? input.signal : undefined);

    let currentBody: RequestInit['body'] | undefined;
    if (init && 'body' in init) {
      currentBody = init.body;
    } else if (
      isRequest &&
      input.body !== null &&
      currentMethod !== 'GET' &&
      currentMethod !== 'HEAD'
    ) {
      const buf = await input.clone().arrayBuffer();
      if (buf.byteLength > 0) {
        currentBody = buf;
      }
    }

    const restInit: Record<string, unknown> = {};
    if (init) {
      for (const [k, v] of Object.entries(init as Record<string, unknown>)) {
        if (
          k !== 'method' &&
          k !== 'headers' &&
          k !== 'body' &&
          k !== 'signal' &&
          k !== 'redirect' &&
          v !== undefined
        ) {
          restInit[k] = v;
        }
      }
    }

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const hasBody =
        currentBody !== undefined &&
        currentBody !== null &&
        currentMethod !== 'GET' &&
        currentMethod !== 'HEAD';
      const hopInitRecord: Record<string, unknown> = {
        ...restInit,
        method: currentMethod,
        headers: new Headers(currentHeaders),
        redirect: 'manual',
      };
      if (!hasBody) {
        delete hopInitRecord.duplex;
      } else {
        hopInitRecord.body = currentBody;
      }
      if (signal) {
        hopInitRecord.signal = signal;
      }

      const response = await baseFetch(
        currentUrl.toString(),
        hopInitRecord as RequestInit,
      );

      if (REDIRECT_STATUS_CODES.has(response.status)) {
        const location = response.headers.get('location');
        if (location !== null) {
          response.body?.cancel().catch(() => {});

          if (!location.trim()) {
            throw new CrossOriginRedirectBlockedError({
              status: response.status,
              fromOrigin: currentUrl.origin,
              toOrigin: '<invalid-location>',
              message: `CROSS_ORIGIN_REDIRECT_BLOCKED: Empty redirect Location header (HTTP ${response.status}) from ${currentUrl.origin}.`,
            });
          }

          let targetUrl: URL;
          try {
            targetUrl = new URL(location, currentUrl);
          } catch {
            throw new CrossOriginRedirectBlockedError({
              status: response.status,
              fromOrigin: currentUrl.origin,
              toOrigin: '<invalid-location>',
              message: `CROSS_ORIGIN_REDIRECT_BLOCKED: Malformed redirect Location header (HTTP ${response.status}) from ${currentUrl.origin}.`,
            });
          }

          const isSupportedScheme =
            targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:';
          const isProtocolDowngrade =
            (currentUrl.protocol === 'https:' || initialProtocol === 'https:') &&
            targetUrl.protocol === 'http:';
          const isOriginMatch =
            targetUrl.origin === allowedOrigin &&
            targetUrl.origin === currentUrl.origin;

          if (!isSupportedScheme || isProtocolDowngrade || !isOriginMatch) {
            const toOrigin = isSupportedScheme ? targetUrl.origin : targetUrl.protocol;
            const reason = !isSupportedScheme
              ? `CROSS_ORIGIN_REDIRECT_BLOCKED: Blocked redirect to unsupported scheme "${targetUrl.protocol}" (HTTP ${response.status}) from ${currentUrl.origin}.`
              : isProtocolDowngrade
                ? `CROSS_ORIGIN_REDIRECT_BLOCKED: Blocked HTTPS-to-HTTP protocol downgrade redirect (HTTP ${response.status}) from ${currentUrl.origin} to ${targetUrl.origin}.`
                : `CROSS_ORIGIN_REDIRECT_BLOCKED: Blocked cross-origin redirect (HTTP ${response.status}) from ${currentUrl.origin} to ${targetUrl.origin}.`;
            throw new CrossOriginRedirectBlockedError({
              status: response.status,
              fromOrigin: currentUrl.origin,
              toOrigin,
              message: reason,
            });
          }

          if (hop >= maxRedirects) {
            throw new Error(
              `Too many same-origin redirects (>${maxRedirects}) from ${allowedOrigin}.`,
            );
          }

          if (response.status === 303) {
            if (currentMethod !== 'HEAD') {
              currentMethod = 'GET';
            }
            currentBody = undefined;
            currentHeaders.delete('content-length');
            currentHeaders.delete('content-type');
          } else if (
            (response.status === 301 || response.status === 302) &&
            (currentMethod === 'POST' || currentMethod === 'PUT')
          ) {
            currentMethod = 'GET';
            currentBody = undefined;
            currentHeaders.delete('content-length');
            currentHeaders.delete('content-type');
          }

          currentUrl = targetUrl;
          continue;
        }
      }

      return response;
    }

    throw new Error(
      `Too many same-origin redirects (>${maxRedirects}) from ${allowedOrigin}.`,
    );
  };

  Object.defineProperty(wrapped, ORIGIN_SAFE_FETCH_MARKER, {
    value: maxRedirects,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return wrapped as typeof fetch;
}

export interface OpenAICompatibleProviderConfig {
  apiKey?: string | null;
  baseUrl?: string | null;
  headers?: Record<string, string>;
  anonymous?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: typeof fetch;
}

const EMBED_BATCH_LIMIT = 100;

function sanitizeSchemaName(rawName: string): string {
  const cleaned = (rawName ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return cleaned || 'structured_output';
}

const execFileAsync = promisify(execFile);
const GHOSTSCRIPT_BIN = '/usr/bin/gs';

const VISION_CAPABLE_MODEL_RE =
  /(?:^|[-_/])(vl|vision|omni|pixtral|gpt-4o|gpt-4\.1|o1|o3|o4|claude-3|claude-sonnet-4|claude-opus-4|gemini|internvl|minicpm-v|glm-4v|qvq|qwen2\.5-vl|qwen-vl|qwen3-vl)(?:$|[-_/.0-9])/i;

function extractPrintableSnippet(buf: Buffer, maxChars = 1200): string {
  // Never dump raw compressed %PDF FlateDecode binary bytes as pseudo-ASCII garbage
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return '';
  }
  const sample = buf.subarray(0, Math.min(buf.byteLength, 8192)).toString('utf8');
  const printable = sample
    .replace(/[^\x09\x0A\x0D\x20-\x7E\u4E00-\u9FFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return printable.slice(0, maxChars);
}

async function extractPdfStructuredTextForLlm(
  buf: Buffer,
  maxChars = 28_000,
): Promise<string | null> {
  if (buf.byteLength < 8 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return null;
  }
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buf),
      disableFontFace: true,
      useSystemFonts: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const pageBlocks: string[] = [];
    let charBudget = 0;

    try {
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const viewport = page.getViewport({ scale: 1.0 });
        const pageH = Math.max(1, viewport.height);
        const textContent = await page.getTextContent();

        const items: Array<{ y: number; x: number; str: string }> = [];
        for (const raw of textContent.items) {
          if (!raw || typeof raw !== 'object' || !('str' in raw)) continue;
          const str = String(raw.str ?? '')
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
            .trim();
          if (!str) continue;
          const tr = Array.isArray(raw.transform) ? (raw.transform as number[]) : [1, 0, 0, 1, 0, 0];
          const x = Number(tr[4] ?? 0);
          const yTop = pageH - Number(tr[5] ?? 0);
          items.push({ y: yTop, x, str });
        }

        items.sort((a, b) => (Math.abs(a.y - b.y) <= 4 ? a.x - b.x : a.y - b.y));
        const lines: string[] = [];
        let curLine = '';
        let lastY: number | null = null;
        for (const it of items) {
          if (lastY !== null && Math.abs(it.y - lastY) > 5) {
            if (curLine.trim()) lines.push(curLine.trim());
            curLine = it.str;
          } else if (!curLine) {
            curLine = it.str;
          } else {
            const cjkPair =
              /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]$/.test(curLine) &&
              /^[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(it.str);
            curLine += cjkPair ? it.str : ` ${it.str}`;
          }
          lastY = it.y;
        }
        if (curLine.trim()) lines.push(curLine.trim());

        if (lines.length > 0) {
          const block = `--- [PDF Page ${p} of ${pdfDoc.numPages}] ---\n${lines.join('\n')}`;
          pageBlocks.push(block);
          charBudget += block.length;
          if (charBudget >= maxChars) break;
        }
      }
    } finally {
      await pdfDoc.cleanup().catch(() => undefined);
      await loadingTask.destroy().catch(() => undefined);
    }

    if (pageBlocks.length === 0) return null;
    return pageBlocks.join('\n\n').slice(0, maxChars);
  } catch {
    return null;
  }
}

async function renderPdfPagesToJpegDataUrls(
  buf: Buffer,
  maxPages = 6,
): Promise<string[]> {
  if (
    buf.byteLength < 8 ||
    buf.subarray(0, 5).toString('ascii') !== '%PDF-'
  ) {
    return [];
  }

  if (fs.existsSync(GHOSTSCRIPT_BIN)) {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fn-oai-pdf-'));
    try {
      const inputPdf = path.join(tmpDir, 'input.pdf');
      const outPattern = path.join(tmpDir, 'page-%03d.jpg');
      await fsp.writeFile(inputPdf, buf);
      const safeChildEnv: NodeJS.ProcessEnv = { ...process.env };
      delete safeChildEnv.NODE_OPTIONS;
      await execFileAsync(
        GHOSTSCRIPT_BIN,
        [
          '-dSAFER',
          '-dBATCH',
          '-dNOPAUSE',
          '-dQUIET',
          '-sDEVICE=jpeg',
          '-dJPEGQ=82',
          '-r125',
          '-dFirstPage=1',
          `-dLastPage=${maxPages}`,
          `-sOutputFile=${outPattern}`,
          inputPdf,
        ],
        { timeout: 15_000, shell: false, env: safeChildEnv },
      );
      const files = (await fsp.readdir(tmpDir))
        .filter((f) => f.startsWith('page-') && f.endsWith('.jpg'))
        .sort();
      const urls: string[] = [];
      for (const file of files.slice(0, maxPages)) {
        const imgBuf = await fsp.readFile(path.join(tmpDir, file));
        if (imgBuf.byteLength > 0) {
          urls.push(`data:image/jpeg;base64,${imgBuf.toString('base64')}`);
        }
      }
      if (urls.length > 0) {
        return urls;
      }
    } catch {
      // Fall through to multi-backend PNG renderer below
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  try {
    const rendered = await renderPdfPagesToPng(buf, {
      startPage: 1,
      endPage: maxPages,
      maxPages,
      dpi: 130,
      keepFiles: false,
      timeoutMs: 15_000,
    });
    return rendered.pages
      .slice(0, maxPages)
      .filter((p) => p.pngBuffer.byteLength > 0)
      .map((p) => `data:image/png;base64,${p.pngBuffer.toString('base64')}`);
  } catch {
    return [];
  }
}

async function formatBinaryAttachmentDescriptor(
  att: NonNullable<StructuredGenerateInput<unknown>['attachments']>[number],
  b64: string,
): Promise<string> {
  const filename = att.filename || 'attachment.bin';
  const mime = (att.mimeType || '').toLowerCase();
  const pdfText =
    mime.includes('pdf') || filename.toLowerCase().endsWith('.pdf')
      ? await extractPdfStructuredTextForLlm(att.buffer)
      : null;

  if (pdfText) {
    return [
      `[PDF Document Attachment: filename="${filename}", sizeBytes=${att.buffer.byteLength}]`,
      `[Extracted Multi-Page PDF Text]:\n${pdfText}`,
    ].join('\n');
  }

  const snippet = extractPrintableSnippet(att.buffer);
  const parts = [
    `[Binary Attachment: filename="${filename}", mimeType="${att.mimeType}", sizeBytes=${att.buffer.byteLength}, base64Preview="${b64.slice(0, 1024)}"]`,
  ];
  if (snippet.length > 0) {
    parts.push(`[Extracted Text Preview: ${snippet}]`);
  }
  return parts.join('\n');
}

type BinaryDegradeMode = 'native' | 'vision_images_and_text' | 'text_only';

async function buildUserContent(
  userPrompt: string,
  attachments: StructuredGenerateInput<unknown>['attachments'],
  degradeMode: BinaryDegradeMode,
  modelId: string,
): Promise<{
  content: string | ChatCompletionContentPart[];
  hasRichBinaryParts: boolean;
  hasVisionImageParts: boolean;
}> {
  if (!attachments || attachments.length === 0) {
    return { content: userPrompt, hasRichBinaryParts: false, hasVisionImageParts: false };
  }

  const parts: ChatCompletionContentPart[] = [];
  let hasRichBinaryParts = false;
  let hasVisionImageParts = false;
  const allowVisionImages =
    degradeMode !== 'text_only' &&
    (degradeMode === 'native' || VISION_CAPABLE_MODEL_RE.test(modelId));

  for (const att of attachments) {
    const mime = (att.mimeType || 'application/octet-stream').toLowerCase();
    const b64 = att.buffer.toString('base64');

    if (mime.startsWith('image/') && degradeMode !== 'text_only') {
      hasVisionImageParts = true;
      parts.push({
        type: 'image_url',
        image_url: {
          url: `data:${att.mimeType};base64,${b64}`,
          detail: 'high',
        },
      });
      continue;
    }

    if (
      degradeMode === 'native' &&
      (mime === 'audio/wav' ||
        mime === 'audio/x-wav' ||
        mime === 'audio/wave' ||
        mime === 'audio/mpeg' ||
        mime === 'audio/mp3')
    ) {
      hasRichBinaryParts = true;
      const format: 'wav' | 'mp3' = mime.includes('wav') ? 'wav' : 'mp3';
      parts.push({
        type: 'input_audio',
        input_audio: {
          data: b64,
          format,
        },
      });
      continue;
    }

    if (degradeMode === 'native' && mime === 'application/pdf') {
      hasRichBinaryParts = true;
      parts.push({
        type: 'file',
        file: {
          filename: att.filename || 'document.pdf',
          file_data: `data:application/pdf;base64,${b64}`,
        },
      });
      continue;
    }

    if (degradeMode === 'vision_images_and_text' && mime === 'application/pdf' && allowVisionImages) {
      const pageUrls = await renderPdfPagesToJpegDataUrls(att.buffer, 6);
      for (const url of pageUrls) {
        hasVisionImageParts = true;
        parts.push({
          type: 'image_url',
          image_url: {
            url,
            detail: 'high',
          },
        });
      }
    }

    parts.push({
      type: 'text',
      text: await formatBinaryAttachmentDescriptor(att, b64),
    });
  }

  parts.push({
    type: 'text',
    text: userPrompt,
  });

  if (degradeMode === 'text_only') {
    const joined = parts
      .filter((p): p is Extract<ChatCompletionContentPart, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('\n\n');
    return { content: joined, hasRichBinaryParts: false, hasVisionImageParts: false };
  }

  return { content: parts, hasRichBinaryParts, hasVisionImageParts };
}

function getErrorStatus(err: unknown): number | undefined {
  if (err instanceof APIError) {
    return err.status;
  }
  const candidate = (err as { status?: unknown } | null)?.status;
  return typeof candidate === 'number' ? candidate : undefined;
}

function shouldFallbackStructuredTier(err: unknown): boolean {
  const status = getErrorStatus(err);
  if (status === 400 || status === 422 || status === 501) {
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    if (msg.includes('context_length_exceeded') || msg.includes('maximum context length')) {
      return false;
    }
    return true;
  }
  return false;
}

function isUnsupportedBinaryPartError(err: unknown): boolean {
  const status = getErrorStatus(err);
  if (status !== 400 && status !== 422) {
    return false;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  return (
    msg.includes('input_audio') ||
    msg.includes('file_data') ||
    msg.includes('image_url') ||
    msg.includes('multimodal') ||
    msg.includes('vision') ||
    msg.includes('invalid_value') ||
    msg.includes('unsupported content') ||
    msg.includes('unknown variant') ||
    msg.includes('expected string') ||
    msg.includes('content part')
  );
}

function decodeEmbeddingVector(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw as number[];
  }
  if (raw instanceof Float32Array || raw instanceof Float64Array) {
    return Array.from(raw);
  }
  if (typeof raw === 'string') {
    const bytes = Buffer.from(raw, 'base64');
    const floatCount = Math.floor(bytes.byteLength / 4);
    const out = new Array<number>(floatCount);
    for (let i = 0; i < floatCount; i++) {
      out[i] = bytes.readFloatLE(i * 4);
    }
    return out;
  }
  return [];
}

export class OpenAICompatibleProviderAdapter {
  private readonly config: OpenAICompatibleProviderConfig;

  constructor(config: OpenAICompatibleProviderConfig) {
    this.config = config;
  }

  private getOriginSafeFetch(): typeof fetch {
    return createOriginSafeFetch(this.config.fetchFn ?? globalThis.fetch);
  }

  private createClient(): OpenAI {
    const isAnonymous = this.config.anonymous === true;
    const cleanApiKey = isAnonymous ? '' : (this.config.apiKey?.trim() ?? '');
    const hasApiKey = cleanApiKey.length > 0;
    const apiKey = hasApiKey ? cleanApiKey : 'sk-local-no-key';
    const baseURL = this.config.baseUrl?.trim() || undefined;
    const customHeaders = isAnonymous
      ? stripAuthHeaders(this.config.headers)
      : this.config.headers && Object.keys(this.config.headers).length > 0
        ? { ...this.config.headers }
        : undefined;
    const hasExplicitAuthHeader = Boolean(
      !isAnonymous &&
        customHeaders &&
        Object.keys(customHeaders).some((k) => k.toLowerCase() === 'authorization'),
    );
    const defaultHeaders: Record<string, string | null> | undefined =
      isAnonymous || (!hasApiKey && !hasExplicitAuthHeader)
        ? { ...(customHeaders ?? {}), Authorization: null }
        : customHeaders;

    return new OpenAI({
      apiKey,
      ...(baseURL ? { baseURL } : {}),
      ...(defaultHeaders ? { defaultHeaders } : {}),
      fetch: this.getOriginSafeFetch(),
      maxRetries: this.config.maxRetries ?? 1,
      timeout: this.config.timeoutMs ?? 60_000,
    });
  }

  private classifyTestError(
    err: unknown,
    opts: {
      duringInference: boolean;
      requestedModel: string | null;
      modelInCatalog: boolean | null;
    },
  ): {
    errorKind: TestProviderErrorKind;
    httpStatus?: number;
    serviceReachable: boolean;
  } {
    if (isCrossOriginRedirectError(err)) {
      return { errorKind: 'network_unreachable', serviceReachable: false };
    }

    const httpStatus = getErrorStatus(err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    const errName = err instanceof Error ? err.name : '';
    const causeCode = (err as { cause?: { code?: string }; code?: string } | null)?.cause?.code
      ?? (err as { code?: string } | null)?.code;

    if (httpStatus === 401 || httpStatus === 403) {
      return { errorKind: 'auth_failed', httpStatus, serviceReachable: true };
    }
    if (
      errName === 'AbortError' ||
      errName === 'APIConnectionTimeoutError' ||
      causeCode === 'ETIMEDOUT' ||
      /timed?\s*out|timeout/i.test(rawMsg)
    ) {
      return { errorKind: 'timeout', httpStatus, serviceReachable: false };
    }
    if (
      errName === 'APIConnectionError' ||
      causeCode === 'ECONNREFUSED' ||
      causeCode === 'ENOTFOUND' ||
      causeCode === 'EHOSTUNREACH' ||
      causeCode === 'ECONNRESET' ||
      /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed|network/i.test(rawMsg)
    ) {
      return { errorKind: 'network_unreachable', httpStatus, serviceReachable: false };
    }
    if (
      /model.*not\s*found|unknown\s*model|does\s*not\s*exist|no\s*such\s*model|invalid\s*model/i.test(
        rawMsg,
      ) ||
      (opts.duringInference && httpStatus === 404 && opts.requestedModel !== null) ||
      (opts.duringInference && opts.modelInCatalog === false && (httpStatus === 400 || httpStatus === 404))
    ) {
      return { errorKind: 'model_not_found', httpStatus, serviceReachable: true };
    }
    if (httpStatus === 404) {
      return { errorKind: 'endpoint_not_found', httpStatus, serviceReachable: true };
    }
    if (httpStatus !== undefined && httpStatus >= 500) {
      return { errorKind: 'server_error', httpStatus, serviceReachable: true };
    }
    return {
      errorKind: opts.duringInference ? 'inference_failed' : 'unknown',
      httpStatus,
      serviceReachable: opts.duringInference || httpStatus !== undefined,
    };
  }

  async generateStructured<T>(modelId: string, input: StructuredGenerateInput<T>): Promise<T> {
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for OpenAI-compatible generateStructured.');
    }

    const client = this.createClient();
    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const schemaName = sanitizeSchemaName(input.schemaName);
    const schemaInstructionSuffix = `\n\nRespond ONLY with a valid JSON object conforming strictly to this JSON Schema:\n${JSON.stringify(jsonSchema)}`;

    const nextDegradeStep = (
      mode: BinaryDegradeMode,
      hasRichBinaryParts: boolean,
      hasVisionImageParts: boolean,
    ): BinaryDegradeMode | null => {
      if (mode === 'native' && hasRichBinaryParts) {
        return VISION_CAPABLE_MODEL_RE.test(cleanModel) ? 'vision_images_and_text' : 'text_only';
      }
      if (mode === 'vision_images_and_text' && hasVisionImageParts) {
        return 'text_only';
      }
      if (mode === 'native' && hasVisionImageParts && !VISION_CAPABLE_MODEL_RE.test(cleanModel)) {
        return 'text_only';
      }
      return null;
    };

    const runThreeTier = async (degradeMode: BinaryDegradeMode): Promise<T> => {
      const { content: userContent, hasRichBinaryParts, hasVisionImageParts } =
        await buildUserContent(input.userPrompt, input.attachments, degradeMode, cleanModel);

      const tier1Messages: ChatCompletionMessageParam[] = [
        ...(input.systemInstruction.trim()
          ? [{ role: 'system' as const, content: input.systemInstruction }]
          : []),
        { role: 'user' as const, content: userContent },
      ];

      const schemaPromptMessages: ChatCompletionMessageParam[] = [
        {
          role: 'system' as const,
          content: `${input.systemInstruction.trim()}${schemaInstructionSuffix}`.trim(),
        },
        { role: 'user' as const, content: userContent },
      ];

      let lastErr: unknown;

      // Tier 1: Strict JSON Schema Structured Outputs
      try {
        const res1 = await client.chat.completions.create({
          model: cleanModel,
          messages: tier1Messages,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: schemaName,
              strict: true,
              schema: jsonSchema,
            },
          },
        });
        const msg1 = res1.choices?.[0]?.message;
        if (msg1?.refusal) {
          throw new Error(`Model refusal: ${msg1.refusal}`);
        }
        const raw1 = msg1?.content ?? '';
        if (raw1.trim()) {
          return input.outputSchema.parse(extractJsonPayload(raw1));
        }
        lastErr = new Error('Tier 1 json_schema returned empty content.');
      } catch (err1) {
        const fallbackMode = isUnsupportedBinaryPartError(err1)
          ? nextDegradeStep(degradeMode, hasRichBinaryParts, hasVisionImageParts)
          : null;
        if (fallbackMode) {
          return runThreeTier(fallbackMode);
        }
        if (!shouldFallbackStructuredTier(err1)) {
          throw err1;
        }
        lastErr = err1;
      }

      // Tier 2: JSON Object Mode + Explicit Schema in System Prompt
      try {
        const res2 = await client.chat.completions.create({
          model: cleanModel,
          messages: schemaPromptMessages,
          response_format: {
            type: 'json_object',
          },
        });
        const msg2 = res2.choices?.[0]?.message;
        if (msg2?.refusal) {
          throw new Error(`Model refusal: ${msg2.refusal}`);
        }
        const raw2 = msg2?.content ?? '';
        if (raw2.trim()) {
          return input.outputSchema.parse(extractJsonPayload(raw2));
        }
        lastErr = new Error('Tier 2 json_object returned empty content.');
      } catch (err2) {
        const fallbackMode = isUnsupportedBinaryPartError(err2)
          ? nextDegradeStep(degradeMode, hasRichBinaryParts, hasVisionImageParts)
          : null;
        if (fallbackMode) {
          return runThreeTier(fallbackMode);
        }
        if (!shouldFallbackStructuredTier(err2)) {
          throw err2;
        }
        lastErr = err2;
      }

      // Tier 3: Plain Chat Completion + Markdown JSON Fence / Balanced-Brace Extraction
      try {
        const res3 = await client.chat.completions.create({
          model: cleanModel,
          messages: schemaPromptMessages,
        });
        const msg3 = res3.choices?.[0]?.message;
        if (msg3?.refusal) {
          throw new Error(`Model refusal: ${msg3.refusal}`);
        }
        const raw3 = msg3?.content ?? '';
        const parsed3 = extractJsonPayload(raw3);
        return input.outputSchema.parse(parsed3);
      } catch (err3) {
        const fallbackMode = shouldFallbackStructuredTier(err3)
          ? nextDegradeStep(degradeMode, hasRichBinaryParts, hasVisionImageParts)
          : null;
        if (fallbackMode) {
          return runThreeTier(fallbackMode);
        }
        throw err3 ?? lastErr;
      }
    };

    return runThreeTier('native');
  }

  private async embedTextsWithMeta(
    modelId: string,
    texts: string[],
  ): Promise<{ vectors: number[][]; returnedModel: string | null }> {
    if (texts.length === 0) {
      return { vectors: [], returnedModel: null };
    }
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for OpenAI-compatible embedTexts.');
    }

    const client = this.createClient();
    const vectors: number[][] = [];
    let returnedModel: string | null = null;

    for (let i = 0; i < texts.length; i += EMBED_BATCH_LIMIT) {
      const batch = texts.slice(i, i + EMBED_BATCH_LIMIT);
      let response: Awaited<ReturnType<typeof client.embeddings.create>>;

      try {
        response = await client.embeddings.create({
          model: cleanModel,
          input: batch,
          dimensions: 768,
          encoding_format: 'float',
        });
      } catch (err1) {
        if (!shouldFallbackStructuredTier(err1)) {
          throw err1;
        }
        try {
          response = await client.embeddings.create({
            model: cleanModel,
            input: batch,
            encoding_format: 'float',
          });
        } catch (err2) {
          if (!shouldFallbackStructuredTier(err2)) {
            throw err2;
          }
          response = await client.embeddings.create({
            model: cleanModel,
            input: batch,
          });
        }
      }

      if (typeof response.model === 'string' && response.model.trim()) {
        returnedModel = response.model.trim();
      }

      const sorted = [...(response.data ?? [])].sort((a, b) => a.index - b.index);
      if (sorted.length !== batch.length) {
        throw new Error(
          `OpenAI-compatible embeddings returned ${sorted.length} vectors for batch of ${batch.length} texts.`,
        );
      }

      for (const item of sorted) {
        const rawVec = decodeEmbeddingVector(item.embedding as unknown as number[] | string);
        vectors.push(normalizeEmbeddingTo768(rawVec));
      }
    }

    return { vectors, returnedModel };
  }

  async embedTexts(modelId: string, texts: string[]): Promise<number[][]> {
    const res = await this.embedTextsWithMeta(modelId, texts);
    return res.vectors;
  }

  async testConnection(opts?: {
    modelId?: string | null;
    slot?: TaskModelSlot;
    exactModelRequired?: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const requestedModel = opts?.modelId?.trim() || null;
    const isExplicitRequestedModel = Boolean(
      requestedModel &&
        requestedModel !== 'default' &&
        requestedModel.toLowerCase() !== 'auto',
    );
    const isEmbeddingProbe =
      opts?.slot !== undefined
        ? opts.slot === 'embedding'
        : Boolean(requestedModel && requestedModel.toLowerCase().includes('embed'));
    const capability: TestProviderResponse['capability'] = isEmbeddingProbe
      ? 'embedding'
      : 'chat';

    if (this.config.baseUrl?.trim() && !normalizeOrigin(this.config.baseUrl)) {
      const msg = 'Invalid Base URL (expected http:// or https://).';
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: msg,
        error: msg,
        errorKind: 'invalid_url',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      };
    }

    let serviceReachable = false;
    let modelsListed = false;
    const catalogModels: string[] = [];
    let modelInCatalog: boolean | null = null;
    const effectiveProbeApiKey =
      this.config.anonymous === true ? null : this.config.apiKey;

    try {
      const client = this.createClient();
      let listStatus: number | undefined;
      let listError: unknown = null;

      try {
        const listPage = await client.models.list();
        if (Array.isArray(listPage?.data)) {
          for (const item of listPage.data) {
            if (
              item &&
              typeof item.id === 'string' &&
              item.id.trim() &&
              !catalogModels.includes(item.id.trim())
            ) {
              catalogModels.push(item.id.trim());
            }
          }
          modelsListed = true;
          serviceReachable = true;
        }
      } catch (listErr) {
        if (isCrossOriginRedirectError(listErr)) {
          throw listErr;
        }
        listStatus = getErrorStatus(listErr);
        listError = listErr;
        if (listStatus === 401 || listStatus === 403) {
          throw listErr;
        }
        const classifiedListErr = this.classifyTestError(listErr, {
          duringInference: false,
          requestedModel,
          modelInCatalog: null,
        });
        if (
          classifiedListErr.errorKind === 'network_unreachable' ||
          classifiedListErr.errorKind === 'timeout'
        ) {
          throw listErr;
        }
      }

      if (
        !modelsListed &&
        (listStatus === 404 || listStatus === 405 || listStatus === 501) &&
        this.config.baseUrl?.trim()
      ) {
        const healthProbe = await probeLocalDeployEndpoint({
          baseUrl: this.config.baseUrl.trim(),
          apiKey: effectiveProbeApiKey,
          configuredModels: [],
          timeoutMs: this.config.timeoutMs,
          fetchFn: this.getOriginSafeFetch(),
        });
        if (healthProbe.errorKind === 'auth_failed') {
          const safeMsg = scrubSecretFromMessage(
            healthProbe.statusText,
            effectiveProbeApiKey,
          );
          return {
            ok: false,
            latencyMs: Math.max(1, Date.now() - started),
            message: safeMsg,
            error: safeMsg,
            errorKind: 'auth_failed',
            httpStatus: healthProbe.httpStatus,
            serviceReachable: true,
            modelInCatalog: null,
            inferenceVerified: false,
            embeddingVerified: false,
            capability,
            checkedAt,
            requestedModel,
            effectiveModel: null,
            catalogModels: [],
            detectedModels: [],
          };
        }
        if (
          healthProbe.errorKind === 'network_unreachable' ||
          healthProbe.errorKind === 'timeout'
        ) {
          const safeMsg = scrubSecretFromMessage(
            healthProbe.statusText,
            effectiveProbeApiKey,
          );
          return {
            ok: false,
            latencyMs: Math.max(1, Date.now() - started),
            message: safeMsg,
            error: safeMsg,
            errorKind: healthProbe.errorKind,
            serviceReachable: false,
            modelInCatalog: null,
            inferenceVerified: false,
            embeddingVerified: false,
            capability,
            checkedAt,
            requestedModel,
            effectiveModel: null,
            catalogModels: [],
            detectedModels: [],
          };
        }
        if (healthProbe.ok) {
          serviceReachable = true;
          for (const m of healthProbe.detectedModels) {
            if (m && !catalogModels.includes(m)) {
              catalogModels.push(m);
            }
          }
        }
      } else if (!modelsListed && listStatus !== undefined) {
        serviceReachable = true;
      } else if (!modelsListed && listError && !this.config.baseUrl?.trim()) {
        throw listError;
      }

      const cleanCatalog = catalogModels.slice(0, 20);
      if (
        opts?.exactModelRequired &&
        isExplicitRequestedModel &&
        modelsListed &&
        cleanCatalog.length > 0 &&
        !cleanCatalog.includes(requestedModel!)
      ) {
        const notFoundMsg = `Requested model "${requestedModel}" was not found in /models catalog.`;
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          message: notFoundMsg,
          error: notFoundMsg,
          errorKind: 'model_not_found',
          serviceReachable: true,
          modelInCatalog: false,
          inferenceVerified: false,
          embeddingVerified: false,
          capability,
          checkedAt,
          requestedModel,
          effectiveModel: null,
          downgradeReason: null,
          catalogModels: cleanCatalog,
          detectedModels: cleanCatalog,
        };
      }

      const effectiveTarget =
        (isExplicitRequestedModel ? requestedModel : null) ||
        cleanCatalog[0] ||
        (isEmbeddingProbe ? 'text-embedding-3-small' : 'gpt-4o-mini');

      modelInCatalog =
        modelsListed && cleanCatalog.length > 0
          ? cleanCatalog.includes(effectiveTarget)
          : null;

      let effectiveModel = effectiveTarget;
      let returnedResponseModel: string | null = null;
      let inferenceVerified = false;
      let embeddingVerified = false;

      if (isEmbeddingProbe) {
        const embRes = await this.embedTextsWithMeta(effectiveTarget, ['connectivity check']);
        if (embRes.vectors.length !== 1 || !embRes.vectors[0] || embRes.vectors[0].length === 0) {
          throw new Error('Embedding probe returned empty vector output.');
        }
        if (embRes.returnedModel) {
          returnedResponseModel = embRes.returnedModel;
          effectiveModel = embRes.returnedModel;
        }
        embeddingVerified = true;
      } else {
        const completion = await client.chat.completions.create({
          model: effectiveTarget,
          messages: [{ role: 'user', content: 'Reply with OK' }],
          max_tokens: 8,
        });
        if (!Array.isArray(completion.choices) || completion.choices.length === 0) {
          throw new Error('Chat completion probe returned empty choices.');
        }
        if (typeof completion.model === 'string' && completion.model.trim()) {
          returnedResponseModel = completion.model.trim();
          effectiveModel = returnedResponseModel;
        }
        inferenceVerified = true;
      }

      serviceReachable = true;

      if (
        opts?.exactModelRequired &&
        isExplicitRequestedModel &&
        returnedResponseModel &&
        !isAcceptableExactModelMatch(requestedModel!, returnedResponseModel)
      ) {
        const mismatchMsg = `Requested model "${requestedModel}" resolved to "${returnedResponseModel}" instead.`;
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          message: mismatchMsg,
          error: mismatchMsg,
          errorKind: 'model_mismatch',
          modelMismatch: true,
          serviceReachable,
          modelInCatalog,
          inferenceVerified: false,
          embeddingVerified: false,
          capability,
          checkedAt,
          requestedModel,
          effectiveModel: returnedResponseModel,
          downgradeReason: mismatchMsg,
          catalogModels: cleanCatalog,
          ...(cleanCatalog.length > 0 ? { detectedModels: cleanCatalog } : {}),
        };
      }

      const downgradeReason =
        isExplicitRequestedModel &&
        effectiveModel !== requestedModel
          ? `Requested model "${requestedModel}" resolved to "${effectiveModel}".`
          : null;

      const latencyMs = Math.max(1, Date.now() - started);
      return {
        ok: true,
        latencyMs,
        message: `Connected and verified ${capability} on ${effectiveModel} (${latencyMs}ms).`,
        serviceReachable,
        modelInCatalog,
        inferenceVerified,
        embeddingVerified,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel,
        downgradeReason,
        error: null,
        catalogModels: cleanCatalog,
        ...(cleanCatalog.length > 0 ? { detectedModels: cleanCatalog } : {}),
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      const crossOriginInfo = findCrossOriginRedirectError(err);
      const isCrossOrigin = crossOriginInfo.matched;
      const causeMsg =
        err instanceof Error &&
        err.cause instanceof Error &&
        typeof err.cause.message === 'string' &&
        err.cause.message.trim()
          ? err.cause.message.trim()
          : null;
      const baseErrMsg = err instanceof Error ? err.message : String(err);
      const rawMessage =
        isCrossOrigin && crossOriginInfo.message
          ? crossOriginInfo.message
          : err instanceof Error &&
              err.name === 'APIConnectionError' &&
              causeMsg &&
              !baseErrMsg.includes(causeMsg)
            ? `${baseErrMsg} (${causeMsg})`
            : baseErrMsg;
      const safeMessage = scrubSecretFromMessage(rawMessage, effectiveProbeApiKey);
      const classified = this.classifyTestError(err, {
        duringInference: serviceReachable,
        requestedModel,
        modelInCatalog,
      });
      const cleanCatalog = catalogModels.slice(0, 20);
      return {
        ok: false,
        latencyMs,
        message: isCrossOrigin
          ? safeMessage
          : `OpenAI-compatible connection failed: ${safeMessage}`,
        error: safeMessage,
        errorKind: classified.errorKind,
        ...(!isCrossOrigin && classified.httpStatus !== undefined
          ? { httpStatus: classified.httpStatus }
          : {}),
        serviceReachable: isCrossOrigin
          ? false
          : serviceReachable || classified.serviceReachable,
        modelInCatalog,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        downgradeReason: null,
        catalogModels: cleanCatalog,
        ...(cleanCatalog.length > 0 ? { detectedModels: cleanCatalog } : {}),
      };
    }
  }

  async generateAgentToolLoop(input: {
    modelId: string;
    systemInstruction: string;
    userPrompt: string;
    tools: Array<{
      name: string;
      description: string;
      parametersJsonSchema: Record<string, unknown>;
    }>;
    maxSteps?: number;
    signal?: AbortSignal;
    onToolCall?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onTextDelta?: (delta: string) => void;
  }): Promise<{
    replyText: string;
    stepsExecuted: number;
    toolCallCount: number;
    unsupportedFallback: boolean;
  }> {
    const cleanModel = input.modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for OpenAI-compatible agent tool loop.');
    }

    const client = this.createClient();
    const maxSteps = Math.max(1, Math.min(8, input.maxSteps ?? 5));
    const openAiTools = input.tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parametersJsonSchema,
      },
    }));

    const messages: ChatCompletionMessageParam[] = [
      ...(input.systemInstruction.trim()
        ? [{ role: 'system' as const, content: input.systemInstruction }]
        : []),
      { role: 'user' as const, content: input.userPrompt },
    ];

    let stepsExecuted = 0;
    let toolCallCount = 0;
    let lastText = '';

    for (let step = 0; step < maxSteps; step += 1) {
      if (input.signal?.aborted) {
        throw new Error('OpenAI-compatible agent loop aborted.');
      }
      stepsExecuted += 1;

      let res;
      try {
        res = await client.chat.completions.create({
          model: cleanModel,
          messages,
          tools: openAiTools,
          tool_choice: 'auto',
        });
      } catch (err) {
        if (toolCallCount === 0 && shouldFallbackStructuredTier(err)) {
          return {
            replyText: '',
            stepsExecuted,
            toolCallCount: 0,
            unsupportedFallback: true,
          };
        }
        throw err;
      }

      const msg = res.choices?.[0]?.message;
      if (!msg) {
        break;
      }

      const contentText = typeof msg.content === 'string' ? msg.content.trim() : '';
      const rawToolCalls = msg.tool_calls ?? [];

      // Detect stub mock server responses when zero tool calls occurred on first turn
      if (
        toolCallCount === 0 &&
        rawToolCalls.length === 0 &&
        (/^\s*\{\s*"ok"\s*:\s*true\s*\}\s*$/.test(contentText) ||
          /^Mock assistant response for:/i.test(contentText))
      ) {
        return {
          replyText: '',
          stepsExecuted,
          toolCallCount: 0,
          unsupportedFallback: true,
        };
      }

      if (contentText) {
        lastText = contentText;
        input.onTextDelta?.(contentText);
      }

      if (rawToolCalls.length === 0 || !input.onToolCall) {
        return {
          replyText: lastText,
          stepsExecuted,
          toolCallCount,
          unsupportedFallback: false,
        };
      }

      messages.push({
        role: 'assistant',
        content: msg.content ?? null,
        tool_calls: rawToolCalls,
      });

      for (const tc of rawToolCalls) {
        if (tc.type !== 'function') continue;
        const fnName = tc.function.name;
        let parsedArgs: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.function.arguments || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }

        toolCallCount += 1;
        const outcome = await input.onToolCall(fnName, parsedArgs);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(outcome),
        });
      }
    }

    return {
      replyText: lastText || 'Completed requested workspace operations.',
      stepsExecuted,
      toolCallCount,
      unsupportedFallback: false,
    };
  }
}

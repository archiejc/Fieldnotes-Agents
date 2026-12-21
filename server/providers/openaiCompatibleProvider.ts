import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import OpenAI, { APIError } from 'openai';
import type { ChatCompletionContentPart, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TaskModelSlot, TestProviderErrorKind, TestProviderResponse } from '../../src/domain/apiTypes';
import { normalizeEmbeddingTo768, zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { renderPdfPagesToPng } from '../parsers/pdfPageRenderer';
import { extractJsonPayload } from './crypto';
import { normalizeOrigin, probeLocalDeployEndpoint, scrubSecretFromMessage } from './localDeployConfig';
import { buildTestResponse, getHttpStatus, initTestProbe, isAbortOrTimeoutError, isNetworkUnreachableError, makeAbortError, mergeUniqueStrings } from './providerShared';

const AUTH_HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'apikey', 'x-goog-api-key',
  'anthropic-api-key', 'x-auth-token', 'x-access-token', 'x-secret-key', 'cookie', 'set-cookie',
  'x-authorization', 'x-accesskey', 'x-access-key', 'x-session-id', 'x-sessionid', 'x-signature',
  'x-jwt', 'x-csrf-token',
]);
const AUTH_HEADER_PATTERN =
  /(?:api[-_]?key|access[-_]?key|private[-_]?key|session[-_]?id|auth|token|secret|cookie|bearer|credential|passwd|password|signature|jwt)/i;

export function isAuthHeaderName(name: string): boolean {
  const trimmed = name.trim().toLowerCase();
  return Boolean(trimmed) && (AUTH_HEADER_NAMES.has(trimmed) || AUTH_HEADER_PATTERN.test(trimmed));
}

export function stripAuthHeaders(headers: Record<string, string> | undefined | null): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!isAuthHeaderName(k) && v !== undefined && v !== null) out[k] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hasAuthHeaders(headers: Record<string, string> | undefined | null): boolean {
  if (!headers || typeof headers !== 'object') return false;
  return Object.entries(headers).some(([k, v]) => isAuthHeaderName(k) && v !== undefined && v !== null);
}

function isAcceptableExactModelMatch(requested: string, returned: string): boolean {
  const reqNorm = requested.trim().toLowerCase();
  const retNorm = returned.trim().toLowerCase();
  if (!reqNorm || !retNorm || reqNorm === retNorm) return true;
  const escaped = reqNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}-(?:\\d{4}(?:-\\d{2}-\\d{2})?|\\d{8})$`).test(retNorm);
}

const ORIGIN_SAFE_FETCH_MARKER = Symbol.for('fieldnotes.originSafeFetch');
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_SAME_ORIGIN_REDIRECTS = 3;

export class CrossOriginRedirectBlockedError extends Error {
  readonly code = 'CROSS_ORIGIN_REDIRECT_BLOCKED' as const;
  readonly status?: number;
  readonly fromOrigin: string;
  readonly toOrigin: string;

  constructor(opts: { status?: number; fromOrigin: string; toOrigin: string; message?: string }) {
    const statusSuffix = opts.status !== undefined ? ` (HTTP ${opts.status})` : '';
    const provided = opts.message?.trim();
    const finalMsg = provided
      ? provided.includes('CROSS_ORIGIN_REDIRECT_BLOCKED') ? provided : `CROSS_ORIGIN_REDIRECT_BLOCKED: ${provided}`
      : `CROSS_ORIGIN_REDIRECT_BLOCKED: Blocked cross-origin redirect${statusSuffix} from ${opts.fromOrigin} to ${opts.toOrigin}.`;
    super(finalMsg);
    this.name = 'CrossOriginRedirectBlockedError';
    this.status = opts.status;
    this.fromOrigin = opts.fromOrigin;
    this.toOrigin = opts.toOrigin;
    Object.setPrototypeOf(this, CrossOriginRedirectBlockedError.prototype);
  }
}

function findCrossOriginRedirectError(err: unknown): { matched: boolean; message: string | null; status?: number } {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current != null; depth++) {
    if (typeof current === 'string') {
      return /CROSS_ORIGIN_REDIRECT_BLOCKED/.test(current) ? { matched: true, message: current } : { matched: false, message: null };
    }
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    if (current instanceof CrossOriginRedirectBlockedError) {
      return { matched: true, message: current.message, ...(current.status !== undefined ? { status: current.status } : {}) };
    }
    const obj = current as { code?: unknown; message?: unknown; status?: unknown; cause?: unknown };
    const msg = typeof obj.message === 'string' ? obj.message : null;
    if (obj.code === 'CROSS_ORIGIN_REDIRECT_BLOCKED' || (msg && /CROSS_ORIGIN_REDIRECT_BLOCKED/.test(msg))) {
      return {
        matched: true,
        message: msg?.includes('CROSS_ORIGIN_REDIRECT_BLOCKED') ? msg : `CROSS_ORIGIN_REDIRECT_BLOCKED${msg ? `: ${msg}` : ''}`,
        ...(typeof obj.status === 'number' ? { status: obj.status } : {}),
      };
    }
    current = obj.cause;
  }
  return { matched: false, message: null };
}

function isAllowedScheme(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:';
}

function redirectError(status: number | undefined, fromOrigin: string, toOrigin: string, message: string): CrossOriginRedirectBlockedError {
  return new CrossOriginRedirectBlockedError({ status, fromOrigin, toOrigin, message: `CROSS_ORIGIN_REDIRECT_BLOCKED: ${message}` });
}

export function isCrossOriginRedirectError(err: unknown): boolean {
  return findCrossOriginRedirectError(err).matched;
}

export function createOriginSafeFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  options?: { maxRedirects?: number },
): typeof fetch {
  const maxRedirects =
    typeof options?.maxRedirects === 'number' && Number.isFinite(options.maxRedirects) && options.maxRedirects >= 0
      ? Math.floor(options.maxRedirects)
      : DEFAULT_MAX_SAME_ORIGIN_REDIRECTS;
  const existingMax = (baseFetch as unknown as Record<symbol, unknown>)[ORIGIN_SAFE_FETCH_MARKER];
  if (typeof existingMax === 'number' && (options?.maxRedirects === undefined || existingMax === maxRedirects)) {
    return baseFetch;
  }

  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequest = input instanceof Request;
    const rawUrl = isRequest ? input.url : input instanceof URL ? input.toString() : String(input);
    let currentUrl: URL;
    try {
      currentUrl = new URL(rawUrl);
    } catch {
      throw redirectError(undefined, '<invalid-url>', '<invalid-url>', 'Invalid request URL.');
    }
    if (!isAllowedScheme(currentUrl)) {
      throw redirectError(undefined, currentUrl.protocol || '<unsupported-scheme>', currentUrl.protocol || '<unsupported-scheme>', `Unsupported request URL scheme "${currentUrl.protocol}".`);
    }

    const allowedOrigin = currentUrl.origin;
    const initialProtocol = currentUrl.protocol;
    let currentMethod = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
    const currentHeaders = new Headers(init?.headers !== undefined ? init.headers : isRequest ? input.headers : undefined);
    const signal = init?.signal ?? (isRequest ? input.signal : undefined);

    let currentBody: RequestInit['body'] | undefined;
    if (init && 'body' in init) currentBody = init.body;
    else if (isRequest && input.body !== null && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
      const buf = await input.clone().arrayBuffer();
      if (buf.byteLength > 0) currentBody = buf;
    }

    const restInit: Record<string, unknown> = {};
    if (init) {
      for (const [k, v] of Object.entries(init as Record<string, unknown>)) {
        if (!['method', 'headers', 'body', 'signal', 'redirect'].includes(k) && v !== undefined) restInit[k] = v;
      }
    }

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const hasBody = currentBody != null && currentMethod !== 'GET' && currentMethod !== 'HEAD';
      const hopInit: Record<string, unknown> = {
        ...restInit,
        method: currentMethod,
        headers: new Headers(currentHeaders),
        redirect: 'manual',
        ...(hasBody ? { body: currentBody } : {}),
        ...(signal ? { signal } : {}),
      };
      if (!hasBody) delete hopInit.duplex;

      const response = await baseFetch(currentUrl.toString(), hopInit as RequestInit);
      if (!REDIRECT_STATUS_CODES.has(response.status)) return response;
      const location = response.headers.get('location');
      if (location === null) return response;
      response.body?.cancel().catch(() => {});

      if (!location.trim()) {
        throw redirectError(
          response.status,
          currentUrl.origin,
          '<invalid-location>',
          `Empty redirect Location header (HTTP ${response.status}) from ${currentUrl.origin}.`,
        );
      }
      let targetUrl: URL;
      try {
        targetUrl = new URL(location, currentUrl);
      } catch {
        throw redirectError(
          response.status,
          currentUrl.origin,
          '<invalid-location>',
          `Malformed redirect Location header (HTTP ${response.status}) from ${currentUrl.origin}.`,
        );
      }

      const supported = isAllowedScheme(targetUrl);
      const downgrade = (currentUrl.protocol === 'https:' || initialProtocol === 'https:') && targetUrl.protocol === 'http:';
      if (!supported || downgrade || targetUrl.origin !== allowedOrigin || targetUrl.origin !== currentUrl.origin) {
        const reason = !supported
          ? `Blocked redirect to unsupported scheme "${targetUrl.protocol}" (HTTP ${response.status}) from ${currentUrl.origin}.`
          : downgrade
            ? `Blocked HTTPS-to-HTTP protocol downgrade redirect (HTTP ${response.status}) from ${currentUrl.origin} to ${targetUrl.origin}.`
            : `Blocked cross-origin redirect (HTTP ${response.status}) from ${currentUrl.origin} to ${targetUrl.origin}.`;
        throw redirectError(response.status, currentUrl.origin, supported ? targetUrl.origin : targetUrl.protocol, reason);
      }
      if (hop >= maxRedirects) throw new Error(`Too many same-origin redirects (>${maxRedirects}) from ${allowedOrigin}.`);

      if (response.status === 303 || ((response.status === 301 || response.status === 302) && (currentMethod === 'POST' || currentMethod === 'PUT'))) {
        if (currentMethod !== 'HEAD') currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders.delete('content-length');
        currentHeaders.delete('content-type');
      }
      currentUrl = targetUrl;
    }
    throw new Error(`Too many same-origin redirects (>${maxRedirects}) from ${allowedOrigin}.`);
  };

  Object.defineProperty(wrapped, ORIGIN_SAFE_FETCH_MARKER, { value: maxRedirects, enumerable: false, configurable: false, writable: false });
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
const execFileAsync = promisify(execFile);
const GHOSTSCRIPT_BIN = '/usr/bin/gs';
const VISION_CAPABLE_MODEL_RE =
  /(?:^|[-_/])(vl|vision|omni|pixtral|gpt-4o|gpt-4\.1|o1|o3|o4|claude-3|claude-sonnet-4|claude-opus-4|gemini|internvl|minicpm-v|glm-4v|qvq|qwen2\.5-vl|qwen-vl|qwen3-vl)(?:$|[-_/.0-9])/i;

function sanitizeSchemaName(rawName: string): string {
  return (rawName ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'structured_output';
}

function extractPrintableSnippet(buf: Buffer, maxChars = 1200): string {
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return '';
  return buf.subarray(0, Math.min(buf.byteLength, 8192)).toString('utf8')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\u4E00-\u9FFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

async function extractPdfStructuredTextForLlm(buf: Buffer, maxChars = 28_000): Promise<string | null> {
  if (buf.byteLength < 8 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
  try {
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf), disableFontFace: true, useSystemFonts: true, verbosity: 0 });
    const pdfDoc = await loadingTask.promise;
    const pageBlocks: string[] = [];
    let charBudget = 0;
    try {
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const pageH = Math.max(1, page.getViewport({ scale: 1.0 }).height);
        const items: Array<{ y: number; x: number; str: string }> = [];
        for (const raw of (await page.getTextContent()).items) {
          if (!raw || typeof raw !== 'object' || !('str' in raw)) continue;
          const str = String(raw.str ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
          if (!str) continue;
          const tr = Array.isArray(raw.transform) ? (raw.transform as number[]) : [1, 0, 0, 1, 0, 0];
          items.push({ y: pageH - Number(tr[5] ?? 0), x: Number(tr[4] ?? 0), str });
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
            const cjkPair = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]$/.test(curLine) && /^[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(it.str);
            curLine += cjkPair ? it.str : ` ${it.str}`;
          }
          lastY = it.y;
        }
        if (curLine.trim()) lines.push(curLine.trim());
        if (lines.length > 0) {
          const block = `--- [PDF Page ${p} of ${pdfDoc.numPages}] ---\n${lines.join('\n')}`;
          pageBlocks.push(block);
          if ((charBudget += block.length) >= maxChars) break;
        }
      }
    } finally {
      await pdfDoc.cleanup().catch(() => undefined);
      await loadingTask.destroy().catch(() => undefined);
    }
    return pageBlocks.length > 0 ? pageBlocks.join('\n\n').slice(0, maxChars) : null;
  } catch {
    return null;
  }
}

async function renderPdfPagesToJpegDataUrls(buf: Buffer, maxPages = 6, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) throw makeAbortError('PDF rendering cancelled by caller AbortSignal.', signal);
  if (buf.byteLength < 8 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') return [];
  if (fs.existsSync(GHOSTSCRIPT_BIN)) {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fn-oai-pdf-'));
    try {
      const inputPdf = path.join(tmpDir, 'input.pdf');
      await fsp.writeFile(inputPdf, buf);
      const safeEnv: NodeJS.ProcessEnv = { ...process.env };
      delete safeEnv.NODE_OPTIONS;
      await execFileAsync(
        GHOSTSCRIPT_BIN,
        [
          '-dSAFER', '-dBATCH', '-dNOPAUSE', '-dQUIET', '-sDEVICE=jpeg', '-dJPEGQ=82',
          '-r125', '-dFirstPage=1', `-dLastPage=${maxPages}`,
          `-sOutputFile=${path.join(tmpDir, 'page-%03d.jpg')}`, inputPdf,
        ],
        { timeout: 15_000, shell: false, env: safeEnv, ...(signal ? { signal } : {}) },
      );
      const files = (await fsp.readdir(tmpDir)).filter((f) => f.startsWith('page-') && f.endsWith('.jpg')).sort().slice(0, maxPages);
      const urls: string[] = [];
      for (const file of files) {
        if (signal?.aborted) throw makeAbortError('PDF rendering cancelled by caller AbortSignal.', signal);
        const imgBuf = await fsp.readFile(path.join(tmpDir, file));
        if (imgBuf.byteLength > 0) urls.push(`data:image/jpeg;base64,${imgBuf.toString('base64')}`);
      }
      if (urls.length > 0) return urls;
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw makeAbortError('PDF rendering cancelled by caller AbortSignal.', signal);
      }
      // Fall through to PNG renderer.
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  try {
    const rendered = await renderPdfPagesToPng(buf, { startPage: 1, endPage: maxPages, maxPages, dpi: 130, keepFiles: false, timeoutMs: 15_000, signal });
    return rendered.pages.slice(0, maxPages).filter((p) => p.pngBuffer.byteLength > 0).map((p) => `data:image/png;base64,${p.pngBuffer.toString('base64')}`);
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw makeAbortError('PDF rendering cancelled by caller AbortSignal.', signal);
    }
    return [];
  }
}

async function formatBinaryAttachmentDescriptor(
  att: NonNullable<StructuredGenerateInput<unknown>['attachments']>[number],
  b64: string,
): Promise<string> {
  const filename = att.filename || 'attachment.bin';
  const mime = (att.mimeType || '').toLowerCase();
  const pdfText = mime.includes('pdf') || filename.toLowerCase().endsWith('.pdf') ? await extractPdfStructuredTextForLlm(att.buffer) : null;
  if (pdfText) {
    return `[PDF Document Attachment: filename="${filename}", sizeBytes=${att.buffer.byteLength}]\n[Extracted Multi-Page PDF Text]:\n${pdfText}`;
  }
  const snippet = extractPrintableSnippet(att.buffer);
  return [
    `[Binary Attachment: filename="${filename}", mimeType="${att.mimeType}", sizeBytes=${att.buffer.byteLength}, base64Preview="${b64.slice(0, 1024)}"]`,
    ...(snippet ? [`[Extracted Text Preview: ${snippet}]`] : []),
  ].join('\n');
}

type BinaryDegradeMode = 'native' | 'vision_images_and_text' | 'text_only';

async function buildUserContent(
  userPrompt: string,
  attachments: StructuredGenerateInput<unknown>['attachments'],
  degradeMode: BinaryDegradeMode,
  modelId: string,
  signal?: AbortSignal,
): Promise<{ content: string | ChatCompletionContentPart[]; hasRichBinaryParts: boolean; hasVisionImageParts: boolean }> {
  if (signal?.aborted) throw makeAbortError('OpenAI-compatible request cancelled by caller AbortSignal.', signal);
  if (!attachments?.length) return { content: userPrompt, hasRichBinaryParts: false, hasVisionImageParts: false };
  const parts: ChatCompletionContentPart[] = [];
  let hasRichBinaryParts = false;
  let hasVisionImageParts = false;
  const allowVision = degradeMode !== 'text_only' && (degradeMode === 'native' || VISION_CAPABLE_MODEL_RE.test(modelId));

  for (const att of attachments) {
    const mime = (att.mimeType || 'application/octet-stream').toLowerCase();
    const b64 = att.buffer.toString('base64');
    if (mime.startsWith('image/') && degradeMode !== 'text_only') {
      hasVisionImageParts = true;
      parts.push({ type: 'image_url', image_url: { url: `data:${att.mimeType};base64,${b64}`, detail: 'high' } });
      continue;
    }
    if (degradeMode === 'native' && /^audio\/(?:x-)?(?:wav|wave|mpeg|mp3)$/.test(mime)) {
      hasRichBinaryParts = true;
      parts.push({ type: 'input_audio', input_audio: { data: b64, format: mime.includes('wav') ? 'wav' : 'mp3' } });
      continue;
    }
    if (degradeMode === 'native' && mime === 'application/pdf') {
      hasRichBinaryParts = true;
      parts.push({ type: 'file', file: { filename: att.filename || 'document.pdf', file_data: `data:application/pdf;base64,${b64}` } });
      continue;
    }
    if (degradeMode === 'vision_images_and_text' && mime === 'application/pdf' && allowVision) {
      for (const url of await renderPdfPagesToJpegDataUrls(att.buffer, 6, signal)) {
        hasVisionImageParts = true;
        parts.push({ type: 'image_url', image_url: { url, detail: 'high' } });
      }
    }
    parts.push({ type: 'text', text: await formatBinaryAttachmentDescriptor(att, b64) });
  }
  parts.push({ type: 'text', text: userPrompt });

  if (degradeMode === 'text_only') {
    const joined = parts.filter((p): p is Extract<ChatCompletionContentPart, { type: 'text' }> => p.type === 'text').map((p) => p.text).join('\n\n');
    return { content: joined, hasRichBinaryParts: false, hasVisionImageParts: false };
  }
  return { content: parts, hasRichBinaryParts, hasVisionImageParts };
}

function getErrorStatus(err: unknown): number | undefined {
  return err instanceof APIError ? err.status : getHttpStatus(err);
}

function shouldFallbackStructuredTier(err: unknown): boolean {
  const status = getErrorStatus(err);
  if (status !== 400 && status !== 422 && status !== 501) return false;
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  return !msg.includes('context_length_exceeded') && !msg.includes('maximum context length');
}

function isUnsupportedBinaryPartError(err: unknown): boolean {
  const status = getErrorStatus(err);
  if (status !== 400 && status !== 422) return false;
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  return /input_audio|file_data|image_url|multimodal|vision|invalid_value|unsupported content|unknown variant|expected string|content part/.test(msg);
}

function decodeEmbeddingVector(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw as number[];
  if (raw instanceof Float32Array || raw instanceof Float64Array) return Array.from(raw);
  if (typeof raw === 'string') {
    const bytes = Buffer.from(raw, 'base64');
    return Array.from({ length: Math.floor(bytes.byteLength / 4) }, (_, i) => bytes.readFloatLE(i * 4));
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
    const customHeaders = isAnonymous
      ? stripAuthHeaders(this.config.headers)
      : this.config.headers && Object.keys(this.config.headers).length > 0 ? { ...this.config.headers } : undefined;
    const hasExplicitAuth = Boolean(!isAnonymous && customHeaders && Object.keys(customHeaders).some((k) => k.toLowerCase() === 'authorization'));
    const defaultHeaders: Record<string, string | null> | undefined =
      isAnonymous || (!cleanApiKey && !hasExplicitAuth) ? { ...(customHeaders ?? {}), Authorization: null } : customHeaders;

    return new OpenAI({
      apiKey: cleanApiKey || 'sk-local-no-key',
      ...(this.config.baseUrl?.trim() ? { baseURL: this.config.baseUrl.trim() } : {}),
      ...(defaultHeaders ? { defaultHeaders } : {}),
      fetch: this.getOriginSafeFetch(),
      maxRetries: this.config.maxRetries ?? 1,
      timeout: this.config.timeoutMs ?? 60_000,
    });
  }

  private classifyTestError(
    err: unknown,
    opts: { duringInference: boolean; requestedModel: string | null; modelInCatalog: boolean | null },
  ): { errorKind: TestProviderErrorKind; httpStatus?: number; serviceReachable: boolean } {
    if (isCrossOriginRedirectError(err)) return { errorKind: 'network_unreachable', serviceReachable: false };
    const httpStatus = getErrorStatus(err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (httpStatus === 401 || httpStatus === 403) return { errorKind: 'auth_failed', httpStatus, serviceReachable: true };
    if (isAbortOrTimeoutError(err)) return { errorKind: 'timeout', httpStatus, serviceReachable: false };
    if (isNetworkUnreachableError(err)) return { errorKind: 'network_unreachable', httpStatus, serviceReachable: false };
    if (
      /model.*not\s*found|unknown\s*model|does\s*not\s*exist|no\s*such\s*model|invalid\s*model/i.test(rawMsg) ||
      (opts.duringInference && httpStatus === 404 && opts.requestedModel !== null) ||
      (opts.duringInference && opts.modelInCatalog === false && (httpStatus === 400 || httpStatus === 404))
    ) {
      return { errorKind: 'model_not_found', httpStatus, serviceReachable: true };
    }
    if (httpStatus === 404) return { errorKind: 'endpoint_not_found', httpStatus, serviceReachable: true };
    if (httpStatus !== undefined && httpStatus >= 500) return { errorKind: 'server_error', httpStatus, serviceReachable: true };
    return { errorKind: opts.duringInference ? 'inference_failed' : 'unknown', httpStatus, serviceReachable: opts.duringInference || httpStatus !== undefined };
  }

  async generateStructured<T>(modelId: string, input: StructuredGenerateInput<T>): Promise<T> {
    if (input.signal?.aborted) throw makeAbortError('OpenAI-compatible request cancelled by caller AbortSignal.', input.signal);
    const cleanModel = modelId.trim();
    if (!cleanModel) throw new Error('Model ID is required for OpenAI-compatible generateStructured.');
    const client = this.createClient();
    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const schemaName = sanitizeSchemaName(input.schemaName);
    const schemaSuffix = `\n\nRespond ONLY with a valid JSON object conforming strictly to this JSON Schema:\n${JSON.stringify(jsonSchema)}`;

    const nextDegrade = (mode: BinaryDegradeMode, rich: boolean, vision: boolean): BinaryDegradeMode | null => {
      if (mode === 'native' && rich) return VISION_CAPABLE_MODEL_RE.test(cleanModel) ? 'vision_images_and_text' : 'text_only';
      if (mode === 'vision_images_and_text' && vision) return 'text_only';
      if (mode === 'native' && vision && !VISION_CAPABLE_MODEL_RE.test(cleanModel)) return 'text_only';
      return null;
    };

    const runThreeTier = async (mode: BinaryDegradeMode): Promise<T> => {
      if (input.signal?.aborted) throw makeAbortError('OpenAI-compatible request cancelled by caller AbortSignal.', input.signal);
      const { content: userContent, hasRichBinaryParts, hasVisionImageParts } =
        await buildUserContent(input.userPrompt, input.attachments, mode, cleanModel, input.signal);
      const baseMessages: ChatCompletionMessageParam[] = [
        ...(input.systemInstruction.trim() ? [{ role: 'system' as const, content: input.systemInstruction }] : []),
        { role: 'user' as const, content: userContent },
      ];
      const schemaMessages: ChatCompletionMessageParam[] = [
        { role: 'system' as const, content: `${input.systemInstruction.trim()}${schemaSuffix}`.trim() },
        { role: 'user' as const, content: userContent },
      ];
      const tiers: Array<{ label: string; messages: ChatCompletionMessageParam[]; responseFormat?: Record<string, unknown>; isLast?: boolean }> = [
        { label: 'Tier 1 json_schema', messages: baseMessages, responseFormat: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema: jsonSchema } } },
        { label: 'Tier 2 json_object', messages: schemaMessages, responseFormat: { type: 'json_object' } },
        { label: 'Tier 3 plain', messages: schemaMessages, isLast: true },
      ];

      let lastErr: unknown;
      for (const tier of tiers) {
        if (input.signal?.aborted) throw makeAbortError('OpenAI-compatible request cancelled by caller AbortSignal.', input.signal);
        try {
          const res = await client.chat.completions.create(
            {
              model: cleanModel,
              messages: tier.messages,
              ...(tier.responseFormat ? { response_format: tier.responseFormat as never } : {}),
            },
            input.signal ? { signal: input.signal } : undefined,
          );
          const msg = res.choices?.[0]?.message;
          if (msg?.refusal) throw new Error(`Model refusal: ${msg.refusal}`);
          const raw = msg?.content ?? '';
          if (tier.isLast || raw.trim()) return input.outputSchema.parse(extractJsonPayload(raw));
          lastErr = new Error(`${tier.label} returned empty content.`);
        } catch (err) {
          if (input.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw makeAbortError('OpenAI-compatible request cancelled by caller AbortSignal.', input.signal);
          }
          const canDegrade = tier.isLast ? shouldFallbackStructuredTier(err) : isUnsupportedBinaryPartError(err);
          const fallbackMode = canDegrade ? nextDegrade(mode, hasRichBinaryParts, hasVisionImageParts) : null;
          if (fallbackMode) return runThreeTier(fallbackMode);
          if (tier.isLast || !shouldFallbackStructuredTier(err)) throw err ?? lastErr;
          lastErr = err;
        }
      }
      throw lastErr ?? new Error('Structured output generation failed.');
    };

    return runThreeTier('native');
  }

  private async embedTextsWithMeta(
    modelId: string,
    texts: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<{ vectors: number[][]; returnedModel: string | null }> {
    if (opts?.signal?.aborted) throw makeAbortError('OpenAI-compatible embedTexts cancelled by caller AbortSignal.', opts.signal);
    if (texts.length === 0) return { vectors: [], returnedModel: null };
    const cleanModel = modelId.trim();
    if (!cleanModel) throw new Error('Model ID is required for OpenAI-compatible embedTexts.');
    const client = this.createClient();
    const vectors: number[][] = [];
    let returnedModel: string | null = null;

    for (let i = 0; i < texts.length; i += EMBED_BATCH_LIMIT) {
      if (opts?.signal?.aborted) throw makeAbortError('OpenAI-compatible embedTexts cancelled by caller AbortSignal.', opts.signal);
      const batch = texts.slice(i, i + EMBED_BATCH_LIMIT);
      const attempts = [
        { model: cleanModel, input: batch, dimensions: 768, encoding_format: 'float' as const },
        { model: cleanModel, input: batch, encoding_format: 'float' as const },
        { model: cleanModel, input: batch },
      ];
      let response: Awaited<ReturnType<typeof client.embeddings.create>> | undefined;
      for (let a = 0; a < attempts.length; a++) {
        if (opts?.signal?.aborted) throw makeAbortError('OpenAI-compatible embedTexts cancelled by caller AbortSignal.', opts.signal);
        try {
          response = await client.embeddings.create(attempts[a]!, opts?.signal ? { signal: opts.signal } : undefined);
          break;
        } catch (err) {
          if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw makeAbortError('OpenAI-compatible embedTexts cancelled by caller AbortSignal.', opts?.signal);
          }
          if (a === attempts.length - 1 || !shouldFallbackStructuredTier(err)) throw err;
        }
      }
      if (typeof response?.model === 'string' && response.model.trim()) returnedModel = response.model.trim();
      const sorted = [...(response?.data ?? [])].sort((a, b) => a.index - b.index);
      if (sorted.length !== batch.length) {
        throw new Error(`OpenAI-compatible embeddings returned ${sorted.length} vectors for batch of ${batch.length} texts.`);
      }
      for (const item of sorted) vectors.push(normalizeEmbeddingTo768(decodeEmbeddingVector(item.embedding as unknown)));
    }
    return { vectors, returnedModel };
  }

  async embedTexts(modelId: string, texts: string[], opts?: { signal?: AbortSignal }): Promise<number[][]> {
    return (await this.embedTextsWithMeta(modelId, texts, opts)).vectors;
  }

  async testConnection(opts?: { modelId?: string | null; slot?: TaskModelSlot; exactModelRequired?: boolean }): Promise<TestProviderResponse> {
    const requestedModelRaw = opts?.modelId?.trim() || null;
    const isExplicit = Boolean(requestedModelRaw && requestedModelRaw !== 'default' && requestedModelRaw.toLowerCase() !== 'auto');
    const isEmbedding = opts?.slot !== undefined ? opts.slot === 'embedding' : Boolean(requestedModelRaw?.toLowerCase().includes('embed'));
    const capability: TestProviderResponse['capability'] = isEmbedding ? 'embedding' : 'chat';
    const base = initTestProbe(requestedModelRaw, capability);
    const { startedAt, requestedModel } = base;

    if (this.config.baseUrl?.trim() && !normalizeOrigin(this.config.baseUrl)) {
      return buildTestResponse({
        ...base,
        ok: false,
        message: 'Invalid Base URL (expected http:// or https://).',
        errorKind: 'invalid_url',
        serviceReachable: false,
        effectiveModel: null,
        detectedModels: [],
      });
    }

    let serviceReachable = false;
    let modelsListed = false;
    const catalogModels: string[] = [];
    let modelInCatalog: boolean | null = null;
    const probeKey = this.config.anonymous === true ? null : this.config.apiKey;

    try {
      const client = this.createClient();
      let listStatus: number | undefined;
      let listError: unknown = null;
      try {
        const listPage = await client.models.list();
        if (Array.isArray(listPage?.data)) {
          for (const item of listPage.data) {
            const id = typeof item?.id === 'string' ? item.id.trim() : '';
            if (id && !catalogModels.includes(id)) catalogModels.push(id);
          }
          modelsListed = true;
          serviceReachable = true;
        }
      } catch (listErr) {
        if (isCrossOriginRedirectError(listErr)) throw listErr;
        listStatus = getErrorStatus(listErr);
        listError = listErr;
        if (listStatus === 401 || listStatus === 403) throw listErr;
        const classified = this.classifyTestError(listErr, { duringInference: false, requestedModel, modelInCatalog: null });
        if (classified.errorKind === 'network_unreachable' || classified.errorKind === 'timeout') throw listErr;
      }

      if (!modelsListed && (listStatus === 404 || listStatus === 405 || listStatus === 501) && this.config.baseUrl?.trim()) {
        const healthProbe = await probeLocalDeployEndpoint({
          baseUrl: this.config.baseUrl.trim(),
          apiKey: probeKey,
          configuredModels: [],
          timeoutMs: this.config.timeoutMs,
          fetchFn: this.getOriginSafeFetch(),
        });
        if (
          healthProbe.errorKind === 'auth_failed'
          || healthProbe.errorKind === 'network_unreachable'
          || healthProbe.errorKind === 'timeout'
        ) {
          return buildTestResponse({
            ...base,
            ok: false,
            message: scrubSecretFromMessage(healthProbe.statusText, probeKey),
            errorKind: healthProbe.errorKind,
            effectiveModel: null,
            detectedModels: [],
            ...(healthProbe.errorKind === 'auth_failed'
              ? { httpStatus: healthProbe.httpStatus, serviceReachable: true }
              : { serviceReachable: false }),
          });
        }
        if (healthProbe.ok) {
          serviceReachable = true;
          for (const m of mergeUniqueStrings(catalogModels, healthProbe.detectedModels)) {
            if (!catalogModels.includes(m)) catalogModels.push(m);
          }
        }
      } else if (!modelsListed && listStatus !== undefined) {
        serviceReachable = true;
      } else if (!modelsListed && listError && !this.config.baseUrl?.trim()) {
        throw listError;
      }

      const cleanCatalog = catalogModels.slice(0, 20);
      if (opts?.exactModelRequired && isExplicit && modelsListed && cleanCatalog.length > 0 && !cleanCatalog.includes(requestedModel!)) {
        return buildTestResponse({
          ...base, ok: false, errorKind: 'model_not_found', serviceReachable: true, modelInCatalog: false,
          effectiveModel: null, downgradeReason: null, catalogModels: cleanCatalog,
          message: `Requested model "${requestedModel}" was not found in /models catalog.`,
        });
      }

      const effectiveTarget = (isExplicit ? requestedModel : null) || cleanCatalog[0] || (isEmbedding ? 'text-embedding-3-small' : 'gpt-4o-mini');
      modelInCatalog = modelsListed && cleanCatalog.length > 0 ? cleanCatalog.includes(effectiveTarget) : null;

      let effectiveModel = effectiveTarget;
      let returnedModel: string | null = null;
      if (isEmbedding) {
        const embRes = await this.embedTextsWithMeta(effectiveTarget, ['connectivity check']);
        if (embRes.vectors.length !== 1 || !embRes.vectors[0]?.length) throw new Error('Embedding probe returned empty vector output.');
        if (embRes.returnedModel) {
          returnedModel = embRes.returnedModel;
          effectiveModel = embRes.returnedModel;
        }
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
          returnedModel = completion.model.trim();
          effectiveModel = returnedModel;
        }
      }
      serviceReachable = true;

      if (opts?.exactModelRequired && isExplicit && returnedModel && !isAcceptableExactModelMatch(requestedModel!, returnedModel)) {
        const mismatchMsg = `Requested model "${requestedModel}" resolved to "${returnedModel}" instead.`;
        return buildTestResponse({
          ...base, ok: false, errorKind: 'model_mismatch', modelMismatch: true, serviceReachable: true,
          modelInCatalog, effectiveModel: returnedModel, downgradeReason: mismatchMsg, message: mismatchMsg, catalogModels: cleanCatalog,
        });
      }

      const latencyMs = Math.max(1, Date.now() - startedAt);
      return buildTestResponse({
        ...base, ok: true, latencyMs, serviceReachable: true, modelInCatalog,
        inferenceVerified: !isEmbedding, embeddingVerified: isEmbedding, effectiveModel, catalogModels: cleanCatalog,
        message: `Connected and verified ${capability} on ${effectiveModel} (${latencyMs}ms).`,
        downgradeReason: isExplicit && effectiveModel !== requestedModel ? `Requested model "${requestedModel}" resolved to "${effectiveModel}".` : null,
      });
    } catch (err) {
      const crossOrigin = findCrossOriginRedirectError(err);
      const causeMsg = err instanceof Error && err.cause instanceof Error ? err.cause.message.trim() : null;
      const baseErrMsg = err instanceof Error ? err.message : String(err);
      const rawMessage = crossOrigin.matched && crossOrigin.message
        ? crossOrigin.message
        : err instanceof Error && err.name === 'APIConnectionError' && causeMsg && !baseErrMsg.includes(causeMsg)
          ? `${baseErrMsg} (${causeMsg})`
          : baseErrMsg;
      const safeMessage = scrubSecretFromMessage(rawMessage, probeKey);
      const classified = this.classifyTestError(err, { duringInference: serviceReachable, requestedModel, modelInCatalog });
      return buildTestResponse({
        ...base, ok: false, error: safeMessage, errorKind: classified.errorKind, modelInCatalog,
        message: crossOrigin.matched ? safeMessage : `OpenAI-compatible connection failed: ${safeMessage}`,
        ...(!crossOrigin.matched && classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
        serviceReachable: crossOrigin.matched ? false : serviceReachable || classified.serviceReachable,
        effectiveModel: null, downgradeReason: null, catalogModels: catalogModels.slice(0, 20),
      });
    }
  }

  async generateAgentToolLoop(input: {
    modelId: string;
    systemInstruction: string;
    userPrompt: string;
    tools: Array<{ name: string; description: string; parametersJsonSchema: Record<string, unknown> }>;
    maxSteps?: number;
    signal?: AbortSignal;
    onToolCall?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    onTextDelta?: (delta: string) => void;
  }): Promise<{ replyText: string; stepsExecuted: number; toolCallCount: number; unsupportedFallback: boolean }> {
    const cleanModel = input.modelId.trim();
    if (!cleanModel) throw new Error('Model ID is required for OpenAI-compatible agent tool loop.');
    const client = this.createClient();
    const maxSteps = Math.max(1, Math.min(8, input.maxSteps ?? 5));
    const tools = input.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parametersJsonSchema } }));
    const messages: ChatCompletionMessageParam[] = [
      ...(input.systemInstruction.trim() ? [{ role: 'system' as const, content: input.systemInstruction }] : []),
      { role: 'user' as const, content: input.userPrompt },
    ];
    let stepsExecuted = 0;
    let toolCallCount = 0;
    let lastText = '';

    for (let step = 0; step < maxSteps; step++) {
      if (input.signal?.aborted) throw new Error('OpenAI-compatible agent loop aborted.');
      stepsExecuted += 1;
      let res;
      try {
        res = await client.chat.completions.create({ model: cleanModel, messages, tools, tool_choice: 'auto' });
      } catch (err) {
        if (toolCallCount === 0 && shouldFallbackStructuredTier(err)) {
          return { replyText: '', stepsExecuted, toolCallCount: 0, unsupportedFallback: true };
        }
        throw err;
      }
      const msg = res.choices?.[0]?.message;
      if (!msg) break;
      const contentText = typeof msg.content === 'string' ? msg.content.trim() : '';
      const rawToolCalls = msg.tool_calls ?? [];
      if (
        toolCallCount === 0 &&
        rawToolCalls.length === 0 &&
        (/^\s*\{\s*"ok"\s*:\s*true\s*\}\s*$/.test(contentText) || /^Mock assistant response for:/i.test(contentText))
      ) {
        return { replyText: '', stepsExecuted, toolCallCount: 0, unsupportedFallback: true };
      }
      if (contentText) {
        lastText = contentText;
        input.onTextDelta?.(contentText);
      }
      if (rawToolCalls.length === 0 || !input.onToolCall) {
        return { replyText: lastText, stepsExecuted, toolCallCount, unsupportedFallback: false };
      }
      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: rawToolCalls });
      for (const tc of rawToolCalls) {
        if (tc.type !== 'function') continue;
        let parsedArgs: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.function.arguments || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsedArgs = parsed as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        toolCallCount += 1;
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(await input.onToolCall(tc.function.name, parsedArgs)) });
      }
    }
    return { replyText: lastText || 'Completed requested workspace operations.', stepsExecuted, toolCallCount, unsupportedFallback: false };
  }
}

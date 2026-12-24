import type { ModalityParseInput, ModalityParserContext, PdfExtractionStats } from './modalityParser';
import type { PdfRenderBackend } from './pdfPageRenderer';
import { clampInt, isDisabledFlagValue, redactSecret } from './parserShared';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';
import {
  VISION_EXTRACTION_SYSTEM_INSTRUCTION,
  runVisionPdfPipeline,
} from './visionExtractionContract';

export const DEFAULT_LOCAL_VLM_CONCURRENCY = 2;
export const MAX_LOCAL_VLM_CONCURRENCY = 6;
export const DEFAULT_LOCAL_VLM_BATCH_PAGES = 1;
export const MAX_LOCAL_VLM_BATCH_PAGES = 4;
export const DEFAULT_LOCAL_VLM_TIMEOUT_MS = 90_000;
const HEALTH_PROBE_TIMEOUT_MS = 2_500;

export interface LocalVlmStatus { configured: boolean; healthy: boolean; reachable: boolean; endpoint: string | null; model: string | null; availableModels: string[]; statusText: string }
export interface LocalVlmParseOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>; fetchFn?: typeof fetch;
  allowPureJsFallback?: boolean; maxPages?: number; dpi?: number; concurrency?: number;
  batchPages?: number; timeoutMs?: number; signal?: AbortSignal; forceRenderBackend?: PdfRenderBackend;
}
export type LocalVlmParseResult =
  | { ok: true; blocks: PPStructureLayoutBlock[]; numPages: number; modelId: string; endpoint: string; elapsedMs: number; provenance: 'local_vlm_openai'; renderBackend: PdfRenderBackend; pdfExtractionStats?: PdfExtractionStats }
  | { ok: false; reason: string; elapsedMs: number };

function normalizeLocalVlmBaseUrl(rawUrl: string): { baseUrl: string; rawTrimmed: string; appendedV1: boolean } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === '/') {
      return { baseUrl: `${trimmed}/v1`, rawTrimmed: trimmed, appendedV1: true };
    }
  } catch {
    // Keep as-is; fetch will surface invalid URL error cleanly.
  }
  return { baseUrl: trimmed, rawTrimmed: trimmed, appendedV1: false };
}

function buildAuthHeaders(apiKey?: string, jsonBody = false): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (jsonBody) headers['Content-Type'] = 'application/json';
  const cleanKey = apiKey?.trim();
  if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;
  return headers;
}

function parseAvailableModels(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) ids.push(item.trim());
    else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id = (typeof rec.id === 'string' && rec.id.trim()) || (typeof rec.name === 'string' && rec.name.trim()) || '';
      if (id) ids.push(id);
    }
  }
  return Array.from(new Set(ids));
}

function extractChatCompletionText(payload: unknown): string {
  const choices = payload && typeof payload === 'object' ? (payload as { choices?: unknown }).choices : null;
  const msg = Array.isArray(choices) && choices[0] && typeof choices[0] === 'object'
    ? (choices[0] as { message?: { content?: unknown } }).message
    : null;
  const content = msg?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n');
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => {
    const reason = outerSignal?.reason instanceof Error && outerSignal.reason.name === 'AbortError'
      ? outerSignal.reason
      : Object.assign(new Error('Local VLM request cancelled by caller AbortSignal.'), { name: 'AbortError' });
    controller.abort(reason);
  };
  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) throw new Error(`Local VLM request timed out after ${timeoutMs}ms.`);
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Probes an OpenAI-compatible local VLM endpoint (`mlx_vlm.server`, Ollama `/v1`, LM Studio `/v1`). */
export async function getLocalVlmStatus(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fetchFn?: typeof fetch,
  signal?: AbortSignal,
): Promise<LocalVlmStatus> {
  const sourceEnv = env ?? process.env;
  const rawUrl = sourceEnv.FIELDNOTES_LOCAL_VLM_URL;
  const configuredModel = sourceEnv.FIELDNOTES_LOCAL_VLM_MODEL?.trim() || null;
  const apiKey = sourceEnv.FIELDNOTES_LOCAL_VLM_API_KEY?.trim() || undefined;
  if (isDisabledFlagValue(rawUrl)) {
    return { configured: false, healthy: false, reachable: false, endpoint: null, model: null, availableModels: [], statusText: 'Local VLM endpoint not configured (FIELDNOTES_LOCAL_VLM_URL unset).' };
  }
  const { baseUrl, rawTrimmed, appendedV1 } = normalizeLocalVlmBaseUrl(rawUrl!);
  const effectiveFetch = fetchFn ?? globalThis.fetch;
  const headers = buildAuthHeaders(apiKey);
  try {
    let res = await fetchWithTimeout(effectiveFetch, `${baseUrl}/models`, { method: 'GET', headers }, HEALTH_PROBE_TIMEOUT_MS, signal);
    let endpoint = baseUrl;
    if (res.status === 404 && appendedV1) {
      const fb = await fetchWithTimeout(effectiveFetch, `${rawTrimmed}/models`, { method: 'GET', headers }, HEALTH_PROBE_TIMEOUT_MS, signal);
      if (fb.ok) {
        res = fb;
        endpoint = rawTrimmed;
      }
    }
    if (!res.ok) {
      return { configured: true, healthy: false, reachable: true, endpoint, model: configuredModel, availableModels: [], statusText: `Local VLM endpoint returned HTTP ${res.status} on /models.` };
    }
    const availableModels = parseAvailableModels(await res.json().catch(() => null));
    const model = configuredModel || availableModels[0] || null;
    return { configured: true, healthy: true, reachable: true, endpoint, model, availableModels, statusText: model ? `Local VLM ready (${model} @ ${endpoint}).` : `Local VLM reachable (${endpoint}).` };
  } catch (err) {
    const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
    return { configured: true, healthy: false, reachable: false, endpoint: baseUrl, model: configuredModel, availableModels: [], statusText: `Local VLM unreachable at ${baseUrl}: ${safeMsg}` };
  }
}

function throwIfLocalVlmAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error && signal.reason.name === 'AbortError') throw signal.reason;
  const err = new Error('Local VLM parsing cancelled by caller AbortSignal.');
  err.name = 'AbortError';
  throw err;
}

/** Parses a PDF by rasterizing pages and dispatching PNG data URIs to an OpenAI-compatible local VLM endpoint. */
export async function parsePdfWithLocalVlm(
  input: Pick<ModalityParseInput, 'buffer' | 'filename' | 'title' | 'localPath'>,
  ctx?: Partial<ModalityParserContext>,
  opts?: LocalVlmParseOptions,
): Promise<LocalVlmParseResult> {
  const signal = opts?.signal ?? ctx?.signal;
  throwIfLocalVlmAborted(signal);
  const startedAt = Date.now();
  const sourceEnv = opts?.env ?? process.env;
  const rawUrl = sourceEnv.FIELDNOTES_LOCAL_VLM_URL;
  const apiKey = sourceEnv.FIELDNOTES_LOCAL_VLM_API_KEY?.trim() || undefined;
  if (isDisabledFlagValue(rawUrl)) {
    return { ok: false, reason: 'Local VLM endpoint not configured (FIELDNOTES_LOCAL_VLM_URL unset).', elapsedMs: Math.max(1, Date.now() - startedAt) };
  }
  const effectiveFetch = opts?.fetchFn ?? globalThis.fetch;
  const { baseUrl } = normalizeLocalVlmBaseUrl(rawUrl!);
  const concurrency = clampInt(opts?.concurrency ?? sourceEnv.FIELDNOTES_VISION_CONCURRENCY, DEFAULT_LOCAL_VLM_CONCURRENCY, 1, MAX_LOCAL_VLM_CONCURRENCY);
  const batchPages = clampInt(opts?.batchPages ?? sourceEnv.FIELDNOTES_VISION_BATCH_PAGES, DEFAULT_LOCAL_VLM_BATCH_PAGES, 1, MAX_LOCAL_VLM_BATCH_PAGES);
  const timeoutMs = clampInt(opts?.timeoutMs ?? sourceEnv.FIELDNOTES_VISION_TIMEOUT_MS, DEFAULT_LOCAL_VLM_TIMEOUT_MS, 100, 600_000);
  let modelId = sourceEnv.FIELDNOTES_LOCAL_VLM_MODEL?.trim() || '';
  if (!modelId) {
    throwIfLocalVlmAborted(signal);
    const status = await getLocalVlmStatus(sourceEnv, effectiveFetch, signal);
    throwIfLocalVlmAborted(signal);
    modelId = status.model || status.availableModels[0] || 'default';
  }
  const headers = buildAuthHeaders(apiKey, true);

  const res = await runVisionPdfPipeline({
    input, ctx, signal, startedAt, env: sourceEnv, keepFiles: false, allowPureJsFallback: opts?.allowPureJsFallback,
    maxPages: opts?.maxPages, dpi: opts?.dpi, forceRenderBackend: opts?.forceRenderBackend, concurrency, batchPages,
    provenance: 'local_vlm_openai', parserMode: 'local_vlm_openai', accelerator: 'local_vlm_openai',
    emitStepMessage: 'Rasterizing PDF pages for Local VLM vision extraction',
    missingBufferError: 'Missing PDF buffer for local VLM parsing.',
    noNativeRasterizerError: 'No native PDF rasterizer (pdftoppm/pymupdf/gs) available for VLM vision.',
    emptyOutputError: (p) => `Local VLM returned empty completion on pages [${p.join(',')}].`,
    emptyBlocksError: (p) => `Local VLM returned unparseable or empty blocks on pages [${p.join(',')}].`,
    defaultFailureReason: 'Local VLM returned no extractable document blocks.',
    formatError: (err) => redactSecret(err instanceof Error ? err.message : String(err), apiKey),
    dispatchBatch: async (batch, prompt, pageNumbers) => {
      throwIfLocalVlmAborted(signal);
      const contentParts = [
        { type: 'text' as const, text: prompt },
        ...batch.map((p) => ({ type: 'image_url' as const, image_url: { url: `data:image/png;base64,${p.pngBuffer.toString('base64')}` } })),
      ];
      const httpRes = await fetchWithTimeout(
        effectiveFetch,
        `${baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: modelId, temperature: 0, messages: [{ role: 'system', content: VISION_EXTRACTION_SYSTEM_INSTRUCTION }, { role: 'user', content: contentParts }] }),
        },
        timeoutMs,
        signal,
      );
      if (!httpRes.ok) {
        const errBody = await httpRes.text().catch(() => '');
        const safeDetail = redactSecret(errBody.slice(0, 300), apiKey);
        throw new Error(`Local VLM HTTP ${httpRes.status} on pages [${pageNumbers.join(',')}]: ${safeDetail || httpRes.statusText}`);
      }
      return extractChatCompletionText(await httpRes.json());
    },
  });
  throwIfLocalVlmAborted(signal);
  return res.ok ? { ...res, modelId, endpoint: baseUrl, provenance: 'local_vlm_openai' } : res;
}

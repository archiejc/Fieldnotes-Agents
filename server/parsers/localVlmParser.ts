import fs from 'node:fs/promises';
import type { ModalityParseInput, ModalityParserContext } from './modalityParser';
import {
  renderPdfPagesToPng,
  type PdfRenderBackend,
  type RenderedPdfPage,
} from './pdfPageRenderer';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';
import {
  VISION_EXTRACTION_SYSTEM_INSTRUCTION,
  buildVisionPageExtractionPrompt,
  parseVisionExtractionToBlocks,
} from './visionExtractionContract';

export const DEFAULT_LOCAL_VLM_CONCURRENCY = 2;
export const MAX_LOCAL_VLM_CONCURRENCY = 6;
export const DEFAULT_LOCAL_VLM_BATCH_PAGES = 1;
export const MAX_LOCAL_VLM_BATCH_PAGES = 4;
export const DEFAULT_LOCAL_VLM_TIMEOUT_MS = 90_000;
const HEALTH_PROBE_TIMEOUT_MS = 2_500;

export interface LocalVlmStatus {
  configured: boolean;
  healthy: boolean;
  reachable: boolean;
  endpoint: string | null;
  model: string | null;
  availableModels: string[];
  statusText: string;
}

export interface LocalVlmParseOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  allowPureJsFallback?: boolean;
  maxPages?: number;
  dpi?: number;
  concurrency?: number;
  batchPages?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  forceRenderBackend?: PdfRenderBackend;
}

export type LocalVlmParseResult =
  | {
      ok: true;
      blocks: PPStructureLayoutBlock[];
      numPages: number;
      modelId: string;
      endpoint: string;
      elapsedMs: number;
      provenance: 'local_vlm_openai';
      renderBackend: PdfRenderBackend;
    }
  | {
      ok: false;
      reason: string;
      elapsedMs: number;
    };

function isDisabledValue(raw: string | undefined): boolean {
  const clean = (raw ?? '').trim().toLowerCase();
  return !clean || clean === 'disabled' || clean === 'none' || clean === 'false' || clean === 'off';
}

function normalizeLocalVlmBaseUrl(rawUrl: string): {
  baseUrl: string;
  rawTrimmed: string;
  appendedV1: boolean;
} {
  let trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) {
    trimmed = trimmed.replace(/\/chat\/completions$/i, '');
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === '/') {
      return {
        baseUrl: `${trimmed}/v1`,
        rawTrimmed: trimmed,
        appendedV1: true,
      };
    }
  } catch {
    // Keep as-is; fetch will surface an invalid URL error cleanly.
  }
  return {
    baseUrl: trimmed,
    rawTrimmed: trimmed,
    appendedV1: false,
  };
}

function clampInt(
  raw: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = typeof raw === 'number' ? raw : raw !== undefined && raw.trim() !== '' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function sanitizeSecretFromText(text: string, secret?: string): string {
  if (!secret || secret.length < 3) return text;
  return text.split(secret).join('[REDACTED]');
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const cleanKey = apiKey?.trim();
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }
  return headers;
}

function parseAvailableModels(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item.trim());
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : typeof rec.name === 'string' && rec.name.trim()
            ? rec.name.trim()
            : '';
      if (id) ids.push(id);
    }
  }
  return Array.from(new Set(ids));
}

function extractChatCompletionText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const obj = payload as Record<string, unknown>;
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0];
  if (!first || typeof first !== 'object') return '';
  const message = (first as Record<string, unknown>).message;
  if (!message || typeof message !== 'object') return '';
  const content = (message as Record<string, unknown>).content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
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
    controller.abort(outerSignal?.reason ?? new Error('Aborted'));
  };

  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason ?? new Error('Aborted'));
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error(`Local VLM request timed out after ${timeoutMs}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Probes an OpenAI-compatible local VLM endpoint (`mlx_vlm.server`, Ollama `/v1`, LM Studio `/v1`).
 * When `FIELDNOTES_LOCAL_VLM_URL` is unset/empty or `"disabled"`, returns immediately with ZERO network requests.
 */
export async function getLocalVlmStatus(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fetchFn?: typeof fetch,
): Promise<LocalVlmStatus> {
  const sourceEnv = env ?? process.env;
  const rawUrl = sourceEnv.FIELDNOTES_LOCAL_VLM_URL;
  const configuredModel = sourceEnv.FIELDNOTES_LOCAL_VLM_MODEL?.trim() || null;
  const apiKey = sourceEnv.FIELDNOTES_LOCAL_VLM_API_KEY?.trim() || undefined;

  if (isDisabledValue(rawUrl)) {
    return {
      configured: false,
      healthy: false,
      reachable: false,
      endpoint: null,
      model: null,
      availableModels: [],
      statusText: 'Local VLM endpoint not configured (FIELDNOTES_LOCAL_VLM_URL unset).',
    };
  }

  const { baseUrl, rawTrimmed, appendedV1 } = normalizeLocalVlmBaseUrl(rawUrl!);
  const effectiveFetch = fetchFn ?? globalThis.fetch;
  const headers = buildAuthHeaders(apiKey);

  try {
    let res = await fetchWithTimeout(
      effectiveFetch,
      `${baseUrl}/models`,
      { method: 'GET', headers },
      HEALTH_PROBE_TIMEOUT_MS,
    );

    let effectiveEndpoint = baseUrl;
    if (res.status === 404 && appendedV1) {
      const fallbackRes = await fetchWithTimeout(
        effectiveFetch,
        `${rawTrimmed}/models`,
        { method: 'GET', headers },
        HEALTH_PROBE_TIMEOUT_MS,
      );
      if (fallbackRes.ok) {
        res = fallbackRes;
        effectiveEndpoint = rawTrimmed;
      }
    }

    if (!res.ok) {
      return {
        configured: true,
        healthy: false,
        reachable: true,
        endpoint: effectiveEndpoint,
        model: configuredModel,
        availableModels: [],
        statusText: `Local VLM endpoint returned HTTP ${res.status} on /models.`,
      };
    }

    let availableModels: string[] = [];
    try {
      const json = (await res.json()) as unknown;
      availableModels = parseAvailableModels(json);
    } catch {
      availableModels = [];
    }

    const activeModel = configuredModel || availableModels[0] || null;
    return {
      configured: true,
      healthy: true,
      reachable: true,
      endpoint: effectiveEndpoint,
      model: activeModel,
      availableModels,
      statusText: activeModel
        ? `Local VLM ready (${activeModel} @ ${effectiveEndpoint}).`
        : `Local VLM reachable (${effectiveEndpoint}).`,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = sanitizeSecretFromText(rawMsg, apiKey);
    return {
      configured: true,
      healthy: false,
      reachable: false,
      endpoint: baseUrl,
      model: configuredModel,
      availableModels: [],
      statusText: `Local VLM unreachable at ${baseUrl}: ${safeMsg}`,
    };
  }
}

async function runWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) break;
      results[current] = await worker(items[current]!, current);
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Parses a PDF document by rasterizing pages on the host and dispatching batched PNG data URIs
 * to an OpenAI-compatible local VLM endpoint (`mlx_vlm.server`, Ollama `/v1`, LM Studio `/v1`).
 */
export async function parsePdfWithLocalVlm(
  input: Pick<ModalityParseInput, 'buffer' | 'filename' | 'title' | 'localPath'>,
  ctx?: Partial<ModalityParserContext>,
  opts?: LocalVlmParseOptions,
): Promise<LocalVlmParseResult> {
  const startedAt = Date.now();
  const sourceEnv = opts?.env ?? process.env;
  const rawUrl = sourceEnv.FIELDNOTES_LOCAL_VLM_URL;
  const apiKey = sourceEnv.FIELDNOTES_LOCAL_VLM_API_KEY?.trim() || undefined;

  if (isDisabledValue(rawUrl)) {
    return {
      ok: false,
      reason: 'Local VLM endpoint not configured (FIELDNOTES_LOCAL_VLM_URL unset).',
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }

  let pdfBuffer = input.buffer;
  if ((!pdfBuffer || pdfBuffer.byteLength === 0) && input.localPath) {
    try {
      pdfBuffer = await fs.readFile(input.localPath);
    } catch (err) {
      return {
        ok: false,
        reason: `Failed to read PDF file: ${err instanceof Error ? err.message : String(err)}`,
        elapsedMs: Math.max(1, Date.now() - startedAt),
      };
    }
  }

  if (!pdfBuffer || pdfBuffer.byteLength === 0) {
    return {
      ok: false,
      reason: 'Missing PDF buffer for local VLM parsing.',
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const effectiveFetch = opts?.fetchFn ?? globalThis.fetch;
  const { baseUrl } = normalizeLocalVlmBaseUrl(rawUrl!);
  const concurrency = clampInt(
    opts?.concurrency ?? sourceEnv.FIELDNOTES_VISION_CONCURRENCY,
    DEFAULT_LOCAL_VLM_CONCURRENCY,
    1,
    MAX_LOCAL_VLM_CONCURRENCY,
  );
  const batchPages = clampInt(
    opts?.batchPages ?? sourceEnv.FIELDNOTES_VISION_BATCH_PAGES,
    DEFAULT_LOCAL_VLM_BATCH_PAGES,
    1,
    MAX_LOCAL_VLM_BATCH_PAGES,
  );
  const timeoutMs = clampInt(
    opts?.timeoutMs ?? sourceEnv.FIELDNOTES_VISION_TIMEOUT_MS,
    DEFAULT_LOCAL_VLM_TIMEOUT_MS,
    100,
    600_000,
  );

  let modelId = sourceEnv.FIELDNOTES_LOCAL_VLM_MODEL?.trim() || '';
  if (!modelId) {
    const status = await getLocalVlmStatus(sourceEnv, effectiveFetch);
    modelId = status.model || status.availableModels[0] || 'default';
  }

  ctx?.emitStep?.('Rasterizing PDF pages for Local VLM vision extraction');

  let rendered: Awaited<ReturnType<typeof renderPdfPagesToPng>>;
  try {
    rendered = await renderPdfPagesToPng(pdfBuffer, {
      maxPages: opts?.maxPages,
      dpi: opts?.dpi,
      env: sourceEnv,
      keepFiles: false,
      forceBackend: opts?.forceRenderBackend,
    });
  } catch (err) {
    return {
      ok: false,
      reason: `PDF rasterization failed: ${err instanceof Error ? err.message : String(err)}`,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }

  try {
    if (rendered.backend === 'pure_js_fallback' && !opts?.allowPureJsFallback) {
      return {
        ok: false,
        reason:
          'No native PDF rasterizer (pdftoppm/pymupdf/gs) available for VLM vision.',
        elapsedMs: Math.max(1, Date.now() - startedAt),
      };
    }

    const batches: RenderedPdfPage[][] = [];
    for (let i = 0; i < rendered.pages.length; i += batchPages) {
      batches.push(rendered.pages.slice(i, i + batchPages));
    }

    const filename = input.filename || input.title || 'document.pdf';
    const headers: Record<string, string> = {
      ...buildAuthHeaders(apiKey),
      'Content-Type': 'application/json',
    };

    const batchOutcomes = await runWithConcurrency(
      batches,
      concurrency,
      async (batch): Promise<{ ok: true; blocks: PPStructureLayoutBlock[] } | { ok: false; error: string }> => {
        const pageNumbers = batch.map((p) => p.pageNo);
        const prompt = buildVisionPageExtractionPrompt({
          filename,
          pageNumbers,
          totalPages: rendered.totalPages,
        });

        const contentParts: Array<
          | { type: 'text'; text: string }
          | { type: 'image_url'; image_url: { url: string } }
        > = [
          { type: 'text', text: prompt },
          ...batch.map((p) => ({
            type: 'image_url' as const,
            image_url: {
              url: `data:image/png;base64,${p.pngBuffer.toString('base64')}`,
            },
          })),
        ];

        const reqBody = {
          model: modelId,
          temperature: 0,
          messages: [
            { role: 'system', content: VISION_EXTRACTION_SYSTEM_INSTRUCTION },
            { role: 'user', content: contentParts },
          ],
        };

        try {
          const res = await fetchWithTimeout(
            effectiveFetch,
            `${baseUrl}/chat/completions`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify(reqBody),
            },
            timeoutMs,
            opts?.signal,
          );

          if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            const safeDetail = sanitizeSecretFromText(errBody.slice(0, 300), apiKey);
            return {
              ok: false,
              error: `Local VLM HTTP ${res.status} on pages [${pageNumbers.join(',')}]: ${safeDetail || res.statusText}`,
            };
          }

          const json = (await res.json()) as unknown;
          const replyText = extractChatCompletionText(json);
          if (!replyText.trim()) {
            return {
              ok: false,
              error: `Local VLM returned empty completion on pages [${pageNumbers.join(',')}].`,
            };
          }

          const blocks = parseVisionExtractionToBlocks(replyText, pageNumbers, {
            provenance: 'local_vlm_openai',
            parserMode: 'local_vlm_openai',
            accelerator: 'local_vlm_openai',
          });
          if (blocks.length === 0) {
            return {
              ok: false,
              error: `Local VLM returned unparseable or empty blocks on pages [${pageNumbers.join(',')}].`,
            };
          }
          return { ok: true, blocks };
        } catch (err) {
          const rawErr = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            error: sanitizeSecretFromText(rawErr, apiKey),
          };
        }
      },
    );

    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const allBlocks: PPStructureLayoutBlock[] = [];
    const errors: string[] = [];

    for (const outcome of batchOutcomes) {
      if (outcome.ok) {
        for (const blk of outcome.blocks) {
          allBlocks.push({
            ...blk,
            structuredPayload: {
              ...(blk.structuredPayload ?? {}),
              parserProvenance: 'local_vlm_openai',
              parserMode: 'local_vlm_openai',
              accelerator: 'local_vlm_openai',
              elapsedMs,
            },
          });
        }
      } else {
        errors.push(outcome.error);
      }
    }

    if (allBlocks.length === 0) {
      return {
        ok: false,
        reason: errors[0] || 'Local VLM returned no extractable document blocks.',
        elapsedMs,
      };
    }

    return {
      ok: true,
      blocks: allBlocks,
      numPages: rendered.totalPages,
      modelId,
      endpoint: baseUrl,
      elapsedMs,
      provenance: 'local_vlm_openai',
      renderBackend: rendered.backend,
    };
  } finally {
    await rendered.cleanup();
  }
}

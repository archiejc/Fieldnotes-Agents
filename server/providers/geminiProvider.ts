import fs from 'node:fs';
import {
  FileState,
  GoogleGenAI,
  ThinkingLevel,
  createPartFromBase64,
  createPartFromUri,
  type GoogleGenAIOptions,
  type HttpOptions,
  type Part,
} from '@google/genai';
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
import { extractJsonPayload } from './crypto';
import { normalizeOrigin, scrubSecretFromMessage } from './localDeployConfig';

export const DEFAULT_GEMINI_TIMEOUT_MS = 180_000;
const TRANSIENT_RETRY_BACKOFF_MS = 400;

export type VertexCredentialsValidationResult =
  | { ok: true; type: string; parsed: Record<string, unknown> }
  | { ok: false; message: string };

/**
 * Validates Vertex AI ADC `credentialsJson` BEFORE passing into Google SDK.
 * Supports official credential types: `service_account`, `authorized_user`,
 * `external_account`, and `external_account_authorized_user`.
 */
export function validateVertexCredentialsJson(
  rawCredentialsJson: string | null | undefined,
): VertexCredentialsValidationResult {
  const trimmed = (rawCredentialsJson ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      message: 'Vertex AI credentialsJson must be a non-empty JSON object.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      message: 'Invalid Vertex AI credentialsJson: must be valid JSON.',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      message: 'Invalid Vertex AI credentialsJson: root value must be a JSON object.',
    };
  }
  const obj = parsed as Record<string, unknown>;
  const credType = typeof obj.type === 'string' ? obj.type.trim() : '';
  const hasNonEmptyString = (key: string): boolean =>
    typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0;

  switch (credType) {
    case 'service_account':
      if (!hasNonEmptyString('client_email') || !hasNonEmptyString('private_key')) {
        return {
          ok: false,
          message:
            'Invalid Vertex AI service_account credentialsJson: requires non-empty "client_email" and "private_key".',
        };
      }
      return { ok: true, type: credType, parsed: obj };
    case 'authorized_user':
      if (!hasNonEmptyString('client_id') || !hasNonEmptyString('refresh_token')) {
        return {
          ok: false,
          message:
            'Invalid Vertex AI authorized_user credentialsJson: requires non-empty "client_id" and "refresh_token".',
        };
      }
      return { ok: true, type: credType, parsed: obj };
    case 'external_account':
    case 'external_account_authorized_user':
      if (!hasNonEmptyString('audience')) {
        return {
          ok: false,
          message:
            `Invalid Vertex AI ${credType} credentialsJson: requires non-empty "audience".`,
        };
      }
      return { ok: true, type: credType, parsed: obj };
    default:
      return {
        ok: false,
        message:
          'Invalid Vertex AI credentialsJson: "type" must be "service_account", "authorized_user", or "external_account".',
      };
  }
}

export interface GeminiProviderConfig {
  kind: 'gemini_api' | 'vertex_adc';
  apiKey?: string | null;
  baseUrl?: string | null;
  project?: string | null;
  location?: string | null;
  credentialsJson?: string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

const LARGE_FILE_UPLOAD_THRESHOLD_BYTES = 15 * 1024 * 1024;
const FILE_POLL_INTERVAL_MS = 500;
const FILE_POLL_MAX_ATTEMPTS = 60;
const EMBED_BATCH_LIMIT = 100;

function parsePositiveTimeoutEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return undefined;
}

function normalizeGeminiEmbedModelId(modelId: string): string {
  return modelId.trim().replace(/^(?:publishers\/google\/)?models\//, '');
}

function isVertexSingleItemEmbedModel(modelId: string): boolean {
  const normalized = normalizeGeminiEmbedModelId(modelId);
  return (
    (normalized.includes('gemini') && normalized !== 'gemini-embedding-001') ||
    normalized.includes('maas')
  );
}

function isGemini4SeriesModel(modelId: string): boolean {
  return /^(?:gemini-4-(?:hydrogen|neon|argon|carbon|helium)|gemini-helium)\b/i.test(
    modelId.trim(),
  );
}

function parseThinkingLevelName(raw: string | undefined): ThinkingLevel | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'minimal') return ThinkingLevel.MINIMAL;
  if (normalized === 'low') return ThinkingLevel.LOW;
  if (normalized === 'medium') return ThinkingLevel.MEDIUM;
  if (normalized === 'high') return ThinkingLevel.HIGH;
  return null;
}

function resolveGemini4ThinkingLevel(
  envSource: Record<string, string | undefined> = process.env,
  slot?: string,
): ThinkingLevel {
  if (slot === 'multimodal_ingest') {
    return (
      parseThinkingLevelName(envSource.FIELDNOTES_GEMINI_INGEST_THINKING_LEVEL) ??
      ThinkingLevel.MEDIUM
    );
  }
  return (
    parseThinkingLevelName(envSource.FIELDNOTES_GEMINI_THINKING_LEVEL) ??
    ThinkingLevel.HIGH
  );
}

function isLightweightGeminiModel(modelId: string): boolean {
  return /flash|lite/i.test(modelId.trim());
}

function isInternalAbortOrTimeoutError(err: unknown, status?: number): boolean {
  if (status === 408 || status === 504) return true;
  const errName = (err as { name?: string } | null)?.name ?? '';
  if (errName === 'AbortError' || errName === 'TimeoutError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /this operation was aborted|operation was aborted|aborterror|timeouterror|deadline_exceeded|timed?\s*out|etimedout|headers\s*timeout|body\s*timeout/i.test(
    msg,
  );
}

function makeCallerAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('Gemini request cancelled by caller AbortSignal.');
  err.name = 'AbortError';
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeCallerAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeCallerAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GeminiProviderAdapter {
  private readonly config: GeminiProviderConfig;

  constructor(config: GeminiProviderConfig) {
    this.config = config;
  }

  public resolveTimeoutMs(): number {
    if (
      typeof this.config.timeoutMs === 'number' &&
      Number.isFinite(this.config.timeoutMs) &&
      this.config.timeoutMs > 0
    ) {
      return Math.floor(this.config.timeoutMs);
    }
    const envSource = this.config.env ?? process.env;
    const parsedEnvTimeout =
      parsePositiveTimeoutEnv(envSource.FIELDNOTES_GEMINI_TIMEOUT_MS) ??
      parsePositiveTimeoutEnv(envSource.GEMINI_TIMEOUT_MS);
    return parsedEnvTimeout ?? DEFAULT_GEMINI_TIMEOUT_MS;
  }

  private createClient(): GoogleGenAI {
    const envSource = this.config.env ?? process.env;
    const baseUrl = this.config.baseUrl?.trim() || undefined;
    const mergedHeaders: Record<string, string> = {
      'User-Agent': 'aistudio-build',
      ...(this.config.headers ?? {}),
    };
    const timeout = this.resolveTimeoutMs();

    const httpOptions: HttpOptions = {
      ...(baseUrl ? { baseUrl } : {}),
      headers: mergedHeaders,
      retryOptions: { attempts: 1 },
      timeout,
    };

    if (this.config.kind === 'gemini_api') {
      const apiKey = this.config.apiKey?.trim();
      if (!apiKey) {
        throw new Error('Gemini API key is required for provider kind "gemini_api".');
      }
      const opts: GoogleGenAIOptions = {
        vertexai: false,
        apiKey,
        httpOptions,
      };
      return new GoogleGenAI(opts);
    }

    const project =
      this.config.project?.trim() ||
      envSource.GOOGLE_CLOUD_PROJECT?.trim() ||
      envSource.GCLOUD_PROJECT?.trim();
    const location =
      this.config.location?.trim() || envSource.GOOGLE_CLOUD_LOCATION?.trim() || 'us-central1';

    if (!project) {
      throw new Error(
        'Google Cloud project ID is required for Vertex AI ADC ("vertex_adc"). Provide extraConfig.project or set GOOGLE_CLOUD_PROJECT.',
      );
    }

    let googleAuthOptions: GoogleGenAIOptions['googleAuthOptions'];
    const rawCreds = this.config.credentialsJson?.trim();
    const credentialsFile =
      envSource.GOOGLE_APPLICATION_CREDENTIALS?.trim() ||
      envSource.google_application_credentials?.trim();
    if (rawCreds) {
      const validation = validateVertexCredentialsJson(rawCreds);
      if (!validation.ok) {
        throw new Error(validation.message);
      }
      googleAuthOptions = { credentials: validation.parsed };
    } else if (credentialsFile) {
      googleAuthOptions = { keyFilename: credentialsFile };
    }
    // Leave normal ADC discovery, including workload identity and metadata, to the SDK.

    const opts: GoogleGenAIOptions = {
      vertexai: true,
      project,
      location,
      ...(googleAuthOptions ? { googleAuthOptions } : {}),
      httpOptions,
    };
    return new GoogleGenAI(opts);
  }

  private normalizeFinalInternalAbortError(err: unknown, modelId: string): unknown {
    const status = (err as { status?: number } | null)?.status;
    if (!isInternalAbortOrTimeoutError(err, status)) {
      return err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/timed?\s*out/i.test(msg) && msg.includes(modelId)) {
      return err;
    }
    const wrapped = new Error(
      `Gemini request timed out or was aborted after ${this.resolveTimeoutMs()}ms (model: ${modelId}): ${msg}`,
    );
    wrapped.name = (err as { name?: string } | null)?.name || 'AbortError';
    return wrapped;
  }

  private async executeWithModelFallback<R>(
    cleanModel: string,
    isLiveEndpoint: boolean,
    invoke: (targetModel: string) => Promise<R>,
    callerSignal?: AbortSignal,
  ): Promise<R> {
    if (callerSignal?.aborted) {
      throw makeCallerAbortError(callerSignal);
    }

    const isLightweight = isLightweightGeminiModel(cleanModel);

    try {
      return await invoke(cleanModel);
    } catch (err) {
      // Distinguish caller AbortSignal cancellation from internal SDK/fetch request timeout abort
      if (callerSignal?.aborted) {
        throw err;
      }

      const status = (err as { status?: number } | null)?.status;
      const msg = err instanceof Error ? err.message : String(err);

      // 1. FreeTier limit: 0 429 on flagship model -> downgrade directly to gemini-3.1-flash-lite
      //    (NEVER route onto gemini-4-hydrogen!)
      const isFreeTierPaidModel429 =
        (status === 429 || /RESOURCE_EXHAUSTED/i.test(msg)) &&
        /limit:\s*0\b|FreeTier/i.test(msg) &&
        !isLightweight &&
        cleanModel !== 'gemini-3.1-flash-lite';
      if (isFreeTierPaidModel429) {
        try {
          return await invoke('gemini-3.1-flash-lite');
        } catch (fbErr) {
          if (callerSignal?.aborted) throw fbErr;
          throw this.normalizeFinalInternalAbortError(fbErr, 'gemini-3.1-flash-lite');
        }
      }

      // 2. Transient 503 / 504 / 408 / internal request abort / timeout:
      //    - Lightweight model (/flash|lite/i): retry cleanModel ONCE after bounded 400ms backoff;
      //      NEVER reverse-fallback onto flagship models (gemini-4-hydrogen / gemini-4-neon)!
      //    - Flagship model: fall back downward to gemini-3.1-flash-lite.
      const isTransientDemandOrAbort =
        status === 503 ||
        status === 504 ||
        status === 408 ||
        isInternalAbortOrTimeoutError(err, status) ||
        /high demand|UNAVAILABLE|overloaded/i.test(msg);

      if (isTransientDemandOrAbort) {
        if (isLightweight) {
          await sleep(TRANSIENT_RETRY_BACKOFF_MS, callerSignal);
          try {
            return await invoke(cleanModel);
          } catch (retryErr) {
            if (callerSignal?.aborted) throw retryErr;
            throw this.normalizeFinalInternalAbortError(retryErr, cleanModel);
          }
        }

        // Flagship model falls back downward to gemini-3.1-flash-lite
        try {
          return await invoke('gemini-3.1-flash-lite');
        } catch (fbErr) {
          if (callerSignal?.aborted) throw fbErr;
          throw this.normalizeFinalInternalAbortError(fbErr, 'gemini-3.1-flash-lite');
        }
      }

      if (!isLiveEndpoint) {
        throw err;
      }

      // 3. Retired model 404 on live endpoint -> downward fallback to flash-lite / flash-latest
      const isRetiredModel404 =
        (status === 404 || /NOT_FOUND/i.test(msg)) &&
        /no longer available|not found|is not supported/i.test(msg);

      if (isRetiredModel404) {
        const candidates = ['gemini-3.1-flash-lite', 'gemini-flash-latest'].filter(
          (m) => m !== cleanModel,
        );
        let last404Err: unknown = err;
        for (const candidate of candidates) {
          try {
            return await invoke(candidate);
          } catch (fallbackErr) {
            if (callerSignal?.aborted) throw fallbackErr;
            last404Err = fallbackErr;
            const fbStatus = (fallbackErr as { status?: number } | null)?.status;
            const fbMsg =
              fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            if (!(fbStatus === 404 || /not found|NOT_FOUND/i.test(fbMsg))) {
              throw fallbackErr;
            }
          }
        }
        throw last404Err;
      }

      throw err;
    }
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T> & { signal?: AbortSignal },
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for Gemini generateStructured.');
    }

    const callerSignal = opts?.signal ?? input.signal;
    if (callerSignal?.aborted) {
      throw makeCallerAbortError(callerSignal);
    }

    const ai = this.createClient();
    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const parts: Part[] = [];
    const uploadedFileNames: string[] = [];

    try {
      for (const att of input.attachments ?? []) {
        const shouldUseFilesApi =
          this.config.kind === 'gemini_api' &&
          !this.config.baseUrl?.trim() &&
          att.buffer.byteLength >= LARGE_FILE_UPLOAD_THRESHOLD_BYTES;

        if (shouldUseFilesApi) {
          const uploadSource =
            att.localPath && fs.existsSync(att.localPath)
              ? att.localPath
              : new Blob([new Uint8Array(att.buffer)], { type: att.mimeType });
          let uploaded = await ai.files.upload({
            file: uploadSource,
            config: {
              mimeType: att.mimeType,
              ...(att.filename ? { displayName: att.filename } : {}),
              ...(callerSignal ? { abortSignal: callerSignal } : {}),
            },
          });

          if (uploaded.name) {
            uploadedFileNames.push(uploaded.name);
          }

          let attempts = 0;
          while (uploaded.state === FileState.PROCESSING && attempts < FILE_POLL_MAX_ATTEMPTS) {
            await sleep(FILE_POLL_INTERVAL_MS, callerSignal);
            attempts += 1;
            if (!uploaded.name) break;
            uploaded = await ai.files.get({ name: uploaded.name });
          }

          if (uploaded.state === FileState.FAILED) {
            throw new Error(
              `Gemini file processing failed for "${att.filename ?? uploaded.name ?? 'attachment'}".`,
            );
          }

          if (uploaded.uri) {
            parts.push(createPartFromUri(uploaded.uri, uploaded.mimeType ?? att.mimeType));
            continue;
          }
        }

        parts.push(createPartFromBase64(att.buffer.toString('base64'), att.mimeType));
      }

      parts.push({ text: input.userPrompt });

      const callGenerate = (targetModel: string) =>
        ai.models.generateContent({
          model: targetModel,
          contents: [{ role: 'user', parts }],
          config: {
            ...(input.systemInstruction.trim()
              ? { systemInstruction: input.systemInstruction }
              : {}),
            ...(isGemini4SeriesModel(targetModel)
              ? {
                  thinkingConfig: {
                    thinkingLevel: resolveGemini4ThinkingLevel(this.config.env, input.slot),
                  },
                }
              : { maxOutputTokens: 16384 }),
            responseMimeType: 'application/json',
            responseJsonSchema: jsonSchema,
            ...(callerSignal ? { abortSignal: callerSignal } : {}),
          },
        });

      const isLiveEndpoint = !this.config.baseUrl?.trim();
      const response = await this.executeWithModelFallback(
        cleanModel,
        isLiveEndpoint,
        callGenerate,
        callerSignal,
      );

      const rawText = response.text ?? '';
      const parsedJson = extractJsonPayload(rawText);
      return input.outputSchema.parse(parsedJson);
    } finally {
      for (const fileName of uploadedFileNames) {
        try {
          await ai.files.delete({ name: fileName });
        } catch {
          // Best-effort cleanup of uploaded ephemeral media
        }
      }
    }
  }

  async embedTexts(
    modelId: string,
    texts: string[],
    opts?: { isQuery?: boolean },
  ): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    const cleanModel = normalizeGeminiEmbedModelId(modelId);
    if (!cleanModel) {
      throw new Error('Model ID is required for Gemini embedTexts.');
    }

    const ai = this.createClient();
    const taskType = opts?.isQuery ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
    const vectors: number[][] = [];

    const embedSingle = async (text: string): Promise<number[]> => {
      const res = await ai.models.embedContent({
        model: cleanModel,
        contents: { parts: [{ text }] },
        config: {
          outputDimensionality: 768,
          taskType,
        },
      });
      const firstValues = res.embeddings?.[0]?.values ?? [];
      return normalizeEmbeddingTo768(firstValues);
    };

    if (this.config.kind === 'vertex_adc' && isVertexSingleItemEmbedModel(cleanModel)) {
      for (const text of texts) {
        vectors.push(await embedSingle(text));
      }
      return vectors;
    }

    for (let i = 0; i < texts.length; i += EMBED_BATCH_LIMIT) {
      const batch = texts.slice(i, i + EMBED_BATCH_LIMIT);
      // Pass explicit Content[] ({ parts: [{ text }] }) so multimodal embedding models
      // like `gemini-embedding-2` embed each text separately instead of fusing a string[]
      // into a single multi-part Content vector.
      const batchContents = batch.map((text) => ({ parts: [{ text }] }));
      let res;
      try {
        res = await ai.models.embedContent({
          model: cleanModel,
          contents: batchContents,
          config: {
            outputDimensionality: 768,
            taskType,
          },
        });
      } catch (embErr) {
        const embStatus = (embErr as { status?: number } | null)?.status;
        const embMsg = embErr instanceof Error ? embErr.message : String(embErr);
        const isEmbed404 =
          (embStatus === 404 || /NOT_FOUND|not found/i.test(embMsg)) &&
          cleanModel !== 'gemini-embedding-001' &&
          !this.config.baseUrl?.trim();
        if (!isEmbed404) throw embErr;
        res = await ai.models.embedContent({
          model: 'gemini-embedding-001',
          contents: batchContents,
          config: {
            outputDimensionality: 768,
            taskType,
          },
        });
      }

      const returned = res.embeddings ?? [];
      if (returned.length === batch.length) {
        for (const emb of returned) {
          vectors.push(normalizeEmbeddingTo768(emb.values ?? []));
        }
        continue;
      }

      if (batch.length > 1) {
        // Fallback to bounded-concurrency per-item embedding when an endpoint collapses batch input
        const CONCURRENCY = 4;
        for (let j = 0; j < batch.length; j += CONCURRENCY) {
          const slice = batch.slice(j, j + CONCURRENCY);
          const itemVecs = await Promise.all(slice.map((t) => embedSingle(t)));
          vectors.push(...itemVecs);
        }
        continue;
      }

      throw new Error(
        `Gemini embedContent returned ${returned.length} embeddings for batch of ${batch.length} texts.`,
      );
    }

    return vectors;
  }

  private classifyGeminiTestError(
    err: unknown,
    opts: { duringInference: boolean; requestedModel: string | null },
  ): {
    errorKind: TestProviderErrorKind;
    httpStatus?: number;
    serviceReachable: boolean;
  } {
    const httpStatus = (err as { status?: number } | null)?.status;
    const msg = err instanceof Error ? err.message : String(err);
    const causeCode = (err as { cause?: { code?: string }; code?: string } | null)?.cause?.code
      ?? (err as { code?: string } | null)?.code;

    if (
      /Invalid Vertex AI.*credentialsJson/i.test(msg) ||
      /credentialsJson/i.test(msg)
    ) {
      return { errorKind: 'invalid_credentials_json', httpStatus, serviceReachable: false };
    }
    if (
      httpStatus === 401 ||
      httpStatus === 403 ||
      /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|API key.*required|not valid/i.test(msg)
    ) {
      return { errorKind: 'auth_failed', httpStatus, serviceReachable: httpStatus !== undefined };
    }
    if (isInternalAbortOrTimeoutError(err, httpStatus)) {
      return { errorKind: 'timeout', httpStatus, serviceReachable: false };
    }
    if (
      causeCode === 'ECONNREFUSED' ||
      causeCode === 'ENOTFOUND' ||
      causeCode === 'EHOSTUNREACH' ||
      causeCode === 'ECONNRESET' ||
      /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed|network/i.test(msg)
    ) {
      return { errorKind: 'network_unreachable', httpStatus, serviceReachable: false };
    }
    if (
      httpStatus === 404 ||
      /NOT_FOUND|not found|is not supported|no longer available/i.test(msg)
    ) {
      return {
        errorKind: opts.duringInference || opts.requestedModel ? 'model_not_found' : 'endpoint_not_found',
        httpStatus,
        serviceReachable: true,
      };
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

  async testConnection(opts?: {
    modelId?: string | null;
    slot?: TaskModelSlot;
    exactModelRequired?: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const requestedModel = opts?.modelId?.trim() || null;
    const isEmbeddingProbe =
      opts?.slot === 'embedding' ||
      Boolean(requestedModel && requestedModel.toLowerCase().includes('embed'));
    const capability: TestProviderResponse['capability'] = isEmbeddingProbe
      ? 'embedding'
      : opts?.slot === 'multimodal_ingest'
        ? 'multimodal'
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

    if (this.config.kind === 'vertex_adc' && this.config.credentialsJson?.trim()) {
      const validation = validateVertexCredentialsJson(this.config.credentialsJson);
      if (!validation.ok) {
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          message: validation.message,
          error: validation.message,
          errorKind: 'invalid_credentials_json',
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
    }

    let serviceReachable = false;
    let listSucceeded = false;
    const catalogModels: string[] = [];
    let modelInCatalog: boolean | null = null;

    try {
      const ai = this.createClient();

      try {
        const pager = await ai.models.list({ config: { pageSize: 20 } });
        for (const item of pager.page ?? []) {
          if (item.name) {
            const cleaned = item.name.replace(/^(?:publishers\/google\/)?models\//, '');
            if (cleaned && !catalogModels.includes(cleaned)) {
              catalogModels.push(cleaned);
            }
          }
        }
        listSucceeded = true;
        serviceReachable = true;
      } catch (listErr) {
        const classified = this.classifyGeminiTestError(listErr, {
          duringInference: false,
          requestedModel,
        });
        if (
          classified.errorKind === 'auth_failed' ||
          classified.errorKind === 'network_unreachable' ||
          classified.errorKind === 'timeout' ||
          classified.errorKind === 'invalid_credentials_json'
        ) {
          throw listErr;
        }
        if (classified.httpStatus !== undefined) {
          serviceReachable = true;
        }
      }

      const cleanCatalog = catalogModels.slice(0, 20);
      const defaultProbe = isEmbeddingProbe
        ? cleanCatalog.find((m) => m.toLowerCase().includes('embed')) || 'gemini-embedding-2'
        : cleanCatalog.find((m) => !m.toLowerCase().includes('embed')) || 'gemini-3.1-flash-lite';
      const probeModel =
        (requestedModel && requestedModel !== 'default' ? requestedModel : null) ||
        defaultProbe;

      modelInCatalog =
        listSucceeded && cleanCatalog.length > 0
          ? cleanCatalog.includes(probeModel)
          : null;

      let effectiveModel = probeModel;
      let inferenceVerified = false;
      let embeddingVerified = false;

      if (isEmbeddingProbe) {
        if (opts?.exactModelRequired) {
          const cleanEmbedModel = normalizeGeminiEmbedModelId(probeModel);
          const singleRes = await ai.models.embedContent({
            model: cleanEmbedModel,
            contents: [{ parts: [{ text: 'connectivity check' }] }],
            config: {
              outputDimensionality: 768,
              taskType: 'RETRIEVAL_QUERY',
            },
          });
          const vec = singleRes.embeddings?.[0]?.values ?? [];
          if (vec.length === 0) {
            throw new Error('Gemini embedContent returned empty vector.');
          }
          effectiveModel = cleanEmbedModel;
        } else {
          const vectors = await this.embedTexts(probeModel, ['connectivity check'], {
            isQuery: true,
          });
          if (vectors.length !== 1 || !vectors[0] || vectors[0].length === 0) {
            throw new Error('Gemini embedTexts returned empty vector.');
          }
        }
        embeddingVerified = true;
      } else {
        const callGen = (targetModel: string) =>
          ai.models.generateContent({
            model: targetModel,
            contents: 'Reply with {"ok":true}',
            ...(isGemini4SeriesModel(targetModel)
              ? { config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } }
              : {}),
          });

        if (opts?.exactModelRequired) {
          await callGen(probeModel);
          effectiveModel = probeModel;
        } else {
          const isLiveEndpoint = !this.config.baseUrl?.trim();
          await this.executeWithModelFallback(
            probeModel,
            isLiveEndpoint,
            async (targetModel) => {
              effectiveModel = targetModel;
              return callGen(targetModel);
            },
          );
        }
        inferenceVerified = true;
      }

      serviceReachable = true;
      const downgradeReason =
        requestedModel &&
        requestedModel !== 'default' &&
        effectiveModel !== requestedModel
          ? `Requested model "${requestedModel}" fell back to "${effectiveModel}".`
          : null;

      const latencyMs = Math.max(1, Date.now() - started);
      return {
        ok: true,
        latencyMs,
        message: `Connected to ${this.config.kind === 'vertex_adc' ? 'Vertex AI ADC' : 'Google Gemini API'} (${effectiveModel}, ${latencyMs}ms).`,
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
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = scrubSecretFromMessage(rawMessage, this.config.apiKey);
      const classified = this.classifyGeminiTestError(err, {
        duringInference: serviceReachable,
        requestedModel,
      });
      const cleanCatalog = catalogModels.slice(0, 20);
      return {
        ok: false,
        latencyMs,
        message: `Gemini connection failed: ${safeMessage}`,
        error: safeMessage,
        errorKind: classified.errorKind,
        ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
        serviceReachable: serviceReachable || classified.serviceReachable,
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
  }> {
    const cleanModel = input.modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for Gemini agent tool loop.');
    }

    const ai = this.createClient();
    const maxSteps = Math.max(1, Math.min(8, input.maxSteps ?? 5));
    const functionDeclarations = input.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.parametersJsonSchema,
    }));

    type GeminiContentItem = {
      role: 'user' | 'model';
      parts: Part[];
    };

    const contents: GeminiContentItem[] = [
      {
        role: 'user',
        parts: [{ text: input.userPrompt }],
      },
    ];

    let toolCallCount = 0;
    let stepsExecuted = 0;
    let lastText = '';

    for (let step = 0; step < maxSteps; step += 1) {
      if (input.signal?.aborted) {
        throw makeCallerAbortError(input.signal);
      }
      stepsExecuted += 1;

      const isLiveEndpoint = !this.config.baseUrl?.trim();
      const response = await this.executeWithModelFallback(
        cleanModel,
        isLiveEndpoint,
        (targetModel) =>
          ai.models.generateContent({
            model: targetModel,
            contents,
            config: {
              ...(input.systemInstruction.trim()
                ? { systemInstruction: input.systemInstruction }
                : {}),
              ...(isGemini4SeriesModel(targetModel)
                ? {
                    thinkingConfig: {
                      thinkingLevel: resolveGemini4ThinkingLevel(this.config.env),
                    },
                  }
                : {}),
              tools: [{ functionDeclarations }],
              ...(input.signal ? { abortSignal: input.signal } : {}),
            },
          }),
        input.signal,
      );

      const modelParts = response.candidates?.[0]?.content?.parts ?? [];
      if (modelParts.length > 0) {
        contents.push({
          role: 'model',
          parts: modelParts as Part[],
        });
      }

      const fnCalls =
        response.functionCalls && response.functionCalls.length > 0
          ? response.functionCalls
          : modelParts
              .map(
                (p) =>
                  (
                    p as {
                      functionCall?: {
                        id?: string;
                        name?: string;
                        args?: Record<string, unknown>;
                      };
                    }
                  ).functionCall,
              )
              .filter(
                (
                  fc,
                ): fc is {
                  id?: string;
                  name?: string;
                  args?: Record<string, unknown>;
                } => Boolean(fc?.name),
              );

      const responseText = typeof response.text === 'string' ? response.text.trim() : '';
      if (responseText) {
        lastText = responseText;
        input.onTextDelta?.(responseText);
      }

      if (!fnCalls || fnCalls.length === 0 || !input.onToolCall) {
        return {
          replyText: lastText,
          stepsExecuted,
          toolCallCount,
        };
      }

      const fnResponseParts: Part[] = [];
      for (const call of fnCalls) {
        const fnName = call.name ?? '';
        if (!fnName) continue;
        toolCallCount += 1;
        const fnArgs =
          call.args && typeof call.args === 'object' && !Array.isArray(call.args)
            ? (call.args as Record<string, unknown>)
            : {};
        const outcome = await input.onToolCall(fnName, fnArgs);
        fnResponseParts.push({
          functionResponse: {
            ...(call.id ? { id: call.id } : {}),
            name: fnName,
            response: outcome,
          },
        } as Part);
      }

      contents.push({
        role: 'user',
        parts: fnResponseParts,
      });
    }

    return {
      replyText: lastText || 'Completed requested workspace operations.',
      stepsExecuted,
      toolCallCount,
    };
  }
}

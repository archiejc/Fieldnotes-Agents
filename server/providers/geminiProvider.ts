import fs from 'node:fs';
import { FileState, GoogleGenAI, ThinkingLevel, createPartFromBase64, createPartFromUri, type GoogleGenAIOptions, type HttpOptions, type Part } from '@google/genai';
import type { TaskModelSlot, TestProviderErrorKind, TestProviderResponse } from '../../src/domain/apiTypes';
import { normalizeEmbeddingTo768, zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { extractJsonPayload } from './crypto';
import { normalizeOrigin, scrubSecretFromMessage } from './localDeployConfig';
import { buildTestResponse, getHttpStatus, initTestProbe, isAbortOrTimeoutError, isNetworkUnreachableError, makeAbortError, sleepWithAbort } from './providerShared';

export const DEFAULT_GEMINI_TIMEOUT_MS = 180_000;
const TRANSIENT_RETRY_BACKOFF_MS = 400;
const LARGE_FILE_UPLOAD_THRESHOLD_BYTES = 15 * 1024 * 1024;
const FILE_POLL_INTERVAL_MS = 500;
const FILE_POLL_MAX_ATTEMPTS = 60;
const EMBED_BATCH_LIMIT = 100;

export type VertexCredentialsValidationResult =
  | { ok: true; type: string; parsed: Record<string, unknown> }
  | { ok: false; message: string };

const VERTEX_REQUIRED_FIELDS: Record<string, ReadonlyArray<string>> = {
  service_account: ['client_email', 'private_key'],
  authorized_user: ['client_id', 'refresh_token'],
  external_account: ['audience'],
  external_account_authorized_user: ['audience'],
};

/** Validates Vertex AI ADC `credentialsJson` before passing to the Google SDK. */
export function validateVertexCredentialsJson(rawCredentialsJson: string | null | undefined): VertexCredentialsValidationResult {
  const trimmed = (rawCredentialsJson ?? '').trim();
  if (!trimmed) return { ok: false, message: 'Vertex AI credentialsJson must be a non-empty JSON object.' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, message: 'Invalid Vertex AI credentialsJson: must be valid JSON.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'Invalid Vertex AI credentialsJson: root value must be a JSON object.' };
  }
  const obj = parsed as Record<string, unknown>;
  const credType = typeof obj.type === 'string' ? obj.type.trim() : '';
  const required = VERTEX_REQUIRED_FIELDS[credType];
  if (!required) {
    return {
      ok: false,
      message: 'Invalid Vertex AI credentialsJson: "type" must be "service_account", "authorized_user", or "external_account".',
    };
  }
  for (const field of required) {
    if (typeof obj[field] !== 'string' || !(obj[field] as string).trim()) {
      const label = required.map((f) => `"${f}"`).join(' and ');
      return { ok: false, message: `Invalid Vertex AI ${credType} credentialsJson: requires non-empty ${label}.` };
    }
  }
  return { ok: true, type: credType, parsed: obj };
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

const THINKING_LEVEL_MAP: Record<string, ThinkingLevel> = { minimal: ThinkingLevel.MINIMAL, low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH };

function parsePositiveTimeoutEnv(raw: string | undefined): number | undefined {
  const num = Number(raw?.trim());
  return raw?.trim() && Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
}

function normalizeGeminiEmbedModelId(modelId: string): string {
  return modelId.trim().replace(/^(?:publishers\/google\/)?models\//, '');
}

function isVertexSingleItemEmbedModel(modelId: string): boolean {
  const n = normalizeGeminiEmbedModelId(modelId);
  return (n.includes('gemini') && n !== 'gemini-embedding-001') || n.includes('maas');
}

function isGemini4SeriesModel(modelId: string): boolean {
  return /^(?:gemini-4-(?:hydrogen|neon|argon|carbon|helium)|gemini-helium)\b/i.test(modelId.trim());
}

function resolveGemini4ThinkingLevel(envSource: Record<string, string | undefined> = process.env, slot?: string): ThinkingLevel {
  const raw = (slot === 'multimodal_ingest' ? envSource.FIELDNOTES_GEMINI_INGEST_THINKING_LEVEL : envSource.FIELDNOTES_GEMINI_THINKING_LEVEL)
    ?.trim()
    .toLowerCase();
  return (raw && THINKING_LEVEL_MAP[raw]) || (slot === 'multimodal_ingest' ? ThinkingLevel.MEDIUM : ThinkingLevel.HIGH);
}

function isLightweightGeminiModel(modelId: string): boolean {
  return /flash|lite/i.test(modelId.trim());
}

export class GeminiProviderAdapter {
  private readonly config: GeminiProviderConfig;

  constructor(config: GeminiProviderConfig) {
    this.config = config;
  }

  public resolveTimeoutMs(): number {
    if (typeof this.config.timeoutMs === 'number' && Number.isFinite(this.config.timeoutMs) && this.config.timeoutMs > 0) {
      return Math.floor(this.config.timeoutMs);
    }
    const envSource = this.config.env ?? process.env;
    return (
      parsePositiveTimeoutEnv(envSource.FIELDNOTES_GEMINI_TIMEOUT_MS) ??
      parsePositiveTimeoutEnv(envSource.GEMINI_TIMEOUT_MS) ??
      DEFAULT_GEMINI_TIMEOUT_MS
    );
  }

  private createClient(): GoogleGenAI {
    const envSource = this.config.env ?? process.env;
    const baseUrl = this.config.baseUrl?.trim() || undefined;
    const httpOptions: HttpOptions = {
      ...(baseUrl ? { baseUrl } : {}),
      headers: { 'User-Agent': 'aistudio-build', ...(this.config.headers ?? {}) },
      retryOptions: { attempts: 1 },
      timeout: this.resolveTimeoutMs(),
    };

    if (this.config.kind === 'gemini_api') {
      const apiKey = this.config.apiKey?.trim();
      if (!apiKey) throw new Error('Gemini API key is required for provider kind "gemini_api".');
      return new GoogleGenAI({ vertexai: false, apiKey, httpOptions });
    }

    const project = this.config.project?.trim() || envSource.GOOGLE_CLOUD_PROJECT?.trim() || envSource.GCLOUD_PROJECT?.trim();
    const location = this.config.location?.trim() || envSource.GOOGLE_CLOUD_LOCATION?.trim() || 'us-central1';
    if (!project) {
      throw new Error('Google Cloud project ID is required for Vertex AI ADC ("vertex_adc"). Provide extraConfig.project or set GOOGLE_CLOUD_PROJECT.');
    }

    let googleAuthOptions: GoogleGenAIOptions['googleAuthOptions'];
    const rawCreds = this.config.credentialsJson?.trim();
    const credentialsFile = envSource.GOOGLE_APPLICATION_CREDENTIALS?.trim() || envSource.google_application_credentials?.trim();
    if (rawCreds) {
      const validation = validateVertexCredentialsJson(rawCreds);
      if (!validation.ok) throw new Error(validation.message);
      googleAuthOptions = { credentials: validation.parsed };
    } else if (credentialsFile) {
      googleAuthOptions = { keyFilename: credentialsFile };
    }
    return new GoogleGenAI({ vertexai: true, project, location, ...(googleAuthOptions ? { googleAuthOptions } : {}), httpOptions });
  }

  private normalizeFinalInternalAbortError(err: unknown, modelId: string): unknown {
    if (!isAbortOrTimeoutError(err, getHttpStatus(err))) return err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/timed?\s*out/i.test(msg) && msg.includes(modelId)) return err;
    const wrapped = new Error(`Gemini request timed out or was aborted after ${this.resolveTimeoutMs()}ms (model: ${modelId}): ${msg}`);
    wrapped.name = (err as { name?: string } | null)?.name || 'AbortError';
    return wrapped;
  }

  private async executeWithModelFallback<R>(
    cleanModel: string,
    isLiveEndpoint: boolean,
    invoke: (targetModel: string) => Promise<R>,
    callerSignal?: AbortSignal,
  ): Promise<R> {
    if (callerSignal?.aborted) throw makeAbortError('Gemini request cancelled by caller AbortSignal.', callerSignal);
    const isLightweight = isLightweightGeminiModel(cleanModel);

    try {
      return await invoke(cleanModel);
    } catch (err) {
      if (callerSignal?.aborted) throw err;
      const status = getHttpStatus(err);
      const msg = err instanceof Error ? err.message : String(err);

      const tryModel = async (target: string): Promise<R> => {
        try {
          return await invoke(target);
        } catch (fbErr) {
          if (callerSignal?.aborted) throw fbErr;
          throw this.normalizeFinalInternalAbortError(fbErr, target);
        }
      };

      // FreeTier limit: 0 429 on flagship model -> downgrade directly to gemini-3.1-flash-lite.
      if ((status === 429 || /RESOURCE_EXHAUSTED/i.test(msg)) && /limit:\s*0\b|FreeTier/i.test(msg) && !isLightweight && cleanModel !== 'gemini-3.1-flash-lite') {
        return tryModel('gemini-3.1-flash-lite');
      }

      // Transient 503/504/408/timeout: lightweight retries once (never upgrades to flagship); flagship downgrades.
      if (status === 503 || status === 504 || status === 408 || isAbortOrTimeoutError(err, status) || /high demand|UNAVAILABLE|overloaded/i.test(msg)) {
        if (isLightweight) {
          await sleepWithAbort(TRANSIENT_RETRY_BACKOFF_MS, callerSignal, 'Gemini request cancelled by caller AbortSignal.');
          return tryModel(cleanModel);
        }
        return tryModel('gemini-3.1-flash-lite');
      }

      if (!isLiveEndpoint) throw err;

      if ((status === 404 || /NOT_FOUND/i.test(msg)) && /no longer available|not found|is not supported/i.test(msg)) {
        let last404Err: unknown = err;
        for (const candidate of ['gemini-3.1-flash-lite', 'gemini-flash-latest'].filter((m) => m !== cleanModel)) {
          try {
            return await invoke(candidate);
          } catch (fbErr) {
            if (callerSignal?.aborted) throw fbErr;
            last404Err = fbErr;
            const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
            if (!(getHttpStatus(fbErr) === 404 || /not found|NOT_FOUND/i.test(fbMsg))) throw fbErr;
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
    if (!cleanModel) throw new Error('Model ID is required for Gemini generateStructured.');
    const callerSignal = opts?.signal ?? input.signal;
    if (callerSignal?.aborted) throw makeAbortError('Gemini request cancelled by caller AbortSignal.', callerSignal);

    const ai = this.createClient();
    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const parts: Part[] = [];
    const uploadedFileNames: string[] = [];

    try {
      for (const att of input.attachments ?? []) {
        if (this.config.kind === 'gemini_api' && !this.config.baseUrl?.trim() && att.buffer.byteLength >= LARGE_FILE_UPLOAD_THRESHOLD_BYTES) {
          const file = att.localPath && fs.existsSync(att.localPath)
            ? att.localPath
            : new Blob([new Uint8Array(att.buffer)], { type: att.mimeType });
          let uploaded = await ai.files.upload({
            file,
            config: {
              mimeType: att.mimeType,
              ...(att.filename ? { displayName: att.filename } : {}),
              ...(callerSignal ? { abortSignal: callerSignal } : {}),
            },
          });
          if (uploaded.name) uploadedFileNames.push(uploaded.name);
          for (let attempts = 0; uploaded.state === FileState.PROCESSING && attempts < FILE_POLL_MAX_ATTEMPTS; attempts++) {
            await sleepWithAbort(FILE_POLL_INTERVAL_MS, callerSignal, 'Gemini request cancelled by caller AbortSignal.');
            if (!uploaded.name) break;
            uploaded = await ai.files.get({ name: uploaded.name });
          }
          if (uploaded.state === FileState.FAILED) {
            throw new Error(`Gemini file processing failed for "${att.filename ?? uploaded.name ?? 'attachment'}".`);
          }
          if (uploaded.uri) {
            parts.push(createPartFromUri(uploaded.uri, uploaded.mimeType ?? att.mimeType));
            continue;
          }
        }
        parts.push(createPartFromBase64(att.buffer.toString('base64'), att.mimeType));
      }
      parts.push({ text: input.userPrompt });

      const response = await this.executeWithModelFallback(
        cleanModel,
        !this.config.baseUrl?.trim(),
        (targetModel) =>
          ai.models.generateContent({
            model: targetModel,
            contents: [{ role: 'user', parts }],
            config: {
              ...this.buildGenConfig(targetModel, input.systemInstruction, input.slot, callerSignal),
              responseMimeType: 'application/json',
              responseJsonSchema: jsonSchema,
            },
          }),
        callerSignal,
      );
      return input.outputSchema.parse(extractJsonPayload(response.text ?? ''));
    } finally {
      for (const name of uploadedFileNames) {
        await ai.files.delete({ name }).catch(() => undefined);
      }
    }
  }

  async embedTexts(modelId: string, texts: string[], opts?: { isQuery?: boolean; signal?: AbortSignal }): Promise<number[][]> {
    if (opts?.signal?.aborted) throw makeAbortError('Gemini embedTexts cancelled by caller AbortSignal.', opts.signal);
    if (texts.length === 0) return [];
    const cleanModel = normalizeGeminiEmbedModelId(modelId);
    if (!cleanModel) throw new Error('Model ID is required for Gemini embedTexts.');

    const ai = this.createClient();
    const taskType = opts?.isQuery ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
    const embedConfig = { outputDimensionality: 768, taskType, ...(opts?.signal ? { abortSignal: opts.signal } : {}) };
    const vectors: number[][] = [];
    const embedSingle = async (text: string): Promise<number[]> => {
      if (opts?.signal?.aborted) throw makeAbortError('Gemini embedTexts cancelled by caller AbortSignal.', opts.signal);
      const res = await ai.models.embedContent({
        model: cleanModel,
        contents: { parts: [{ text }] },
        config: embedConfig,
      });
      return normalizeEmbeddingTo768(res.embeddings?.[0]?.values ?? []);
    };

    if (this.config.kind === 'vertex_adc' && isVertexSingleItemEmbedModel(cleanModel)) {
      for (const text of texts) {
        if (opts?.signal?.aborted) throw makeAbortError('Gemini embedTexts cancelled by caller AbortSignal.', opts.signal);
        vectors.push(await embedSingle(text));
      }
      return vectors;
    }

    for (let i = 0; i < texts.length; i += EMBED_BATCH_LIMIT) {
      if (opts?.signal?.aborted) throw makeAbortError('Gemini embedTexts cancelled by caller AbortSignal.', opts.signal);
      const batch = texts.slice(i, i + EMBED_BATCH_LIMIT);
      // Use explicit Content[] so multimodal embed models like gemini-embedding-2 emit 1 vector per item.
      const batchContents = batch.map((text) => ({ parts: [{ text }] }));
      let res;
      try {
        res = await ai.models.embedContent({
          model: cleanModel,
          contents: batchContents,
          config: embedConfig,
        });
      } catch (embErr) {
        if (opts?.signal?.aborted) throw makeAbortError('Gemini embedTexts cancelled by caller AbortSignal.', opts.signal);
        const msg = embErr instanceof Error ? embErr.message : String(embErr);
        const isEmbed404 = (getHttpStatus(embErr) === 404 || /NOT_FOUND|not found/i.test(msg)) && cleanModel !== 'gemini-embedding-001' && !this.config.baseUrl?.trim();
        if (!isEmbed404) throw embErr;
        res = await ai.models.embedContent({
          model: 'gemini-embedding-001',
          contents: batchContents,
          config: embedConfig,
        });
      }

      const returned = res.embeddings ?? [];
      if (returned.length === batch.length) {
        for (const emb of returned) vectors.push(normalizeEmbeddingTo768(emb.values ?? []));
      } else if (batch.length > 1) {
        for (let j = 0; j < batch.length; j += 4) {
          if (opts?.signal?.aborted) throw makeAbortError('Gemini embedTexts cancelled by caller AbortSignal.', opts.signal);
          vectors.push(...(await Promise.all(batch.slice(j, j + 4).map(embedSingle))));
        }
      } else {
        throw new Error(`Gemini embedContent returned ${returned.length} embeddings for batch of ${batch.length} texts.`);
      }
    }
    return vectors;
  }

  private classifyGeminiTestError(
    err: unknown,
    opts: { duringInference: boolean; requestedModel: string | null },
  ): { errorKind: TestProviderErrorKind; httpStatus?: number; serviceReachable: boolean } {
    const httpStatus = getHttpStatus(err);
    const msg = err instanceof Error ? err.message : String(err);
    const errRules: Array<[boolean, TestProviderErrorKind, boolean]> = [
      [/credentialsJson/i.test(msg), 'invalid_credentials_json', false],
      [httpStatus === 401 || httpStatus === 403 || /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|API key.*required|not valid/i.test(msg), 'auth_failed', httpStatus !== undefined],
      [isAbortOrTimeoutError(err, httpStatus), 'timeout', false],
      [isNetworkUnreachableError(err), 'network_unreachable', false],
      [httpStatus === 404 || /NOT_FOUND|not found|is not supported|no longer available/i.test(msg), opts.duringInference || opts.requestedModel ? 'model_not_found' : 'endpoint_not_found', true],
      [httpStatus !== undefined && httpStatus >= 500, 'server_error', true],
    ];
    const hit = errRules.find(([match]) => match);
    return hit
      ? { errorKind: hit[1], httpStatus, serviceReachable: hit[2] }
      : { errorKind: opts.duringInference ? 'inference_failed' : 'unknown', httpStatus, serviceReachable: opts.duringInference || httpStatus !== undefined };
  }

  async testConnection(opts?: { modelId?: string | null; slot?: TaskModelSlot; exactModelRequired?: boolean }): Promise<TestProviderResponse> {
    const isEmbeddingProbe = opts?.slot === 'embedding' || Boolean(opts?.modelId?.trim().toLowerCase().includes('embed'));
    const capability: TestProviderResponse['capability'] = isEmbeddingProbe ? 'embedding' : opts?.slot === 'multimodal_ingest' ? 'multimodal' : 'chat';
    const base = initTestProbe(opts?.modelId, capability);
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
    if (this.config.kind === 'vertex_adc' && this.config.credentialsJson?.trim()) {
      const validation = validateVertexCredentialsJson(this.config.credentialsJson);
      if (!validation.ok) {
        return buildTestResponse({
          ...base,
          ok: false,
          message: validation.message,
          errorKind: 'invalid_credentials_json',
          serviceReachable: false,
          effectiveModel: null,
          detectedModels: [],
        });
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
          const cleaned = item.name?.replace(/^(?:publishers\/google\/)?models\//, '');
          if (cleaned && !catalogModels.includes(cleaned)) catalogModels.push(cleaned);
        }
        listSucceeded = true;
        serviceReachable = true;
      } catch (listErr) {
        const classified = this.classifyGeminiTestError(listErr, { duringInference: false, requestedModel });
        if (['auth_failed', 'network_unreachable', 'timeout', 'invalid_credentials_json'].includes(classified.errorKind)) {
          throw listErr;
        }
        if (classified.httpStatus !== undefined) serviceReachable = true;
      }

      const cleanCatalog = catalogModels.slice(0, 20);
      const model =
        requestedModel && requestedModel !== 'default' ? requestedModel : null;
      const probeModel = model || (isEmbeddingProbe
        ? cleanCatalog.find((m) => m.toLowerCase().includes('embed')) || 'gemini-embedding-2'
        : cleanCatalog.find((m) => !m.toLowerCase().includes('embed')) || 'gemini-3.1-flash-lite');
      modelInCatalog = listSucceeded && cleanCatalog.length > 0 ? cleanCatalog.includes(probeModel) : null;

      let effectiveModel = probeModel;
      if (isEmbeddingProbe) {
        if (opts?.exactModelRequired) {
          const cleanEmbedModel = normalizeGeminiEmbedModelId(probeModel);
          const singleRes = await ai.models.embedContent({
            model: cleanEmbedModel,
            contents: [{ parts: [{ text: 'connectivity check' }] }],
            config: { outputDimensionality: 768, taskType: 'RETRIEVAL_QUERY' },
          });
          if (!(singleRes.embeddings?.[0]?.values ?? []).length) throw new Error('Gemini embedContent returned empty vector.');
          effectiveModel = cleanEmbedModel;
        } else {
          const vectors = await this.embedTexts(probeModel, ['connectivity check'], { isQuery: true });
          if (vectors.length !== 1 || !vectors[0]?.length) throw new Error('Gemini embedTexts returned empty vector.');
        }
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
        } else {
          await this.executeWithModelFallback(
            probeModel,
            !this.config.baseUrl?.trim(),
            async (targetModel) => {
              effectiveModel = targetModel;
              return callGen(targetModel);
            },
          );
        }
      }
      const latencyMs = Math.max(1, Date.now() - startedAt);
      return buildTestResponse({
        ...base, ok: true, latencyMs, serviceReachable: true, modelInCatalog,
        inferenceVerified: !isEmbeddingProbe, embeddingVerified: isEmbeddingProbe, effectiveModel,
        downgradeReason: model && effectiveModel !== requestedModel ? `Requested model "${requestedModel}" fell back to "${effectiveModel}".` : null,
        catalogModels: cleanCatalog,
        message: `Connected to ${this.config.kind === 'vertex_adc' ? 'Vertex AI ADC' : 'Google Gemini API'} (${effectiveModel}, ${latencyMs}ms).`,
      });
    } catch (err) {
      const safeMessage = scrubSecretFromMessage(err instanceof Error ? err.message : String(err), this.config.apiKey);
      const classified = this.classifyGeminiTestError(err, { duringInference: serviceReachable, requestedModel });
      return buildTestResponse({
        ...base, ok: false, message: `Gemini connection failed: ${safeMessage}`, error: safeMessage,
        errorKind: classified.errorKind, httpStatus: classified.httpStatus,
        serviceReachable: serviceReachable || classified.serviceReachable, modelInCatalog,
        effectiveModel: null, downgradeReason: null, catalogModels: catalogModels.slice(0, 20),
      });
    }
  }

  private buildGenConfig(targetModel: string, systemInstruction: string, slot?: string, signal?: AbortSignal, includeDefaultMax = true) {
    return {
      ...(systemInstruction.trim() ? { systemInstruction } : {}),
      ...(isGemini4SeriesModel(targetModel)
        ? { thinkingConfig: { thinkingLevel: resolveGemini4ThinkingLevel(this.config.env, slot) } }
        : includeDefaultMax ? { maxOutputTokens: 16384 } : {}),
      ...(signal ? { abortSignal: signal } : {}),
    };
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
  }): Promise<{ replyText: string; stepsExecuted: number; toolCallCount: number }> {
    const cleanModel = input.modelId.trim();
    if (!cleanModel) throw new Error('Model ID is required for Gemini agent tool loop.');

    const ai = this.createClient();
    const maxSteps = Math.max(1, Math.min(8, input.maxSteps ?? 5));
    const functionDeclarations = input.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.parametersJsonSchema,
    }));
    const contents: Array<{ role: 'user' | 'model'; parts: Part[] }> = [{ role: 'user', parts: [{ text: input.userPrompt }] }];
    let toolCallCount = 0;
    let stepsExecuted = 0;
    let lastText = '';

    for (let step = 0; step < maxSteps; step++) {
      if (input.signal?.aborted) throw makeAbortError('Gemini request cancelled by caller AbortSignal.', input.signal);
      stepsExecuted += 1;
      const response = await this.executeWithModelFallback(
        cleanModel,
        !this.config.baseUrl?.trim(),
        (targetModel) =>
          ai.models.generateContent({
            model: targetModel,
            contents,
            config: {
              ...this.buildGenConfig(targetModel, input.systemInstruction, undefined, input.signal, false),
              tools: [{ functionDeclarations }],
            },
          }),
        input.signal,
      );

      const modelParts = response.candidates?.[0]?.content?.parts ?? [];
      if (modelParts.length > 0) contents.push({ role: 'model', parts: modelParts as Part[] });

      const fnCalls = response.functionCalls?.length
        ? response.functionCalls
        : modelParts
            .map((p) => (p as { functionCall?: { id?: string; name?: string; args?: Record<string, unknown> } }).functionCall)
            .filter((fc): fc is { id?: string; name?: string; args?: Record<string, unknown> } => Boolean(fc?.name));

      const responseText = typeof response.text === 'string' ? response.text.trim() : '';
      if (responseText) {
        lastText = responseText;
        input.onTextDelta?.(responseText);
      }
      if (!fnCalls?.length || !input.onToolCall) {
        return { replyText: lastText, stepsExecuted, toolCallCount };
      }

      const fnResponseParts: Part[] = [];
      for (const call of fnCalls) {
        if (!call.name) continue;
        toolCallCount += 1;
        const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
        const outcome = await input.onToolCall(call.name, args);
        fnResponseParts.push({
          functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: outcome },
        } as Part);
      }
      contents.push({ role: 'user', parts: fnResponseParts });
    }
    return { replyText: lastText || 'Completed requested workspace operations.', stepsExecuted, toolCallCount };
  }
}

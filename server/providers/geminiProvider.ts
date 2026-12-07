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
import type { TaskModelSlot, TestProviderResponse } from '../../src/domain/apiTypes';
import {
  normalizeEmbeddingTo768,
  zodToStrictJsonSchema,
  type StructuredGenerateInput,
} from '../skills/types';
import { extractJsonPayload } from './crypto';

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
  return /^gemini-4-(?:hydrogen|neon|argon|carbon)\b/i.test(modelId.trim());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GeminiProviderAdapter {
  private readonly config: GeminiProviderConfig;

  constructor(config: GeminiProviderConfig) {
    this.config = config;
  }

  private createClient(): GoogleGenAI {
    const envSource = this.config.env ?? process.env;
    const baseUrl = this.config.baseUrl?.trim() || undefined;
    const mergedHeaders: Record<string, string> = {
      'User-Agent': 'aistudio-build',
      ...(this.config.headers ?? {}),
    };
    const timeout = this.config.timeoutMs ?? 25_000;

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
    const credentialsFile = envSource.GOOGLE_APPLICATION_CREDENTIALS?.trim()
      || envSource.google_application_credentials?.trim();
    if (rawCreds) {
      let parsedCreds: Record<string, unknown>;
      try {
        parsedCreds = JSON.parse(rawCreds) as Record<string, unknown>;
      } catch {
        throw new Error('Invalid Vertex AI service account credentialsJson: must be valid JSON.');
      }
      googleAuthOptions = { credentials: parsedCreds };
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

  private async executeWithModelFallback<R>(
    cleanModel: string,
    isLiveEndpoint: boolean,
    invoke: (targetModel: string) => Promise<R>,
  ): Promise<R> {
    try {
      return await invoke(cleanModel);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      const msg = err instanceof Error ? err.message : String(err);
      const isFreeTierPaidModel429 =
        (status === 429 || /RESOURCE_EXHAUSTED/i.test(msg)) &&
        /limit:\s*0\b|FreeTier/i.test(msg) &&
        cleanModel !== 'gemini-4-hydrogen' &&
        cleanModel !== 'gemini-3.1-flash-lite';
      if (isFreeTierPaidModel429) {
        try {
          return await invoke('gemini-4-hydrogen');
        } catch {
          return invoke('gemini-3.1-flash-lite');
        }
      }
      if (!isLiveEndpoint) {
        throw err;
      }
      const isRetiredModel404 =
        (status === 404 || /NOT_FOUND/i.test(msg)) &&
        /no longer available|not found|is not supported/i.test(msg);
      const isTransientDemand503 =
        status === 503 ||
        status === 504 ||
        status === 408 ||
        /high demand|UNAVAILABLE|overloaded|DEADLINE_EXCEEDED|timed?\s*out|AbortError/i.test(msg);

      if (isRetiredModel404) {
        const candidates = ['gemini-3.1-flash-lite', 'gemini-flash-latest'].filter(
          (m) => m !== cleanModel,
        );
        let last404Err: unknown = err;
        for (const candidate of candidates) {
          try {
            return await invoke(candidate);
          } catch (fallbackErr) {
            last404Err = fallbackErr;
            const fbStatus = (fallbackErr as { status?: number } | null)?.status;
            const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            if (!(fbStatus === 404 || /not found|NOT_FOUND/i.test(fbMsg))) {
              throw fallbackErr;
            }
          }
        }
        throw last404Err;
      }
      if (isTransientDemand503) {
        const fallbackModel =
          cleanModel === 'gemini-3.1-flash-lite'
            ? 'gemini-4-hydrogen'
            : 'gemini-3.1-flash-lite';
        try {
          return await invoke(fallbackModel);
        } catch {
          await sleep(400);
          return invoke(fallbackModel);
        }
      }
      throw err;
    }
  }

  async generateStructured<T>(modelId: string, input: StructuredGenerateInput<T>): Promise<T> {
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for Gemini generateStructured.');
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
            },
          });

          if (uploaded.name) {
            uploadedFileNames.push(uploaded.name);
          }

          let attempts = 0;
          while (uploaded.state === FileState.PROCESSING && attempts < FILE_POLL_MAX_ATTEMPTS) {
            await sleep(FILE_POLL_INTERVAL_MS);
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
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : { maxOutputTokens: 16384 }),
            responseMimeType: 'application/json',
            responseJsonSchema: jsonSchema,
          },
        });

      const isLiveEndpoint = !this.config.baseUrl?.trim();
      const response = await this.executeWithModelFallback(
        cleanModel,
        isLiveEndpoint,
        callGenerate,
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

  async testConnection(opts?: {
    modelId?: string | null;
    slot?: TaskModelSlot;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    try {
      const ai = this.createClient();
      const detectedModels: string[] = [];
      let listSucceeded = false;

      try {
        const pager = await ai.models.list({ config: { pageSize: 10 } });
        for (const item of pager.page ?? []) {
          if (item.name) {
            detectedModels.push(item.name.replace(/^(?:publishers\/google\/)?models\//, ''));
          }
        }
        listSucceeded = true;
      } catch (listErr) {
        const status = (listErr as { status?: number } | null)?.status;
        if (status === 401 || status === 403) {
          throw listErr;
        }
      }

      const explicitModel = opts?.modelId?.trim();
      if (explicitModel || !listSucceeded) {
        const probeModel =
          explicitModel ||
          (opts?.slot === 'embedding' ? 'gemini-embedding-2' : 'gemini-3.1-flash-lite');
        const isEmbeddingProbe =
          opts?.slot === 'embedding' || probeModel.toLowerCase().includes('embed');

        if (isEmbeddingProbe) {
          await this.embedTexts(probeModel, ['connectivity check'], { isQuery: true });
        } else {
          const isLiveEndpoint = !this.config.baseUrl?.trim();
          await this.executeWithModelFallback(
            probeModel,
            isLiveEndpoint,
            (targetModel) =>
              ai.models.generateContent({
                model: targetModel,
                contents: 'Reply with {"ok":true}',
                ...(isGemini4SeriesModel(targetModel)
                  ? { config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } }
                  : {}),
              }),
          );
        }
        if (!detectedModels.includes(probeModel)) {
          detectedModels.unshift(probeModel);
        }
      }

      const latencyMs = Math.max(1, Date.now() - started);
      return {
        ok: true,
        latencyMs,
        message: `Connected to ${this.config.kind === 'vertex_adc' ? 'Vertex AI ADC' : 'Google Gemini API'} (${latencyMs}ms).`,
        ...(detectedModels.length > 0 ? { detectedModels } : {}),
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        message: `Gemini connection failed: ${message}`,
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
        throw new Error('Gemini agent loop aborted.');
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
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
              tools: [{ functionDeclarations }],
            },
          }),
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
              .map((p) => (p as { functionCall?: { id?: string; name?: string; args?: Record<string, unknown> } }).functionCall)
              .filter((fc): fc is { id?: string; name?: string; args?: Record<string, unknown> } => Boolean(fc?.name));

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

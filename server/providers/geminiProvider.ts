import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FileState,
  GoogleGenAI,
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

function hasLocalAdcCredentialsFile(envSource: Record<string, string | undefined>): boolean {
  const explicitAdc = envSource.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (explicitAdc && fs.existsSync(explicitAdc)) {
    return true;
  }
  const homeDir = envSource.HOME?.trim() || os.homedir();
  if (!homeDir) return false;
  const gcloudAdc = path.join(homeDir, '.config', 'gcloud', 'application_default_credentials.json');
  return fs.existsSync(gcloudAdc);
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
    const headers =
      this.config.headers && Object.keys(this.config.headers).length > 0
        ? this.config.headers
        : undefined;
    const timeout = this.config.timeoutMs;

    const httpOptions: HttpOptions | undefined =
      baseUrl || headers || timeout
        ? {
            ...(baseUrl ? { baseUrl } : {}),
            ...(headers ? { headers } : {}),
            ...(timeout ? { timeout } : {}),
          }
        : undefined;

    if (this.config.kind === 'gemini_api') {
      const apiKey = this.config.apiKey?.trim();
      if (!apiKey) {
        throw new Error('Gemini API key is required for provider kind "gemini_api".');
      }
      const opts: GoogleGenAIOptions = {
        apiKey,
        ...(httpOptions ? { httpOptions } : {}),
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
    if (rawCreds) {
      let parsedCreds: Record<string, unknown>;
      try {
        parsedCreds = JSON.parse(rawCreds) as Record<string, unknown>;
      } catch {
        throw new Error('Invalid Vertex AI service account credentialsJson: must be valid JSON.');
      }
      googleAuthOptions = { credentials: parsedCreds };
    } else if (!baseUrl && !hasLocalAdcCredentialsFile(envSource)) {
      throw new Error(
        'Vertex AI Application Default Credentials (ADC) not found. Run `gcloud auth application-default login`, set GOOGLE_APPLICATION_CREDENTIALS, or provide credentialsJson.',
      );
    }

    const opts: GoogleGenAIOptions = {
      vertexai: true,
      project,
      location,
      ...(googleAuthOptions ? { googleAuthOptions } : {}),
      ...(httpOptions ? { httpOptions } : {}),
    };
    return new GoogleGenAI(opts);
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

      const response = await ai.models.generateContent({
        model: cleanModel,
        contents: [{ role: 'user', parts }],
        config: {
          ...(input.systemInstruction.trim()
            ? { systemInstruction: input.systemInstruction }
            : {}),
          responseMimeType: 'application/json',
          responseJsonSchema: jsonSchema,
        },
      });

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

    if (this.config.kind === 'vertex_adc' && isVertexSingleItemEmbedModel(cleanModel)) {
      for (const text of texts) {
        const res = await ai.models.embedContent({
          model: cleanModel,
          contents: text,
          config: {
            outputDimensionality: 768,
            taskType,
          },
        });
        const firstValues = res.embeddings?.[0]?.values ?? [];
        vectors.push(normalizeEmbeddingTo768(firstValues));
      }
      return vectors;
    }

    for (let i = 0; i < texts.length; i += EMBED_BATCH_LIMIT) {
      const batch = texts.slice(i, i + EMBED_BATCH_LIMIT);
      const res = await ai.models.embedContent({
        model: cleanModel,
        contents: batch,
        config: {
          outputDimensionality: 768,
          taskType,
        },
      });

      const returned = res.embeddings ?? [];
      if (returned.length !== batch.length) {
        throw new Error(
          `Gemini embedContent returned ${returned.length} embeddings for batch of ${batch.length} texts.`,
        );
      }

      for (const emb of returned) {
        vectors.push(normalizeEmbeddingTo768(emb.values ?? []));
      }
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
          (opts?.slot === 'embedding' ? 'gemini-embedding-001' : 'gemini-2.5-flash');
        const isEmbeddingProbe =
          opts?.slot === 'embedding' || probeModel.toLowerCase().includes('embed');

        if (isEmbeddingProbe) {
          await this.embedTexts(probeModel, ['connectivity check'], { isQuery: true });
        } else {
          await ai.models.generateContent({
            model: probeModel,
            contents: 'Reply with {"ok":true}',
            config: {
              maxOutputTokens: 16,
            },
          });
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
}

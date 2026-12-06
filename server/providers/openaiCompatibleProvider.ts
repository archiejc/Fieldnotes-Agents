import OpenAI, { APIError } from 'openai';
import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import type { TaskModelSlot, TestProviderResponse } from '../../src/domain/apiTypes';
import {
  normalizeEmbeddingTo768,
  zodToStrictJsonSchema,
  type StructuredGenerateInput,
} from '../skills/types';
import { extractJsonPayload } from './crypto';

export interface OpenAICompatibleProviderConfig {
  apiKey?: string | null;
  baseUrl?: string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
}

const EMBED_BATCH_LIMIT = 100;

function sanitizeSchemaName(rawName: string): string {
  const cleaned = (rawName ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return cleaned || 'structured_output';
}

function extractPrintableSnippet(buf: Buffer, maxChars = 1200): string {
  const sample = buf.subarray(0, Math.min(buf.byteLength, 8192)).toString('utf8');
  const printable = sample.replace(/[^\x09\x0A\x0D\x20-\x7E\u4E00-\u9FFF]/g, ' ').replace(/\s+/g, ' ').trim();
  return printable.slice(0, maxChars);
}

function formatBinaryAttachmentDescriptor(
  att: NonNullable<StructuredGenerateInput<unknown>['attachments']>[number],
  b64: string,
): string {
  const filename = att.filename || 'attachment.bin';
  const snippet = extractPrintableSnippet(att.buffer);
  const parts = [
    `[Binary Attachment: filename="${filename}", mimeType="${att.mimeType}", sizeBytes=${att.buffer.byteLength}, base64Preview="${b64.slice(0, 2048)}"]`,
  ];
  if (snippet.length > 0) {
    parts.push(`[Extracted Text Preview: ${snippet}]`);
  }
  return parts.join('\n');
}

function buildUserContent(
  userPrompt: string,
  attachments: StructuredGenerateInput<unknown>['attachments'],
  degradeBinaryToText: boolean,
): { content: string | ChatCompletionContentPart[]; hasRichBinaryParts: boolean } {
  if (!attachments || attachments.length === 0) {
    return { content: userPrompt, hasRichBinaryParts: false };
  }

  const parts: ChatCompletionContentPart[] = [];
  let hasRichBinaryParts = false;

  for (const att of attachments) {
    const mime = (att.mimeType || 'application/octet-stream').toLowerCase();
    const b64 = att.buffer.toString('base64');

    if (mime.startsWith('image/')) {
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
      !degradeBinaryToText &&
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

    if (!degradeBinaryToText && mime === 'application/pdf') {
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

    parts.push({
      type: 'text',
      text: formatBinaryAttachmentDescriptor(att, b64),
    });
  }

  parts.push({
    type: 'text',
    text: userPrompt,
  });

  return { content: parts, hasRichBinaryParts };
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
    msg.includes('invalid_value') ||
    msg.includes('unsupported content') ||
    msg.includes('unknown variant') ||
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

  private createClient(): OpenAI {
    const apiKey = this.config.apiKey?.trim() || 'sk-local-no-key';
    const baseURL = this.config.baseUrl?.trim() || undefined;
    const defaultHeaders =
      this.config.headers && Object.keys(this.config.headers).length > 0
        ? this.config.headers
        : undefined;

    return new OpenAI({
      apiKey,
      ...(baseURL ? { baseURL } : {}),
      ...(defaultHeaders ? { defaultHeaders } : {}),
      maxRetries: this.config.maxRetries ?? 1,
      timeout: this.config.timeoutMs ?? 60_000,
    });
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

    const runThreeTier = async (degradeBinaryToText: boolean): Promise<T> => {
      const { content: userContent, hasRichBinaryParts } = buildUserContent(
        input.userPrompt,
        input.attachments,
        degradeBinaryToText,
      );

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
        if (!degradeBinaryToText && hasRichBinaryParts && isUnsupportedBinaryPartError(err1)) {
          return runThreeTier(true);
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
        if (!degradeBinaryToText && hasRichBinaryParts && isUnsupportedBinaryPartError(err2)) {
          return runThreeTier(true);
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
        if (!degradeBinaryToText && hasRichBinaryParts && shouldFallbackStructuredTier(err3)) {
          return runThreeTier(true);
        }
        throw err3 ?? lastErr;
      }
    };

    return runThreeTier(false);
  }

  async embedTexts(modelId: string, texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new Error('Model ID is required for OpenAI-compatible embedTexts.');
    }

    const client = this.createClient();
    const vectors: number[][] = [];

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

    return vectors;
  }

  async testConnection(opts?: {
    modelId?: string | null;
    slot?: TaskModelSlot;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    try {
      const client = this.createClient();
      const detectedModels: string[] = [];
      let modelsListed = false;

      try {
        const listPage = await client.models.list();
        for (const item of listPage.data ?? []) {
          if (item.id) {
            detectedModels.push(item.id);
          }
        }
        modelsListed = true;
      } catch (listErr) {
        const status = getErrorStatus(listErr);
        if (status === 401 || status === 403) {
          throw listErr;
        }
      }

      const explicitModel = opts?.modelId?.trim();
      if (explicitModel || !modelsListed) {
        const probeModel =
          explicitModel ||
          detectedModels[0] ||
          (opts?.slot === 'embedding' ? 'text-embedding-3-small' : 'gpt-4o-mini');
        const isEmbeddingProbe =
          opts?.slot === 'embedding' || probeModel.toLowerCase().includes('embed');

        if (isEmbeddingProbe) {
          await this.embedTexts(probeModel, ['connectivity check']);
        } else {
          await client.chat.completions.create({
            model: probeModel,
            messages: [{ role: 'user', content: 'Reply with OK' }],
            max_tokens: 8,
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
        message: `Connected to OpenAI-compatible endpoint (${latencyMs}ms).`,
        ...(detectedModels.length > 0 ? { detectedModels: detectedModels.slice(0, 20) } : {}),
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        message: `OpenAI-compatible connection failed: ${message}`,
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

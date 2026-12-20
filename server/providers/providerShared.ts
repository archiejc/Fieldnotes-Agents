import type {
  TaskModelSlot,
  TestProviderErrorKind,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import type { StructuredGenerateInput } from '../skills/types';

export function assertTextOnlyStructuredInput(
  label: string,
  eligibleSlots: ReadonlyArray<TaskModelSlot>,
  input: Pick<StructuredGenerateInput<unknown>, 'slot' | 'attachments'>,
): TaskModelSlot {
  const slot = input.slot as TaskModelSlot;
  if (!eligibleSlots.includes(slot)) {
    throw new Error(`${label} provider only supports text reasoning slots (${eligibleSlots.join(', ')}); cannot execute slot "${slot}".`);
  }
  if (input.attachments?.length) {
    throw new Error(`${label} provider only supports text prompts and cannot ingest binary multimodal attachments.`);
  }
  return slot;
}

export function makeAbortError(message: string, signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortOrTimeoutError(err: unknown, status?: number): boolean {
  if (status === 408 || status === 504) return true;
  const errName = (err as { name?: string } | null)?.name ?? '';
  if (errName === 'AbortError' || errName === 'TimeoutError' || errName === 'APIConnectionTimeoutError') {
    return true;
  }
  const causeCode = (err as { cause?: { code?: string }; code?: string } | null)?.cause?.code
    ?? (err as { code?: string } | null)?.code;
  if (causeCode === 'ETIMEDOUT') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /this operation was aborted|operation was aborted|aborterror|timeouterror|deadline_exceeded|timed?\s*out|etimedout|headers\s*timeout|body\s*timeout/i.test(
    msg,
  );
}

export function getNetworkErrorCode(err: unknown): string {
  const errObj = err as { code?: string; cause?: { code?: string } } | null;
  return errObj?.cause?.code ?? errObj?.code ?? '';
}

export function isNetworkUnreachableError(err: unknown): boolean {
  const code = getNetworkErrorCode(err);
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNRESET') {
    return true;
  }
  const errName = (err as { name?: string } | null)?.name ?? '';
  if (errName === 'APIConnectionError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed|network/i.test(msg);
}

export function sleepWithAbort(ms: number, signal?: AbortSignal, abortMsg = 'Request aborted.'): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(abortMsg, signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(abortMsg, signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function extractUniqueIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    let id = '';
    if (typeof item === 'string') {
      id = item.trim();
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === 'string' && rec.id.trim()) id = rec.id.trim();
      else if (typeof rec.name === 'string' && rec.name.trim()) id = rec.name.trim();
    }
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function mergeUniqueStrings(...lists: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      const clean = item.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

export function getHttpStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

export function initTestProbe(
  modelId: string | null | undefined,
  capability: TestProviderResponse['capability'],
  catalogModels: string[] = [],
) {
  return {
    startedAt: Date.now(),
    checkedAt: new Date().toISOString(),
    capability,
    requestedModel: modelId?.trim() || null,
    catalogModels,
  };
}

export function buildTestResponse(
  overrides: Partial<TestProviderResponse> & {
    ok: boolean;
    startedAt: number;
    checkedAt: string;
    message: string;
  },
): TestProviderResponse {
  const { startedAt, checkedAt, ok, message, ...rest } = overrides;
  const catalogModels = rest.catalogModels ?? [];
  return {
    ok,
    latencyMs: rest.latencyMs ?? Math.max(1, Date.now() - startedAt),
    message,
    error: rest.error !== undefined ? rest.error : ok ? null : message,
    serviceReachable: rest.serviceReachable ?? ok,
    modelInCatalog: rest.modelInCatalog ?? null,
    inferenceVerified: rest.inferenceVerified ?? false,
    embeddingVerified: rest.embeddingVerified ?? false,
    checkedAt,
    ...(rest.capability !== undefined ? { capability: rest.capability } : {}),
    ...(rest.requestedModel !== undefined ? { requestedModel: rest.requestedModel } : {}),
    ...(rest.effectiveModel !== undefined
      ? { effectiveModel: rest.effectiveModel }
      : !ok
        ? { effectiveModel: null }
        : {}),
    ...(rest.downgradeReason !== undefined ? { downgradeReason: rest.downgradeReason } : {}),
    ...(rest.errorKind !== undefined ? { errorKind: rest.errorKind } : {}),
    ...(rest.httpStatus !== undefined ? { httpStatus: rest.httpStatus } : {}),
    ...(rest.timeoutSec !== undefined ? { timeoutSec: rest.timeoutSec } : {}),
    ...(rest.modelMismatch !== undefined ? { modelMismatch: rest.modelMismatch } : {}),
    catalogModels,
    ...(rest.detectedModels !== undefined
      ? { detectedModels: rest.detectedModels }
      : catalogModels.length > 0
        ? { detectedModels: catalogModels }
        : {}),
  };
}

export function classifyProviderErrorKind(
  message: string,
  extra?: {
    code?: string;
    isUnsupportedModel?: boolean;
    authPattern?: RegExp;
  },
): TestProviderErrorKind {
  if (extra?.code === 'MODEL_NOT_FOUND' || extra?.isUnsupportedModel) return 'model_not_found';
  if (/timed?\s*out/i.test(message)) return 'timeout';
  if ((extra?.authPattern ?? /not logged in|unauthenticated|\blogin\b|\bauth\b/i).test(message)) return 'cli_not_logged_in';
  return 'inference_failed';
}

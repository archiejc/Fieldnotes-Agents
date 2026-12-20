import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
} from '../domain/apiTypes';
import type {
  ActivateProjectResponse,
  AddNoteSourceRequest,
  AddPresetSourceRequest,
  AntigravityAcpStatus,
  BootstrapResponse,
  BuildKnowledgeGraphRequest,
  BuildKnowledgeGraphResponse,
  CliHarnessId,
  CliHarnessStatus,
  CloudAuthConfigResponse,
  CodexCliStatus,
  CreateProjectRequest,
  CreateProjectResponse,
  CreateUserMcpTokenResponse,
  CurationPatchRequest,
  DeleteProjectResponse,
  DeleteProviderResponse,
  HealthResponse,
  ImportProjectRequest,
  ImportProjectResponse,
  ListArtifactsResponse,
  ListProjectsResponse,
  ListUserMcpTokensResponse,
  ModelNotConfiguredHttpError,
  ModelOnboardingStatus,
  ParserServiceStatus,
  ProjectExportBundle,
  ProjectVisibility,
  RebindSourceBlobResponse,
  ResetModelsRequest,
  ResetModelsResponse,
  SeedCase04Response,
  SidekickErrorPayload,
  SidekickMessageFinalPayload,
  SidekickPageUpdatePayload,
  SidekickSseEvent,
  SidekickSseEventName,
  SidekickStatePatchPayload,
  SidekickStepPlanPayload,
  SidekickStepProgressPayload,
  SidekickStreamRequest,
  SidekickTokenDeltaPayload,
  SwitchLensRequest,
  SwitchLensResponse,
  TaskModelSlot,
  TestProviderRequest,
  TestProviderResponse,
  UpdateBindingsRequest,
  UpdateProjectVisibilityResponse,
  UploadSourceResponse,
  UpsertProviderRequest,
  WorkspaceResponse,
} from '../domain/apiTypes';
import type { PluginInstallGuide } from '../../server/mcp/hostConfigs';

export interface CliHarnessesStatusResponse {
  harnesses: CliHarnessStatus[];
  activeHarnessId: CliHarnessId | null;
}

let defaultApiBaseUrl = '';
let defaultAuthTokenProvider: (() => Promise<string | null>) | null = null;
const authProviderChangeListeners = new Set<() => void>();

export function subscribeAuthTokenProviderChange(listener: () => void): () => void {
  authProviderChangeListeners.add(listener);
  return () => {
    authProviderChangeListeners.delete(listener);
  };
}

export function setApiAuthTokenProvider(
  provider: (() => Promise<string | null>) | null,
): void {
  const changed = defaultAuthTokenProvider !== provider;
  defaultAuthTokenProvider = provider;
  if (changed) {
    for (const listener of authProviderChangeListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber cleanup errors
      }
    }
  }
}

export function setApiBaseUrl(baseUrl: string): void {
  defaultApiBaseUrl = baseUrl.replace(/\/+$/, '');
}

export function getApiBaseUrl(): string {
  return defaultApiBaseUrl;
}

export function hasApiAuthTokenProvider(): boolean {
  return defaultAuthTokenProvider !== null;
}

// hq#19: reusable authenticated-fetch helpers shared by the API client and
// component-level media loading (PdfAnchorPreview /media + /pdf-page PNG).
// Cloud mode injects the Firebase Bearer token (ONLY for same-origin or the
// configured trusted API base origin); local mode relies on the HttpOnly
// session cookie via credentials: 'same-origin'.
export function resolveApiUrl(path: string, baseUrl?: string): string {
  const base =
    baseUrl !== undefined ? cleanBaseUrl(baseUrl) : cleanBaseUrl();
  if (!base) return path;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith('//')) return path;
  // Idempotent: avoid double-prefixing relative base URLs like `/edge/edge/api/...`
  if (path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`)) {
    return path;
  }
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalizedPath}`;
}

function getFallbackOrigin(): string | null {
  if (typeof window !== 'undefined' && window.location?.origin) {
    const o = window.location.origin;
    if (o && o !== 'null') return o;
  }
  return null;
}

function isTrustedAuthUrl(targetUrl: string, trustedBaseUrl?: string): boolean {
  const fallbackOrigin = getFallbackOrigin() ?? 'http://localhost.invalid';
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl, fallbackOrigin);
  } catch {
    return false;
  }
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return false;
  }

  const allowedOrigins = new Set<string>();
  const windowOrigin = getFallbackOrigin();
  if (windowOrigin) {
    allowedOrigins.add(windowOrigin);
  } else if (parsedTarget.hostname === 'localhost.invalid') {
    // Pure relative path in non-browser SSR/Node environment
    return true;
  }

  const candidateBases = [cleanBaseUrl(), trustedBaseUrl ? cleanBaseUrl(trustedBaseUrl) : ''];
  for (const base of candidateBases) {
    if (!base) continue;
    try {
      const parsedBase = new URL(base, fallbackOrigin);
      if (parsedBase.protocol === 'http:' || parsedBase.protocol === 'https:') {
        allowedOrigins.add(parsedBase.origin);
      }
    } catch {
      // Ignore malformed configured base
    }
  }

  return allowedOrigins.has(parsedTarget.origin);
}

async function applyApiAuthHeaders(
  targetUrl: string,
  init?: RequestInit,
  baseHeaders?: HeadersInit,
  trustedBaseUrl?: string,
): Promise<RequestInit> {
  const mergedHeaders = new Headers(baseHeaders);
  if (init?.headers) {
    const overrideHeaders = new Headers(init.headers);
    overrideHeaders.forEach((value, key) => {
      mergedHeaders.set(key, value);
    });
  }

  const tokenProvider = defaultAuthTokenProvider;
  const shouldAttachBearer =
    tokenProvider !== null &&
    !mergedHeaders.has('Authorization') &&
    isTrustedAuthUrl(targetUrl, trustedBaseUrl);

  if (shouldAttachBearer && tokenProvider) {
    let token: string | null = null;
    try {
      token = await tokenProvider();
    } catch (err) {
      const authErr = new Error(
        `Authentication token retrieval failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      authErr.name = 'AuthTokenUnavailableError';
      throw authErr;
    }
    if (!token) {
      const authErr = new Error('Authentication token unavailable for protected API request.');
      authErr.name = 'AuthTokenUnavailableError';
      throw authErr;
    }
    mergedHeaders.set('Authorization', `Bearer ${token}`);
  }

  const hasAnyHeader =
    init?.headers !== undefined ||
    baseHeaders !== undefined ||
    mergedHeaders.has('Authorization');

  return {
    ...init,
    credentials: init?.credentials ?? 'same-origin',
    ...(hasAnyHeader ? { headers: mergedHeaders } : {}),
  };
}

/**
 * Fetch wrapper that prefixes relative paths once with the configured API base
 * URL, preserves headers on `Request` inputs, injects `Authorization: Bearer`
 * strictly for normalized same-origin / trusted API-base origins, and defaults
 * `credentials` to `'same-origin'`.
 */
export async function fetchWithApiAuth(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl?: typeof fetch,
  trustedBaseUrl?: string,
): Promise<Response> {
  const baseFetch = fetchImpl ?? fetch;
  const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
  const resolvedInput =
    typeof input === 'string'
      ? resolveApiUrl(input, trustedBaseUrl)
      : input;
  const targetUrl =
    typeof resolvedInput === 'string'
      ? resolvedInput
      : resolvedInput instanceof URL
        ? resolvedInput.toString()
        : resolvedInput.url;
  const authedInit = await applyApiAuthHeaders(
    targetUrl,
    init,
    isRequestObj ? input.headers : undefined,
    trustedBaseUrl,
  );
  return baseFetch(resolvedInput, authedInit);
}

function cleanBaseUrl(baseUrl?: string): string {
  const chosen = baseUrl !== undefined ? baseUrl : defaultApiBaseUrl;
  return chosen.replace(/\/+$/, '');
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface ApiRequestOptions extends ApiClientOptions {
  signal?: AbortSignal;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface UploadSourceFileInput {
  file: File | Blob;
  filename?: string;
  title?: string;
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly body?: unknown;

  constructor(
    status: number,
    message: string,
    opts?: { errorCode?: string; body?: unknown },
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.errorCode = opts?.errorCode;
    this.body = opts?.body;
  }
}

export const ApiError = ApiHttpError;
export type ApiError = ApiHttpError;

export interface ModelNotConfiguredErrorPayload {
  errorCode: 'MODEL_NOT_CONFIGURED';
  requiredSlot: TaskModelSlot;
  message: string;
  modelStatus?: ModelOnboardingStatus;
}

export class ModelNotConfiguredApiError extends ApiHttpError {
  override readonly errorCode = 'MODEL_NOT_CONFIGURED' as const;
  readonly requiredSlot: TaskModelSlot;
  readonly modelStatus: ModelOnboardingStatus | undefined;

  constructor(
    payload: ModelNotConfiguredHttpError | ModelNotConfiguredErrorPayload,
    status = 428,
  ) {
    super(
      status,
      payload.message || `No active model provider bound to slot "${payload.requiredSlot}".`,
      {
        errorCode: 'MODEL_NOT_CONFIGURED',
        body: payload,
      },
    );
    this.name = 'ModelNotConfiguredApiError';
    this.requiredSlot = payload.requiredSlot;
    this.modelStatus = payload.modelStatus;
  }
}

export function isModelNotConfiguredError(
  err: unknown,
): err is ModelNotConfiguredApiError {
  if (err instanceof ModelNotConfiguredApiError) return true;
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { errorCode?: unknown }).errorCode === 'MODEL_NOT_CONFIGURED' &&
    typeof (err as { requiredSlot?: unknown }).requiredSlot === 'string' &&
    ((err as { modelStatus?: unknown }).modelStatus === undefined ||
      typeof (err as { modelStatus?: unknown }).modelStatus === 'object')
  ) {
    return true;
  }
  return false;
}

export interface SidekickStreamHandlers {
  onStepPlan?: (payload: SidekickStepPlanPayload) => void;
  onStepProgress?: (payload: SidekickStepProgressPayload) => void;
  onTokenDelta?: (payload: SidekickTokenDeltaPayload) => void;
  onStatePatch?: (payload: SidekickStatePatchPayload) => void;
  onPageUpdate?: (payload: SidekickPageUpdatePayload) => void;
  onMessageFinal?: (payload: SidekickMessageFinalPayload) => void;
  onError?: (payload: SidekickErrorPayload) => void;
  onEvent?: (evt: SidekickSseEvent) => void;
  onComment?: (comment: string) => void;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name !== 'AbortError') {
      const wrapped = new Error(reason.message || 'The operation was aborted.');
      wrapped.name = 'AbortError';
      return wrapped;
    }
    return reason;
  }
  if (typeof DOMException !== 'undefined') {
    return new DOMException(
      typeof reason === 'string' && reason ? reason : 'The operation was aborted.',
      'AbortError',
    );
  }
  const err = new Error(
    typeof reason === 'string' && reason ? reason : 'The operation was aborted.',
  );
  err.name = 'AbortError';
  return err;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null;
}

function resolveRequiredSlot(
  rawSlot: unknown,
  fallback: TaskModelSlot,
): TaskModelSlot {
  if (
    rawSlot === 'multimodal_ingest' ||
    rawSlot === 'fast_extract' ||
    rawSlot === 'deep_reasoning' ||
    rawSlot === 'embedding'
  ) {
    return rawSlot;
  }
  return fallback;
}

function buildModelNotConfiguredPayload(
  parsed: unknown,
  rawText: string,
  fallbackSlot: TaskModelSlot,
): ModelNotConfiguredErrorPayload {
  const requiredSlot = isRecord(parsed)
    ? resolveRequiredSlot(parsed.requiredSlot, fallbackSlot)
    : fallbackSlot;
  const trimmedRaw = rawText.trim();
  const message = isRecord(parsed)
    ? typeof parsed.message === 'string' && parsed.message.trim().length > 0
      ? parsed.message
      : typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error
        : `No active model provider bound to slot "${requiredSlot}".`
    : typeof parsed === 'string' && parsed.trim().length > 0
      ? parsed.trim()
      : trimmedRaw.length > 0 && trimmedRaw !== 'null'
        ? trimmedRaw
        : 'Model provider is not configured for this task slot.';
  const modelStatus =
    isRecord(parsed) && isRecord(parsed.modelStatus)
      ? (parsed.modelStatus as unknown as ModelOnboardingStatus)
      : undefined;
  return {
    errorCode: 'MODEL_NOT_CONFIGURED',
    requiredSlot,
    message,
    modelStatus,
  };
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);

function isHtmlContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

function looksLikeHtmlDocument(rawText: string): boolean {
  if (!rawText) return false;
  const head = rawText.slice(0, 512).trimStart();
  if (!head.startsWith('<')) return false;
  return /^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<title[\s>]|<body[\s>]|<h1[\s>]|<!--[\s\S]*?<html[\s>])/i.test(
    head,
  );
}

function extractHtmlSummary(rawText: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawText);
  if (titleMatch?.[1]) {
    const title = titleMatch[1]
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (title.length > 0) {
      return title.slice(0, 140);
    }
  }
  const headingMatch = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(rawText);
  if (headingMatch?.[1]) {
    const heading = headingMatch[1]
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (heading.length > 0) {
      return heading.slice(0, 140);
    }
  }
  const stripped = rawText
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 140);
}

function buildHtmlApiError(
  status: number,
  rawText: string,
  path?: string,
): ApiHttpError {
  const summary = extractHtmlSummary(rawText);
  const target = path ? ` for ${path}` : '';
  const detail = summary ? `: ${summary}` : '';
  if (status >= 400) {
    return new ApiHttpError(
      status,
      `Gateway or server returned an HTML error page (HTTP ${status}${detail})${target}. Please retry shortly.`,
      {
        errorCode: 'GATEWAY_HTML_ERROR',
        body: rawText,
      },
    );
  }
  return new ApiHttpError(
    status,
    `Expected JSON${target} but received an HTML page (HTTP ${status}${detail}). The API server may be restarting or misrouted.`,
    {
      errorCode: 'UNEXPECTED_HTML_RESPONSE',
      body: rawText,
    },
  );
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'AbortError';
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatBackupLimitLabel(limitBytes: number): string {
  if (limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
    return '64 KiB';
  }
  if (limitBytes === MAX_PROJECT_BACKUP_BYTES) return '50 MiB';
  if (limitBytes === MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
    return '50 MiB + 64 KiB';
  }
  if (limitBytes > 0 && limitBytes < 1024 * 1024) {
    return `${Math.round(limitBytes / 1024)} KiB`;
  }
  return `${Math.round(limitBytes / (1024 * 1024))} MiB`;
}

function buildPayloadTooLargeMessage(
  currentBytes?: number,
  limitBytes: number = MAX_PROJECT_BACKUP_BYTES,
): string {
  const limitLabel = formatBackupLimitLabel(limitBytes);
  if (limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
    if (typeof currentBytes === 'number' && Number.isFinite(currentBytes)) {
      const normalizedCurrent = Math.round(currentBytes);
      const excessBytes = Math.max(1, Math.round(currentBytes - limitBytes));
      return `Import request outer envelope metadata is ${normalizedCurrent} B, exceeding the ${limitLabel} (${limitBytes} B) envelope limit by +${excessBytes} B. Please shorten the project title or request metadata before retrying. (导入请求外层封装元信息体积为 ${normalizedCurrent} B，已超过 ${limitLabel}（${limitBytes} B）封装上限，超出 +${excessBytes} B，请精简项目标题或请求参数后重试。)`;
    }
    return `Import request outer envelope metadata exceeds the ${limitLabel} (${limitBytes} B) envelope limit. Please shorten the project title or request metadata before retrying. (导入请求外层封装元信息体积已超过 ${limitLabel}（${limitBytes} B）封装上限，请精简项目标题或请求参数后重试。)`;
  }
  if (typeof currentBytes === 'number' && Number.isFinite(currentBytes)) {
    const normalizedCurrent = Math.round(currentBytes);
    const excessBytes = Math.max(1, Math.round(currentBytes - limitBytes));
    return `Project backup is ${normalizedCurrent} B, exceeding the ${limitLabel} (${limitBytes} B) backup limit by +${excessBytes} B. Please reduce oversized text or split the project before retrying. (项目备份体积为 ${normalizedCurrent} B，已超过 ${limitLabel}（${limitBytes} B）备份上限，超出 +${excessBytes} B，请精简过大文本内容或拆分项目后重试。)`;
  }
  return `Request payload exceeds the ${limitLabel} (${limitBytes} B) backup limit. Please compact the backup or reduce oversized text before retrying. (备份或请求体积已超过 ${limitLabel}（${limitBytes} B）上限，请精简冗余内容或拆分项目后重试。)`;
}

async function throwForNonOkResponse(
  res: Response,
  path?: string,
): Promise<never> {
  const contentType = res.headers.get('content-type');
  const rawText = await res.text();
  const isHtml =
    isHtmlContentType(contentType) || looksLikeHtmlDocument(rawText);

  if (res.status === 413) {
    let parsed413: unknown = undefined;
    if (rawText && !isHtml) {
      try {
        parsed413 = JSON.parse(rawText);
      } catch {
        parsed413 = undefined;
      }
    }
    const errorCode413 = isRecord(parsed413)
      ? typeof parsed413.errorCode === 'string'
        ? parsed413.errorCode
        : typeof parsed413.code === 'string'
          ? parsed413.code
          : 'PAYLOAD_TOO_LARGE'
      : 'PAYLOAD_TOO_LARGE';
    const rawMsg413 = isRecord(parsed413)
      ? typeof parsed413.message === 'string' && parsed413.message.trim().length > 0
        ? parsed413.message.trim()
        : typeof parsed413.error === 'string' && parsed413.error.trim().length > 0
          ? parsed413.error.trim()
          : ''
      : rawText.trim();
    const limitBytes413 =
      isRecord(parsed413) &&
      typeof parsed413.limitBytes === 'number' &&
      Number.isFinite(parsed413.limitBytes) &&
      parsed413.limitBytes > 0
        ? parsed413.limitBytes
        : isRecord(parsed413) &&
            typeof parsed413.maxBytes === 'number' &&
            Number.isFinite(parsed413.maxBytes) &&
            parsed413.maxBytes > 0
          ? parsed413.maxBytes
          : MAX_PROJECT_BACKUP_BYTES;
    const excessBytes413 =
      isRecord(parsed413) &&
      typeof parsed413.excessBytes === 'number' &&
      Number.isFinite(parsed413.excessBytes)
        ? Math.max(1, Math.round(parsed413.excessBytes))
        : undefined;
    const rawActualBytes413 = isRecord(parsed413)
      ? typeof parsed413.actualEnvelopeBytes === 'number' &&
        Number.isFinite(parsed413.actualEnvelopeBytes)
        ? parsed413.actualEnvelopeBytes
        : typeof parsed413.actualBytes === 'number' &&
          Number.isFinite(parsed413.actualBytes)
          ? parsed413.actualBytes
          : undefined
      : undefined;
    const actualBytes413 =
      rawActualBytes413 !== undefined
        ? Math.round(rawActualBytes413)
        : excessBytes413 !== undefined
          ? limitBytes413 + excessBytes413
          : undefined;
    const isRawTooLarge =
      !rawMsg413 ||
      isHtml ||
      /request entity too large|entity\.too\.large|payloadtoolargeerror/i.test(rawMsg413) ||
      !/(?:50\s*Mi?B|64\s*Ki?B)/i.test(rawMsg413);
    const limitLabel413 = formatBackupLimitLabel(limitBytes413);
    const isEnvelopeLimit413 =
      limitBytes413 === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES;
    const message413 = isRawTooLarge
      ? buildPayloadTooLargeMessage(actualBytes413, limitBytes413)
      : /[\u4e00-\u9fff]/.test(rawMsg413)
        ? rawMsg413
        : isEnvelopeLimit413
          ? `${rawMsg413} (导入请求外层封装元信息体积已超过 ${limitLabel413}（${limitBytes413} B）封装上限，请精简项目标题或请求参数后重试。)`
          : `${rawMsg413} (请求体积已超过 ${limitLabel413}（${limitBytes413} B）备份上限，请精简内容或拆分项目后重试。)`;
    throw new ApiHttpError(res.status, message413, {
      errorCode: errorCode413,
      body: parsed413 !== undefined ? parsed413 : rawText,
    });
  }

  if (res.status === 428) {
    let parsed428: unknown = undefined;
    if (rawText && !isHtml) {
      try {
        parsed428 = JSON.parse(rawText);
      } catch {
        parsed428 = undefined;
      }
    }
    const payload = buildModelNotConfiguredPayload(
      parsed428,
      isHtml ? extractHtmlSummary(rawText) : rawText,
      'multimodal_ingest',
    );
    throw new ModelNotConfiguredApiError(payload, res.status);
  }

  if (isHtml) {
    throw buildHtmlApiError(res.status, rawText, path);
  }

  let parsed: unknown = undefined;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  if (isRecord(parsed) && parsed.errorCode === 'MODEL_NOT_CONFIGURED') {
    const payload = buildModelNotConfiguredPayload(
      parsed,
      rawText,
      'multimodal_ingest',
    );
    throw new ModelNotConfiguredApiError(payload, res.status);
  }

  const errorCode = isRecord(parsed)
    ? typeof parsed.errorCode === 'string'
      ? parsed.errorCode
      : typeof parsed.code === 'string'
        ? parsed.code
        : undefined
    : undefined;

  const message = isRecord(parsed)
    ? typeof parsed.message === 'string' && parsed.message.length > 0
      ? parsed.message
      : typeof parsed.error === 'string' && parsed.error.length > 0
        ? parsed.error
        : `HTTP ${res.status}`
    : rawText.trim() || `HTTP ${res.status}`;

  throw new ApiHttpError(res.status, message, {
    errorCode,
    body: parsed !== undefined ? parsed : rawText,
  });
}

export function triggerBrowserDownload(
  content: string | Blob,
  filename: string,
  mimeType: string,
): void {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return;
  }
  const blob =
    typeof content === 'string'
      ? new Blob([content], { type: mimeType })
      : content;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body?.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * WHATWG-compliant SSE stream parser over ReadableStream<Uint8Array>:
 * - Uses TextDecoder('utf-8') with `{ stream: true }` so multi-byte CJK / emoji codepoints
 *   split across arbitrary byte chunks reconstruct with zero U+FFFD replacement corruption.
 * - Tracks `pendingCR` across chunk boundaries so `\r` + `\n` split across two chunks emits
 *   exactly one line break instead of a phantom empty frame delimiter.
 * - Supports multi-line `data:` concatenation, `: heartbeat` comment skipping, and all 7
 *   typed Sidekick SSE events.
 */
export async function parseSseStream(
  stream: ReadableStream<Uint8Array>,
  handlers: SidekickStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');

  let lineBuffer = '';
  let pendingCR = false;
  let eventName = '';
  let dataLines: string[] = [];
  let sawFirstChar = false;

  const dispatchFrame = () => {
    if (dataLines.length === 0) {
      eventName = '';
      return;
    }
    const rawData = dataLines.join('\n');
    const resolvedEvent = (eventName || 'message') as SidekickSseEventName | 'message';
    eventName = '';
    dataLines = [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      const errPayload: SidekickErrorPayload = {
        code: 'INVALID_SSE_JSON',
        message: `Malformed JSON in SSE "${resolvedEvent}" frame.`,
      };
      handlers.onError?.(errPayload);
      handlers.onEvent?.({ event: 'error', data: errPayload });
      return;
    }

    switch (resolvedEvent) {
      case 'step_plan': {
        const payload = parsed as SidekickStepPlanPayload;
        handlers.onStepPlan?.(payload);
        handlers.onEvent?.({ event: 'step_plan', data: payload });
        break;
      }
      case 'step_progress': {
        const payload = parsed as SidekickStepProgressPayload;
        handlers.onStepProgress?.(payload);
        handlers.onEvent?.({ event: 'step_progress', data: payload });
        break;
      }
      case 'token_delta': {
        const payload = parsed as SidekickTokenDeltaPayload;
        handlers.onTokenDelta?.(payload);
        handlers.onEvent?.({ event: 'token_delta', data: payload });
        break;
      }
      case 'state_patch': {
        const payload = parsed as SidekickStatePatchPayload;
        handlers.onStatePatch?.(payload);
        handlers.onEvent?.({ event: 'state_patch', data: payload });
        break;
      }
      case 'page_update': {
        const payload = parsed as SidekickPageUpdatePayload;
        handlers.onPageUpdate?.(payload);
        handlers.onEvent?.({ event: 'page_update', data: payload });
        break;
      }
      case 'message_final': {
        const payload = parsed as SidekickMessageFinalPayload;
        handlers.onMessageFinal?.(payload);
        handlers.onEvent?.({ event: 'message_final', data: payload });
        break;
      }
      case 'error': {
        const payload = parsed as SidekickErrorPayload;
        handlers.onError?.(payload);
        handlers.onEvent?.({ event: 'error', data: payload });
        break;
      }
      default:
        break;
    }
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatchFrame();
      return;
    }
    if (line.startsWith(':')) {
      handlers.onComment?.(line.slice(1).trimStart());
      return;
    }
    const colonIdx = line.indexOf(':');
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }

    if (field === 'event') {
      eventName = value.trim();
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  const feedText = (rawChunkText: string) => {
    if (rawChunkText.length === 0) return;
    let chunkText = rawChunkText;
    if (!sawFirstChar) {
      sawFirstChar = true;
      if (chunkText.charCodeAt(0) === 0xfeff) {
        chunkText = chunkText.slice(1);
        if (chunkText.length === 0) return;
      }
    }

    let idx = 0;
    if (pendingCR) {
      if (chunkText[0] === '\n') {
        idx = 1;
      }
      pendingCR = false;
    }

    while (idx < chunkText.length) {
      const ch = chunkText[idx];
      if (ch === '\r') {
        processLine(lineBuffer);
        lineBuffer = '';
        if (idx + 1 < chunkText.length) {
          if (chunkText[idx + 1] === '\n') {
            idx += 2;
          } else {
            idx += 1;
          }
        } else {
          pendingCR = true;
          idx += 1;
        }
      } else if (ch === '\n') {
        processLine(lineBuffer);
        lineBuffer = '';
        idx += 1;
      } else {
        lineBuffer += ch;
        idx += 1;
      }
    }
  };

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      if (done) {
        const flushed = decoder.decode();
        if (flushed.length > 0) {
          feedText(flushed);
        }
        pendingCR = false;
        if (lineBuffer.length > 0) {
          processLine(lineBuffer);
          lineBuffer = '';
        }
        if (dataLines.length > 0) {
          dispatchFrame();
        }
        break;
      }
      if (value && value.byteLength > 0) {
        const decoded = decoder.decode(value, { stream: true });
        if (decoded.length > 0) {
          feedText(decoded);
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock if already released
    }
  }
}

export function createApiClient(defaultOpts?: ApiClientOptions) {
  const resolveUrl = (path: string, callOpts?: ApiClientOptions): string => {
    const base =
      callOpts?.baseUrl !== undefined
        ? cleanBaseUrl(callOpts.baseUrl)
        : defaultOpts?.baseUrl !== undefined
          ? cleanBaseUrl(defaultOpts.baseUrl)
          : cleanBaseUrl();
    return `${base}${path}`;
  };

  const resolveFetch = (callOpts?: ApiClientOptions): typeof fetch => {
    const baseFetch = callOpts?.fetchImpl ?? defaultOpts?.fetchImpl ?? fetch;
    if (!defaultAuthTokenProvider || callOpts?.fetchImpl || defaultOpts?.fetchImpl) {
      return baseFetch;
    }
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      // hq#19: single authenticated-header implementation shared with
      // fetchWithApiAuth used by PdfAnchorPreview and other media loaders.
      const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
      const targetUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const authedInit = await applyApiAuthHeaders(
        targetUrl,
        init,
        isRequestObj ? input.headers : undefined,
        defaultOpts?.baseUrl,
      );
      return baseFetch(input, authedInit);
    }) as typeof fetch;
  };

  const requestJson = async <T>(
    path: string,
    initOrFactory: RequestInit | (() => RequestInit),
    opts?: ApiRequestOptions,
    retryPolicy?: {
      defaultMaxRetries?: number;
      retryNetworkErrors?: boolean;
    },
  ): Promise<T> => {
    const fetchFn = resolveFetch(opts);
    const url = resolveUrl(path, opts);
    const firstInit =
      typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
    const method = (firstInit.method ?? 'GET').toUpperCase();
    const isSafeRead = method === 'GET' || method === 'HEAD';
    const maxRetries =
      opts?.maxRetries !== undefined
        ? Math.max(0, Math.floor(opts.maxRetries))
        : retryPolicy?.defaultMaxRetries !== undefined
          ? Math.max(0, Math.floor(retryPolicy.defaultMaxRetries))
          : isSafeRead
            ? 2
            : 0;
    const retryDelayMs =
      opts?.retryDelayMs !== undefined ? Math.max(0, opts.retryDelayMs) : 250;
    const retryNetworkErrors = retryPolicy?.retryNetworkErrors ?? isSafeRead;

    let attempt = 0;
    while (true) {
      const currentInit =
        attempt === 0
          ? firstInit
          : typeof initOrFactory === 'function'
            ? initOrFactory()
            : initOrFactory;
      const effectiveSignal = opts?.signal ?? currentInit.signal ?? undefined;

      try {
        if (effectiveSignal?.aborted) {
          throw createAbortError(effectiveSignal.reason);
        }

        const res = await fetchFn(url, {
          ...currentInit,
          signal: effectiveSignal,
        });

        if (!res.ok) {
          await throwForNonOkResponse(res, path);
        }

        const contentType = res.headers.get('content-type');
        const rawText = await res.text();
        if (
          isHtmlContentType(contentType) ||
          looksLikeHtmlDocument(rawText)
        ) {
          throw buildHtmlApiError(res.status, rawText, path);
        }

        if (rawText.trim().length === 0) {
          return undefined as T;
        }

        try {
          return JSON.parse(rawText) as T;
        } catch {
          throw new ApiHttpError(
            res.status,
            `Invalid JSON response from ${path} (HTTP ${res.status}).`,
            {
              errorCode: 'INVALID_JSON_RESPONSE',
              body: rawText,
            },
          );
        }
      } catch (err: unknown) {
        if (
          effectiveSignal?.aborted ||
          isAbortError(err) ||
          err instanceof ModelNotConfiguredApiError
        ) {
          throw err;
        }

        const isTransientHtmlError =
          err instanceof ApiHttpError &&
          (err.errorCode === 'GATEWAY_HTML_ERROR' ||
            err.errorCode === 'UNEXPECTED_HTML_RESPONSE');
        const isTransientGatewayStatus =
          err instanceof ApiHttpError &&
          TRANSIENT_GATEWAY_STATUSES.has(err.status);
        const isNetworkError = !(err instanceof ApiHttpError);

        const canRetry =
          attempt < maxRetries &&
          (isTransientHtmlError ||
            isTransientGatewayStatus ||
            (retryNetworkErrors && isNetworkError));

        if (!canRetry) {
          throw err;
        }

        const backoffMs = retryDelayMs * Math.pow(2, attempt);
        attempt += 1;
        await sleepWithAbort(backoffMs, effectiveSignal);
      }
    }
  };

  const getProjectExportUrl = (projectId: string, baseUrl?: string): string => {
    const base =
      baseUrl !== undefined
        ? cleanBaseUrl(baseUrl)
        : defaultOpts?.baseUrl !== undefined
          ? cleanBaseUrl(defaultOpts.baseUrl)
          : cleanBaseUrl();
    return `${base}/api/projects/${enc(projectId)}/export`;
  };

  const getSourceMediaUrl = (
    projectId: string,
    sourceId: string,
    baseUrl?: string,
  ): string => {
    const base =
      baseUrl !== undefined
        ? cleanBaseUrl(baseUrl)
        : defaultOpts?.baseUrl !== undefined
          ? cleanBaseUrl(defaultOpts.baseUrl)
          : cleanBaseUrl();
    return `${base}/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/media`;
  };

  const getBlobUrl = (
    projectId: string,
    blobKey: string,
    baseUrl?: string,
  ): string => {
    const base =
      baseUrl !== undefined
        ? cleanBaseUrl(baseUrl)
        : defaultOpts?.baseUrl !== undefined
          ? cleanBaseUrl(defaultOpts.baseUrl)
          : cleanBaseUrl();
    return `${base}/api/projects/${enc(projectId)}/blobs/${enc(blobKey)}`;
  };

  const getArtifactMarkdownUrl = (
    projectId: string,
    artifactId: string,
    baseUrl?: string,
  ): string => {
    const base =
      baseUrl !== undefined
        ? cleanBaseUrl(baseUrl)
        : defaultOpts?.baseUrl !== undefined
          ? cleanBaseUrl(defaultOpts.baseUrl)
          : cleanBaseUrl();
    return `${base}/api/projects/${enc(projectId)}/artifacts/${enc(artifactId)}/markdown`;
  };

  const fetchProjectExport = async (
    projectId: string,
    opts?: ApiRequestOptions,
  ): Promise<ProjectExportBundle> => {
    const bundle = await requestJson<ProjectExportBundle>(
      `/api/projects/${enc(projectId)}/export`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      opts,
    );

    if (
      bundle.project?.id !== projectId ||
      (bundle.workspace !== undefined &&
        bundle.workspace !== null &&
        bundle.workspace.projectId !== projectId)
    ) {
      throw new Error('The backup does not match the requested project.');
    }
    return bundle;
  };

  const downloadProjectExport = async (
    projectId: string,
    filename?: string,
    opts?: ApiRequestOptions,
  ): Promise<ProjectExportBundle> => {
    const bundle = await fetchProjectExport(projectId, opts);
    const resolvedFilename =
      filename ||
      `${(bundle.project?.title || projectId)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'fieldnotes-project'}-backup.json`;
    triggerBrowserDownload(
      JSON.stringify(bundle),
      resolvedFilename,
      'application/json;charset=utf-8',
    );
    return bundle;
  };

  const uploadSourceFile = async (
    projectId: string,
    fileOrInput: File | Blob | UploadSourceFileInput,
    titleOrOpts?: string | ApiRequestOptions,
    maybeOpts?: ApiRequestOptions,
  ): Promise<UploadSourceResponse> => {
    let file: File | Blob;
    let filename: string | undefined;
    let title: string | undefined;
    let opts: ApiRequestOptions | undefined;

    if (
      typeof fileOrInput === 'object' &&
      fileOrInput !== null &&
      !(fileOrInput instanceof Blob) &&
      'file' in fileOrInput
    ) {
      file = fileOrInput.file;
      filename = fileOrInput.filename;
      title = fileOrInput.title;
      opts =
        typeof titleOrOpts === 'object' && titleOrOpts !== null
          ? titleOrOpts
          : maybeOpts;
    } else {
      file = fileOrInput as File | Blob;
      if (typeof titleOrOpts === 'string') {
        title = titleOrOpts;
        opts = maybeOpts;
      } else {
        opts = titleOrOpts;
      }
    }

    const inferredName =
      filename ||
      (typeof File !== 'undefined' && file instanceof File && file.name
        ? file.name
        : 'upload.bin');

    const buildUploadInit = (): RequestInit => {
      const formData = new FormData();
      formData.append('file', file, inferredName);
      if (title && title.trim().length > 0) {
        formData.append('title', title.trim());
      }
      // Do NOT set Content-Type header manually so fetch attaches multipart boundary
      return {
        method: 'POST',
        body: formData,
      };
    };

    return requestJson<UploadSourceResponse>(
      `/api/projects/${enc(projectId)}/sources/upload`,
      buildUploadInit,
      opts,
      {
        defaultMaxRetries: 2,
        retryNetworkErrors: false,
      },
    );
  };

  const rebindSourceBlob = async (
    projectId: string,
    sourceId: string,
    file: File | Blob,
    opts?: ApiRequestOptions,
  ): Promise<RebindSourceBlobResponse> => {
    const inferredName =
      typeof (file as { name?: unknown })?.name === 'string' &&
      (file as { name: string }).name.trim().length > 0
        ? (file as { name: string }).name
        : 'upload.bin';

    const buildRebindInit = (): RequestInit => {
      const formData = new FormData();
      formData.append('file', file, inferredName);
      return {
        method: 'POST',
        body: formData,
      };
    };

    return requestJson<RebindSourceBlobResponse>(
      `/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/rebind-blob`,
      buildRebindInit,
      opts,
      {
        defaultMaxRetries: 2,
        retryNetworkErrors: false,
      },
    );
  };

  const fetchArtifactMarkdown = async (
    projectId: string,
    artifactId: string,
    opts?: ApiRequestOptions,
  ): Promise<string> => {
    const fetchFn = resolveFetch(opts);
    const res = await fetchFn(
      resolveUrl(
        `/api/projects/${enc(projectId)}/artifacts/${enc(artifactId)}/markdown`,
        opts,
      ),
      {
        method: 'GET',
        headers: { Accept: 'text/markdown, text/plain;q=0.9, */*;q=0.8' },
        signal: opts?.signal,
      },
    );
    if (!res.ok) {
      await throwForNonOkResponse(res);
    }
    return res.text();
  };

  const downloadArtifactMarkdown = async (
    projectId: string,
    artifactId: string | null | undefined,
    fallbackMarkdown: string,
    filename?: string,
    opts?: ApiRequestOptions,
  ): Promise<string> => {
    let markdown = fallbackMarkdown;
    if (projectId && artifactId) {
      try {
        const fetched = await fetchArtifactMarkdown(projectId, artifactId, opts);
        if (fetched.trim().length > 0) {
          markdown = fetched;
        }
      } catch {
        // Fall back cleanly to client-side traced Markdown when offline or unsaved
      }
    }
    const resolvedFilename = filename || 'fieldnotes-deliverable.md';
    triggerBrowserDownload(
      markdown,
      resolvedFilename,
      'text/markdown;charset=utf-8',
    );
    return markdown;
  };

  const streamSidekick = async (
    projectId: string,
    request: SidekickStreamRequest,
    handlers: SidekickStreamHandlers,
    signalOrOpts?: AbortSignal | ApiRequestOptions,
  ): Promise<void> => {
    const opts: ApiRequestOptions =
      signalOrOpts && 'aborted' in signalOrOpts
        ? { signal: signalOrOpts }
        : (signalOrOpts ?? {});

    const fetchFn = resolveFetch(opts);
    const res = await fetchFn(
      resolveUrl(`/api/projects/${enc(projectId)}/sidekick/stream`, opts),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(request),
        signal: opts.signal,
      },
    );

    if (!res.ok) {
      const errContentType = res.headers.get('content-type');
      const rawText = await res.text();
      const isHtml =
        isHtmlContentType(errContentType) || looksLikeHtmlDocument(rawText);
      let parsed: unknown = undefined;
      if (rawText && !isHtml) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = undefined;
        }
      }

      if (
        res.status === 428 ||
        (isRecord(parsed) && parsed.errorCode === 'MODEL_NOT_CONFIGURED')
      ) {
        const payload = buildModelNotConfiguredPayload(
          parsed,
          isHtml ? extractHtmlSummary(rawText) : rawText,
          'deep_reasoning',
        );
        const errPayload: SidekickErrorPayload = {
          code: 'MODEL_NOT_CONFIGURED',
          message: payload.message,
          onboardingRequired: true,
          modelStatus: payload.modelStatus,
        };
        handlers.onError?.(errPayload);
        handlers.onEvent?.({ event: 'error', data: errPayload });
        throw new ModelNotConfiguredApiError(payload, res.status);
      }

      if (isHtml) {
        const htmlErr = buildHtmlApiError(
          res.status,
          rawText,
          `/api/projects/${enc(projectId)}/sidekick/stream`,
        );
        const errPayload: SidekickErrorPayload = {
          code: htmlErr.errorCode ?? 'GATEWAY_HTML_ERROR',
          message: htmlErr.message,
        };
        handlers.onError?.(errPayload);
        handlers.onEvent?.({ event: 'error', data: errPayload });
        throw htmlErr;
      }

      const code = isRecord(parsed)
        ? typeof parsed.code === 'string'
          ? parsed.code
          : typeof parsed.errorCode === 'string'
            ? parsed.errorCode
            : `HTTP_${res.status}`
        : `HTTP_${res.status}`;
      const message = isRecord(parsed)
        ? typeof parsed.message === 'string' && parsed.message.length > 0
          ? parsed.message
          : typeof parsed.error === 'string' && parsed.error.length > 0
            ? parsed.error
            : `HTTP ${res.status}`
        : rawText.trim() || `HTTP ${res.status}`;
      const errPayload: SidekickErrorPayload = {
        code,
        message,
        onboardingRequired: isRecord(parsed)
          ? Boolean(parsed.onboardingRequired)
          : undefined,
        modelStatus: isRecord(parsed)
          ? (parsed.modelStatus as ModelOnboardingStatus | undefined)
          : undefined,
      };
      handlers.onError?.(errPayload);
      handlers.onEvent?.({ event: 'error', data: errPayload });
      throw new ApiHttpError(res.status, message, {
        errorCode: code,
        body: parsed !== undefined ? parsed : rawText,
      });
    }

    const contentType = res.headers
      .get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!res.body || contentType !== 'text/event-stream') {
      throw new Error('Sidekick returned no event stream.');
    }

    let completed = false;
    await parseSseStream(
      res.body,
      {
        ...handlers,
        onEvent: (event) => {
          if (event.event === 'message_final' || event.event === 'error') {
            completed = true;
          }
          handlers.onEvent?.(event);
        },
      },
      opts.signal,
    );
    if (!completed) {
      throw new Error(
        'The connection to Sidekick was interrupted before the final response.',
      );
    }
  };

  return {
    getHealth: (opts?: ApiRequestOptions) =>
      requestJson<HealthResponse>('/api/health', { method: 'GET' }, opts),
    getBootstrap: (opts?: ApiRequestOptions) =>
      requestJson<BootstrapResponse>('/api/bootstrap', { method: 'GET' }, opts),
    listProjects: (opts?: ApiRequestOptions) =>
      requestJson<ListProjectsResponse>('/api/projects', { method: 'GET' }, opts),
    createProject: (req: CreateProjectRequest, opts?: ApiRequestOptions) =>
      requestJson<CreateProjectResponse>(
        '/api/projects',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        opts,
      ),
    seedCase04Project: (opts?: ApiRequestOptions) =>
      requestJson<SeedCase04Response>(
        '/api/projects/seed-case04',
        {
          method: 'POST',
          headers: { Accept: 'application/json' },
        },
        opts,
      ),
    activateProject: (projectId: string, opts?: ApiRequestOptions) =>
      requestJson<ActivateProjectResponse>(
        `/api/projects/${enc(projectId)}/activate`,
        { method: 'POST' },
        opts,
      ),
    deleteProject: (projectId: string, opts?: ApiRequestOptions) =>
      requestJson<DeleteProjectResponse>(
        `/api/projects/${enc(projectId)}`,
        { method: 'DELETE' },
        opts,
      ),
    getWorkspace: (projectId: string, opts?: ApiRequestOptions) =>
      requestJson<WorkspaceResponse>(
        `/api/projects/${enc(projectId)}/workspace`,
        { method: 'GET' },
        opts,
      ),
    getProjectExportUrl,
    fetchProjectExport,
    downloadProjectExport,
    importProjectBackup: async (
      req: ImportProjectRequest,
      opts?: ApiRequestOptions,
    ) => {
      const encoder = new TextEncoder();
      const bundleBytes = encoder.encode(JSON.stringify(req.bundle) ?? '').byteLength;
      if (bundleBytes > MAX_PROJECT_BACKUP_BYTES) {
        throw new ApiHttpError(
          413,
          buildPayloadTooLargeMessage(bundleBytes, MAX_PROJECT_BACKUP_BYTES),
          {
            errorCode: 'PAYLOAD_TOO_LARGE',
          },
        );
      }
      const bodyStr = JSON.stringify(req);
      const requestBytes = encoder.encode(bodyStr).byteLength;
      const envelopeTemplateBytes = Math.max(
        0,
        encoder.encode(JSON.stringify({ ...req, bundle: null })).byteLength - 4,
      );
      const envelopeBytes = Math.max(
        0,
        requestBytes - bundleBytes,
        envelopeTemplateBytes,
      );
      if (envelopeBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
        throw new ApiHttpError(
          413,
          buildPayloadTooLargeMessage(
            envelopeBytes,
            PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
          ),
          {
            errorCode: 'PAYLOAD_TOO_LARGE',
            body: {
              errorCode: 'PAYLOAD_TOO_LARGE',
              code: 'PAYLOAD_TOO_LARGE',
              limitBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
              limitKiB: 64,
              actualBytes: envelopeBytes,
              actualEnvelopeBytes: envelopeBytes,
              excessBytes:
                envelopeBytes - PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
            },
          },
        );
      }
      if (requestBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
        throw new ApiHttpError(
          413,
          buildPayloadTooLargeMessage(
            requestBytes,
            MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
          ),
          {
            errorCode: 'PAYLOAD_TOO_LARGE',
          },
        );
      }
      return requestJson<ImportProjectResponse>(
        '/api/projects/import',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: bodyStr,
        },
        opts,
      );
    },
    uploadSourceFile,
    rebindSourceBlob,
    resliceSource: (
      projectId: string,
      sourceId: string,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<UploadSourceResponse>(
        `/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/reslice`,
        {
          method: 'POST',
          headers: { Accept: 'application/json' },
        },
        opts,
      ),
    createSourceNote: (
      projectId: string,
      req: AddNoteSourceRequest,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<UploadSourceResponse>(
        `/api/projects/${enc(projectId)}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        opts,
      ),
    ingestSourcePreset: (
      projectId: string,
      req: AddPresetSourceRequest | string,
      opts?: ApiRequestOptions,
    ) => {
      const payload: AddPresetSourceRequest =
        typeof req === 'string' ? { presetId: req } : req;
      return requestJson<WorkspaceResponse>(
        `/api/projects/${enc(projectId)}/sources/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        opts,
      );
    },
    patchCuration: (
      projectId: string,
      patch: CurationPatchRequest,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<WorkspaceResponse>(
        `/api/projects/${enc(projectId)}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        },
        opts,
      ),
    getSourceMediaUrl,
    getBlobUrl,
    switchOntologyLens: (
      projectId: string,
      req: SwitchLensRequest | string,
      opts?: ApiRequestOptions,
    ) => {
      const payload: SwitchLensRequest =
        typeof req === 'string' ? { lensId: req } : req;
      return requestJson<SwitchLensResponse>(
        `/api/projects/${enc(projectId)}/ontology/lens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        opts,
      );
    },
    buildKnowledgeGraph: (
      projectId: string,
      req?: BuildKnowledgeGraphRequest,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<BuildKnowledgeGraphResponse>(
        `/api/projects/${enc(projectId)}/graph/build`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(req ?? { mode: 'full', runEpistemicAudit: true }),
        },
        opts,
      ),
    getModelStatus: (opts?: ApiRequestOptions & { refresh?: boolean }) =>
      requestJson<ModelOnboardingStatus>(
        opts?.refresh ? '/api/models/status?refresh=1' : '/api/models/status',
        { method: 'GET' },
        opts,
      ),
    getCodexStatus: (opts?: ApiRequestOptions) =>
      requestJson<CodexCliStatus>(
        '/api/models/codex-status',
        { method: 'GET' },
        opts,
      ),
    getAntigravityAcpStatus: (opts?: ApiRequestOptions) =>
      requestJson<AntigravityAcpStatus>(
        '/api/models/agy-status',
        { method: 'GET' },
        opts,
      ),
    getCliHarnessesStatus: (opts?: ApiRequestOptions) =>
      requestJson<CliHarnessesStatusResponse>(
        '/api/models/cli-status',
        { method: 'GET', headers: { Accept: 'application/json' } },
        opts,
      ),
    getParserServiceStatus: (opts?: ApiRequestOptions) =>
      requestJson<ParserServiceStatus>(
        '/api/parsers/status',
        { method: 'GET', headers: { Accept: 'application/json' } },
        opts,
      ),
    getProvidersStatus: (opts?: ApiRequestOptions & { refresh?: boolean }) =>
      requestJson<ModelOnboardingStatus>(
        opts?.refresh ? '/api/providers/status?refresh=1' : '/api/providers/status',
        { method: 'GET', headers: { Accept: 'application/json' } },
        opts,
      ),
    getMcpInstallGuide: (opts?: ApiRequestOptions) =>
      requestJson<PluginInstallGuide>(
        '/api/mcp/install-guide',
        { method: 'GET', headers: { Accept: 'application/json' } },
        opts,
      ),
    upsertModelProvider: (
      req: UpsertProviderRequest,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<ModelOnboardingStatus>(
        '/api/models/providers',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        opts,
      ),
    clearModelProviderCredential: (
      providerId: string,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<ModelOnboardingStatus>(
        `/api/models/providers/${enc(providerId)}/credential`,
        { method: 'DELETE' },
        opts,
      ),
    deleteModelProvider: (
      providerId: string,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<DeleteProviderResponse>(
        `/api/models/providers/${enc(providerId)}`,
        { method: 'DELETE' },
        opts,
      ),
    resetModelConfig: (
      req: ResetModelsRequest,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<ResetModelsResponse>(
        '/api/models/reset',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        opts,
      ),
    updateModelBindings: (
      req: UpdateBindingsRequest,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<ModelOnboardingStatus>(
        '/api/models/bindings',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        opts,
      ),
    testModelProvider: (req: TestProviderRequest, opts?: ApiRequestOptions) =>
      requestJson<TestProviderResponse>(
        '/api/models/test',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        opts,
      ),
    listArtifacts: (projectId: string, opts?: ApiRequestOptions) =>
      requestJson<ListArtifactsResponse>(
        `/api/projects/${enc(projectId)}/artifacts`,
        { method: 'GET' },
        opts,
      ),
    getCloudAuthConfig: (opts?: ApiRequestOptions) =>
      requestJson<CloudAuthConfigResponse>('/api/auth/config', { method: 'GET' }, opts),
    syncCloudAuthSession: (idToken: string, opts?: ApiRequestOptions) =>
      requestJson<{ ok: boolean }>(
        '/api/auth/session',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        },
        opts,
      ),
    logoutCloudAuthSession: (opts?: ApiRequestOptions) =>
      requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }, opts),
    listUserMcpTokens: (opts?: ApiRequestOptions) =>
      requestJson<ListUserMcpTokensResponse>('/api/auth/mcp-tokens', { method: 'GET' }, opts),
    createUserMcpToken: (label?: string, opts?: ApiRequestOptions) =>
      requestJson<CreateUserMcpTokenResponse>(
        '/api/auth/mcp-tokens',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label ?? 'Personal Agent Token' }),
        },
        opts,
      ),
    revokeUserMcpToken: (tokenId: string, opts?: ApiRequestOptions) =>
      requestJson<{ ok: boolean; id: string }>(
        `/api/auth/mcp-tokens/${enc(tokenId)}`,
        { method: 'DELETE' },
        opts,
      ),
    updateProjectVisibility: (
      projectId: string,
      visibility: ProjectVisibility,
      opts?: ApiRequestOptions,
    ) =>
      requestJson<UpdateProjectVisibilityResponse>(
        `/api/projects/${enc(projectId)}/visibility`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ visibility }),
        },
        opts,
      ),
    getArtifactMarkdownUrl,
    fetchArtifactMarkdown,
    downloadArtifactMarkdown,
    streamSidekick,
  };
}

const defaultClient = createApiClient();

export const getHealth = defaultClient.getHealth;
export const getBootstrap = defaultClient.getBootstrap;
export const listProjects = defaultClient.listProjects;
export const createProject = defaultClient.createProject;
export const seedCase04Project = defaultClient.seedCase04Project;
export const activateProject = defaultClient.activateProject;
export const deleteProject = defaultClient.deleteProject;
export const getWorkspace = defaultClient.getWorkspace;
export const getProjectExportUrl = defaultClient.getProjectExportUrl;
export const fetchProjectExport = defaultClient.fetchProjectExport;
export const downloadProjectExport = defaultClient.downloadProjectExport;
export const importProjectBackup = defaultClient.importProjectBackup;
export const uploadSourceFile = defaultClient.uploadSourceFile;
export const rebindSourceBlob = defaultClient.rebindSourceBlob;
export const resliceSource = defaultClient.resliceSource;
export const createSourceNote = defaultClient.createSourceNote;
export const ingestSourcePreset = defaultClient.ingestSourcePreset;
export const patchCuration = defaultClient.patchCuration;
export const getSourceMediaUrl = defaultClient.getSourceMediaUrl;
export const getBlobUrl = defaultClient.getBlobUrl;
export const switchOntologyLens = defaultClient.switchOntologyLens;
export const buildKnowledgeGraph = defaultClient.buildKnowledgeGraph;
export const getModelStatus = defaultClient.getModelStatus;
export const getCodexStatus = defaultClient.getCodexStatus;
export const getAntigravityAcpStatus = defaultClient.getAntigravityAcpStatus;
export const getCliHarnessesStatus = defaultClient.getCliHarnessesStatus;
export const getParserServiceStatus = defaultClient.getParserServiceStatus;
export const getProvidersStatus = defaultClient.getProvidersStatus;
export const getMcpInstallGuide = defaultClient.getMcpInstallGuide;
export const upsertModelProvider = defaultClient.upsertModelProvider;
export const clearModelProviderCredential = defaultClient.clearModelProviderCredential;
export const deleteModelProvider = defaultClient.deleteModelProvider;
export const resetModelConfig = defaultClient.resetModelConfig;
export const updateModelBindings = defaultClient.updateModelBindings;
export const testModelProvider = defaultClient.testModelProvider;
export const listArtifacts = defaultClient.listArtifacts;
export const getArtifactMarkdownUrl = defaultClient.getArtifactMarkdownUrl;
export const fetchArtifactMarkdown = defaultClient.fetchArtifactMarkdown;
export const downloadArtifactMarkdown = defaultClient.downloadArtifactMarkdown;
export const streamSidekick = defaultClient.streamSidekick;
export const getCloudAuthConfig = defaultClient.getCloudAuthConfig;
export const syncCloudAuthSession = defaultClient.syncCloudAuthSession;
export const logoutCloudAuthSession = defaultClient.logoutCloudAuthSession;
export const listUserMcpTokens = defaultClient.listUserMcpTokens;
export const createUserMcpToken = defaultClient.createUserMcpToken;
export const revokeUserMcpToken = defaultClient.revokeUserMcpToken;
export const updateProjectVisibility = defaultClient.updateProjectVisibility;

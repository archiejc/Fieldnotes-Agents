import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
} from '../domain/apiTypes';
import { isDesktopProjectFolderAvailable } from '../domain/desktopProjectFolder';
import type {
  ActivateProjectResponse, AddNoteSourceRequest, AddPresetSourceRequest,
  AntigravityAcpStatus, BootstrapResponse, BuildKnowledgeGraphRequest,
  BuildKnowledgeGraphResponse, CheckDuplicateSourceResponse, CliHarnessId, CliHarnessStatus,
  CloudAuthConfigResponse, CodexCliStatus, CreateProjectRequest,
  CreateProjectResponse, CreateUserMcpTokenResponse, CurationPatchRequest,
  DeleteProjectResponse, DeleteProviderResponse, DeleteSourceResponse,
  DuplicateSourceHttpError, DuplicateSourceInfo, DuplicateUploadPolicy,
  EmptyTrashResponse, EndGuestSessionResponse, HealthResponse,
  ImportProjectRequest, ImportProjectResponse, ListArtifactsResponse,
  ListProjectsResponse, ListTrashedSourcesResponse, ListUserMcpTokensResponse,
  ModelNotConfiguredHttpError,
  ModelOnboardingStatus, ParserServiceStatus, PatchGraphLayoutRequest, PatchGraphLayoutResponse, ProjectExportBundle,
  ProjectVisibility, RebindSourceBlobResponse, ResetModelsRequest,
  ResetModelsResponse, RestoreSourceResponse, SeedCase04Response, SidekickErrorPayload,
  SidekickMessageFinalPayload, SidekickPageUpdatePayload, SidekickSseEvent,
  SidekickSseEventMap, SidekickSseEventName, SidekickStatePatchPayload,
  SidekickStepPlanPayload, SidekickStepProgressPayload, SidekickStreamRequest,
  SidekickTokenDeltaPayload, StartGuestSessionResponse, SwitchLensRequest, SwitchLensResponse,
  SyncProjectWorkspaceDirResponse,
  TaskModelSlot, TestProviderRequest, TestProviderResponse,
  UpdateBindingsRequest, UpdateProjectVisibilityResponse,
  UpdateProjectWorkspaceDirRequest, UpdateProjectWorkspaceDirResponse,
  UploadSourceResponse, UpsertProviderRequest,
  WorkspaceDirScanImportRequest, WorkspaceDirScanImportResponse, WorkspaceResponse,
} from '../domain/apiTypes';
import type { PluginInstallGuide } from '../../server/mcp/hostConfigs';

export interface CliHarnessesStatusResponse {
  harnesses: CliHarnessStatus[];
  activeHarnessId: CliHarnessId | null;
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
  duplicatePolicy?: DuplicateUploadPolicy;
}

export interface UploadSourceRequestOptions extends ApiRequestOptions {
  duplicatePolicy?: DuplicateUploadPolicy;
}

export interface ModelNotConfiguredErrorPayload {
  errorCode: 'MODEL_NOT_CONFIGURED';
  requiredSlot: TaskModelSlot;
  message: string;
  modelStatus?: ModelOnboardingStatus;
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

let defaultApiBaseUrl = '';
let defaultAuthTokenProvider: (() => Promise<string | null>) | null = null;
const authProviderChangeListeners = new Set<() => void>();
const guestSessionEndedListeners = new Set<() => void>();

export function subscribeGuestSessionEnded(listener: () => void): () => void {
  guestSessionEndedListeners.add(listener);
  return () => { guestSessionEndedListeners.delete(listener); };
}

export function notifyGuestSessionEnded(): void {
  for (const listener of guestSessionEndedListeners) {
    try { listener(); } catch { /* ignore */ }
  }
}

async function checkGuestSessionEndedResponse(res: Response): Promise<void> {
  if (res.status !== 401) return;
  try {
    const cloned = res.clone();
    const ct = cloned.headers.get('content-type') ?? '';
    if (ct && !ct.toLowerCase().includes('json')) return;
    const body = await cloned.json();
    if (isRecord(body) && (body.errorCode === 'GUEST_SESSION_ENDED' || body.code === 'GUEST_SESSION_ENDED')) {
      notifyGuestSessionEnded();
    }
  } catch { /* ignore non-JSON or uncloneable responses */ }
}

export function subscribeAuthTokenProviderChange(listener: () => void): () => void {
  authProviderChangeListeners.add(listener);
  return () => { authProviderChangeListeners.delete(listener); };
}

export function setApiAuthTokenProvider(provider: (() => Promise<string | null>) | null): void {
  const changed = defaultAuthTokenProvider !== provider;
  defaultAuthTokenProvider = provider;
  if (changed) {
    for (const listener of authProviderChangeListeners) {
      try { listener(); } catch { /* ignore */ }
    }
  }
}

export const setApiBaseUrl = (baseUrl: string): void => {
  defaultApiBaseUrl = baseUrl.replace(/\/+$/, '');
};
export const getApiBaseUrl = (): string => defaultApiBaseUrl;
export const hasApiAuthTokenProvider = (): boolean => defaultAuthTokenProvider !== null;

const cleanBaseUrl = (baseUrl?: string): string =>
  (baseUrl !== undefined ? baseUrl : defaultApiBaseUrl).replace(/\/+$/, '');
const enc = (segment: string): string => encodeURIComponent(segment);
const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null;
const posFinite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined;

export function resolveApiUrl(path: string, baseUrl?: string): string {
  const base = cleanBaseUrl(baseUrl);
  if (!base || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith('//')) return path;
  if (path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`)) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

function getFallbackOrigin(): string | null {
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin;
  }
  return null;
}

function isTrustedAuthUrl(targetUrl: string, trustedBaseUrl?: string): boolean {
  const fallbackOrigin = getFallbackOrigin() ?? 'http://localhost.invalid';
  let parsedTarget: URL;
  try { parsedTarget = new URL(targetUrl, fallbackOrigin); } catch { return false; }
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') return false;

  const allowedOrigins = new Set<string>();
  const windowOrigin = getFallbackOrigin();
  if (windowOrigin) allowedOrigins.add(windowOrigin);
  else if (parsedTarget.hostname === 'localhost.invalid') return true;

  for (const base of [cleanBaseUrl(), trustedBaseUrl ? cleanBaseUrl(trustedBaseUrl) : '']) {
    if (!base) continue;
    try {
      const parsedBase = new URL(base, fallbackOrigin);
      if (parsedBase.protocol === 'http:' || parsedBase.protocol === 'https:') {
        allowedOrigins.add(parsedBase.origin);
      }
    } catch { /* ignore malformed base */ }
  }
  return allowedOrigins.has(parsedTarget.origin);
}

async function applyApiAuthHeaders(
  targetUrl: string,
  init?: RequestInit,
  baseHeaders?: HeadersInit,
  trustedBaseUrl?: string,
): Promise<RequestInit> {
  const merged = new Headers(baseHeaders);
  if (init?.headers) new Headers(init.headers).forEach((v, k) => merged.set(k, v));

  const trustedOrigin = isTrustedAuthUrl(targetUrl, trustedBaseUrl);
  if (trustedOrigin && isDesktopProjectFolderAvailable() && !merged.has('X-FieldNotes-Desktop')) {
    merged.set('X-FieldNotes-Desktop', '1');
  }

  const provider = defaultAuthTokenProvider;
  if (provider && !merged.has('Authorization') && trustedOrigin) {
    let token: string | null = null;
    try {
      token = await provider();
    } catch (err) {
      const e = new Error(`Authentication token retrieval failed: ${err instanceof Error ? err.message : String(err)}`);
      e.name = 'AuthTokenUnavailableError';
      throw e;
    }
    if (!token) {
      const e = new Error('Authentication token unavailable for protected API request.');
      e.name = 'AuthTokenUnavailableError';
      throw e;
    }
    merged.set('Authorization', `Bearer ${token}`);
  }

  const hasHeaders =
    init?.headers !== undefined ||
    baseHeaders !== undefined ||
    merged.has('Authorization') ||
    merged.has('X-FieldNotes-Desktop');
  return {
    ...init,
    credentials: init?.credentials ?? 'same-origin',
    ...(hasHeaders ? { headers: merged } : {}),
  };
}

export async function fetchWithApiAuth(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl?: typeof fetch,
  trustedBaseUrl?: string,
): Promise<Response> {
  const baseFetch = fetchImpl ?? fetch;
  const isReq = typeof Request !== 'undefined' && input instanceof Request;
  const resolved = typeof input === 'string' ? resolveApiUrl(input, trustedBaseUrl) : input;
  const targetUrl = typeof resolved === 'string' ? resolved : resolved instanceof URL ? resolved.toString() : resolved.url;
  const res = await baseFetch(resolved, await applyApiAuthHeaders(targetUrl, init, isReq ? input.headers : undefined, trustedBaseUrl));
  if (res.status === 401) await checkGuestSessionEndedResponse(res);
  return res;
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly body?: unknown;

  constructor(status: number, message: string, opts?: { errorCode?: string; body?: unknown }) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.errorCode = opts?.errorCode;
    this.body = opts?.body;
  }
}

export const ApiError = ApiHttpError;
export type ApiError = ApiHttpError;

export class ModelNotConfiguredApiError extends ApiHttpError {
  override readonly errorCode = 'MODEL_NOT_CONFIGURED' as const;
  readonly requiredSlot: TaskModelSlot;
  readonly modelStatus: ModelOnboardingStatus | undefined;

  constructor(payload: ModelNotConfiguredHttpError | ModelNotConfiguredErrorPayload, status = 428) {
    super(status, payload.message || `No active model provider bound to slot "${payload.requiredSlot}".`, {
      errorCode: 'MODEL_NOT_CONFIGURED',
      body: payload,
    });
    this.name = 'ModelNotConfiguredApiError';
    this.requiredSlot = payload.requiredSlot;
    this.modelStatus = payload.modelStatus;
  }
}

export function isModelNotConfiguredError(err: unknown): err is ModelNotConfiguredApiError {
  return (
    err instanceof ModelNotConfiguredApiError ||
    (isRecord(err) &&
      err.errorCode === 'MODEL_NOT_CONFIGURED' &&
      typeof err.requiredSlot === 'string' &&
      (err.modelStatus === undefined || typeof err.modelStatus === 'object'))
  );
}

export class DuplicateSourceApiError extends ApiHttpError {
  override readonly errorCode = 'DUPLICATE_SOURCE' as const;
  readonly existingSource: DuplicateSourceInfo;
  readonly contentSha256: string;

  constructor(payload: DuplicateSourceHttpError, status = 409) {
    super(
      status,
      payload.message || `Duplicate source "${payload.existingSource.title}" already exists.`,
      { errorCode: 'DUPLICATE_SOURCE', body: payload },
    );
    this.name = 'DuplicateSourceApiError';
    this.existingSource = payload.existingSource;
    this.contentSha256 = payload.contentSha256;
  }
}

export function isDuplicateSourceError(err: unknown): err is DuplicateSourceApiError {
  if (err instanceof DuplicateSourceApiError) return true;
  if (!isRecord(err)) return false;
  if (err.errorCode === 'DUPLICATE_SOURCE') return true;
  if (isRecord(err.body) && (err.body.errorCode === 'DUPLICATE_SOURCE' || err.body.code === 'DUPLICATE_SOURCE')) return true;
  return false;
}

export function extractDuplicateSourceInfo(err: unknown): DuplicateSourceInfo | null {
  if (err instanceof DuplicateSourceApiError) return err.existingSource;
  if (!isRecord(err)) return null;
  const parseInfo = (src: Record<string, unknown>): DuplicateSourceInfo | null => {
    const nested = isRecord(src.existingSource) ? src.existingSource : null;
    const id = nonEmptyStr(nested?.id) ?? nonEmptyStr(src.existingSourceId);
    if (!id) return null;
    const title = nonEmptyStr(nested?.title) ?? nonEmptyStr(src.existingTitle) ?? id;
    const filename = nonEmptyStr(nested?.filename) ?? title;
    const rawMod = nested?.modality;
    const modality =
      rawMod === 'document' || rawMod === 'audio' || rawMod === 'image' || rawMod === 'video'
        ? rawMod
        : 'document';
    const rawCount = nested?.sliceCount ?? src.existingSliceCount;
    const sliceCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
      ? Math.floor(rawCount)
      : 0;
    return { id, title, filename, modality, sliceCount };
  };
  if (err.errorCode === 'DUPLICATE_SOURCE') {
    const fromTop = parseInfo(err);
    if (fromTop) return fromTop;
  }
  if (isRecord(err.body) && (err.body.errorCode === 'DUPLICATE_SOURCE' || err.body.code === 'DUPLICATE_SOURCE')) {
    return parseInfo(err.body);
  }
  return null;
}

function buildDuplicateSourcePayload(parsed: unknown, rawText: string): DuplicateSourceHttpError {
  const rec = isRecord(parsed) ? parsed : {};
  const nested = isRecord(rec.existingSource) ? rec.existingSource : {};
  const id = nonEmptyStr(nested.id) ?? nonEmptyStr(rec.existingSourceId) ?? 'unknown';
  const title = nonEmptyStr(nested.title) ?? nonEmptyStr(rec.existingTitle) ?? id;
  const filename = nonEmptyStr(nested.filename) ?? title;
  const rawMod = nested.modality;
  const modality =
    rawMod === 'document' || rawMod === 'audio' || rawMod === 'image' || rawMod === 'video'
      ? rawMod
      : 'document';
  const rawCount = nested.sliceCount ?? rec.existingSliceCount;
  const sliceCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
    ? Math.floor(rawCount)
    : 0;
  const contentSha256 = nonEmptyStr(rec.contentSha256) ?? '';
  const message = nonEmptyStr(rec.message) ?? nonEmptyStr(rec.error) ?? (rawText.trim() || `Duplicate source "${title}" already exists.`);
  return {
    errorCode: 'DUPLICATE_SOURCE',
    code: 'DUPLICATE_SOURCE',
    message,
    error: message,
    contentSha256,
    existingSource: { id, title, filename, modality, sliceCount },
    existingSourceId: id,
    existingTitle: title,
    existingSliceCount: sliceCount,
  };
}

function createAbortError(reason?: unknown): Error {
  const msg = reason instanceof Error ? reason.message || 'The operation was aborted.' : typeof reason === 'string' && reason ? reason : 'The operation was aborted.';
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  if (typeof DOMException !== 'undefined') return new DOMException(msg, 'AbortError');
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

const isAbortError = (err: unknown): boolean => isRecord(err) && err.name === 'AbortError';

export async function computeFileSha256Hex(file: Blob, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) throw createAbortError(signal.reason);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return null;
  if (typeof file?.arrayBuffer !== 'function') return null;
  const buf = await file.arrayBuffer();
  if (signal?.aborted) throw createAbortError(signal.reason);
  const digest = await subtle.digest('SHA-256', buf);
  if (signal?.aborted) throw createAbortError(signal.reason);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

const VALID_SLOTS = new Set<TaskModelSlot>(['multimodal_ingest', 'fast_extract', 'deep_reasoning', 'embedding']);
const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);

function buildModelNotConfiguredPayload(
  parsed: unknown, rawText: string, fallbackSlot: TaskModelSlot,
): ModelNotConfiguredErrorPayload {
  const slot = isRecord(parsed) && VALID_SLOTS.has(parsed.requiredSlot as TaskModelSlot)
    ? (parsed.requiredSlot as TaskModelSlot)
    : fallbackSlot;
  const trimmed = rawText.trim();
  const message = isRecord(parsed)
    ? nonEmptyStr(parsed.message) ?? nonEmptyStr(parsed.error) ?? `No active model provider bound to slot "${slot}".`
    : nonEmptyStr(parsed) ?? (trimmed && trimmed !== 'null' ? trimmed : 'Model provider is not configured for this task slot.');
  const modelStatus = isRecord(parsed) && isRecord(parsed.modelStatus)
    ? (parsed.modelStatus as unknown as ModelOnboardingStatus)
    : undefined;
  return { errorCode: 'MODEL_NOT_CONFIGURED', requiredSlot: slot, message, modelStatus };
}

function isHtmlContentType(contentType: string | null): boolean {
  const media = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return media === 'text/html' || media === 'application/xhtml+xml';
}

function looksLikeHtmlDocument(rawText: string): boolean {
  const head = rawText.slice(0, 512).trimStart();
  return head.startsWith('<') && /^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<title[\s>]|<body[\s>]|<h1[\s>]|<!--[\s\S]*?<html[\s>])/i.test(head);
}

function extractHtmlSummary(rawText: string): string {
  const hit = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawText)?.[1] ?? /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(rawText)?.[1];
  const src = hit ?? rawText.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  return src.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

function buildHtmlApiError(status: number, rawText: string, path?: string): ApiHttpError {
  const summary = extractHtmlSummary(rawText);
  const target = path ? ` for ${path}` : '';
  const detail = summary ? `: ${summary}` : '';
  return status >= 400
    ? new ApiHttpError(status, `Gateway or server returned an HTML error page (HTTP ${status}${detail})${target}. Please retry shortly.`, { errorCode: 'GATEWAY_HTML_ERROR', body: rawText })
    : new ApiHttpError(status, `Expected JSON${target} but received an HTML page (HTTP ${status}${detail}). The API server may be restarting or misrouted.`, { errorCode: 'UNEXPECTED_HTML_RESPONSE', body: rawText });
}

function tryParseJson(rawText: string, skip: boolean): unknown {
  if (!rawText || skip) return undefined;
  try { return JSON.parse(rawText); } catch { return undefined; }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatBackupLimitLabel(limitBytes: number): string {
  if (limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) return '64 KiB';
  if (limitBytes === MAX_PROJECT_BACKUP_BYTES) return '50 MiB';
  if (limitBytes === MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) return '50 MiB + 64 KiB';
  return limitBytes > 0 && limitBytes < 1024 * 1024
    ? `${Math.round(limitBytes / 1024)} KiB`
    : `${Math.round(limitBytes / (1024 * 1024))} MiB`;
}

function buildPayloadTooLargeMessage(currentBytes?: number, limitBytes: number = MAX_PROJECT_BACKUP_BYTES): string {
  const label = formatBackupLimitLabel(limitBytes);
  const isEnv = limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES;
  const hasCurr = typeof currentBytes === 'number' && Number.isFinite(currentBytes);
  if (isEnv) {
    return hasCurr
      ? `Import request outer envelope metadata is ${Math.round(currentBytes)} B, exceeding the ${label} (${limitBytes} B) envelope limit by +${Math.max(1, Math.round(currentBytes - limitBytes))} B. Please shorten the project title or request metadata before retrying. (导入请求外层封装元信息体积为 ${Math.round(currentBytes)} B，已超过 ${label}（${limitBytes} B）封装上限，超出 +${Math.max(1, Math.round(currentBytes - limitBytes))} B，请精简项目标题或请求参数后重试。)`
      : `Import request outer envelope metadata exceeds the ${label} (${limitBytes} B) envelope limit. Please shorten the project title or request metadata before retrying. (导入请求外层封装元信息体积已超过 ${label}（${limitBytes} B）封装上限，请精简项目标题或请求参数后重试。)`;
  }
  return hasCurr
    ? `Project backup is ${Math.round(currentBytes)} B, exceeding the ${label} (${limitBytes} B) backup limit by +${Math.max(1, Math.round(currentBytes - limitBytes))} B. Please reduce oversized text or split the project before retrying. (项目备份体积为 ${Math.round(currentBytes)} B，已超过 ${label}（${limitBytes} B）备份上限，超出 +${Math.max(1, Math.round(currentBytes - limitBytes))} B，请精简过大文本内容或拆分项目后重试。)`
    : `Request payload exceeds the ${label} (${limitBytes} B) backup limit. Please compact the backup or reduce oversized text before retrying. (备份或请求体积已超过 ${label}（${limitBytes} B）上限，请精简冗余内容或拆分项目后重试。)`;
}

function parseErrorCode(parsed: unknown): string | undefined {
  return isRecord(parsed)
    ? (typeof parsed.errorCode === 'string' ? parsed.errorCode : typeof parsed.code === 'string' ? parsed.code : undefined)
    : undefined;
}

function parseErrorMessage(parsed: unknown, rawText: string, status: number): string {
  if (isRecord(parsed)) {
    if (typeof parsed.message === 'string' && parsed.message.length > 0) return parsed.message;
    if (typeof parsed.error === 'string' && parsed.error.length > 0) return parsed.error;
    return `HTTP ${status}`;
  }
  return rawText.trim() || `HTTP ${status}`;
}

async function throwForNonOkResponse(res: Response, path?: string): Promise<never> {
  const isHtmlHeader = isHtmlContentType(res.headers.get('content-type'));
  const rawText = await res.text();
  const isHtml = isHtmlHeader || looksLikeHtmlDocument(rawText);
  const parsed = tryParseJson(rawText, isHtml);

  if (res.status === 413) {
    const rec = isRecord(parsed) ? parsed : null;
    const errorCode = parseErrorCode(parsed) ?? 'PAYLOAD_TOO_LARGE';
    const rawMsg = (rec ? nonEmptyStr(rec.message) ?? nonEmptyStr(rec.error) ?? '' : rawText).trim();
    const limitBytes = posFinite(rec?.limitBytes) ?? posFinite(rec?.maxBytes) ?? MAX_PROJECT_BACKUP_BYTES;
    const excessBytes = typeof rec?.excessBytes === 'number' && Number.isFinite(rec.excessBytes)
      ? Math.max(1, Math.round(rec.excessBytes)) : undefined;
    const rawActual = typeof rec?.actualEnvelopeBytes === 'number' && Number.isFinite(rec.actualEnvelopeBytes)
      ? rec.actualEnvelopeBytes
      : typeof rec?.actualBytes === 'number' && Number.isFinite(rec.actualBytes) ? rec.actualBytes : undefined;
    const actualBytes = rawActual !== undefined ? Math.round(rawActual) : excessBytes !== undefined ? limitBytes + excessBytes : undefined;
    const isRawTooLarge = !rawMsg || isHtml || /request entity too large|entity\.too\.large|payloadtoolargeerror/i.test(rawMsg) || !/(?:50\s*Mi?B|64\s*Ki?B)/i.test(rawMsg);
    const label = formatBackupLimitLabel(limitBytes);
    const isEnv = limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES;
    const message = isRawTooLarge
      ? buildPayloadTooLargeMessage(actualBytes, limitBytes)
      : /[\u4e00-\u9fff]/.test(rawMsg)
        ? rawMsg
        : `${rawMsg} (${isEnv ? '导入请求外层封装元信息体积' : '请求体积'}已超过 ${label}（${limitBytes} B）${isEnv ? '封装' : '备份'}上限，请精简${isEnv ? '项目标题或请求参数' : '内容或拆分项目'}后重试。)`;
    throw new ApiHttpError(res.status, message, { errorCode, body: parsed !== undefined ? parsed : rawText });
  }

  if (res.status === 409 && parseErrorCode(parsed) === 'DUPLICATE_SOURCE') {
    throw new DuplicateSourceApiError(buildDuplicateSourcePayload(parsed, rawText), res.status);
  }
  if (res.status === 428) {
    throw new ModelNotConfiguredApiError(buildModelNotConfiguredPayload(parsed, isHtml ? extractHtmlSummary(rawText) : rawText, 'multimodal_ingest'), res.status);
  }
  if (isHtml) throw buildHtmlApiError(res.status, rawText, path);
  if (isRecord(parsed) && parsed.errorCode === 'MODEL_NOT_CONFIGURED') {
    throw new ModelNotConfiguredApiError(buildModelNotConfiguredPayload(parsed, rawText, 'multimodal_ingest'), res.status);
  }
  const errorCode = parseErrorCode(parsed);
  if (res.status === 401 && errorCode === 'GUEST_SESSION_ENDED') {
    notifyGuestSessionEnded();
  }
  throw new ApiHttpError(res.status, parseErrorMessage(parsed, rawText, res.status), {
    errorCode,
    body: parsed !== undefined ? parsed : rawText,
  });
}

export function triggerBrowserDownload(content: string | Blob, filename: string, mimeType: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const blob = typeof content === 'string' ? new Blob([content], { type: mimeType }) : content;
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

const SSE_DISPATCH_KEYS: Record<SidekickSseEventName, keyof SidekickStreamHandlers> = {
  step_plan: 'onStepPlan',
  step_progress: 'onStepProgress',
  token_delta: 'onTokenDelta',
  state_patch: 'onStatePatch',
  page_update: 'onPageUpdate',
  message_final: 'onMessageFinal',
  error: 'onError',
};

function emitSseEvent<K extends SidekickSseEventName>(handlers: SidekickStreamHandlers, event: K, data: SidekickSseEventMap[K]): void {
  const fn = handlers[SSE_DISPATCH_KEYS[event]] as ((p: SidekickSseEventMap[K]) => void) | undefined;
  fn?.(data);
  handlers.onEvent?.({ event, data } as SidekickSseEvent);
}

export async function parseSseStream(
  stream: ReadableStream<Uint8Array>,
  handlers: SidekickStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createAbortError(signal.reason);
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
    const resolved = (eventName || 'message') as SidekickSseEventName | 'message';
    eventName = '';
    dataLines = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      emitSseEvent(handlers, 'error', { code: 'INVALID_SSE_JSON', message: `Malformed JSON in SSE "${resolved}" frame.` });
      return;
    }
    if (resolved in SSE_DISPATCH_KEYS) {
      emitSseEvent(handlers, resolved as SidekickSseEventName, parsed as SidekickSseEventMap[SidekickSseEventName]);
    }
  };

  const processLine = (line: string) => {
    if (line === '') return dispatchFrame();
    if (line.startsWith(':')) return handlers.onComment?.(line.slice(1).trimStart());
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value.trim();
    else if (field === 'data') dataLines.push(value);
  };

  const feedText = (rawChunk: string) => {
    if (!rawChunk) return;
    let text = rawChunk;
    if (!sawFirstChar) {
      sawFirstChar = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      if (!text) return;
    }
    let idx = 0;
    if (pendingCR) {
      if (text[0] === '\n') idx = 1;
      pendingCR = false;
    }
    while (idx < text.length) {
      const ch = text[idx];
      if (ch === '\r') {
        processLine(lineBuffer);
        lineBuffer = '';
        if (idx + 1 < text.length) idx += text[idx + 1] === '\n' ? 2 : 1;
        else {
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

  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const { done, value } = await reader.read();
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (done) {
        const flushed = decoder.decode();
        if (flushed) feedText(flushed);
        pendingCR = false;
        if (lineBuffer) {
          processLine(lineBuffer);
          lineBuffer = '';
        }
        if (dataLines.length > 0) dispatchFrame();
        break;
      }
      if (value?.byteLength) {
        const decoded = decoder.decode(value, { stream: true });
        if (decoded) feedText(decoded);
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

export function createApiClient(defaultOpts?: ApiClientOptions) {
  const buildUrl = (path: string, baseUrl?: string) =>
    `${cleanBaseUrl(baseUrl ?? defaultOpts?.baseUrl)}${path}`;

  const resolveFetch = (callOpts?: ApiClientOptions): typeof fetch => {
    const baseFetch = callOpts?.fetchImpl ?? defaultOpts?.fetchImpl ?? fetch;
    if (!defaultAuthTokenProvider || callOpts?.fetchImpl || defaultOpts?.fetchImpl) return baseFetch;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const isReq = typeof Request !== 'undefined' && input instanceof Request;
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return baseFetch(input, await applyApiAuthHeaders(targetUrl, init, isReq ? input.headers : undefined, defaultOpts?.baseUrl));
    }) as typeof fetch;
  };

  const requestJson = async <T>(
    path: string,
    initOrFactory: RequestInit | (() => RequestInit),
    opts?: ApiRequestOptions,
    retryPolicy?: { defaultMaxRetries?: number; retryNetworkErrors?: boolean },
  ): Promise<T> => {
    const fetchFn = resolveFetch(opts);
    const url = buildUrl(path, opts?.baseUrl);
    const firstInit = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
    const isSafeRead = ['GET', 'HEAD'].includes((firstInit.method ?? 'GET').toUpperCase());
    const maxRetries = opts?.maxRetries !== undefined
      ? Math.max(0, Math.floor(opts.maxRetries))
      : retryPolicy?.defaultMaxRetries !== undefined
        ? Math.max(0, Math.floor(retryPolicy.defaultMaxRetries))
        : isSafeRead ? 2 : 0;
    const retryDelayMs = opts?.retryDelayMs !== undefined ? Math.max(0, opts.retryDelayMs) : 250;
    const retryNet = retryPolicy?.retryNetworkErrors ?? isSafeRead;

    for (let attempt = 0; ; attempt += 1) {
      const currentInit = attempt === 0 ? firstInit : typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
      const sig = opts?.signal ?? currentInit.signal ?? undefined;
      try {
        if (sig?.aborted) throw createAbortError(sig.reason);
        const res = await fetchFn(url, { ...currentInit, signal: sig });
        if (!res.ok) await throwForNonOkResponse(res, path);
        const isHtmlHdr = isHtmlContentType(res.headers.get('content-type'));
        const rawText = await res.text();
        if (isHtmlHdr || looksLikeHtmlDocument(rawText)) throw buildHtmlApiError(res.status, rawText, path);
        if (!rawText.trim()) return undefined as T;
        try { return JSON.parse(rawText) as T; } catch {
          throw new ApiHttpError(res.status, `Invalid JSON response from ${path} (HTTP ${res.status}).`, {
            errorCode: 'INVALID_JSON_RESPONSE', body: rawText,
          });
        }
      } catch (err) {
        if (sig?.aborted || isAbortError(err) || err instanceof ModelNotConfiguredApiError || err instanceof DuplicateSourceApiError) throw err;
        const transient =
          (err instanceof ApiHttpError && (err.errorCode === 'GATEWAY_HTML_ERROR' || err.errorCode === 'UNEXPECTED_HTML_RESPONSE' || TRANSIENT_GATEWAY_STATUSES.has(err.status))) ||
          (retryNet && !(err instanceof ApiHttpError));
        if (attempt >= maxRetries || !transient) throw err;
        await sleepWithAbort(retryDelayMs * Math.pow(2, attempt), sig);
      }
    }
  };

  const getJson = <T>(path: string, opts?: ApiRequestOptions, headers?: HeadersInit) =>
    requestJson<T>(path, { method: 'GET', ...(headers ? { headers } : {}) }, opts);
  const sendJson = <T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, opts?: ApiRequestOptions, headers?: HeadersInit) =>
    requestJson<T>(
      path,
      {
        method,
        ...(body !== undefined ? { headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) } : headers ? { headers } : {}),
      },
      opts,
    );

  const uploadMultipart = <T>(
    path: string,
    file: File | Blob,
    filename: string,
    title: string | undefined,
    opts?: ApiRequestOptions,
    extraFields?: Record<string, string | undefined>,
  ) =>
    requestJson<T>(
      path,
      () => {
        const formData = new FormData();
        formData.append('file', file, filename);
        if (title?.trim()) formData.append('title', title.trim());
        if (extraFields) {
          for (const [k, v] of Object.entries(extraFields)) {
            if (typeof v === 'string' && v.trim()) formData.append(k, v.trim());
          }
        }
        return { method: 'POST', body: formData };
      },
      opts,
      { defaultMaxRetries: 2, retryNetworkErrors: false },
    );

  const getProjectExportUrl = (projectId: string, baseUrl?: string) => buildUrl(`/api/projects/${enc(projectId)}/export`, baseUrl);
  const getSourceMediaUrl = (projectId: string, sourceId: string, baseUrl?: string) => buildUrl(`/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/media`, baseUrl);
  const getBlobUrl = (projectId: string, blobKey: string, baseUrl?: string) => buildUrl(`/api/projects/${enc(projectId)}/blobs/${enc(blobKey)}`, baseUrl);
  const getArtifactMarkdownUrl = (projectId: string, artifactId: string, baseUrl?: string) => buildUrl(`/api/projects/${enc(projectId)}/artifacts/${enc(artifactId)}/markdown`, baseUrl);

  const fetchProjectExport = async (projectId: string, opts?: ApiRequestOptions): Promise<ProjectExportBundle> => {
    const bundle = await getJson<ProjectExportBundle>(`/api/projects/${enc(projectId)}/export`, opts, { Accept: 'application/json' });
    if (bundle.project?.id !== projectId || (bundle.workspace != null && bundle.workspace.projectId !== projectId)) {
      throw new Error('The backup does not match the requested project.');
    }
    return bundle;
  };

  const downloadProjectExport = async (projectId: string, filename?: string, opts?: ApiRequestOptions) => {
    const bundle = await fetchProjectExport(projectId, opts);
    const name = filename || `${(bundle.project?.title || projectId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'fieldnotes-project'}-backup.json`;
    triggerBrowserDownload(JSON.stringify(bundle), name, 'application/json;charset=utf-8');
    return bundle;
  };

  const uploadSourceFile = (
    projectId: string,
    fileOrInput: File | Blob | UploadSourceFileInput,
    titleOrOpts?: string | UploadSourceRequestOptions,
    maybeOpts?: UploadSourceRequestOptions,
  ): Promise<UploadSourceResponse> => {
    const isInput = typeof fileOrInput === 'object' && fileOrInput !== null && !(fileOrInput instanceof Blob) && 'file' in fileOrInput;
    const file = isInput ? fileOrInput.file : fileOrInput;
    const title = isInput ? fileOrInput.title : typeof titleOrOpts === 'string' ? titleOrOpts : undefined;
    const opts = isInput ? (typeof titleOrOpts === 'object' && titleOrOpts !== null ? titleOrOpts : maybeOpts) : typeof titleOrOpts === 'string' ? maybeOpts : titleOrOpts;
    const duplicatePolicy = (isInput ? fileOrInput.duplicatePolicy : undefined) ?? opts?.duplicatePolicy;
    const name = (isInput && fileOrInput.filename) || (typeof File !== 'undefined' && file instanceof File && file.name ? file.name : 'upload.bin');
    return uploadMultipart<UploadSourceResponse>(
      `/api/projects/${enc(projectId)}/sources/upload`,
      file,
      name,
      title,
      opts,
      duplicatePolicy ? { duplicatePolicy } : undefined,
    );
  };

  const rebindSourceBlob = (projectId: string, sourceId: string, file: File | Blob, opts?: ApiRequestOptions) => {
    const name = nonEmptyStr((file as { name?: unknown })?.name) ?? 'upload.bin';
    return uploadMultipart<RebindSourceBlobResponse>(`/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/rebind-blob`, file, name, undefined, opts);
  };

  const fetchArtifactMarkdown = async (projectId: string, artifactId: string, opts?: ApiRequestOptions): Promise<string> => {
    const res = await resolveFetch(opts)(buildUrl(`/api/projects/${enc(projectId)}/artifacts/${enc(artifactId)}/markdown`, opts?.baseUrl), {
      method: 'GET', headers: { Accept: 'text/markdown, text/plain;q=0.9, */*;q=0.8' }, signal: opts?.signal,
    });
    if (!res.ok) await throwForNonOkResponse(res);
    return res.text();
  };

  const downloadArtifactMarkdown = async (
    projectId: string, artifactId: string | null | undefined, fallbackMarkdown: string, filename?: string, opts?: ApiRequestOptions,
  ): Promise<string> => {
    let markdown = fallbackMarkdown;
    if (projectId && artifactId) {
      try {
        const fetched = await fetchArtifactMarkdown(projectId, artifactId, opts);
        if (fetched.trim()) markdown = fetched;
      } catch { /* fall back to local markdown */ }
    }
    triggerBrowserDownload(markdown, filename || 'fieldnotes-deliverable.md', 'text/markdown;charset=utf-8');
    return markdown;
  };

  const importProjectBackup = async (req: ImportProjectRequest, opts?: ApiRequestOptions) => {
    const encoder = new TextEncoder();
    const bundleBytes = encoder.encode(JSON.stringify(req.bundle) ?? '').byteLength;
    if (bundleBytes > MAX_PROJECT_BACKUP_BYTES) {
      throw new ApiHttpError(413, buildPayloadTooLargeMessage(bundleBytes, MAX_PROJECT_BACKUP_BYTES), { errorCode: 'PAYLOAD_TOO_LARGE' });
    }
    const bodyStr = JSON.stringify(req);
    const requestBytes = encoder.encode(bodyStr).byteLength;
    const envelopeBytes = Math.max(0, requestBytes - bundleBytes, Math.max(0, encoder.encode(JSON.stringify({ ...req, bundle: null })).byteLength - 4));
    if (envelopeBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
      throw new ApiHttpError(413, buildPayloadTooLargeMessage(envelopeBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES), {
        errorCode: 'PAYLOAD_TOO_LARGE',
        body: {
          errorCode: 'PAYLOAD_TOO_LARGE', code: 'PAYLOAD_TOO_LARGE',
          limitBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES, limitKiB: 64,
          actualBytes: envelopeBytes, actualEnvelopeBytes: envelopeBytes,
          excessBytes: envelopeBytes - PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        },
      });
    }
    if (requestBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
      throw new ApiHttpError(413, buildPayloadTooLargeMessage(requestBytes, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES), { errorCode: 'PAYLOAD_TOO_LARGE' });
    }
    return sendJson<ImportProjectResponse>('POST', '/api/projects/import', bodyStr, opts, { Accept: 'application/json' });
  };

  const streamSidekick = async (
    projectId: string,
    request: SidekickStreamRequest,
    handlers: SidekickStreamHandlers,
    signalOrOpts?: AbortSignal | ApiRequestOptions,
  ): Promise<void> => {
    const opts: ApiRequestOptions = signalOrOpts && 'aborted' in signalOrOpts ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const path = `/api/projects/${enc(projectId)}/sidekick/stream`;
    const res = await resolveFetch(opts)(buildUrl(path, opts.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(request),
      signal: opts.signal,
    });

    if (!res.ok) {
      const isHtmlHdr = isHtmlContentType(res.headers.get('content-type'));
      const rawText = await res.text();
      const isHtml = isHtmlHdr || looksLikeHtmlDocument(rawText);
      const parsed = tryParseJson(rawText, isHtml);

      if (res.status === 428 || (isRecord(parsed) && parsed.errorCode === 'MODEL_NOT_CONFIGURED')) {
        const payload = buildModelNotConfiguredPayload(parsed, isHtml ? extractHtmlSummary(rawText) : rawText, 'deep_reasoning');
        emitSseEvent(handlers, 'error', { code: 'MODEL_NOT_CONFIGURED', message: payload.message, onboardingRequired: true, modelStatus: payload.modelStatus });
        throw new ModelNotConfiguredApiError(payload, res.status);
      }
      if (isHtml) {
        const htmlErr = buildHtmlApiError(res.status, rawText, path);
        emitSseEvent(handlers, 'error', { code: htmlErr.errorCode ?? 'GATEWAY_HTML_ERROR', message: htmlErr.message });
        throw htmlErr;
      }
      const code = parseErrorCode(parsed) ?? `HTTP_${res.status}`;
      const message = parseErrorMessage(parsed, rawText, res.status);
      emitSseEvent(handlers, 'error', {
        code, message,
        onboardingRequired: isRecord(parsed) ? Boolean(parsed.onboardingRequired) : undefined,
        modelStatus: isRecord(parsed) ? (parsed.modelStatus as ModelOnboardingStatus | undefined) : undefined,
      });
      throw new ApiHttpError(res.status, message, { errorCode: code, body: parsed !== undefined ? parsed : rawText });
    }

    if (!res.body || res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
      throw new Error('Sidekick returned no event stream.');
    }

    let completed = false;
    await parseSseStream(res.body, {
      ...handlers,
      onEvent: (event) => {
        if (event.event === 'message_final' || event.event === 'error') completed = true;
        handlers.onEvent?.(event);
      },
    }, opts.signal);
    if (!completed) throw new Error('The connection to Sidekick was interrupted before the final response.');
  };

  return {
    getHealth: (opts?: ApiRequestOptions) => getJson<HealthResponse>('/api/health', opts),
    getBootstrap: (opts?: ApiRequestOptions) => getJson<BootstrapResponse>('/api/bootstrap', opts),
    listProjects: (opts?: ApiRequestOptions) => getJson<ListProjectsResponse>('/api/projects', opts),
    createProject: (req: CreateProjectRequest, opts?: ApiRequestOptions) =>
      sendJson<CreateProjectResponse>(
        'POST',
        '/api/projects',
        req.workspaceDir !== undefined
          ? { title: req.title, ...(req.description !== undefined ? { description: req.description } : {}), workspaceDir: req.workspaceDir }
          : req,
        opts,
      ),
    updateProjectWorkspaceDir: (projectId: string, req: UpdateProjectWorkspaceDirRequest, opts?: ApiRequestOptions) =>
      sendJson<UpdateProjectWorkspaceDirResponse>('PATCH', `/api/projects/${enc(projectId)}/workspace-dir`, req, opts),
    syncProjectWorkspaceDir: (projectId: string, opts?: ApiRequestOptions) =>
      sendJson<SyncProjectWorkspaceDirResponse>('POST', `/api/projects/${enc(projectId)}/workspace-dir/sync`, undefined, opts),
    scanImportProjectWorkspaceDir: (projectId: string, req?: WorkspaceDirScanImportRequest, opts?: ApiRequestOptions) =>
      sendJson<WorkspaceDirScanImportResponse>(
        'POST',
        `/api/projects/${enc(projectId)}/workspace-dir/scan-import`,
        req ?? { mode: 'preview' },
        opts,
      ),
    seedCase04Project: (opts?: ApiRequestOptions) => sendJson<SeedCase04Response>('POST', '/api/projects/seed-case04', undefined, opts, { Accept: 'application/json' }),
    activateProject: (projectId: string, opts?: ApiRequestOptions) => sendJson<ActivateProjectResponse>('POST', `/api/projects/${enc(projectId)}/activate`, undefined, opts),
    deleteProject: (projectId: string, opts?: ApiRequestOptions) => sendJson<DeleteProjectResponse>('DELETE', `/api/projects/${enc(projectId)}`, undefined, opts),
    getWorkspace: (projectId: string, opts?: ApiRequestOptions) => getJson<WorkspaceResponse>(`/api/projects/${enc(projectId)}/workspace`, opts),
    getProjectExportUrl, fetchProjectExport, downloadProjectExport, importProjectBackup,
    checkDuplicateSource: (projectId: string, contentSha256: string, opts?: ApiRequestOptions) =>
      sendJson<CheckDuplicateSourceResponse>(
        'POST',
        `/api/projects/${enc(projectId)}/sources/check-duplicate`,
        { contentSha256 },
        opts,
        { Accept: 'application/json' },
      ),
    uploadSourceFile, rebindSourceBlob,
    resliceSource: (projectId: string, sourceId: string, opts?: ApiRequestOptions) =>
      sendJson<UploadSourceResponse>('POST', `/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/reslice`, undefined, opts, { Accept: 'application/json' }),
    deleteSource: (projectId: string, sourceId: string, opts?: { permanent?: boolean } & ApiRequestOptions) =>
      sendJson<DeleteSourceResponse>(
        'DELETE',
        `/api/projects/${enc(projectId)}/sources/${enc(sourceId)}${opts?.permanent ? '?permanent=true' : ''}`,
        undefined,
        opts,
        { Accept: 'application/json' },
      ),
    restoreSource: (
      projectId: string,
      sourceId: string,
      expectedDeletedAtOrOpts?: string | null | ApiRequestOptions,
      maybeOpts?: ApiRequestOptions,
    ) => {
      const expectedDeletedAt = typeof expectedDeletedAtOrOpts === 'string'
        ? expectedDeletedAtOrOpts.trim() || undefined
        : undefined;
      const opts = typeof expectedDeletedAtOrOpts === 'object' && expectedDeletedAtOrOpts !== null
        ? expectedDeletedAtOrOpts
        : maybeOpts;
      return sendJson<RestoreSourceResponse>(
        'POST',
        `/api/projects/${enc(projectId)}/sources/${enc(sourceId)}/restore`,
        expectedDeletedAt ? { expectedDeletedAt } : undefined,
        opts,
        { Accept: 'application/json' },
      );
    },
    listTrashedSources: (projectId: string, opts?: ApiRequestOptions) =>
      getJson<ListTrashedSourcesResponse>(`/api/projects/${enc(projectId)}/sources/trash`, opts, { Accept: 'application/json' }),
    emptySourceTrash: (projectId: string, opts?: ApiRequestOptions) =>
      sendJson<EmptyTrashResponse>('DELETE', `/api/projects/${enc(projectId)}/sources/trash`, undefined, opts, { Accept: 'application/json' }),
    createSourceNote: (projectId: string, req: AddNoteSourceRequest, opts?: ApiRequestOptions) =>
      sendJson<UploadSourceResponse>('POST', `/api/projects/${enc(projectId)}/sources/note`, req, opts),
    ingestSourcePreset: (projectId: string, req: AddPresetSourceRequest | string, opts?: ApiRequestOptions) =>
      sendJson<WorkspaceResponse>('POST', `/api/projects/${enc(projectId)}/sources/preset`, typeof req === 'string' ? { presetId: req } : req, opts),
    patchCuration: (projectId: string, patch: CurationPatchRequest, opts?: ApiRequestOptions) =>
      sendJson<WorkspaceResponse>('PATCH', `/api/projects/${enc(projectId)}/curation`, patch, opts),
    getSourceMediaUrl, getBlobUrl,
    switchOntologyLens: (projectId: string, req: SwitchLensRequest | string, opts?: ApiRequestOptions) =>
      sendJson<SwitchLensResponse>('POST', `/api/projects/${enc(projectId)}/ontology/lens`, typeof req === 'string' ? { lensId: req } : req, opts),
    patchGraphLayout: (projectId: string, req: PatchGraphLayoutRequest, opts?: ApiRequestOptions) =>
      sendJson<PatchGraphLayoutResponse>('PATCH', `/api/projects/${enc(projectId)}/graph/layout`, req, opts, { Accept: 'application/json' }),
    buildKnowledgeGraph: (projectId: string, req?: BuildKnowledgeGraphRequest, opts?: ApiRequestOptions) =>
      sendJson<BuildKnowledgeGraphResponse>('POST', `/api/projects/${enc(projectId)}/graph/build`, req ?? { mode: 'full', runEpistemicAudit: true }, opts, { Accept: 'application/json' }),
    getModelStatus: (opts?: ApiRequestOptions & { refresh?: boolean }) =>
      getJson<ModelOnboardingStatus>(opts?.refresh ? '/api/models/status?refresh=1' : '/api/models/status', opts),
    getCodexStatus: (opts?: ApiRequestOptions) => getJson<CodexCliStatus>('/api/models/codex-status', opts),
    getAntigravityAcpStatus: (opts?: ApiRequestOptions) => getJson<AntigravityAcpStatus>('/api/models/agy-status', opts),
    getCliHarnessesStatus: (opts?: ApiRequestOptions) => getJson<CliHarnessesStatusResponse>('/api/models/cli-status', opts, { Accept: 'application/json' }),
    getParserServiceStatus: (opts?: ApiRequestOptions) => getJson<ParserServiceStatus>('/api/parsers/status', opts, { Accept: 'application/json' }),
    getProvidersStatus: (opts?: ApiRequestOptions & { refresh?: boolean }) =>
      getJson<ModelOnboardingStatus>(opts?.refresh ? '/api/providers/status?refresh=1' : '/api/providers/status', opts, { Accept: 'application/json' }),
    getMcpInstallGuide: (opts?: ApiRequestOptions) => getJson<PluginInstallGuide>('/api/mcp/install-guide', opts, { Accept: 'application/json' }),
    upsertModelProvider: (req: UpsertProviderRequest, opts?: ApiRequestOptions) =>
      sendJson<ModelOnboardingStatus>('POST', '/api/models/providers', req, opts),
    clearModelProviderCredential: (providerId: string, opts?: ApiRequestOptions) =>
      sendJson<ModelOnboardingStatus>('DELETE', `/api/models/providers/${enc(providerId)}/credential`, undefined, opts),
    deleteModelProvider: (providerId: string, opts?: ApiRequestOptions) =>
      sendJson<DeleteProviderResponse>('DELETE', `/api/models/providers/${enc(providerId)}`, undefined, opts),
    resetModelConfig: (req: ResetModelsRequest, opts?: ApiRequestOptions) =>
      sendJson<ResetModelsResponse>('POST', '/api/models/reset', req, opts),
    updateModelBindings: (req: UpdateBindingsRequest, opts?: ApiRequestOptions) =>
      sendJson<ModelOnboardingStatus>('POST', '/api/models/bindings', req, opts),
    testModelProvider: (req: TestProviderRequest, opts?: ApiRequestOptions) =>
      sendJson<TestProviderResponse>('POST', '/api/models/test', req, opts),
    listArtifacts: (projectId: string, opts?: ApiRequestOptions) =>
      getJson<ListArtifactsResponse>(`/api/projects/${enc(projectId)}/artifacts`, opts),
    getCloudAuthConfig: (opts?: ApiRequestOptions & { token?: string }) =>
      getJson<CloudAuthConfigResponse>(
        '/api/auth/config',
        opts,
        opts?.token ? { Authorization: `Bearer ${opts.token}` } : undefined,
      ),
    startGuestSession: async (opts?: ApiRequestOptions): Promise<StartGuestSessionResponse> => {
      const baseFetch = opts?.fetchImpl ?? defaultOpts?.fetchImpl ?? fetch;
      const res = await baseFetch(buildUrl('/api/auth/guest', opts?.baseUrl), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: opts?.signal,
      });
      if (!res.ok) await throwForNonOkResponse(res, '/api/auth/guest');
      return (await res.json()) as StartGuestSessionResponse;
    },
    endGuestSession: async (token: string, opts?: ApiRequestOptions): Promise<EndGuestSessionResponse> => {
      const baseFetch = opts?.fetchImpl ?? defaultOpts?.fetchImpl ?? fetch;
      const res = await baseFetch(buildUrl('/api/auth/guest/end', opts?.baseUrl), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: opts?.signal,
      });
      if (!res.ok) await throwForNonOkResponse(res, '/api/auth/guest/end');
      return (await res.json()) as EndGuestSessionResponse;
    },
    createCloudSession: async (idToken: string, endGuestToken?: string | null, opts?: ApiRequestOptions): Promise<{ ok: boolean }> => {
      const baseFetch = opts?.fetchImpl ?? defaultOpts?.fetchImpl ?? fetch;
      const headers: Record<string, string> = {
        Accept: 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      const hasBody = Boolean(endGuestToken);
      if (hasBody) headers['Content-Type'] = 'application/json';
      const res = await baseFetch(buildUrl('/api/auth/session', opts?.baseUrl), {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: hasBody ? JSON.stringify({ endGuestToken }) : undefined,
        signal: opts?.signal,
      });
      if (!res.ok) await throwForNonOkResponse(res, '/api/auth/session');
      return (await res.json()) as { ok: boolean };
    },
    syncCloudAuthSession: (idToken: string, opts?: ApiRequestOptions) =>
      sendJson<{ ok: boolean }>('POST', '/api/auth/session', undefined, opts, { Authorization: `Bearer ${idToken}` }),
    logoutCloudAuthSession: (opts?: ApiRequestOptions) => sendJson<{ ok: boolean }>('POST', '/api/auth/logout', undefined, opts),
    listUserMcpTokens: (opts?: ApiRequestOptions) => getJson<ListUserMcpTokensResponse>('/api/auth/mcp-tokens', opts),
    createUserMcpToken: (label?: string, opts?: ApiRequestOptions) =>
      sendJson<CreateUserMcpTokenResponse>('POST', '/api/auth/mcp-tokens', { label: label ?? 'Personal Agent Token' }, opts),
    revokeUserMcpToken: (tokenId: string, opts?: ApiRequestOptions) =>
      sendJson<{ ok: boolean; id: string }>('DELETE', `/api/auth/mcp-tokens/${enc(tokenId)}`, undefined, opts),
    updateProjectVisibility: (projectId: string, visibility: ProjectVisibility, opts?: ApiRequestOptions) =>
      sendJson<UpdateProjectVisibilityResponse>('PATCH', `/api/projects/${enc(projectId)}/visibility`, { visibility }, opts),
    getArtifactMarkdownUrl, fetchArtifactMarkdown, downloadArtifactMarkdown, streamSidekick,
  };
}

const defaultClient = createApiClient();
export const {
  getHealth, getBootstrap, listProjects, createProject,
  updateProjectWorkspaceDir, syncProjectWorkspaceDir, scanImportProjectWorkspaceDir,
  seedCase04Project,
  activateProject, deleteProject, getWorkspace, getProjectExportUrl, fetchProjectExport,
  downloadProjectExport, importProjectBackup, checkDuplicateSource, uploadSourceFile, rebindSourceBlob,
  resliceSource, deleteSource, restoreSource, listTrashedSources, emptySourceTrash,
  createSourceNote, ingestSourcePreset, patchCuration, getSourceMediaUrl,
  getBlobUrl, switchOntologyLens, patchGraphLayout, buildKnowledgeGraph, getModelStatus, getCodexStatus,
  getAntigravityAcpStatus, getCliHarnessesStatus, getParserServiceStatus,
  getProvidersStatus, getMcpInstallGuide, upsertModelProvider,
  clearModelProviderCredential, deleteModelProvider, resetModelConfig,
  updateModelBindings, testModelProvider, listArtifacts, getArtifactMarkdownUrl,
  fetchArtifactMarkdown, downloadArtifactMarkdown, streamSidekick,
  getCloudAuthConfig, startGuestSession, endGuestSession, createCloudSession, syncCloudAuthSession, logoutCloudAuthSession,
  listUserMcpTokens, createUserMcpToken, revokeUserMcpToken, updateProjectVisibility,
} = defaultClient;

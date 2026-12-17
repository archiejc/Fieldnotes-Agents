import type { ProjectExportBundle } from '../domain/apiTypes';
import type { SourceModality } from '../domain/data';
import { getGoogleDriveAccessToken } from './googleDriveAuth';

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  iconLink?: string;
  resourceKey?: string;
  capabilities?: {
    canDownload?: boolean;
  };
}

export interface DriveListResult {
  files: DriveFileItem[];
  nextPageToken: string | null;
}

export interface DriveImportPlan {
  supported: boolean;
  mode: 'export' | 'download';
  targetMimeType: string;
  targetFilename: string;
  modality: SourceModality;
  badgeLabelEn: string;
  badgeLabelZh: string;
}

export interface FieldNotesProjectBackupPreview {
  title: string;
  sourceCount: number;
  sliceCount: number;
  nodeCount: number;
  edgeCount: number;
  artifactCount: number;
}

export type ParseFieldNotesProjectBackupResult =
  | {
      valid: true;
      bundle: ProjectExportBundle;
      preview: FieldNotesProjectBackupPreview;
    }
  | {
      valid: false;
      reason: string;
    };

export type DriveMutationAction =
  | {
      kind: 'create';
      fileName: string;
    }
  | {
      kind: 'overwrite';
      fileId: string;
      fileName: string;
    }
  | {
      kind: 'delete';
      fileId: string;
      fileName: string;
    };

const DRIVE_FILE_FIELDS =
  'files(id,name,mimeType,size,modifiedTime,webViewLink,iconLink,resourceKey,capabilities(canDownload))';
const DRIVE_LIST_FIELDS = `nextPageToken,${DRIVE_FILE_FIELDS}`;
const DRIVE_SINGLE_FILE_FIELDS =
  'id,name,mimeType,size,modifiedTime,webViewLink,iconLink,resourceKey,capabilities(canDownload)';

const GOOGLE_WORKSPACE_EXPORTS: Record<
  string,
  {
    exportMimeType: string;
    extension: string;
    modality: SourceModality;
    badgeLabelEn: string;
    badgeLabelZh: string;
  }
> = {
  'application/vnd.google-apps.document': {
    exportMimeType: 'text/plain',
    extension: '.txt',
    modality: 'document',
    badgeLabelEn: 'Google Doc',
    badgeLabelZh: 'Google 文档',
  },
  'application/vnd.google-apps.spreadsheet': {
    exportMimeType: 'text/csv',
    extension: '.csv',
    modality: 'document',
    badgeLabelEn: 'Google Sheet',
    badgeLabelZh: 'Google 表格',
  },
  'application/vnd.google-apps.presentation': {
    exportMimeType: 'application/pdf',
    extension: '.pdf',
    modality: 'document',
    badgeLabelEn: 'Google Slides',
    badgeLabelZh: 'Google 幻灯片',
  },
  'application/vnd.google-apps.drawing': {
    exportMimeType: 'image/png',
    extension: '.png',
    modality: 'image',
    badgeLabelEn: 'Google Drawing',
    badgeLabelZh: 'Google 绘图',
  },
};

let customDriveClientFetch: typeof fetch | null = null;

export function setDriveClientFetchForTest(fetchImpl: typeof fetch | null): void {
  customDriveClientFetch = fetchImpl;
}

export function resetDriveClientForTest(): void {
  customDriveClientFetch = null;
}

function driveClientFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const fn = customDriveClientFetch ?? globalThis.fetch;
  if (typeof fn !== 'function') {
    throw new Error('Fetch implementation is unavailable for Google Drive client.');
  }
  return fn(input, init);
}

function sanitizeTargetFilename(rawName: string, fallbackBase: string): string {
  const trimmed = rawName.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-');
  return trimmed.length > 0 ? trimmed : fallbackBase;
}

function ensureExtension(filename: string, ext: string): string {
  if (filename.toLowerCase().endsWith(ext.toLowerCase())) {
    return filename;
  }
  return `${filename}${ext}`;
}

/**
 * Pure planner determining whether a Google Drive item can be imported into
 * FieldNotes Stage 01 multimodal slicing and whether it requires Workspace export
 * or direct binary media download.
 */
export function resolveDriveImportPlan(
  item: Pick<DriveFileItem, 'name' | 'mimeType'>,
): DriveImportPlan {
  const mime = (item.mimeType || '').toLowerCase().trim();
  const safeName = sanitizeTargetFilename(item.name || '', 'drive-source');
  const lowerName = safeName.toLowerCase();

  const workspaceExport = GOOGLE_WORKSPACE_EXPORTS[mime];
  if (workspaceExport) {
    return {
      supported: true,
      mode: 'export',
      targetMimeType: workspaceExport.exportMimeType,
      targetFilename: ensureExtension(safeName, workspaceExport.extension),
      modality: workspaceExport.modality,
      badgeLabelEn: workspaceExport.badgeLabelEn,
      badgeLabelZh: workspaceExport.badgeLabelZh,
    };
  }

  if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    return {
      supported: true,
      mode: 'download',
      targetMimeType: 'application/pdf',
      targetFilename: ensureExtension(safeName, '.pdf'),
      modality: 'document',
      badgeLabelEn: 'PDF',
      badgeLabelZh: 'PDF 文档',
    };
  }

  if (
    mime === 'text/markdown' ||
    lowerName.endsWith('.md') ||
    lowerName.endsWith('.markdown')
  ) {
    return {
      supported: true,
      mode: 'download',
      targetMimeType: 'text/markdown',
      targetFilename: lowerName.endsWith('.markdown')
        ? `${safeName.slice(0, -9)}.md`
        : ensureExtension(safeName, '.md'),
      modality: 'document',
      badgeLabelEn: 'Markdown',
      badgeLabelZh: 'Markdown',
    };
  }

  if (mime === 'text/csv' || lowerName.endsWith('.csv')) {
    return {
      supported: true,
      mode: 'download',
      targetMimeType: 'text/csv',
      targetFilename: ensureExtension(safeName, '.csv'),
      modality: 'document',
      badgeLabelEn: 'CSV',
      badgeLabelZh: 'CSV',
    };
  }

  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.json')
  ) {
    const targetName =
      lowerName.endsWith('.txt') || lowerName.endsWith('.md')
        ? safeName
        : `${safeName}.txt`;
    return {
      supported: true,
      mode: 'download',
      targetMimeType: 'text/plain',
      targetFilename: targetName,
      modality: 'document',
      badgeLabelEn:
        lowerName.endsWith('.json') || mime === 'application/json'
          ? 'JSON'
          : 'Text',
      badgeLabelZh:
        lowerName.endsWith('.json') || mime === 'application/json'
          ? 'JSON'
          : '文本',
    };
  }

  if (
    mime === 'audio/mpeg' ||
    mime === 'audio/mp3' ||
    mime === 'audio/wav' ||
    mime === 'audio/x-wav' ||
    mime === 'audio/mp4' ||
    mime === 'audio/x-m4a' ||
    mime === 'audio/m4a' ||
    mime === 'audio/ogg' ||
    lowerName.endsWith('.mp3') ||
    lowerName.endsWith('.wav') ||
    lowerName.endsWith('.m4a') ||
    lowerName.endsWith('.ogg')
  ) {
    const ext =
      lowerName.endsWith('.wav') || mime.includes('wav')
        ? '.wav'
        : lowerName.endsWith('.m4a') ||
            mime.includes('m4a') ||
            mime === 'audio/mp4'
          ? '.m4a'
          : lowerName.endsWith('.ogg') || mime.includes('ogg')
            ? '.ogg'
            : '.mp3';
    return {
      supported: true,
      mode: 'download',
      targetMimeType: mime.startsWith('audio/') ? mime : 'audio/mpeg',
      targetFilename: ensureExtension(safeName, ext),
      modality: 'audio',
      badgeLabelEn: 'Audio',
      badgeLabelZh: '音频',
    };
  }

  if (
    mime === 'image/jpeg' ||
    mime === 'image/png' ||
    mime === 'image/webp' ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png') ||
    lowerName.endsWith('.webp')
  ) {
    const ext =
      lowerName.endsWith('.png') || mime === 'image/png'
        ? '.png'
        : lowerName.endsWith('.webp') || mime === 'image/webp'
          ? '.webp'
          : lowerName.endsWith('.jpeg')
            ? '.jpeg'
            : '.jpg';
    return {
      supported: true,
      mode: 'download',
      targetMimeType: mime.startsWith('image/') ? mime : 'image/jpeg',
      targetFilename: ensureExtension(safeName, ext),
      modality: 'image',
      badgeLabelEn: 'Image',
      badgeLabelZh: '图片',
    };
  }

  if (
    mime === 'video/mp4' ||
    mime === 'video/quicktime' ||
    mime === 'video/webm' ||
    lowerName.endsWith('.mp4') ||
    lowerName.endsWith('.mov') ||
    lowerName.endsWith('.webm')
  ) {
    const ext =
      lowerName.endsWith('.mov') || mime === 'video/quicktime'
        ? '.mov'
        : lowerName.endsWith('.webm') || mime === 'video/webm'
          ? '.webm'
          : '.mp4';
    return {
      supported: true,
      mode: 'download',
      targetMimeType: mime.startsWith('video/') ? mime : 'video/mp4',
      targetFilename: ensureExtension(safeName, ext),
      modality: 'video',
      badgeLabelEn: 'Video',
      badgeLabelZh: '视频',
    };
  }

  return {
    supported: false,
    mode: 'download',
    targetMimeType: mime || 'application/octet-stream',
    targetFilename: safeName,
    modality: 'document',
    badgeLabelEn: 'Unsupported',
    badgeLabelZh: '暂不支持',
  };
}

/**
 * Escapes backslashes and single quotes for Google Drive v3 `q` filter literals.
 */
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function buildDriveListQuery(options?: {
  search?: string;
  exactName?: string;
}): string {
  const clauses = [
    'trashed = false',
    "mimeType != 'application/vnd.google-apps.folder'",
  ];
  const exactName = options?.exactName?.trim() ?? '';
  const rawSearch = options?.search?.trim() ?? '';
  if (exactName.length > 0) {
    clauses.push(`name = '${escapeDriveQueryLiteral(exactName)}'`);
  } else if (rawSearch.length > 0) {
    clauses.push(`name contains '${escapeDriveQueryLiteral(rawSearch)}'`);
  }
  return clauses.join(' and ');
}

/**
 * Pure policy check: any operation that overwrites/updates or deletes existing
 * end-user files on Google Drive MUST require an explicit confirmation dialog.
 */
export function requiresDriveMutationConfirmation(
  action: DriveMutationAction,
): boolean {
  return action.kind === 'overwrite' || action.kind === 'delete';
}

export function buildMultipartDrivePayload(params: {
  metadata: Record<string, unknown>;
  content: string;
  mimeType: string;
  boundary?: string;
}): { body: string; contentType: string } {
  const boundary =
    params.boundary || `fieldnotes_drive_${Date.now().toString(36)}`;
  const delimiter = `--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;
  const body =
    `${delimiter}Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(params.metadata)}\r\n` +
    `${delimiter}Content-Type: ${params.mimeType}\r\n\r\n` +
    `${params.content}` +
    closeDelimiter;
  return {
    body,
    contentType: `multipart/related; boundary=${boundary}`,
  };
}

export class GoogleDriveApiError extends Error {
  readonly status: number;
  readonly reason?: string;

  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.name = 'GoogleDriveApiError';
    this.status = status;
    if (reason) {
      this.reason = reason;
    }
  }
}

export function formatDriveApiError(err: unknown, isEn: boolean): string {
  if (err instanceof GoogleDriveApiError) {
    if (err.status === 401) {
      return isEn
        ? 'Google Drive session expired or was revoked. Please sign in with Google again.'
        : 'Google Drive 授权已过期或已撤销，请重新使用 Google 账号登录。';
    }

    if (err.status === 403) {
      switch (err.reason) {
        case 'insufficientPermissions':
        case 'insufficientFilePermissions':
          return isEn
            ? 'Insufficient Google Drive permissions for this file. Request access from the owner or check granted Drive scopes.'
            : '当前账号缺少操作此 Google Drive 文件的权限（insufficientPermissions），请向文件所有者申请权限或检查授权范围。';
        case 'domainPolicy':
          return isEn
            ? 'Access blocked by your Google Workspace organization policy (domainPolicy).'
            : '此操作受所属 Google Workspace 组织域策略限制（domainPolicy）。';
        case 'rateLimitExceeded':
        case 'userRateLimitExceeded':
        case 'sharingRateLimitExceeded':
        case 'quotaExceeded':
        case 'dailyLimitExceeded':
          return isEn
            ? 'Google Drive API rate limit exceeded. Please wait a moment and try again.'
            : 'Google Drive API 请求频率已达上限，请稍后再试。';
        case 'cannotDownloadFile':
        case 'cannotDownloadAbusiveFile':
          return isEn
            ? 'The file owner has restricted downloading or exporting this file.'
            : '文件所有者已禁止下载或导出此文件（cannotDownloadFile）。';
        case 'accessNotConfigured':
          return isEn
            ? 'Google Drive API is not enabled for this OAuth client project.'
            : '当前 OAuth 项目尚未启用 Google Drive API。';
        default:
          return isEn
            ? `Google Drive access denied (403${err.reason ? ` · ${err.reason}` : ''}): ${err.message}`
            : `Google Drive 拒绝了该操作（403${err.reason ? ` · ${err.reason}` : ''}）：${err.message}`;
      }
    }

    if (err.status === 404) {
      return isEn
        ? 'This file could not be found on Google Drive.'
        : '在 Google Drive 中未找到该文件（可能已被移动或删除）。';
    }

    if (err.status === 429 || err.status >= 500) {
      return isEn
        ? 'Google Drive is temporarily busy. Please try again shortly.'
        : 'Google Drive 服务暂时繁忙，请稍后重试。';
    }

    return err.message;
  }

  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }

  return isEn
    ? 'Google Drive operation failed.'
    : 'Google Drive 操作失败。';
}

async function parseDriveError(
  res: Response,
  fallback: string,
): Promise<GoogleDriveApiError> {
  let detail = fallback;
  let reason: string | undefined;
  try {
    const json = (await res.json()) as {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
        details?: Array<{ reason?: string }>;
      };
    };
    if (json?.error?.message) {
      detail = json.error.message;
    }
    const rawReason =
      json?.error?.errors?.[0]?.reason ?? json?.error?.details?.[0]?.reason;
    if (typeof rawReason === 'string' && rawReason.trim()) {
      reason = rawReason.trim();
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return new GoogleDriveApiError(res.status, detail, reason);
}

function buildResourceKeysHeader(
  fileId: string,
  resourceKey?: string,
): Record<string, string> {
  const rk = resourceKey?.trim();
  if (!rk) return {};
  return {
    'X-Goog-Drive-Resource-Keys': `${fileId}/${rk}`,
  };
}

async function fetchDriveWithAuthRetry(
  accessToken: string,
  url: string,
  buildInit: (token: string) => RequestInit,
  fallbackError: string,
  signal?: AbortSignal,
): Promise<Response> {
  let res = await driveClientFetch(url, buildInit(accessToken));

  if (res.status === 401 && !signal?.aborted) {
    const refreshedToken = await getGoogleDriveAccessToken({
      forceRefresh: true,
    });
    if (refreshedToken) {
      res = await driveClientFetch(url, buildInit(refreshedToken));
    }
  }

  if (!res.ok) {
    throw await parseDriveError(res, `${fallbackError} (${res.status})`);
  }

  return res;
}

export async function listGoogleDriveFiles(
  accessToken: string,
  options?: {
    search?: string;
    pageSize?: number;
    pageToken?: string;
    signal?: AbortSignal;
  },
): Promise<DriveListResult> {
  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', buildDriveListQuery({ search: options?.search }));
  url.searchParams.set('pageSize', String(options?.pageSize ?? 25));
  if (options?.pageToken) {
    url.searchParams.set('pageToken', options.pageToken);
  }
  url.searchParams.set('orderBy', 'modifiedTime desc');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');
  url.searchParams.set('fields', DRIVE_LIST_FIELDS);

  const res = await fetchDriveWithAuthRetry(
    accessToken,
    url.toString(),
    (token) => ({
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: options?.signal,
    }),
    'Failed to list Google Drive files',
    options?.signal,
  );

  const data = (await res.json()) as {
    files?: DriveFileItem[];
    nextPageToken?: string;
  };
  return {
    files: Array.isArray(data.files) ? data.files : [],
    nextPageToken:
      typeof data.nextPageToken === 'string' && data.nextPageToken.length > 0
        ? data.nextPageToken
        : null,
  };
}

export async function findGoogleDriveFileByName(
  accessToken: string,
  exactName: string,
  signal?: AbortSignal,
): Promise<DriveFileItem | null> {
  const trimmed = exactName.trim();
  if (!trimmed) return null;

  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', buildDriveListQuery({ exactName: trimmed }));
  url.searchParams.set('pageSize', '10');
  url.searchParams.set('orderBy', 'modifiedTime desc');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');
  url.searchParams.set('fields', DRIVE_FILE_FIELDS);

  const res = await fetchDriveWithAuthRetry(
    accessToken,
    url.toString(),
    (token) => ({
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal,
    }),
    `Failed to locate "${trimmed}" on Google Drive`,
    signal,
  );

  const data = (await res.json()) as { files?: DriveFileItem[] };
  const files = Array.isArray(data.files) ? data.files : [];
  return (
    files.find((f) => f.name === trimmed) ??
    files.find((f) => f.name.toLowerCase() === trimmed.toLowerCase()) ??
    files[0] ??
    null
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isLikelyFieldNotesBackupFile(
  item: Pick<DriveFileItem, 'name' | 'mimeType'>,
): boolean {
  const lowerName = (item.name || '').trim().toLowerCase();
  const mime = (item.mimeType || '').trim().toLowerCase();
  if (mime.startsWith('application/vnd.google-apps.')) {
    return false;
  }
  return lowerName.endsWith('-backup.json');
}

export function isFieldNotesProjectBackupBundle(
  raw: unknown,
): raw is ProjectExportBundle {
  if (!isPlainRecord(raw)) return false;
  if (raw.formatVersion !== 'fieldnotes-project-export-v1') return false;
  if (!isPlainRecord(raw.project)) return false;
  if (
    typeof raw.project.title !== 'string' ||
    raw.project.title.trim().length === 0
  ) {
    return false;
  }
  if (!Array.isArray(raw.sources) || !Array.isArray(raw.slices)) {
    return false;
  }
  if (
    !isPlainRecord(raw.ontologyPool) ||
    !Array.isArray(raw.ontologyPool.entityTypes) ||
    !Array.isArray(raw.ontologyPool.relationTypes) ||
    !Array.isArray(raw.ontologyPool.lenses)
  ) {
    return false;
  }
  if (
    !isPlainRecord(raw.knowledgeGraph) ||
    !Array.isArray(raw.knowledgeGraph.canonicalNodes) ||
    !Array.isArray(raw.knowledgeGraph.mentions) ||
    !Array.isArray(raw.knowledgeGraph.relations)
  ) {
    return false;
  }
  if (raw.artifacts !== undefined && !Array.isArray(raw.artifacts)) return false;
  if (raw.themes !== undefined && !Array.isArray(raw.themes)) return false;
  if (raw.sourceAnchors !== undefined && !Array.isArray(raw.sourceAnchors)) {
    return false;
  }
  if (raw.agentMessages !== undefined && !Array.isArray(raw.agentMessages)) {
    return false;
  }
  return true;
}

export function parseFieldNotesProjectBackup(
  raw: unknown,
): ParseFieldNotesProjectBackupResult {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/^\uFEFF/, '').trim();
    if (!cleaned) {
      return { valid: false, reason: 'File is empty.' };
    }
    try {
      candidate = JSON.parse(cleaned);
    } catch {
      return { valid: false, reason: 'Invalid JSON syntax.' };
    }
  }

  if (!isPlainRecord(candidate)) {
    return { valid: false, reason: 'JSON root must be an object.' };
  }
  if (candidate.formatVersion !== 'fieldnotes-project-export-v1') {
    return {
      valid: false,
      reason: 'Missing or unsupported FieldNotes backup formatVersion.',
    };
  }
  if (
    !isPlainRecord(candidate.project) ||
    typeof candidate.project.title !== 'string' ||
    candidate.project.title.trim().length === 0
  ) {
    return {
      valid: false,
      reason: 'Backup metadata is missing a valid project title.',
    };
  }
  if (!isFieldNotesProjectBackupBundle(candidate)) {
    return {
      valid: false,
      reason:
        'Backup structure is incomplete (missing sources, slices, ontologyPool, or knowledgeGraph).',
    };
  }

  const nodeCount = candidate.knowledgeGraph.canonicalNodes.filter(
    (n) => !n?.mergedIntoId,
  ).length;

  return {
    valid: true,
    bundle: candidate,
    preview: {
      title: candidate.project.title.trim(),
      sourceCount: candidate.sources.length,
      sliceCount: candidate.slices.length,
      nodeCount,
      edgeCount: candidate.knowledgeGraph.relations.length,
      artifactCount: Array.isArray(candidate.artifacts)
        ? candidate.artifacts.length
        : 0,
    },
  };
}

export async function downloadDriveFileAsText(
  accessToken: string,
  item: DriveFileItem,
  signal?: AbortSignal,
): Promise<string> {
  const mime = (item.mimeType || '').toLowerCase().trim();
  if (
    mime.startsWith('application/vnd.google-apps.') &&
    mime !== 'application/vnd.google-apps.document'
  ) {
    throw new Error(
      `Unsupported Google Workspace type for text download: ${item.mimeType || item.name}`,
    );
  }

  const endpoint =
    mime === 'application/vnd.google-apps.document'
      ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          item.id,
        )}/export?mimeType=${encodeURIComponent('text/plain')}&supportsAllDrives=true`
      : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          item.id,
        )}?alt=media&supportsAllDrives=true`;

  const resourceKeyHeaders = buildResourceKeysHeader(item.id, item.resourceKey);

  const res = await fetchDriveWithAuthRetry(
    accessToken,
    endpoint,
    (token) => ({
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...resourceKeyHeaders,
      },
      signal,
    }),
    `Failed to download "${item.name}" from Google Drive`,
    signal,
  );

  return res.text();
}

export async function downloadDriveFileAsBrowserFile(
  accessToken: string,
  item: DriveFileItem,
): Promise<{ file: File; suggestedTitle: string }> {
  const plan = resolveDriveImportPlan(item);
  if (!plan.supported) {
    throw new Error(
      `Unsupported Google Drive file type: ${item.mimeType || item.name}`,
    );
  }

  const endpoint =
    plan.mode === 'export'
      ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          item.id,
        )}/export?mimeType=${encodeURIComponent(
          plan.targetMimeType,
        )}&supportsAllDrives=true`
      : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          item.id,
        )}?alt=media&supportsAllDrives=true`;

  const resourceKeyHeaders = buildResourceKeysHeader(item.id, item.resourceKey);

  const res = await fetchDriveWithAuthRetry(
    accessToken,
    endpoint,
    (token) => ({
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...resourceKeyHeaders,
      },
    }),
    `Failed to download "${item.name}" from Google Drive`,
  );

  const blob = await res.blob();
  const file = new File([blob], plan.targetFilename, {
    type: plan.targetMimeType,
  });
  const suggestedTitle = item.name.replace(/\.[^.]+$/, '').trim() || item.name;
  return { file, suggestedTitle };
}

export async function createGoogleDriveTextFile(
  accessToken: string,
  params: {
    name: string;
    content: string;
    mimeType: string;
    description?: string;
  },
): Promise<DriveFileItem> {
  const { body, contentType } = buildMultipartDrivePayload({
    metadata: {
      name: params.name,
      mimeType: params.mimeType,
      ...(params.description ? { description: params.description } : {}),
    },
    content: params.content,
    mimeType: params.mimeType,
  });

  const res = await fetchDriveWithAuthRetry(
    accessToken,
    `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(
      DRIVE_SINGLE_FILE_FIELDS,
    )}`,
    (token) => ({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
      },
      body,
    }),
    `Failed to upload "${params.name}" to Google Drive`,
  );

  return (await res.json()) as DriveFileItem;
}

export async function overwriteGoogleDriveTextFile(
  accessToken: string,
  fileId: string,
  params: {
    name: string;
    content: string;
    mimeType: string;
    resourceKey?: string;
  },
): Promise<DriveFileItem> {
  const { body, contentType } = buildMultipartDrivePayload({
    metadata: {
      name: params.name,
    },
    content: params.content,
    mimeType: params.mimeType,
  });

  const resourceKeyHeaders = buildResourceKeysHeader(fileId, params.resourceKey);

  const res = await fetchDriveWithAuthRetry(
    accessToken,
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(
      fileId,
    )}?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(
      DRIVE_SINGLE_FILE_FIELDS,
    )}`,
    (token) => ({
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
        ...resourceKeyHeaders,
      },
      body,
    }),
    `Failed to update "${params.name}" on Google Drive`,
  );

  return (await res.json()) as DriveFileItem;
}

export async function deleteGoogleDriveFile(
  accessToken: string,
  fileId: string,
  options?: { resourceKey?: string },
): Promise<void> {
  const resourceKeyHeaders = buildResourceKeysHeader(fileId, options?.resourceKey);

  await fetchDriveWithAuthRetry(
    accessToken,
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      fileId,
    )}?supportsAllDrives=true`,
    (token) => ({
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        ...resourceKeyHeaders,
      },
    }),
    'Failed to delete file from Google Drive',
  );
}

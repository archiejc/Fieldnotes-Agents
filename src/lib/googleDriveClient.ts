import type { ProjectExportBundle } from '../domain/apiTypes';
import type { SourceModality } from '../domain/data';
import { getGoogleDriveAccessToken } from './googleDriveAuth';

export interface DriveFileItem {
  id: string; name: string; mimeType: string; size?: string; modifiedTime?: string;
  webViewLink?: string; iconLink?: string; resourceKey?: string; capabilities?: { canDownload?: boolean };
}
export interface DriveListResult { files: DriveFileItem[]; nextPageToken: string | null }
export interface DriveImportPlan {
  supported: boolean; mode: 'export' | 'download'; targetMimeType: string; targetFilename: string;
  modality: SourceModality; badgeLabelEn: string; badgeLabelZh: string;
}
export interface FieldNotesProjectBackupPreview {
  title: string; sourceCount: number; sliceCount: number; nodeCount: number; edgeCount: number; artifactCount: number;
}
export type ParseFieldNotesProjectBackupResult =
  | { valid: true; bundle: ProjectExportBundle; preview: FieldNotesProjectBackupPreview }
  | { valid: false; reason: string };
export type DriveMutationAction =
  | { kind: 'create'; fileName: string }
  | { kind: 'overwrite'; fileId: string; fileName: string }
  | { kind: 'delete'; fileId: string; fileName: string };

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3/files';
const SINGLE_FIELDS = 'id,name,mimeType,size,modifiedTime,webViewLink,iconLink,resourceKey,capabilities(canDownload)';
const FILE_FIELDS = `files(${SINGLE_FIELDS})`;
const LIST_FIELDS = `nextPageToken,${FILE_FIELDS}`;

const WORKSPACE_EXPORTS: Record<string, { exportMimeType: string; ext: string; modality: SourceModality; en: string; zh: string }> = {
  'application/vnd.google-apps.document': { exportMimeType: 'text/plain', ext: '.txt', modality: 'document', en: 'Google Doc', zh: 'Google 文档' },
  'application/vnd.google-apps.spreadsheet': { exportMimeType: 'text/csv', ext: '.csv', modality: 'document', en: 'Google Sheet', zh: 'Google 表格' },
  'application/vnd.google-apps.presentation': { exportMimeType: 'application/pdf', ext: '.pdf', modality: 'document', en: 'Google Slides', zh: 'Google 幻灯片' },
  'application/vnd.google-apps.drawing': { exportMimeType: 'image/png', ext: '.png', modality: 'image', en: 'Google Drawing', zh: 'Google 绘图' },
};

const ensureExt = (filename: string, ext: string) => (filename.toLowerCase().endsWith(ext.toLowerCase()) ? filename : `${filename}${ext}`);
const pickExt = (mime: string, name: string, entries: Array<[string, string]>, fallback: string) =>
  entries.find(([k]) => name.endsWith(k) || mime.includes(k.slice(1)))?.[1] ?? fallback;

interface BinaryRule {
  modality: SourceModality; prefix?: string; mimes?: string[]; exts: string[];
  defaultMime: string; en: string; zh: string;
  ext?: (mime: string, lower: string) => string;
  override?: (safeName: string, mime: string, lower: string) => Partial<DriveImportPlan>;
}

const BINARY_RULES: BinaryRule[] = [
  { modality: 'document', mimes: ['application/pdf'], exts: ['.pdf'], defaultMime: 'application/pdf', en: 'PDF', zh: 'PDF 文档' },
  {
    modality: 'document', mimes: ['text/markdown'], exts: ['.md', '.markdown'], defaultMime: 'text/markdown', en: 'Markdown', zh: 'Markdown',
    override: (n, _m, l) => ({ targetMimeType: 'text/markdown', targetFilename: l.endsWith('.markdown') ? `${n.slice(0, -9)}.md` : ensureExt(n, '.md') }),
  },
  { modality: 'document', mimes: ['text/csv'], exts: ['.csv'], defaultMime: 'text/csv', en: 'CSV', zh: 'CSV' },
  {
    modality: 'document', prefix: 'text/', mimes: ['application/json'], exts: ['.txt', '.json'], defaultMime: 'text/plain', en: 'Text', zh: '文本',
    override: (n, m, l) => {
      const isJson = l.endsWith('.json') || m === 'application/json';
      return { targetMimeType: 'text/plain', targetFilename: l.endsWith('.txt') || l.endsWith('.md') ? n : `${n}.txt`, badgeLabelEn: isJson ? 'JSON' : 'Text', badgeLabelZh: isJson ? 'JSON' : '文本' };
    },
  },
  {
    modality: 'audio', prefix: 'audio/', mimes: ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/ogg'],
    exts: ['.mp3', '.wav', '.m4a', '.ogg'], defaultMime: 'audio/mpeg', en: 'Audio', zh: '音频',
    ext: (m, l) => (l.endsWith('.m4a') || m === 'audio/mp4' || m.includes('m4a') ? '.m4a' : pickExt(m, l, [['.wav', '.wav'], ['.ogg', '.ogg']], '.mp3')),
  },
  {
    modality: 'image', prefix: 'image/', mimes: ['image/jpeg', 'image/png', 'image/webp'],
    exts: ['.jpg', '.jpeg', '.png', '.webp'], defaultMime: 'image/jpeg', en: 'Image', zh: '图片',
    ext: (m, l) => (l.endsWith('.jpeg') ? '.jpeg' : pickExt(m, l, [['.png', '.png'], ['.webp', '.webp']], '.jpg')),
  },
  {
    modality: 'video', prefix: 'video/', mimes: ['video/mp4', 'video/quicktime', 'video/webm'],
    exts: ['.mp4', '.mov', '.webm'], defaultMime: 'video/mp4', en: 'Video', zh: '视频',
    ext: (m, l) => (l.endsWith('.mov') || m === 'video/quicktime' ? '.mov' : pickExt(m, l, [['.webm', '.webm']], '.mp4')),
  },
];

const FORBIDDEN_MSGS: Record<string, [string, string]> = {
  insufficientPermissions: ['Insufficient Google Drive permissions for this file. Request access from the owner or check granted Drive scopes.', '当前账号缺少操作此 Google Drive 文件的权限（insufficientPermissions），请向文件所有者申请权限或检查授权范围。'],
  domainPolicy: ['Access blocked by your Google Workspace organization policy (domainPolicy).', '此操作受所属 Google Workspace 组织域策略限制（domainPolicy）。'],
  rateLimitExceeded: ['Google Drive API rate limit exceeded. Please wait a moment and try again.', 'Google Drive API 请求频率已达上限，请稍后再试。'],
  cannotDownloadFile: ['The file owner has restricted downloading or exporting this file.', '文件所有者已禁止下载或导出此文件（cannotDownloadFile）。'],
  accessNotConfigured: ['Google Drive API is not enabled for this OAuth client project.', '当前 OAuth 项目尚未启用 Google Drive API。'],
};
const FORBIDDEN_ALIAS: Record<string, string> = {
  insufficientFilePermissions: 'insufficientPermissions', userRateLimitExceeded: 'rateLimitExceeded',
  sharingRateLimitExceeded: 'rateLimitExceeded', quotaExceeded: 'rateLimitExceeded',
  dailyLimitExceeded: 'rateLimitExceeded', cannotDownloadAbusiveFile: 'cannotDownloadFile',
};

let customFetch: typeof fetch | null = null;
export function setDriveClientFetchForTest(fetchImpl: typeof fetch | null): void { customFetch = fetchImpl; }
export function resetDriveClientForTest(): void { customFetch = null; }

const driveFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const fn = customFetch ?? globalThis.fetch;
  if (typeof fn !== 'function') throw new Error('Fetch implementation is unavailable for Google Drive client.');
  return fn(input, init);
};

const sanitizeName = (raw: string, fallback: string) => raw.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-') || fallback;
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optArray = (v: unknown) => v === undefined || Array.isArray(v);
const rkHeader = (fileId: string, rk?: string): Record<string, string> => (rk?.trim() ? { 'X-Goog-Drive-Resource-Keys': `${fileId}/${rk.trim()}` } : {});

/** Pure planner for Workspace export vs direct binary download into Stage 01 multimodal slicing. */
export function resolveDriveImportPlan(item: Pick<DriveFileItem, 'name' | 'mimeType'>): DriveImportPlan {
  const mime = (item.mimeType || '').toLowerCase().trim();
  const safeName = sanitizeName(item.name || '', 'drive-source');
  const lower = safeName.toLowerCase();

  const ws = WORKSPACE_EXPORTS[mime];
  if (ws) {
    return { supported: true, mode: 'export', targetMimeType: ws.exportMimeType, targetFilename: ensureExt(safeName, ws.ext), modality: ws.modality, badgeLabelEn: ws.en, badgeLabelZh: ws.zh };
  }
  for (const r of BINARY_RULES) {
    const extHit = r.exts.some((e) => lower.endsWith(e));
    const hit = r.prefix === 'text/' ? mime.startsWith('text/') || mime === 'application/json' || extHit : Boolean(r.mimes?.includes(mime)) || extHit;
    if (!hit) continue;
    const base: DriveImportPlan = {
      supported: true, mode: 'download',
      targetMimeType: r.prefix && mime.startsWith(r.prefix) ? mime : r.defaultMime,
      targetFilename: ensureExt(safeName, r.ext ? r.ext(mime, lower) : r.exts[0]!),
      modality: r.modality, badgeLabelEn: r.en, badgeLabelZh: r.zh,
    };
    return r.override ? { ...base, ...r.override(safeName, mime, lower) } : base;
  }
  return { supported: false, mode: 'download', targetMimeType: mime || 'application/octet-stream', targetFilename: safeName, modality: 'document', badgeLabelEn: 'Unsupported', badgeLabelZh: '暂不支持' };
}

/** Escapes backslashes and single quotes for Google Drive v3 `q` filter literals. */
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function buildDriveListQuery(options?: { search?: string; exactName?: string }): string {
  const clauses = ['trashed = false', "mimeType != 'application/vnd.google-apps.folder'"];
  const exact = options?.exactName?.trim() ?? '';
  const search = options?.search?.trim() ?? '';
  if (exact) clauses.push(`name = '${escapeDriveQueryLiteral(exact)}'`);
  else if (search) clauses.push(`name contains '${escapeDriveQueryLiteral(search)}'`);
  return clauses.join(' and ');
}

/** Any overwrite/update or delete of existing Drive files MUST require confirmation. */
export function requiresDriveMutationConfirmation(action: DriveMutationAction): boolean {
  return action.kind === 'overwrite' || action.kind === 'delete';
}

export function buildMultipartDrivePayload(params: {
  metadata: Record<string, unknown>; content: string; mimeType: string; boundary?: string;
}): { body: string; contentType: string } {
  const boundary = params.boundary || `fieldnotes_drive_${Date.now().toString(36)}`;
  const sep = `--${boundary}\r\n`;
  const body = `${sep}Content-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(params.metadata)}\r\n` +
    `${sep}Content-Type: ${params.mimeType}\r\n\r\n${params.content}\r\n--${boundary}--`;
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

export class GoogleDriveApiError extends Error {
  readonly status: number;
  readonly reason?: string;
  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.name = 'GoogleDriveApiError';
    this.status = status;
    if (reason) this.reason = reason;
  }
}

export function formatDriveApiError(err: unknown, isEn: boolean): string {
  if (err instanceof GoogleDriveApiError) {
    if (err.status === 401) return isEn ? 'Google Drive session expired or was revoked. Please sign in with Google again.' : 'Google Drive 授权已过期或已撤销，请重新使用 Google 账号登录。';
    if (err.status === 403) {
      const msg = FORBIDDEN_MSGS[err.reason ? (FORBIDDEN_ALIAS[err.reason] ?? err.reason) : ''];
      if (msg) return isEn ? msg[0] : msg[1];
      const sfx = err.reason ? ` · ${err.reason}` : '';
      return isEn ? `Google Drive access denied (403${sfx}): ${err.message}` : `Google Drive 拒绝了该操作（403${sfx}）：${err.message}`;
    }
    if (err.status === 404) return isEn ? 'This file could not be found on Google Drive.' : '在 Google Drive 中未找到该文件（可能已被移动或删除）。';
    if (err.status === 429 || err.status >= 500) return isEn ? 'Google Drive is temporarily busy. Please try again shortly.' : 'Google Drive 服务暂时繁忙，请稍后重试。';
    return err.message;
  }
  if (err instanceof Error && err.message.trim()) return err.message;
  return isEn ? 'Google Drive operation failed.' : 'Google Drive 操作失败。';
}

async function parseDriveError(res: Response, fallback: string): Promise<GoogleDriveApiError> {
  let detail = fallback;
  let reason: string | undefined;
  try {
    const json = (await res.json()) as { error?: { message?: string; errors?: Array<{ reason?: string }>; details?: Array<{ reason?: string }> } };
    if (json?.error?.message) detail = json.error.message;
    const raw = json?.error?.errors?.[0]?.reason ?? json?.error?.details?.[0]?.reason;
    if (typeof raw === 'string' && raw.trim()) reason = raw.trim();
  } catch { /* ignore non-JSON */ }
  return new GoogleDriveApiError(res.status, detail, reason);
}

async function fetchWithRetry(token: string, url: string, init: (t: string) => RequestInit, fallback: string, signal?: AbortSignal): Promise<Response> {
  let res = await driveFetch(url, init(token));
  if (res.status === 401 && !signal?.aborted) {
    const fresh = await getGoogleDriveAccessToken({ forceRefresh: true });
    if (fresh) res = await driveFetch(url, init(fresh));
  }
  if (!res.ok) throw await parseDriveError(res, `${fallback} (${res.status})`);
  return res;
}

const searchUrl = (q: string, pageSize: number, fields: string, pageToken?: string) => {
  const url = new URL(DRIVE_API_BASE);
  url.searchParams.set('q', q);
  url.searchParams.set('pageSize', String(pageSize));
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  url.searchParams.set('orderBy', 'modifiedTime desc');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');
  url.searchParams.set('fields', fields);
  return url.toString();
};

export async function listGoogleDriveFiles(
  accessToken: string,
  options?: { search?: string; pageSize?: number; pageToken?: string; signal?: AbortSignal },
): Promise<DriveListResult> {
  const res = await fetchWithRetry(
    accessToken, searchUrl(buildDriveListQuery({ search: options?.search }), options?.pageSize ?? 25, LIST_FIELDS, options?.pageToken),
    (t) => ({ method: 'GET', headers: { Authorization: `Bearer ${t}` }, signal: options?.signal }),
    'Failed to list Google Drive files', options?.signal,
  );
  const data = (await res.json()) as { files?: DriveFileItem[]; nextPageToken?: string };
  return { files: Array.isArray(data.files) ? data.files : [], nextPageToken: data.nextPageToken || null };
}

export async function findGoogleDriveFileByName(accessToken: string, exactName: string, signal?: AbortSignal): Promise<DriveFileItem | null> {
  const trimmed = exactName.trim();
  if (!trimmed) return null;
  const res = await fetchWithRetry(
    accessToken, searchUrl(buildDriveListQuery({ exactName: trimmed }), 10, FILE_FIELDS),
    (t) => ({ method: 'GET', headers: { Authorization: `Bearer ${t}` }, signal }),
    `Failed to locate "${trimmed}" on Google Drive`, signal,
  );
  const data = (await res.json()) as { files?: DriveFileItem[] };
  const files = Array.isArray(data.files) ? data.files : [];
  return files.find((f) => f.name === trimmed) ?? files.find((f) => f.name.toLowerCase() === trimmed.toLowerCase()) ?? files[0] ?? null;
}

export function isLikelyFieldNotesBackupFile(item: Pick<DriveFileItem, 'name' | 'mimeType'>): boolean {
  if ((item.mimeType || '').trim().toLowerCase().startsWith('application/vnd.google-apps.')) return false;
  return (item.name || '').trim().toLowerCase().endsWith('-backup.json');
}

export function isFieldNotesProjectBackupBundle(raw: unknown): raw is ProjectExportBundle {
  return isPlainRecord(raw) && raw.formatVersion === 'fieldnotes-project-export-v1' &&
    isPlainRecord(raw.project) && typeof raw.project.title === 'string' && raw.project.title.trim().length > 0 &&
    Array.isArray(raw.sources) && Array.isArray(raw.slices) &&
    isPlainRecord(raw.ontologyPool) && Array.isArray(raw.ontologyPool.entityTypes) &&
    Array.isArray(raw.ontologyPool.relationTypes) && Array.isArray(raw.ontologyPool.lenses) &&
    isPlainRecord(raw.knowledgeGraph) && Array.isArray(raw.knowledgeGraph.canonicalNodes) &&
    Array.isArray(raw.knowledgeGraph.mentions) && Array.isArray(raw.knowledgeGraph.relations) &&
    optArray(raw.artifacts) && optArray(raw.themes) && optArray(raw.sourceAnchors) && optArray(raw.agentMessages);
}

export function parseFieldNotesProjectBackup(raw: unknown): ParseFieldNotesProjectBackupResult {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/^\uFEFF/, '').trim();
    if (!cleaned) return { valid: false, reason: 'File is empty.' };
    try { candidate = JSON.parse(cleaned); } catch { return { valid: false, reason: 'Invalid JSON syntax.' }; }
  }
  if (!isPlainRecord(candidate)) return { valid: false, reason: 'JSON root must be an object.' };
  if (candidate.formatVersion !== 'fieldnotes-project-export-v1') return { valid: false, reason: 'Missing or unsupported FieldNotes backup formatVersion.' };
  if (!isPlainRecord(candidate.project) || typeof candidate.project.title !== 'string' || !candidate.project.title.trim()) {
    return { valid: false, reason: 'Backup metadata is missing a valid project title.' };
  }
  if (!isFieldNotesProjectBackupBundle(candidate)) {
    return { valid: false, reason: 'Backup structure is incomplete (missing sources, slices, ontologyPool, or knowledgeGraph).' };
  }
  return {
    valid: true, bundle: candidate,
    preview: {
      title: candidate.project.title.trim(),
      sourceCount: candidate.sources.length, sliceCount: candidate.slices.length,
      nodeCount: candidate.knowledgeGraph.canonicalNodes.filter((n) => !n?.mergedIntoId).length,
      edgeCount: candidate.knowledgeGraph.relations.length,
      artifactCount: Array.isArray(candidate.artifacts) ? candidate.artifacts.length : 0,
    },
  };
}

const dlUrl = (id: string, exportMime?: string) => exportMime
  ? `${DRIVE_API_BASE}/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(exportMime)}&supportsAllDrives=true`
  : `${DRIVE_API_BASE}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`;

async function fetchFileRes(token: string, item: DriveFileItem, exportMime?: string, signal?: AbortSignal): Promise<Response> {
  const rk = rkHeader(item.id, item.resourceKey);
  return fetchWithRetry(
    token, dlUrl(item.id, exportMime),
    (t) => ({ method: 'GET', headers: { Authorization: `Bearer ${t}`, ...rk }, ...(signal ? { signal } : {}) }),
    `Failed to download "${item.name}" from Google Drive`, signal,
  );
}

export async function downloadDriveFileAsText(accessToken: string, item: DriveFileItem, signal?: AbortSignal): Promise<string> {
  const mime = (item.mimeType || '').toLowerCase().trim();
  if (mime.startsWith('application/vnd.google-apps.') && mime !== 'application/vnd.google-apps.document') {
    throw new Error(`Unsupported Google Workspace type for text download: ${item.mimeType || item.name}`);
  }
  return (await fetchFileRes(accessToken, item, mime === 'application/vnd.google-apps.document' ? 'text/plain' : undefined, signal)).text();
}

export async function downloadDriveFileAsBrowserFile(accessToken: string, item: DriveFileItem): Promise<{ file: File; suggestedTitle: string }> {
  const plan = resolveDriveImportPlan(item);
  if (!plan.supported) throw new Error(`Unsupported Google Drive file type: ${item.mimeType || item.name}`);
  const res = await fetchFileRes(accessToken, item, plan.mode === 'export' ? plan.targetMimeType : undefined);
  return { file: new File([await res.blob()], plan.targetFilename, { type: plan.targetMimeType }), suggestedTitle: item.name.replace(/\.[^.]+$/, '').trim() || item.name };
}

async function uploadTextFile(
  accessToken: string, method: 'POST' | 'PATCH', pathSuffix: string,
  params: { name: string; content: string; mimeType: string; metadata: Record<string, unknown>; fileId?: string; resourceKey?: string; fallback: string },
): Promise<DriveFileItem> {
  const { body, contentType } = buildMultipartDrivePayload({ metadata: params.metadata, content: params.content, mimeType: params.mimeType });
  const rk = params.fileId ? rkHeader(params.fileId, params.resourceKey) : {};
  const url = `${DRIVE_UPLOAD_BASE}${pathSuffix}?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(SINGLE_FIELDS)}`;
  const res = await fetchWithRetry(
    accessToken, url,
    (t) => ({ method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': contentType, ...rk }, body }),
    params.fallback,
  );
  return (await res.json()) as DriveFileItem;
}

export const createGoogleDriveTextFile = (
  accessToken: string, params: { name: string; content: string; mimeType: string; description?: string },
): Promise<DriveFileItem> => uploadTextFile(accessToken, 'POST', '', {
  ...params, metadata: { name: params.name, mimeType: params.mimeType, ...(params.description ? { description: params.description } : {}) },
  fallback: `Failed to upload "${params.name}" to Google Drive`,
});

export const overwriteGoogleDriveTextFile = (
  accessToken: string, fileId: string, params: { name: string; content: string; mimeType: string; resourceKey?: string },
): Promise<DriveFileItem> => uploadTextFile(accessToken, 'PATCH', `/${encodeURIComponent(fileId)}`, {
  ...params, fileId, metadata: { name: params.name }, fallback: `Failed to update "${params.name}" on Google Drive`,
});

export async function deleteGoogleDriveFile(accessToken: string, fileId: string, options?: { resourceKey?: string }): Promise<void> {
  const rk = rkHeader(fileId, options?.resourceKey);
  await fetchWithRetry(
    accessToken, `${DRIVE_API_BASE}/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    (t) => ({ method: 'DELETE', headers: { Authorization: `Bearer ${t}`, ...rk } }),
    'Failed to delete file from Google Drive',
  );
}

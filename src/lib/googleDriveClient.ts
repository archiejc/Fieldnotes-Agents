import type { SourceModality } from '../domain/data';

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  iconLink?: string;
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
    extension: '.txt',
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

  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.csv') ||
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
      badgeLabelEn: lowerName.endsWith('.json') || mime === 'application/json' ? 'JSON' : 'Text',
      badgeLabelZh: lowerName.endsWith('.json') || mime === 'application/json' ? 'JSON' : '文本',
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
    const ext = lowerName.endsWith('.wav') || mime.includes('wav')
      ? '.wav'
      : lowerName.endsWith('.m4a') || mime.includes('m4a') || mime === 'audio/mp4'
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

export function buildDriveListQuery(options?: { search?: string }): string {
  const clauses = [
    'trashed = false',
    "mimeType != 'application/vnd.google-apps.folder'",
  ];
  const rawSearch = options?.search?.trim() ?? '';
  if (rawSearch.length > 0) {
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
  const boundary = params.boundary || `fieldnotes_drive_${Date.now().toString(36)}`;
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

  constructor(status: number, message: string) {
    super(message);
    this.name = 'GoogleDriveApiError';
    this.status = status;
  }
}

async function parseDriveError(res: Response, fallback: string): Promise<GoogleDriveApiError> {
  let detail = fallback;
  try {
    const json = (await res.json()) as {
      error?: { message?: string };
    };
    if (json?.error?.message) {
      detail = json.error.message;
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return new GoogleDriveApiError(res.status, detail);
}

export async function listGoogleDriveFiles(
  accessToken: string,
  options?: { search?: string; pageSize?: number; signal?: AbortSignal },
): Promise<DriveFileItem[]> {
  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', buildDriveListQuery({ search: options?.search }));
  url.searchParams.set('pageSize', String(options?.pageSize ?? 25));
  url.searchParams.set('orderBy', 'modifiedTime desc');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');
  url.searchParams.set(
    'fields',
    'files(id,name,mimeType,size,modifiedTime,webViewLink,iconLink)',
  );

  const res = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal: options?.signal,
  });

  if (!res.ok) {
    throw await parseDriveError(res, `Failed to list Google Drive files (${res.status})`);
  }

  const data = (await res.json()) as { files?: DriveFileItem[] };
  return Array.isArray(data.files) ? data.files : [];
}

export async function downloadDriveFileAsBrowserFile(
  accessToken: string,
  item: DriveFileItem,
): Promise<{ file: File; suggestedTitle: string }> {
  const plan = resolveDriveImportPlan(item);
  if (!plan.supported) {
    throw new Error(`Unsupported Google Drive file type: ${item.mimeType || item.name}`);
  }

  const endpoint =
    plan.mode === 'export'
      ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          item.id,
        )}/export?mimeType=${encodeURIComponent(plan.targetMimeType)}`
      : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          item.id,
        )}?alt=media&supportsAllDrives=true`;

  const res = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!res.ok) {
    throw await parseDriveError(
      res,
      `Failed to download "${item.name}" from Google Drive (${res.status})`,
    );
  }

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

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': contentType,
      },
      body,
    },
  );

  if (!res.ok) {
    throw await parseDriveError(res, `Failed to upload "${params.name}" to Google Drive`);
  }

  return (await res.json()) as DriveFileItem;
}

export async function overwriteGoogleDriveTextFile(
  accessToken: string,
  fileId: string,
  params: {
    name: string;
    content: string;
    mimeType: string;
  },
): Promise<DriveFileItem> {
  const { body, contentType } = buildMultipartDrivePayload({
    metadata: {
      name: params.name,
    },
    content: params.content,
    mimeType: params.mimeType,
  });

  const res = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(
      fileId,
    )}?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime,webViewLink`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': contentType,
      },
      body,
    },
  );

  if (!res.ok) {
    throw await parseDriveError(res, `Failed to update "${params.name}" on Google Drive`);
  }

  return (await res.json()) as DriveFileItem;
}

export async function deleteGoogleDriveFile(
  accessToken: string,
  fileId: string,
): Promise<void> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      fileId,
    )}?supportsAllDrives=true`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );

  if (!res.ok) {
    throw await parseDriveError(res, `Failed to delete file from Google Drive (${res.status})`);
  }
}

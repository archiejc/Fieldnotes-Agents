import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CloudUpload,
  ExternalLink,
  FileJson,
  FileText,
  FolderSync,
  Loader2,
  LogOut,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
  type ImportProjectMode,
  type ImportProjectRequest,
  type ModelOnboardingStatus,
  type ProjectExportBundle,
  type TaskModelSlot,
} from '../domain/apiTypes';
import { isModelNotConfiguredError } from '../api/client';
import { CASE_04_PROJECT_ID } from '../domain/data';
import { formatEditorialProjectTitle, useLocale } from '../domain/i18n';
import {
  clearExpiredDriveAccessToken,
  clearGoogleDriveClientConfig,
  getDriveAuthSnapshot,
  getGoogleDriveAccessToken,
  googleDriveLogout,
  googleDriveSignIn,
  initDriveAuth,
  type DriveAuthSnapshot,
} from '../lib/googleDriveAuth';
import {
  GoogleDriveApiError,
  createGoogleDriveTextFile,
  deleteGoogleDriveFile,
  downloadDriveFileAsBrowserFile,
  downloadDriveFileAsText,
  findGoogleDriveFileByName,
  formatDriveApiError,
  isLikelyFieldNotesBackupFile,
  listGoogleDriveFiles,
  overwriteGoogleDriveTextFile,
  parseFieldNotesProjectBackup,
  requiresDriveMutationConfirmation,
  resolveDriveImportPlan,
  type DriveFileItem,
  type DriveMutationAction,
  type FieldNotesProjectBackupPreview,
} from '../lib/googleDriveClient';
import type { ModelSetupRedirectInfo } from './AddSourceModal';
import {
  DriveAuthWaitingNotice,
  GoogleDriveClientSetupCard,
  GoogleSignInButton,
} from './GoogleSignInButton';
import { ModalityVisualIcon } from './ModalityVisualIcon';

export interface GoogleDriveModalProps {
  open: boolean;
  projectId: string;
  projectTitle: string;
  exportTitle: string;
  exportMarkdown: string;
  onClose: () => void;
  onUploadFile: (file: File, customTitle?: string) => Promise<void>;
  onBuildProjectBackupJson: () => Promise<string>;
  onRestoreProjectBackup?: (req: ImportProjectRequest) => Promise<void>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
}

type PendingConfirmation =
  | {
      kind: 'overwrite';
      sourceKind: 'brief' | 'backup';
      fileId: string;
      fileName: string;
      resourceKey?: string;
      content: string;
      mimeType: string;
    }
  | {
      kind: 'delete';
      fileId: string;
      fileName: string;
      resourceKey?: string;
    }
  | {
      kind: 'restore_backup';
      fileId: string;
      fileName: string;
      bundle: ProjectExportBundle;
      preview: FieldNotesProjectBackupPreview;
    };

const utf8Encoder = new TextEncoder();

function measureUtf8Bytes(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

function compactBackupJsonIfNeeded(raw: string): string {
  if (!/[\r\n\t]/.test(raw) && !raw.startsWith(' ')) {
    return raw;
  }
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return raw;
  }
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

function formatBackupPayloadTooLargeError(
  actualBytes: number,
  isEn: boolean,
  limitBytes: number = MAX_PROJECT_BACKUP_BYTES,
): string {
  const normalizedBytes = Math.round(actualBytes);
  const limitLabel = formatBackupLimitLabel(limitBytes);
  const excessBytes = Math.max(1, Math.round(actualBytes - limitBytes));
  if (limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
    return isEn
      ? `Restore request outer envelope metadata is ${normalizedBytes} B, exceeding the ${limitLabel} (${limitBytes} B) envelope limit by +${excessBytes} B. Please shorten the project ID or request metadata before continuing.`
      : `恢复请求外层封装元信息体积为 ${normalizedBytes} B，已超过 ${limitLabel}（${limitBytes} B）封装上限（超出 +${excessBytes} B）。请精简项目 ID 或请求参数后再试。`;
  }
  return isEn
    ? `Backup payload is ${normalizedBytes} B, exceeding the ${limitLabel} (${limitBytes} B) backup limit by +${excessBytes} B. Please reduce oversized text or split the project before continuing.`
    : `项目备份体积为 ${normalizedBytes} B，已超过 ${limitLabel}（${limitBytes} B）备份上限（超出 +${excessBytes} B）。请精简过大文本内容或拆分项目后再试。`;
}

function validateBackupForSaveAndRestore(
  jsonContent: string,
  projectId: string,
  isEn: boolean,
): string | null {
  const payloadBytes = measureUtf8Bytes(jsonContent);
  if (payloadBytes > MAX_PROJECT_BACKUP_BYTES) {
    return formatBackupPayloadTooLargeError(
      payloadBytes,
      isEn,
      MAX_PROJECT_BACKUP_BYTES,
    );
  }
  const worstCaseTargetId =
    projectId.length >= 128 ? projectId : projectId.padEnd(128, '0');
  const envelopeTemplate = JSON.stringify({
    bundle: null,
    mode: 'overwrite_existing',
    targetProjectId: worstCaseTargetId,
    title: 't'.repeat(256),
    activate: true,
  });
  const wrapperOverheadBytes = Math.max(0, measureUtf8Bytes(envelopeTemplate) - 4);
  if (wrapperOverheadBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
    return formatBackupPayloadTooLargeError(
      wrapperOverheadBytes,
      isEn,
      PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
    );
  }
  const worstCaseRestoreBytes = payloadBytes + wrapperOverheadBytes;
  if (worstCaseRestoreBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
    return formatBackupPayloadTooLargeError(
      worstCaseRestoreBytes,
      isEn,
      MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
    );
  }
  return null;
}

function formatBytes(rawSize?: string): string | null {
  if (!rawSize) return null;
  const bytes = Number(rawSize);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateShort(iso?: string, isEn?: boolean): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(isEn ? 'en-US' : 'zh-CN', {
    month: 'short',
    day: 'numeric',
  });
}

function toSafeFileStem(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 72) : fallback;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

export function GoogleDriveModal({
  open,
  projectId,
  projectTitle,
  exportTitle,
  exportMarkdown,
  onClose,
  onUploadFile,
  onBuildProjectBackupJson,
  onRestoreProjectBackup,
  onRequireModelSetup,
}: GoogleDriveModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  const [authSnap, setAuthSnap] = useState<DriveAuthSnapshot>(() =>
    getDriveAuthSnapshot(),
  );
  const [signingIn, setSigningIn] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [matchedBriefFile, setMatchedBriefFile] = useState<DriveFileItem | null>(
    null,
  );
  const [matchedBackupFile, setMatchedBackupFile] = useState<DriveFileItem | null>(
    null,
  );
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [importingFileId, setImportingFileId] = useState<string | null>(null);
  const [restoringFileId, setRestoringFileId] = useState<string | null>(null);
  const [restoreMode, setRestoreMode] = useState<ImportProjectMode>('create_new');
  const [savingKind, setSavingKind] = useState<'brief' | 'backup' | 'confirm' | null>(
    null,
  );
  const [statusMessage, setStatusMessage] = useState<{
    text: string;
    link?: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(
    null,
  );

  const appliedSearchRef = useRef('');
  const listAbortRef = useRef<AbortController | null>(null);
  const listReqSeqRef = useRef(0);
  const inFlightQueryRef = useRef<string | null>(null);
  const loadingFilesRef = useRef(false);
  const matchAbortRef = useRef<AbortController | null>(null);
  const matchReqSeqRef = useRef(0);

  const hasReport = exportMarkdown.trim().length > 0;
  const briefFilename = `${toSafeFileStem(exportTitle || projectTitle, 'fieldnotes-brief')}.md`;
  const backupFilename = `${toSafeFileStem(projectTitle || projectId, 'fieldnotes-project')}-backup.json`;

  useEffect(() => {
    const unsub = initDriveAuth(
      () => {
        setAuthSnap(getDriveAuthSnapshot());
      },
      () => {
        setAuthSnap(getDriveAuthSnapshot());
      },
    );
    return unsub;
  }, []);

  const refreshFiles = useCallback(
    async (query?: string) => {
      const targetQuery = (
        query !== undefined ? query : appliedSearchRef.current
      ).trim();
      appliedSearchRef.current = targetQuery;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const reqSeq = ++listReqSeqRef.current;

      inFlightQueryRef.current = targetQuery;
      loadingFilesRef.current = true;
      setLoadingFiles(true);
      setLoadingMore(false);
      setError(null);

      try {
        const token = await getGoogleDriveAccessToken();
        if (controller.signal.aborted || reqSeq !== listReqSeqRef.current) {
          return;
        }
        if (!token) {
          setAuthSnap(getDriveAuthSnapshot());
          return;
        }
        const res = await listGoogleDriveFiles(token, {
          search: targetQuery,
          pageSize: 25,
          signal: controller.signal,
        });
        if (controller.signal.aborted || reqSeq !== listReqSeqRef.current) {
          return;
        }
        setFiles(res.files);
        setNextPageToken(res.nextPageToken);
      } catch (err) {
        if (isAbortError(err, controller.signal) || reqSeq !== listReqSeqRef.current) {
          return;
        }
        if (err instanceof GoogleDriveApiError && err.status === 401) {
          clearExpiredDriveAccessToken();
          setAuthSnap(getDriveAuthSnapshot());
        }
        setError(formatDriveApiError(err, isEn));
      } finally {
        if (reqSeq === listReqSeqRef.current) {
          loadingFilesRef.current = false;
          inFlightQueryRef.current = null;
          setLoadingFiles(false);
        }
      }
    },
    [isEn],
  );

  const refreshExactMatches = useCallback(async () => {
    matchAbortRef.current?.abort();
    const controller = new AbortController();
    matchAbortRef.current = controller;
    const reqSeq = ++matchReqSeqRef.current;

    try {
      const token = await getGoogleDriveAccessToken();
      if (
        !token ||
        controller.signal.aborted ||
        reqSeq !== matchReqSeqRef.current
      ) {
        return;
      }

      const [briefMatch, backupMatch] = await Promise.all([
        hasReport
          ? findGoogleDriveFileByName(token, briefFilename, controller.signal)
          : Promise.resolve(null),
        findGoogleDriveFileByName(token, backupFilename, controller.signal),
      ]);

      if (controller.signal.aborted || reqSeq !== matchReqSeqRef.current) {
        return;
      }
      setMatchedBriefFile(briefMatch);
      setMatchedBackupFile(backupMatch);
    } catch (err) {
      if (isAbortError(err, controller.signal) || reqSeq !== matchReqSeqRef.current) {
        return;
      }
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      // Cross-page match probe fails softly without overriding primary list state
    }
  }, [hasReport, briefFilename, backupFilename]);

  useEffect(() => {
    if (open && !authSnap.needsAuth) {
      void refreshFiles(appliedSearchRef.current);
    }
    return () => {
      listAbortRef.current?.abort();
      listReqSeqRef.current += 1;
      loadingFilesRef.current = false;
      inFlightQueryRef.current = null;
      setLoadingFiles(false);
      setLoadingMore(false);
    };
  }, [open, authSnap.needsAuth, refreshFiles]);

  useEffect(() => {
    if (open && !authSnap.needsAuth) {
      void refreshExactMatches();
    }
    return () => {
      matchAbortRef.current?.abort();
    };
  }, [open, authSnap.needsAuth, refreshExactMatches]);

  if (!open) return null;

  const existingBriefMatch = hasReport
    ? (files.find((f) => f.name.toLowerCase() === briefFilename.toLowerCase()) ??
        (matchedBriefFile &&
        matchedBriefFile.name.toLowerCase() === briefFilename.toLowerCase()
          ? matchedBriefFile
          : undefined))
    : undefined;

  const existingBackupMatch =
    files.find((f) => f.name.toLowerCase() === backupFilename.toLowerCase()) ??
    (matchedBackupFile &&
    matchedBackupFile.name.toLowerCase() === backupFilename.toLowerCase()
      ? matchedBackupFile
      : undefined);

  const isMutatingOrImporting =
    importingFileId !== null || restoringFileId !== null || savingKind !== null;
  const isBusy = signingIn || isMutatingOrImporting;
  const staleBrief =
    pendingConfirm?.kind === 'overwrite' &&
    pendingConfirm.sourceKind === 'brief' &&
    (!hasReport || pendingConfirm.content !== exportMarkdown);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    setStatusMessage(null);
    try {
      await googleDriveSignIn();
      setAuthSnap(getDriveAuthSnapshot());
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Google Sign-In failed.'
            : 'Google 登录失败。',
      );
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    listAbortRef.current?.abort();
    listReqSeqRef.current += 1;
    loadingFilesRef.current = false;
    inFlightQueryRef.current = null;
    matchAbortRef.current?.abort();
    setLoadingFiles(false);
    setLoadingMore(false);
    setError(null);
    setStatusMessage(null);
    setPendingConfirm(null);
    setFiles([]);
    setNextPageToken(null);
    setMatchedBriefFile(null);
    setMatchedBackupFile(null);
    await googleDriveLogout();
    setAuthSnap(getDriveAuthSnapshot());
  };

  const handleResetClientConfig = async () => {
    setError(null);
    setStatusMessage(null);
    try {
      await clearGoogleDriveClientConfig();
      setAuthSnap(getDriveAuthSnapshot());
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to clear Google OAuth configuration.'
            : '清除 Google OAuth 配置失败。',
      );
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const nextQuery = searchInput.trim();
    if (loadingFilesRef.current && inFlightQueryRef.current === nextQuery) {
      return;
    }
    appliedSearchRef.current = nextQuery;
    setAppliedSearch(nextQuery);
    setNextPageToken(null);
    listAbortRef.current?.abort();
    void refreshFiles(nextQuery);
  };

  const handleLoadMore = async () => {
    if (!nextPageToken || loadingFilesRef.current || loadingMore) return;
    const controller = new AbortController();
    listAbortRef.current = controller;
    const reqSeq = ++listReqSeqRef.current;

    setLoadingMore(true);
    setError(null);

    try {
      const token = await getGoogleDriveAccessToken();
      if (controller.signal.aborted || reqSeq !== listReqSeqRef.current) {
        return;
      }
      if (!token) {
        setAuthSnap(getDriveAuthSnapshot());
        return;
      }
      const res = await listGoogleDriveFiles(token, {
        search: appliedSearchRef.current,
        pageSize: 25,
        pageToken: nextPageToken,
        signal: controller.signal,
      });
      if (controller.signal.aborted || reqSeq !== listReqSeqRef.current) {
        return;
      }
      setFiles((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const merged = [...prev];
        for (const item of res.files) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
      setNextPageToken(res.nextPageToken);
    } catch (err) {
      if (isAbortError(err, controller.signal) || reqSeq !== listReqSeqRef.current) {
        return;
      }
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(formatDriveApiError(err, isEn));
    } finally {
      if (reqSeq === listReqSeqRef.current) {
        setLoadingMore(false);
      }
    }
  };

  const handleSaveNewBrief = async () => {
    if (!hasReport) return;
    const token = await getGoogleDriveAccessToken();
    if (!token) {
      setAuthSnap(getDriveAuthSnapshot());
      return;
    }
    setSavingKind('brief');
    setError(null);
    setStatusMessage(null);
    try {
      const created = await createGoogleDriveTextFile(token, {
        name: briefFilename,
        content: exportMarkdown,
        mimeType: 'text/markdown; charset=UTF-8',
        description: `FieldNotes grounded research brief · ${projectTitle}`,
      });
      setMatchedBriefFile(created);
      setStatusMessage({
        text: isEn
          ? `Saved "${created.name}" to Google Drive.`
          : `已将「${created.name}」保存至 Google Drive。`,
        link: created.webViewLink,
      });
      await refreshFiles(appliedSearchRef.current);
    } catch (err) {
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(formatDriveApiError(err, isEn));
    } finally {
      setSavingKind(null);
    }
  };

  const handleSaveNewBackup = async () => {
    const token = await getGoogleDriveAccessToken();
    if (!token) {
      setAuthSnap(getDriveAuthSnapshot());
      return;
    }
    setSavingKind('backup');
    setError(null);
    setStatusMessage(null);
    try {
      const rawJson = await onBuildProjectBackupJson();
      const jsonContent = compactBackupJsonIfNeeded(rawJson);
      const budgetError = validateBackupForSaveAndRestore(
        jsonContent,
        projectId,
        isEn,
      );
      if (budgetError) {
        setError(budgetError);
        return;
      }
      const created = await createGoogleDriveTextFile(token, {
        name: backupFilename,
        content: jsonContent,
        mimeType: 'application/json; charset=UTF-8',
        description: `FieldNotes project snapshot · ${projectTitle}`,
      });
      setMatchedBackupFile(created);
      setStatusMessage({
        text: isEn
          ? `Saved project snapshot "${created.name}" to Google Drive.`
          : `已将项目快照「${created.name}」保存至 Google Drive。`,
        link: created.webViewLink,
      });
      await refreshFiles(appliedSearchRef.current);
    } catch (err) {
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(formatDriveApiError(err, isEn));
    } finally {
      setSavingKind(null);
    }
  };

  const requestOverwriteFile = async (
    target: DriveFileItem,
    sourceKind: 'brief' | 'backup',
  ) => {
    if (sourceKind === 'brief' && !hasReport) return;
    const action: DriveMutationAction = {
      kind: 'overwrite',
      fileId: target.id,
      fileName: target.name,
    };
    if (!requiresDriveMutationConfirmation(action)) return;

    setError(null);
    try {
      const rawContent =
        sourceKind === 'brief'
          ? exportMarkdown
          : await onBuildProjectBackupJson();
      const content =
        sourceKind === 'backup'
          ? compactBackupJsonIfNeeded(rawContent)
          : rawContent;
      if (sourceKind === 'backup') {
        const budgetError = validateBackupForSaveAndRestore(
          content,
          projectId,
          isEn,
        );
        if (budgetError) {
          setError(budgetError);
          return;
        }
      }
      const mimeType =
        sourceKind === 'brief'
          ? 'text/markdown; charset=UTF-8'
          : 'application/json; charset=UTF-8';
      setPendingConfirm({
        kind: 'overwrite',
        sourceKind,
        fileId: target.id,
        fileName: target.name,
        resourceKey: target.resourceKey,
        content,
        mimeType,
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to prepare export payload.'
            : '准备导出内容失败。',
      );
    }
  };

  const requestDeleteFile = (target: DriveFileItem) => {
    const action: DriveMutationAction = {
      kind: 'delete',
      fileId: target.id,
      fileName: target.name,
    };
    if (!requiresDriveMutationConfirmation(action)) return;
    setError(null);
    setPendingConfirm({
      kind: 'delete',
      fileId: target.id,
      fileName: target.name,
      resourceKey: target.resourceKey,
    });
  };

  const handlePrepareRestoreBackup = async (item: DriveFileItem) => {
    const declaredBytes = item.size ? Number(item.size) : NaN;
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_PROJECT_BACKUP_BYTES) {
      setPendingConfirm(null);
      setStatusMessage(null);
      setError(
        formatBackupPayloadTooLargeError(
          declaredBytes,
          isEn,
          MAX_PROJECT_BACKUP_BYTES,
        ),
      );
      return;
    }

    const token = await getGoogleDriveAccessToken();
    if (!token) {
      setAuthSnap(getDriveAuthSnapshot());
      return;
    }

    setRestoringFileId(item.id);
    setError(null);
    setStatusMessage(null);
    setPendingConfirm(null);
    try {
      const rawText = await downloadDriveFileAsText(token, item);
      const rawBytes = measureUtf8Bytes(rawText);
      if (rawBytes > MAX_PROJECT_BACKUP_BYTES) {
        setError(
          formatBackupPayloadTooLargeError(
            rawBytes,
            isEn,
            MAX_PROJECT_BACKUP_BYTES,
          ),
        );
        return;
      }
      const parsed = parseFieldNotesProjectBackup(rawText);
      if (!parsed.valid) {
        setError(
          isEn
            ? `"${item.name}" is not a FieldNotes project backup (${parsed.reason}). Use "Import" if you want to add plain JSON text as a research source.`
            : `「${item.name}」不是有效的 FieldNotes 项目备份文件（${parsed.reason}）。如需将普通 JSON 作为研究资料添加，请点击「导入」。`,
        );
        return;
      }
      const bundleBytes = measureUtf8Bytes(JSON.stringify(parsed.bundle));
      if (bundleBytes > MAX_PROJECT_BACKUP_BYTES) {
        setError(
          formatBackupPayloadTooLargeError(
            bundleBytes,
            isEn,
            MAX_PROJECT_BACKUP_BYTES,
          ),
        );
        return;
      }
      const createNewReqTemplate = JSON.stringify({
        bundle: null,
        mode: 'create_new',
        activate: true,
      });
      const prepareWrapperOverheadBytes = Math.max(
        0,
        measureUtf8Bytes(createNewReqTemplate) - 4,
      );
      if (
        prepareWrapperOverheadBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES
      ) {
        setError(
          formatBackupPayloadTooLargeError(
            prepareWrapperOverheadBytes,
            isEn,
            PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
          ),
        );
        return;
      }
      const serializedReqBytes = bundleBytes + prepareWrapperOverheadBytes;
      if (serializedReqBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
        setError(
          formatBackupPayloadTooLargeError(
            serializedReqBytes,
            isEn,
            MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
          ),
        );
        return;
      }
      setRestoreMode('create_new');
      setPendingConfirm({
        kind: 'restore_backup',
        fileId: item.id,
        fileName: item.name,
        bundle: parsed.bundle,
        preview: parsed.preview,
      });
    } catch (err) {
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(formatDriveApiError(err, isEn));
    } finally {
      setRestoringFileId(null);
    }
  };

  const handleConfirmRestoreBackup = async () => {
    if (!pendingConfirm || pendingConfirm.kind !== 'restore_backup') return;
    if (!onRestoreProjectBackup) {
      setError(
        isEn
          ? 'Project backup restore is not available in this context.'
          : '当前上下文暂不支持恢复项目备份。',
      );
      return;
    }

    const bundleBytes = measureUtf8Bytes(JSON.stringify(pendingConfirm.bundle));
    if (bundleBytes > MAX_PROJECT_BACKUP_BYTES) {
      setError(
        formatBackupPayloadTooLargeError(
          bundleBytes,
          isEn,
          MAX_PROJECT_BACKUP_BYTES,
        ),
      );
      return;
    }

    const restoreRequest: ImportProjectRequest = {
      bundle: pendingConfirm.bundle,
      mode: restoreMode,
      ...(restoreMode === 'overwrite_existing'
        ? { targetProjectId: projectId }
        : {}),
      activate: true,
    };
    const envelopeTemplate = JSON.stringify({
      ...restoreRequest,
      bundle: null,
    });
    const wrapperOverheadBytes = Math.max(
      0,
      measureUtf8Bytes(envelopeTemplate) - 4,
    );
    if (wrapperOverheadBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
      setError(
        formatBackupPayloadTooLargeError(
          wrapperOverheadBytes,
          isEn,
          PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        ),
      );
      return;
    }
    const restoreBytes = bundleBytes + wrapperOverheadBytes;
    if (restoreBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
      setError(
        formatBackupPayloadTooLargeError(
          restoreBytes,
          isEn,
          MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
        ),
      );
      return;
    }

    setSavingKind('confirm');
    setError(null);
    setStatusMessage(null);
    try {
      await onRestoreProjectBackup(restoreRequest);
      setPendingConfirm(null);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error && err.message.trim()
          ? err.message
          : isEn
            ? 'Failed to restore project backup.'
            : '恢复项目备份失败。',
      );
    } finally {
      setSavingKind(null);
    }
  };

  const handleConfirmMutation = async () => {
    if (!pendingConfirm || pendingConfirm.kind === 'restore_backup' || staleBrief) {
      return;
    }
    const token = await getGoogleDriveAccessToken();
    if (!token) {
      setPendingConfirm(null);
      setAuthSnap(getDriveAuthSnapshot());
      return;
    }

    const current = pendingConfirm;
    setSavingKind('confirm');
    setError(null);
    setStatusMessage(null);
    try {
      if (current.kind === 'overwrite') {
        if (current.sourceKind === 'backup') {
          const budgetError = validateBackupForSaveAndRestore(
            current.content,
            projectId,
            isEn,
          );
          if (budgetError) {
            setPendingConfirm(null);
            setError(budgetError);
            return;
          }
        }
        const updated = await overwriteGoogleDriveTextFile(token, current.fileId, {
          name: current.fileName,
          content: current.content,
          mimeType: current.mimeType,
          resourceKey: current.resourceKey,
        });
        if (current.sourceKind === 'brief') {
          setMatchedBriefFile(updated);
        } else {
          setMatchedBackupFile(updated);
        }
        setPendingConfirm(null);
        setStatusMessage({
          text: isEn
            ? `Updated "${updated.name}" on Google Drive.`
            : `已更新 Google Drive 中的「${updated.name}」。`,
          link: updated.webViewLink,
        });
      } else {
        await deleteGoogleDriveFile(token, current.fileId, {
          resourceKey: current.resourceKey,
        });
        if (matchedBriefFile?.id === current.fileId) {
          setMatchedBriefFile(null);
        }
        if (matchedBackupFile?.id === current.fileId) {
          setMatchedBackupFile(null);
        }
        setPendingConfirm(null);
        setStatusMessage({
          text: isEn
            ? `Deleted "${current.fileName}" from Google Drive.`
            : `已从 Google Drive 删除「${current.fileName}」。`,
        });
      }
      await refreshFiles(appliedSearchRef.current);
      void refreshExactMatches();
    } catch (err) {
      setPendingConfirm(null);
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(formatDriveApiError(err, isEn));
    } finally {
      setSavingKind(null);
    }
  };

  const handleImportDriveItem = async (item: DriveFileItem) => {
    const token = await getGoogleDriveAccessToken();
    if (!token) {
      setAuthSnap(getDriveAuthSnapshot());
      return;
    }

    setImportingFileId(item.id);
    setError(null);
    setStatusMessage(null);
    try {
      const { file, suggestedTitle } = await downloadDriveFileAsBrowserFile(
        token,
        item,
      );
      await onUploadFile(file, suggestedTitle);
      setStatusMessage({
        text: isEn
          ? `Imported and sliced "${item.name}" into active project.`
          : `已从 Google Drive 导入并切分「${item.name}」。`,
      });
    } catch (err: unknown) {
      const anyErr = err as {
        status?: number;
        errorCode?: string;
        requiredSlot?: TaskModelSlot;
        message?: string;
        modelStatus?: ModelOnboardingStatus;
      } | null;

      if (
        isModelNotConfiguredError(err) ||
        anyErr?.status === 428 ||
        anyErr?.errorCode === 'MODEL_NOT_CONFIGURED'
      ) {
        const requiredSlot: TaskModelSlot = isModelNotConfiguredError(err)
          ? err.requiredSlot
          : (anyErr?.requiredSlot ?? 'multimodal_ingest');
        const message =
          (err instanceof Error && err.message) ||
          anyErr?.message ||
          (isEn
            ? `Configure the "${requiredSlot}" model slot before extracting multimodal files.`
            : `请先配置 "${requiredSlot}" 模型槽位，再对多模态文件进行摘录提取。`);
        const modelStatus = isModelNotConfiguredError(err)
          ? err.modelStatus
          : anyErr?.modelStatus;

        setImportingFileId(null);
        if (onRequireModelSetup) {
          onRequireModelSetup({ requiredSlot, message, modelStatus });
          onClose();
          return;
        }
        setError(message);
        return;
      }

      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }

      setError(formatDriveApiError(err, isEn));
    } finally {
      setImportingFileId(null);
    }
  };

  const cleanProjectTitle = formatEditorialProjectTitle(
    projectTitle,
    isEn,
    projectId === CASE_04_PROJECT_ID,
  );
  const isAuthLoading =
    signingIn || (authSnap.authInProgress && Boolean(authSnap.authUrl));
  const activeGateError = error || authSnap.error;
  const missingRestoreAttachmentSources =
    pendingConfirm?.kind === 'restore_backup'
      ? pendingConfirm.bundle.sources.filter((src) =>
          Boolean(
            src.hasBlob ||
              src.missingOriginalBlob ||
              (typeof src.blobKey === 'string' && src.blobKey.trim().length > 0),
          ),
        )
      : [];

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div
        aria-hidden="true"
        onClick={() => {
          if (!isMutatingOrImporting && !pendingConfirm) onClose();
        }}
        className="fixed inset-0 bg-[var(--scrim)]"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="google-drive-modal-title"
        data-testid="google-drive-modal"
        className="relative z-10 w-full sm:max-w-2xl max-h-[88dvh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[var(--shadow-modal)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2">
              <FolderSync
                className="w-5 h-5 text-[var(--accent-text)] shrink-0"
                aria-hidden="true"
              />
              <h2
                id="google-drive-modal-title"
                className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]"
              >
                {isEn ? 'Google Drive Workspace' : 'Google Drive 云端协作'}
              </h2>
            </div>
            <p className="text-[12.5px] text-[var(--ink-muted)]">
              {isEn
                ? `Import research files into "${cleanProjectTitle}" or export deliverables to your Google Drive.`
                : `从 Google Drive 添加研究资料到「${cleanProjectTitle}」，或将研究简报与项目备份存入云端。`}
            </p>
          </div>

          <button
            type="button"
            disabled={isMutatingOrImporting}
            onClick={onClose}
            aria-label={isEn ? 'Close Google Drive dialog' : '关闭 Google Drive 弹窗'}
            className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] disabled:opacity-45 cursor-pointer transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {authSnap.needsAuth ? (
          authSnap.statusLoaded && !authSnap.configured ? (
            <div data-testid="google-drive-auth-gate">
              <GoogleDriveClientSetupCard
                disabled={isMutatingOrImporting}
                signingIn={signingIn}
                authInProgress={authSnap.authInProgress}
                authUrl={authSnap.authUrl}
                externalError={activeGateError}
                onConfiguredAndSignIn={handleSignIn}
              />
            </div>
          ) : (
            <div
              data-testid="google-drive-auth-gate"
              className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-6 text-center space-y-4"
            >
              <div className="mx-auto w-11 h-11 rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] flex items-center justify-center">
                <CloudUpload className="w-5 h-5" aria-hidden="true" />
              </div>
              <div className="space-y-1.5 max-w-md mx-auto">
                <h3 className="text-[15.5px] font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'Connect your Google Drive'
                    : '连接你的 Google Drive 账号'}
                </h3>
                <p className="text-[13px] leading-relaxed text-[var(--ink-muted)]">
                  {isEn
                    ? 'Sign in with Google to browse and import PDFs, Google Docs, audio, photos, or notes into FieldNotes, and save grounded research briefs to Drive with your permission.'
                    : '使用 Google 账号登录并授权后，可直接浏览并添加 PDF、Google 文档、录音、照片与田野笔记，或将当前项目的研究简报与备份保存到你的 Google Drive。'}
                </p>
              </div>
              <div className="pt-1 flex justify-center">
                <GoogleSignInButton
                  onClick={() => void handleSignIn()}
                  loading={isAuthLoading}
                  label={isEn ? 'Sign in with Google' : '使用 Google 账号登录'}
                  testId="drive-modal-google-signin-btn"
                />
              </div>

              {authSnap.authInProgress && authSnap.authUrl && (
                <DriveAuthWaitingNotice authUrl={authSnap.authUrl} isEn={isEn} />
              )}

              {authSnap.configSource === 'user_file' && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    data-testid="drive-reset-client-config-btn"
                    disabled={isAuthLoading}
                    onClick={() => void handleResetClientConfig()}
                    className="text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] underline cursor-pointer disabled:opacity-45"
                  >
                    {isEn ? 'Change OAuth Client ID' : '更换 OAuth Client ID'}
                  </button>
                </div>
              )}
            </div>
          )
        ) : (
          <div className="space-y-4">
            {/* Signed-in account bar */}
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-2 h-2 rounded-full bg-[var(--success)] shrink-0" />
                <div className="min-w-0">
                  <p className="text-[12.5px] font-semibold text-[var(--ink)] truncate">
                    {authSnap.user?.displayName ||
                      authSnap.user?.email ||
                      (isEn ? 'Google Account Connected' : '已连接 Google 账号')}
                  </p>
                  {authSnap.user?.email && authSnap.user?.displayName && (
                    <p className="text-[11px] text-[var(--ink-muted)] truncate">
                      {authSnap.user.email}
                    </p>
                  )}
                </div>
              </div>

              <button
                type="button"
                data-testid="drive-signout-btn"
                disabled={isBusy}
                onClick={() => void handleSignOut()}
                className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Sign out' : '退出登录'}</span>
              </button>
            </div>

            {/* Export Active FieldNotes Deliverables to Google Drive */}
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-[var(--ink-muted)]">
                  {isEn
                    ? 'Save Active Deliverables to Google Drive'
                    : '将当前研究成果保存到 Google Drive'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2.5 flex flex-col justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--ink)]">
                      <FileText
                        className="w-4 h-4 text-[var(--accent-text)] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isEn ? 'Research Brief (.md)' : '研究简报 (.md)'}
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[var(--ink-muted)] truncate">
                      {hasReport ? briefFilename : isEn ? 'No report yet' : '尚未生成报告'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="drive-save-brief-btn"
                      disabled={isBusy || !hasReport}
                      onClick={() => void handleSaveNewBrief()}
                      className="min-h-[32px] px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      {savingKind === 'brief' ? (
                        <Loader2
                          className="w-3.5 h-3.5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <CloudUpload className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {existingBriefMatch
                          ? isEn
                            ? 'Save New Copy'
                            : '另存新副本'
                          : isEn
                            ? 'Save to Drive'
                            : '保存到 Drive'}
                      </span>
                    </button>

                    {existingBriefMatch && (
                      <button
                        type="button"
                        data-testid="drive-overwrite-brief-btn"
                        disabled={isBusy}
                        onClick={() =>
                          void requestOverwriteFile(existingBriefMatch, 'brief')
                        }
                        className="min-h-[32px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--ink)] cursor-pointer transition-colors"
                      >
                        {isEn ? 'Overwrite Existing' : '覆盖同名文件'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2.5 flex flex-col justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--ink)]">
                      <FileJson
                        className="w-4 h-4 text-[var(--accent-text)] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isEn ? 'Project Backup' : '项目完整备份'}
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[var(--ink-muted)] truncate">
                      {backupFilename}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="drive-save-backup-btn"
                      disabled={isBusy}
                      onClick={() => void handleSaveNewBackup()}
                      className="min-h-[32px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      {savingKind === 'backup' ? (
                        <Loader2
                          className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <CloudUpload
                          className="w-3.5 h-3.5 text-[var(--accent-text)]"
                          aria-hidden="true"
                        />
                      )}
                      <span>
                        {existingBackupMatch
                          ? isEn
                            ? 'Save New Copy'
                            : '另存新副本'
                          : isEn
                            ? 'Backup to Drive'
                            : '备份到 Drive'}
                      </span>
                    </button>

                    {existingBackupMatch && (
                      <button
                        type="button"
                        data-testid="drive-overwrite-backup-btn"
                        disabled={isBusy}
                        onClick={() =>
                          void requestOverwriteFile(existingBackupMatch, 'backup')
                        }
                        className="min-h-[32px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--ink)] cursor-pointer transition-colors"
                      >
                        {isEn ? 'Overwrite Existing' : '覆盖同名文件'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Browse & Import / Manage Drive Files */}
            <div className="space-y-3">
              <form
                onSubmit={handleSearchSubmit}
                className="flex items-center gap-2"
              >
                <div className="relative flex-1 min-w-0">
                  <Search
                    className="w-3.5 h-3.5 text-[var(--ink-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <label htmlFor="drive-modal-search" className="sr-only">
                    {isEn ? 'Search Google Drive files' : '搜索 Google Drive 文件'}
                  </label>
                  <input
                    id="drive-modal-search"
                    type="search"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={
                      isEn
                        ? 'Search files in your Google Drive…'
                        : '搜索 Google Drive 中的文档、PDF、录音、图片…'
                    }
                    className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] pl-8.5 pr-3 text-[13px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <button
                  type="submit"
                  className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12.5px] font-medium text-[var(--ink)] cursor-pointer transition-colors"
                >
                  {isEn ? 'Search' : '搜索'}
                </button>
                <button
                  type="button"
                  disabled={loadingFiles}
                  onClick={() => void refreshFiles(appliedSearchRef.current)}
                  aria-label={
                    isEn ? 'Refresh Google Drive files' : '刷新 Google Drive 文件列表'
                  }
                  className="h-9 w-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer shrink-0 transition-colors"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${loadingFiles ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                </button>
              </form>

              {importingFileId && (
                <div
                  role="status"
                  aria-live="polite"
                  className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3 text-[12.5px] text-[var(--accent-text)] font-medium flex items-center gap-2"
                >
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Downloading from Google Drive & running Stage 01 multimodal extraction…'
                      : '正在从 Google Drive 下载并提取阶段 01 多模态摘录…'}
                  </span>
                </div>
              )}

              {restoringFileId && (
                <div
                  role="status"
                  aria-live="polite"
                  className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3 text-[12.5px] text-[var(--accent-text)] font-medium flex items-center gap-2"
                >
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Downloading and verifying FieldNotes project backup…'
                      : '正在从 Google Drive 读取并校验 FieldNotes 项目备份…'}
                  </span>
                </div>
              )}

              <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border-subtle)] max-h-[290px] overflow-y-auto fn-scroll">
                {loadingFiles && files.length === 0 ? (
                  <div className="p-8 text-center text-[13px] text-[var(--ink-muted)] flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>
                      {isEn ? 'Loading Google Drive files…' : '正在读取 Google Drive 文件…'}
                    </span>
                  </div>
                ) : files.length === 0 ? (
                  <div className="p-8 text-center text-[13px] text-[var(--ink-muted)]">
                    {appliedSearch
                      ? isEn
                        ? `No Google Drive files matched "${appliedSearch}".`
                        : `未找到与「${appliedSearch}」匹配的 Google Drive 文件。`
                      : isEn
                        ? 'No files found in your Google Drive.'
                        : '你的 Google Drive 中暂无可显示的文件。'}
                  </div>
                ) : (
                  <>
                    {files.map((item) => {
                      const plan = resolveDriveImportPlan(item);
                      const isBackupCandidate = isLikelyFieldNotesBackupFile(item);
                      const sizeLabel = formatBytes(item.size);
                      const dateLabel = formatDateShort(item.modifiedTime, isEn);
                      const isImportingThis = importingFileId === item.id;
                      const isRestoringThis = restoringFileId === item.id;
                      const canDownload = item.capabilities?.canDownload !== false;
                      const canOverwriteWithBrief =
                        item.name.toLowerCase().endsWith('.md') ||
                        item.mimeType === 'text/markdown';

                      return (
                        <div
                          key={item.id}
                          className="p-3 flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <ModalityVisualIcon
                              kind={plan.supported ? plan.modality : 'curation'}
                              size="sm"
                              decorative
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <p className="text-[13px] font-semibold text-[var(--ink)] truncate">
                                  {item.name}
                                </p>
                                {item.webViewLink && (
                                  <a
                                    href={item.webViewLink}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={
                                      isEn
                                        ? `Open '${item.name}' in Google Drive`
                                        : `在 Google Drive 中打开「${item.name}」`
                                    }
                                    className="text-[var(--ink-muted)] hover:text-[var(--accent-text)] shrink-0"
                                  >
                                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                                  </a>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ink-muted)] tabular-nums">
                                <span>
                                  {isBackupCandidate
                                    ? isEn
                                      ? 'Project Backup'
                                      : '项目备份'
                                    : isEn
                                      ? plan.badgeLabelEn
                                      : plan.badgeLabelZh}
                                </span>
                                {sizeLabel && (
                                  <>
                                    <span>·</span>
                                    <span>{sizeLabel}</span>
                                  </>
                                )}
                                {dateLabel && (
                                  <>
                                    <span>·</span>
                                    <span>{dateLabel}</span>
                                  </>
                                )}
                                {!canDownload && (
                                  <>
                                    <span>·</span>
                                    <span>
                                      {isEn ? 'Download restricted' : '限制下载'}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {canOverwriteWithBrief && (
                              <button
                                type="button"
                                disabled={isBusy || !hasReport}
                                onClick={() => void requestOverwriteFile(item, 'brief')}
                                aria-label={
                                  isEn
                                    ? `Update '${item.name}' with active research brief`
                                    : `用当前研究简报更新「${item.name}」`
                                }
                                className="min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                              >
                                {isEn ? 'Update' : '更新内容'}
                              </button>
                            )}

                            {isBackupCandidate && (
                              <button
                                type="button"
                                data-testid={`drive-restore-backup-${item.id}`}
                                disabled={!canDownload || isBusy}
                                onClick={() => void handlePrepareRestoreBackup(item)}
                                title={
                                  !canDownload
                                    ? isEn
                                      ? 'The owner restricted downloading this file.'
                                      : '文件所有者已限制下载此文件。'
                                    : undefined
                                }
                                aria-label={
                                  isEn
                                    ? `Restore backup '${item.name}' as a FieldNotes project`
                                    : `将「${item.name}」恢复为项目`
                                }
                                className="min-h-[30px] px-3 rounded-[6px] border border-[var(--accent-border)] bg-[var(--surface)] hover:bg-[var(--accent-tint)] text-[var(--accent-text)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                              >
                                {isRestoringThis ? (
                                  <Loader2
                                    className="w-3.5 h-3.5 animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                                <span>
                                  {isRestoringThis
                                    ? isEn
                                      ? 'Checking…'
                                      : '解析中…'
                                    : isEn
                                      ? 'Restore Backup'
                                      : '恢复为项目'}
                                </span>
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={!plan.supported || !canDownload || isBusy}
                              onClick={() => void handleImportDriveItem(item)}
                              title={
                                !canDownload
                                  ? isEn
                                    ? 'The owner restricted downloading this file.'
                                    : '文件所有者已限制下载此文件。'
                                  : undefined
                              }
                              aria-label={
                                isEn
                                  ? `Import '${item.name}' into FieldNotes`
                                  : `将「${item.name}」导入 FieldNotes 并提取`
                              }
                              className="min-h-[30px] px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                            >
                              {isImportingThis ? (
                                <Loader2
                                  className="w-3.5 h-3.5 animate-spin"
                                  aria-hidden="true"
                                />
                              ) : (
                                <UploadCloud className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                              <span>
                                {isImportingThis
                                  ? isEn
                                    ? 'Extracting…'
                                    : '提取中…'
                                  : isEn
                                    ? 'Import'
                                    : '导入'}
                              </span>
                            </button>

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => requestDeleteFile(item)}
                              aria-label={
                                isEn
                                  ? `Delete '${item.name}' from Google Drive`
                                  : `从 Google Drive 删除「${item.name}」`
                              }
                              className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--danger-text,var(--danger))] hover:bg-[var(--danger-tint)] disabled:opacity-45 cursor-pointer transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      );
                    })}

                    {nextPageToken && (
                      <div className="p-2.5 flex justify-center bg-[var(--rail-bg)]">
                        <button
                          type="button"
                          data-testid="drive-load-more-btn"
                          disabled={loadingMore || loadingFiles || isBusy}
                          onClick={() => void handleLoadMore()}
                          className="min-h-[32px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                        >
                          {loadingMore && (
                            <Loader2
                              className="w-3.5 h-3.5 animate-spin"
                              aria-hidden="true"
                            />
                          )}
                          <span>{isEn ? 'Load more' : '加载更多'}</span>
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3.5 py-2.5 text-[12.5px] text-[var(--ink)] flex flex-wrap items-center justify-between gap-2"
          >
            <span className="inline-flex items-center gap-1.5">
              <Check className="w-4 h-4 text-[var(--success-text,var(--success))] shrink-0" aria-hidden="true" />
              <span>{statusMessage.text}</span>
            </span>
            {statusMessage.link && (
              <a
                href={statusMessage.link}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[12px] font-semibold text-[var(--accent-text)] hover:underline inline-flex items-center gap-1"
              >
                <span>{isEn ? 'Open in Drive' : '在 Drive 查看'}</span>
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            )}
          </div>
        )}

        {!authSnap.needsAuth && error && (
          <p role="alert" className="text-[12.5px] text-[var(--danger-text,var(--danger))]">
            {error}
          </p>
        )}
        {authSnap.needsAuth &&
          !(authSnap.statusLoaded && !authSnap.configured) &&
          activeGateError && (
            <p role="alert" className="text-[12.5px] text-[var(--danger-text,var(--danger))]">
              {activeGateError}
            </p>
          )}

        {/* Explicit User Confirmation Modal for Mutating / Destructive / Restore Operations */}
        {pendingConfirm && (
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="drive-confirm-title"
            aria-describedby="drive-confirm-desc"
            data-testid="drive-confirm-dialog"
            className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-4 shadow-[var(--shadow-modal)] space-y-3"
          >
            {pendingConfirm.kind === 'restore_backup' ? (
              <>
                <div className="flex items-start gap-2.5">
                  <RotateCcw
                    className="w-5 h-5 shrink-0 mt-0.5 text-[var(--accent-text)]"
                    aria-hidden="true"
                  />
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <h3
                      id="drive-confirm-title"
                      className="text-[14px] font-semibold text-[var(--ink)]"
                    >
                      {isEn
                        ? `Restore project from "${pendingConfirm.fileName}"`
                        : `从「${pendingConfirm.fileName}」恢复研究项目`}
                    </h3>
                    <p
                      id="drive-confirm-desc"
                      className="text-[13px] font-medium text-[var(--ink)]"
                    >
                      {pendingConfirm.preview.title}
                    </p>
                    <p className="text-[12px] text-[var(--ink-muted)] tabular-nums">
                      {isEn
                        ? `${pendingConfirm.preview.sourceCount} sources · ${pendingConfirm.preview.sliceCount} excerpts · ${pendingConfirm.preview.nodeCount} nodes · ${pendingConfirm.preview.edgeCount} edges · ${pendingConfirm.preview.artifactCount} deliverables`
                        : `${pendingConfirm.preview.sourceCount} 份资料 · ${pendingConfirm.preview.sliceCount} 条摘录 · ${pendingConfirm.preview.nodeCount} 个图谱概念 · ${pendingConfirm.preview.edgeCount} 条关联 · ${pendingConfirm.preview.artifactCount} 份报告`}
                    </p>

                    <div className="pt-1.5 space-y-2">
                      <label className="flex items-start gap-2 text-[12.5px] text-[var(--ink)] cursor-pointer">
                        <input
                          type="radio"
                          name="drive-restore-mode"
                          value="create_new"
                          data-testid="drive-restore-mode-create-new"
                          checked={restoreMode === 'create_new'}
                          disabled={savingKind === 'confirm'}
                          onChange={() => setRestoreMode('create_new')}
                          className="mt-0.5"
                        />
                        <span>
                          {isEn
                            ? 'Create as new project (keep current workspace untouched)'
                            : '恢复为新项目（保留当前工作区不变）'}
                        </span>
                      </label>

                      <label className="flex items-start gap-2 text-[12.5px] text-[var(--ink)] cursor-pointer">
                        <input
                          type="radio"
                          name="drive-restore-mode"
                          value="overwrite_existing"
                          data-testid="drive-restore-mode-overwrite"
                          checked={restoreMode === 'overwrite_existing'}
                          disabled={!projectId || savingKind === 'confirm'}
                          onChange={() => setRestoreMode('overwrite_existing')}
                          className="mt-0.5"
                        />
                        <span>
                          {isEn
                            ? `Overwrite current project ("${cleanProjectTitle}")`
                            : `覆盖当前项目（「${cleanProjectTitle}」）`}
                        </span>
                      </label>

                      {restoreMode === 'overwrite_existing' && (
                        <p className="text-[12px] text-[var(--tension-text,var(--tension))] pl-5">
                          {isEn
                            ? `Existing sources, excerpts, graph data, and deliverables in "${cleanProjectTitle}" will be replaced.`
                            : `当前项目「${cleanProjectTitle}」中的现有资料、摘录、图谱与报告将被全部替换。`}
                        </p>
                      )}

                      {missingRestoreAttachmentSources.length > 0 && (
                        <div
                          data-testid="drive-restore-missing-blobs-notice"
                          className="rounded-[6px] border border-[var(--tension)] bg-[var(--tension-tint)] px-3 py-2.5 space-y-1.5"
                        >
                          <div className="flex items-start gap-2 text-[12px] font-semibold text-[var(--tension-text)]">
                            <AlertTriangle
                              className="w-4 h-4 shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <span>
                              {isEn
                                ? `${missingRestoreAttachmentSources.length} source attachment(s) will need re-upload after restore:`
                                : `以下 ${missingRestoreAttachmentSources.length} 份原始附件未随 JSON 备份打包，恢复后需按需重新上传：`}
                            </span>
                          </div>
                          <ul className="pl-6 space-y-0.5 text-[12px] text-[var(--ink)] list-disc">
                            {missingRestoreAttachmentSources.map((src, idx) => {
                              const rawFilename =
                                (typeof src.filename === 'string' ? src.filename.trim() : '') ||
                                (typeof (src as { fileName?: unknown }).fileName === 'string'
                                  ? ((src as { fileName?: string }).fileName ?? '').trim()
                                  : '');
                              const rawTitle =
                                typeof src.title === 'string' ? src.title.trim() : '';
                              const primaryLabel = rawFilename || rawTitle || src.id;
                              const secondaryTitle =
                                rawFilename && rawTitle && rawFilename !== rawTitle
                                  ? rawTitle
                                  : null;
                              return (
                                <li key={src.id || idx} className="break-words">
                                  <span className="font-medium text-[var(--ink)]">
                                    {primaryLabel}
                                  </span>
                                  {secondaryTitle && (
                                    <span className="text-[var(--ink-secondary)]">
                                      {' '}
                                      · {secondaryTitle}
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      <p className="text-[11.5px] text-[var(--ink-muted)]">
                        {isEn
                          ? 'Structured project data and citations restore immediately; any local PDF or media files can be re-uploaded later if needed.'
                          : '结构化研究数据与溯源记录将完整恢复；如有原始本地 PDF 或音视频文件，后续可按需重新上传。'}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    data-testid="drive-confirm-cancel-btn"
                    disabled={savingKind === 'confirm'}
                    onClick={() => setPendingConfirm(null)}
                    className="min-h-[34px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer transition-colors"
                  >
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                  <button
                    type="button"
                    data-testid="drive-confirm-restore-btn"
                    disabled={savingKind === 'confirm'}
                    onClick={() => void handleConfirmRestoreBackup()}
                    className="min-h-[34px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                  >
                    {savingKind === 'confirm' && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    )}
                    <span>{isEn ? 'Confirm Restore' : '确认恢复'}</span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-start gap-2.5">
                  <AlertTriangle
                    className={`w-5 h-5 shrink-0 mt-0.5 ${
                      pendingConfirm.kind === 'delete'
                        ? 'text-[var(--danger-text,var(--danger))]'
                        : 'text-[var(--tension-text,var(--tension))]'
                    }`}
                    aria-hidden="true"
                  />
                  <div className="space-y-1 min-w-0">
                    <h3
                      id="drive-confirm-title"
                      className="text-[14px] font-semibold text-[var(--ink)]"
                    >
                      {pendingConfirm.kind === 'delete'
                        ? isEn
                          ? `Delete "${pendingConfirm.fileName}" from Google Drive?`
                          : `确认从 Google Drive 删除「${pendingConfirm.fileName}」？`
                        : isEn
                          ? `Overwrite "${pendingConfirm.fileName}" on Google Drive?`
                          : `确认覆盖 Google Drive 中的「${pendingConfirm.fileName}」？`}
                    </h3>
                    <p
                      id="drive-confirm-desc"
                      className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]"
                    >
                      {pendingConfirm.kind === 'delete'
                        ? isEn
                          ? 'This will permanently delete the file from your Google Drive. This action cannot be undone.'
                          : '此操作将永久删除你 Google Drive 中的该文件，且无法撤销。'
                        : isEn
                          ? 'This will replace the existing file contents in your Google Drive with the active FieldNotes export.'
                          : '此操作将使用当前 FieldNotes 导出内容替换 Google Drive 中该文件的原有内容。'}
                    </p>
                  </div>
                </div>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    data-testid="drive-confirm-cancel-btn"
                    disabled={savingKind === 'confirm'}
                    onClick={() => setPendingConfirm(null)}
                    className="min-h-[34px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer transition-colors"
                  >
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                  <button
                    type="button"
                    data-testid="drive-confirm-proceed-btn"
                    disabled={savingKind === 'confirm' || staleBrief}
                    onClick={() => void handleConfirmMutation()}
                    className={`min-h-[34px] px-4 rounded-[6px] text-[var(--accent-ink)] text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors ${
                      pendingConfirm.kind === 'delete'
                        ? 'bg-[var(--danger)] hover:bg-[var(--danger-hover)]'
                        : 'bg-[var(--accent)] hover:bg-[var(--accent-hover)]'
                    }`}
                  >
                    {savingKind === 'confirm' && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    )}
                    <span>
                      {pendingConfirm.kind === 'delete'
                        ? isEn
                          ? 'Confirm Delete'
                          : '确认删除'
                        : isEn
                          ? 'Confirm Overwrite'
                          : '确认覆盖'}
                    </span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

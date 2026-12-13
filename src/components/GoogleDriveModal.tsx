import React, { useCallback, useEffect, useState } from 'react';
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
  Search,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import type {
  ModelOnboardingStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
import { isModelNotConfiguredError } from '../api/client';
import { CASE_04_PROJECT_ID } from '../domain/data';
import { formatEditorialProjectTitle, useLocale } from '../domain/i18n';
import {
  clearExpiredDriveAccessToken,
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
  listGoogleDriveFiles,
  overwriteGoogleDriveTextFile,
  requiresDriveMutationConfirmation,
  resolveDriveImportPlan,
  type DriveFileItem,
  type DriveMutationAction,
} from '../lib/googleDriveClient';
import type { ModelSetupRedirectInfo } from './AddSourceModal';
import { GoogleSignInButton } from './GoogleSignInButton';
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
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
}

type PendingConfirmation =
  | {
      kind: 'overwrite';
      sourceKind: 'brief' | 'backup';
      fileId: string;
      fileName: string;
      content: string;
      mimeType: string;
    }
  | {
      kind: 'delete';
      fileId: string;
      fileName: string;
    };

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

export function GoogleDriveModal({
  open,
  projectId,
  projectTitle,
  exportTitle,
  exportMarkdown,
  onClose,
  onUploadFile,
  onBuildProjectBackupJson,
  onRequireModelSetup,
}: GoogleDriveModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  const [authSnap, setAuthSnap] = useState<DriveAuthSnapshot>(() =>
    getDriveAuthSnapshot(),
  );
  const [signingIn, setSigningIn] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [importingFileId, setImportingFileId] = useState<string | null>(null);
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
    async (query = appliedSearch) => {
      const token = await getGoogleDriveAccessToken();
      if (!token) {
        setAuthSnap(getDriveAuthSnapshot());
        return;
      }
      setLoadingFiles(true);
      setError(null);
      try {
        const listed = await listGoogleDriveFiles(token, {
          search: query,
          pageSize: 25,
        });
        setFiles(listed);
      } catch (err) {
        if (err instanceof GoogleDriveApiError && (err.status === 401 || err.status === 403)) {
          clearExpiredDriveAccessToken();
          setAuthSnap(getDriveAuthSnapshot());
          setError(
            isEn
              ? 'Google Drive session expired or requires permission. Please sign in with Google again.'
              : 'Google Drive 会话已过期或需要授权，请重新使用 Google 账号登录。',
          );
        } else {
          setError(
            err instanceof Error
              ? err.message
              : isEn
                ? 'Failed to load Google Drive files.'
                : '读取 Google Drive 文件列表失败。',
          );
        }
      } finally {
        setLoadingFiles(false);
      }
    },
    [appliedSearch, isEn],
  );

  useEffect(() => {
    if (open && !authSnap.needsAuth) {
      void refreshFiles(appliedSearch);
    }
  }, [open, authSnap.needsAuth, appliedSearch, refreshFiles]);

  if (!open) return null;

  const hasReport = exportMarkdown.trim().length > 0;
  const briefFilename = `${toSafeFileStem(exportTitle || projectTitle, 'fieldnotes-brief')}.md`;
  const backupFilename = `${toSafeFileStem(projectTitle || projectId, 'fieldnotes-project')}-backup.json`;
  const existingBriefMatch = hasReport
    ? files.find((f) => f.name.toLowerCase() === briefFilename.toLowerCase())
    : undefined;
  const existingBackupMatch = files.find(
    (f) => f.name.toLowerCase() === backupFilename.toLowerCase(),
  );

  const isBusy =
    signingIn || importingFileId !== null || savingKind !== null;
  const staleBrief = pendingConfirm?.kind === 'overwrite' &&
    pendingConfirm.sourceKind === 'brief' && (!hasReport || pendingConfirm.content !== exportMarkdown);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    setStatusMessage(null);
    try {
      await googleDriveSignIn();
      setAuthSnap(getDriveAuthSnapshot());
      await refreshFiles(appliedSearch);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? '';
      if (code === 'auth/popup-closed-by-user') {
        setError(
          isEn ? 'Sign-in window was closed before completing.' : '登录窗口在完成授权前已关闭。',
        );
      } else {
        setError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Google Sign-In failed.'
              : 'Google 登录失败。',
        );
      }
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    setError(null);
    setStatusMessage(null);
    setPendingConfirm(null);
    setFiles([]);
    await googleDriveLogout();
    setAuthSnap(getDriveAuthSnapshot());
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setAppliedSearch(searchInput.trim());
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
      setStatusMessage({
        text: isEn
          ? `Saved "${created.name}" to Google Drive.`
          : `已将「${created.name}」保存至 Google Drive。`,
        link: created.webViewLink,
      });
      await refreshFiles(appliedSearch);
    } catch (err) {
      if (err instanceof GoogleDriveApiError && (err.status === 401 || err.status === 403)) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save research brief to Google Drive.'
            : '保存研究简报到 Google Drive 失败。',
      );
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
      const jsonContent = await onBuildProjectBackupJson();
      const created = await createGoogleDriveTextFile(token, {
        name: backupFilename,
        content: jsonContent,
        mimeType: 'application/json; charset=UTF-8',
        description: `FieldNotes project snapshot · ${projectTitle}`,
      });
      setStatusMessage({
        text: isEn
          ? `Saved project snapshot "${created.name}" to Google Drive.`
          : `已将项目快照「${created.name}」保存至 Google Drive。`,
        link: created.webViewLink,
      });
      await refreshFiles(appliedSearch);
    } catch (err) {
      if (err instanceof GoogleDriveApiError && (err.status === 401 || err.status === 403)) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save project snapshot to Google Drive.'
            : '保存项目快照到 Google Drive 失败。',
      );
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
      const content =
        sourceKind === 'brief'
          ? exportMarkdown
          : await onBuildProjectBackupJson();
      const mimeType =
        sourceKind === 'brief'
          ? 'text/markdown; charset=UTF-8'
          : 'application/json; charset=UTF-8';
      setPendingConfirm({
        kind: 'overwrite',
        sourceKind,
        fileId: target.id,
        fileName: target.name,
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
    });
  };

  const handleConfirmMutation = async () => {
    if (!pendingConfirm || staleBrief) return;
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
        const updated = await overwriteGoogleDriveTextFile(token, current.fileId, {
          name: current.fileName,
          content: current.content,
          mimeType: current.mimeType,
        });
        setPendingConfirm(null);
        setStatusMessage({
          text: isEn
            ? `Updated "${updated.name}" on Google Drive.`
            : `已更新 Google Drive 中的「${updated.name}」。`,
          link: updated.webViewLink,
        });
      } else {
        await deleteGoogleDriveFile(token, current.fileId);
        setPendingConfirm(null);
        setStatusMessage({
          text: isEn
            ? `Deleted "${current.fileName}" from Google Drive.`
            : `已从 Google Drive 删除「${current.fileName}」。`,
        });
      }
      await refreshFiles(appliedSearch);
    } catch (err) {
      setPendingConfirm(null);
      if (err instanceof GoogleDriveApiError && (err.status === 401 || err.status === 403)) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Google Drive operation failed.'
            : 'Google Drive 操作失败。',
      );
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

      if (err instanceof GoogleDriveApiError && (err.status === 401 || err.status === 403)) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }

      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to import file from Google Drive.'
            : '从 Google Drive 导入文件失败。',
      );
    } finally {
      setImportingFileId(null);
    }
  };

  const cleanProjectTitle = formatEditorialProjectTitle(projectTitle, isEn, projectId === CASE_04_PROJECT_ID);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div
        aria-hidden="true"
        onClick={() => {
          if (!isBusy && !pendingConfirm) onClose();
        }}
        className="fixed inset-0 bg-[#111318]/30"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="google-drive-modal-title"
        data-testid="google-drive-modal"
        className="relative z-10 w-full sm:max-w-2xl max-h-[88dvh] overflow-y-auto fn-scroll rounded-[8px] border border-[#E8EAEE] bg-[#FFFFFF] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[0_14px_38px_rgba(17,19,24,0.12)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2">
              <FolderSync
                className="w-5 h-5 text-[#1A4BE0] shrink-0"
                aria-hidden="true"
              />
              <h2
                id="google-drive-modal-title"
                className="text-[20px] font-semibold tracking-[-0.025em] text-[#111318]"
              >
                {isEn ? 'Google Drive Workspace' : 'Google Drive 云端协作'}
              </h2>
            </div>
            <p className="text-[12.5px] text-[#5A606D]">
              {isEn
                ? `Import research files into "${cleanProjectTitle}" or export deliverables to your Google Drive.`
                : `从 Google Drive 添加研究资料到「${cleanProjectTitle}」，或将研究简报与项目备份存入云端。`}
            </p>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label={isEn ? 'Close Google Drive dialog' : '关闭 Google Drive 弹窗'}
            className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] hover:bg-[#F4F5F7] disabled:opacity-45 cursor-pointer transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {authSnap.needsAuth ? (
          <div
            data-testid="google-drive-auth-gate"
            className="rounded-[8px] border border-[#E8EAEE] bg-[#FAFAFB] p-6 text-center space-y-4"
          >
            <div className="mx-auto w-11 h-11 rounded-[8px] border border-[#D8E5FD] bg-[#EEF3FE] text-[#1A4BE0] flex items-center justify-center">
              <CloudUpload className="w-5 h-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5 max-w-md mx-auto">
              <h3 className="text-[15.5px] font-semibold text-[#111318]">
                {isEn
                  ? 'Connect your Google Drive'
                  : '连接你的 Google Drive 账号'}
              </h3>
              <p className="text-[13px] leading-relaxed text-[#5A606D]">
                {isEn
                  ? 'Sign in with Google to browse and import PDFs, Google Docs, audio, photos, or notes into FieldNotes, and save grounded research briefs to Drive with your permission.'
                  : '使用 Google 账号登录并授权后，可直接浏览并添加 PDF、Google 文档、录音、照片与田野笔记，或将当前项目的研究简报与备份保存到你的 Google Drive。'}
              </p>
            </div>
            <div className="pt-1 flex justify-center">
              <GoogleSignInButton
                onClick={() => void handleSignIn()}
                loading={signingIn}
                label={isEn ? 'Sign in with Google' : '使用 Google 账号登录'}
                testId="drive-modal-google-signin-btn"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Signed-in account bar */}
            <div className="rounded-[8px] border border-[#E8EAEE] bg-[#FAFAFB] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-2 h-2 rounded-full bg-[#16A34A] shrink-0" />
                <div className="min-w-0">
                  <p className="text-[12.5px] font-semibold text-[#111318] truncate">
                    {authSnap.user?.displayName ||
                      authSnap.user?.email ||
                      (isEn ? 'Google Account Connected' : '已连接 Google 账号')}
                  </p>
                  {authSnap.user?.email && authSnap.user?.displayName && (
                    <p className="text-[11px] text-[#5A606D] truncate">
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
                className="min-h-[30px] px-3 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12px] font-medium text-[#5A606D] hover:text-[#111318] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Sign out' : '退出登录'}</span>
              </button>
            </div>

            {/* Export Active FieldNotes Deliverables to Google Drive */}
            <div className="rounded-[8px] border border-[#E8EAEE] bg-[#FAFAFB] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-[#5A606D]">
                  {isEn
                    ? 'Save Active Deliverables to Google Drive'
                    : '将当前研究成果保存到 Google Drive'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="rounded-[8px] border border-[#E8EAEE] bg-[#FFFFFF] p-3 space-y-2.5 flex flex-col justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#111318]">
                      <FileText
                        className="w-4 h-4 text-[#1A4BE0] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isEn ? 'Research Brief (.md)' : '研究简报 (.md)'}
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[#5A606D] truncate">
                      {hasReport ? briefFilename : (isEn ? 'No report yet' : '尚未生成报告')}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="drive-save-brief-btn"
                      disabled={isBusy || !hasReport}
                      onClick={() => void handleSaveNewBrief()}
                      className="min-h-[32px] px-3.5 rounded-[6px] bg-[#1A4BE0] hover:bg-[#153DB8] text-[#FFFFFF] disabled:bg-[#F4F5F7] disabled:border disabled:border-[#E8EAEE] disabled:text-[#8A919E] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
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
                        className="min-h-[32px] px-3 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12px] font-medium text-[#111318] cursor-pointer transition-colors"
                      >
                        {isEn ? 'Overwrite Existing' : '覆盖同名文件'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="rounded-[8px] border border-[#E8EAEE] bg-[#FFFFFF] p-3 space-y-2.5 flex flex-col justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#111318]">
                      <FileJson
                        className="w-4 h-4 text-[#1A4BE0] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isEn ? 'Project Backup' : '项目完整备份'}
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[#5A606D] truncate">
                      {backupFilename}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="drive-save-backup-btn"
                      disabled={isBusy}
                      onClick={() => void handleSaveNewBackup()}
                      className="min-h-[32px] px-3.5 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12px] font-medium text-[#111318] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      {savingKind === 'backup' ? (
                        <Loader2
                          className="w-3.5 h-3.5 animate-spin text-[#1A4BE0]"
                          aria-hidden="true"
                        />
                      ) : (
                        <CloudUpload
                          className="w-3.5 h-3.5 text-[#1A4BE0]"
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
                        className="min-h-[32px] px-3 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12px] font-medium text-[#111318] cursor-pointer transition-colors"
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
                    className="w-3.5 h-3.5 text-[#5A606D] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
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
                    className="w-full h-9 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] pl-8.5 pr-3 text-[13px] text-[#111318] focus:outline-none focus:border-[#1A4BE0]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={loadingFiles}
                  className="min-h-[36px] px-3.5 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12.5px] font-medium text-[#111318] cursor-pointer transition-colors"
                >
                  {isEn ? 'Search' : '搜索'}
                </button>
                <button
                  type="button"
                  disabled={loadingFiles}
                  onClick={() => void refreshFiles(appliedSearch)}
                  aria-label={
                    isEn ? 'Refresh Google Drive files' : '刷新 Google Drive 文件列表'
                  }
                  className="h-9 w-9 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] cursor-pointer shrink-0 transition-colors"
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
                  className="rounded-[8px] border border-[#D8E5FD] bg-[#EEF3FE] p-3 text-[12.5px] text-[#1A4BE0] font-medium flex items-center gap-2"
                >
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Downloading from Google Drive & running Stage 01 multimodal extraction…'
                      : '正在从 Google Drive 下载并提取阶段 01 多模态摘录…'}
                  </span>
                </div>
              )}

              <div className="rounded-[8px] border border-[#E8EAEE] bg-[#FFFFFF] divide-y divide-[#F0F2F5] max-h-[290px] overflow-y-auto fn-scroll">
                {loadingFiles && files.length === 0 ? (
                  <div className="p-8 text-center text-[13px] text-[#5A606D] flex items-center justify-center gap-2">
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
                  files.map((item) => {
                    const plan = resolveDriveImportPlan(item);
                    const sizeLabel = formatBytes(item.size);
                    const dateLabel = formatDateShort(item.modifiedTime, isEn);
                    const isImportingThis = importingFileId === item.id;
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
                                  className="text-[#5A606D] hover:text-[#1A4BE0] shrink-0"
                                >
                                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                                </a>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#5A606D] tabular-nums">
                              <span>{isEn ? plan.badgeLabelEn : plan.badgeLabelZh}</span>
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
                              className="min-h-[30px] px-2.5 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[11.5px] font-medium text-[#5A606D] hover:text-[#111318] cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 transition-colors"
                            >
                              {isEn ? 'Update' : '更新内容'}
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={!plan.supported || isBusy}
                            onClick={() => void handleImportDriveItem(item)}
                            aria-label={
                              isEn
                                ? `Import '${item.name}' into FieldNotes`
                                : `将「${item.name}」导入 FieldNotes 并提取`
                            }
                            className="min-h-[30px] px-3 rounded-[6px] bg-[#1A4BE0] hover:bg-[#153DB8] text-[#FFFFFF] disabled:bg-[#F4F5F7] disabled:border disabled:border-[#E8EAEE] disabled:text-[#8A919E] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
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
                            className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#A63446] hover:bg-[#FAECEE] disabled:opacity-45 cursor-pointer transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}

        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-[8px] border border-[#BBF7D0] bg-[#ECFDF3] px-3.5 py-2.5 text-[12.5px] text-[#111318] flex flex-wrap items-center justify-between gap-2"
          >
            <span className="inline-flex items-center gap-1.5">
              <Check className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
              <span>{statusMessage.text}</span>
            </span>
            {statusMessage.link && (
              <a
                href={statusMessage.link}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[12px] font-semibold text-[#1A4BE0] hover:underline inline-flex items-center gap-1"
              >
                <span>{isEn ? 'Open in Drive' : '在 Drive 查看'}</span>
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            )}
          </div>
        )}

        {error && (
          <p
            role="alert"
            className="text-[12.5px] text-[#A63446]"
          >
            {error}
          </p>
        )}

        {/* Explicit User Confirmation Modal for Mutating / Destructive Google Drive Operations */}
        {pendingConfirm && (
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="drive-confirm-title"
            aria-describedby="drive-confirm-desc"
            data-testid="drive-confirm-dialog"
            className="rounded-[8px] border border-[#E8EAEE] bg-[#FAFAFB] p-4 shadow-md space-y-3"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                className={`w-5 h-5 shrink-0 mt-0.5 ${
                  pendingConfirm.kind === 'delete'
                    ? 'text-[#A63446]'
                    : 'text-[#C27803]'
                }`}
                aria-hidden="true"
              />
              <div className="space-y-1 min-w-0">
                <h3
                  id="drive-confirm-title"
                  className="text-[14px] font-semibold text-[#111318]"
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
                  className="text-[12.5px] leading-relaxed text-[#5A606D]"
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
                className="min-h-[34px] px-4 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12.5px] font-medium text-[#5A606D] hover:text-[#111318] cursor-pointer transition-colors"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                data-testid="drive-confirm-proceed-btn"
                disabled={savingKind === 'confirm' || staleBrief}
                onClick={() => void handleConfirmMutation()}
                className={`min-h-[34px] px-4 rounded-[6px] text-[#FFFFFF] text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[#F4F5F7] disabled:border disabled:border-[#E8EAEE] disabled:text-[#8A919E] disabled:opacity-100 disabled:cursor-not-allowed transition-colors ${
                  pendingConfirm.kind === 'delete'
                    ? 'bg-[#A63446] hover:bg-[#8E2A3A]'
                    : 'bg-[#1A4BE0] hover:bg-[#153DB8]'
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
          </div>
        )}
      </div>
    </div>
  );
}

import React, { useCallback, useEffect, useState } from 'react';
import {
  CloudUpload,
  ExternalLink,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  UploadCloud,
} from 'lucide-react';
import type {
  ModelOnboardingStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
import { isModelNotConfiguredError } from '../api/client';
import { useLocale } from '../domain/i18n';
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
  downloadDriveFileAsBrowserFile,
  listGoogleDriveFiles,
  resolveDriveImportPlan,
  type DriveFileItem,
} from '../lib/googleDriveClient';
import type { ModelSetupRedirectInfo } from './AddSourceModal';
import { GoogleSignInButton } from './GoogleSignInButton';
import { ModalityVisualIcon } from './ModalityVisualIcon';

export interface GoogleDriveSourceTabProps {
  disabled?: boolean;
  onClose: () => void;
  onUploadFile?: (file: File, customTitle?: string) => Promise<void>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
  onBusyChange?: (busy: boolean) => void;
}

function formatBytes(rawSize?: string): string | null {
  if (!rawSize) return null;
  const bytes = Number(rawSize);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function GoogleDriveSourceTab({
  disabled = false,
  onClose,
  onUploadFile,
  onRequireModelSetup,
  onBusyChange,
}: GoogleDriveSourceTabProps) {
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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const unsub = initDriveAuth(
      () => setAuthSnap(getDriveAuthSnapshot()),
      () => setAuthSnap(getDriveAuthSnapshot()),
    );
    return unsub;
  }, []);

  useEffect(() => {
    onBusyChange?.(importingFileId !== null);
  }, [importingFileId, onBusyChange]);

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
          pageSize: 20,
        });
        setFiles(listed);
      } catch (err) {
        if (err instanceof GoogleDriveApiError && (err.status === 401 || err.status === 403)) {
          clearExpiredDriveAccessToken();
          setAuthSnap(getDriveAuthSnapshot());
          setError(
            isEn
              ? 'Google Drive session expired. Please sign in with Google again.'
              : 'Google Drive 会话已过期，请重新使用 Google 账号登录。',
          );
        } else {
          setError(
            err instanceof Error
              ? err.message
              : isEn
                ? 'Failed to load Google Drive files.'
                : '加载 Google Drive 文件失败。',
          );
        }
      } finally {
        setLoadingFiles(false);
      }
    },
    [appliedSearch, isEn],
  );

  useEffect(() => {
    if (!authSnap.needsAuth) {
      void refreshFiles(appliedSearch);
    }
  }, [authSnap.needsAuth, appliedSearch, refreshFiles]);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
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
    setFiles([]);
    await googleDriveLogout();
    setAuthSnap(getDriveAuthSnapshot());
  };

  const handleImport = async (item: DriveFileItem) => {
    if (!onUploadFile) {
      setError(
        isEn ? 'Upload channel is not ready yet.' : '文件上传通道尚未就绪。',
      );
      return;
    }
    const token = await getGoogleDriveAccessToken();
    if (!token) {
      setAuthSnap(getDriveAuthSnapshot());
      return;
    }

    setImportingFileId(item.id);
    setError(null);
    try {
      const { file, suggestedTitle } = await downloadDriveFileAsBrowserFile(
        token,
        item,
      );
      await onUploadFile(file, suggestedTitle);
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

  if (authSnap.needsAuth) {
    return (
      <div
        data-testid="add-source-drive-auth-gate"
        className="rounded-[8px] border border-[#E8EAEE] bg-[#FAFAFB] p-5 text-center space-y-3.5"
      >
        <div className="mx-auto w-10 h-10 rounded-[8px] border border-[#D8E5FD] bg-[#EEF3FE] text-[#1A4BE0] flex items-center justify-center">
          <CloudUpload className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <h3 className="text-[14.5px] font-semibold text-[#111318]">
            {isEn
              ? 'Import Research Files from Google Drive'
              : '从 Google Drive 添加研究资料'}
          </h3>
          <p className="text-[12.5px] leading-relaxed text-[#5A606D]">
            {isEn
              ? 'Sign in with Google to browse your PDFs, Google Docs, audio recordings, images, and field notes with your permission.'
              : '登录并授权你的 Google 账号后，可直接选择云端 PDF、Google 文档、录音、照片或笔记进行阶段 01 摘录提取。'}
          </p>
        </div>
        <div className="pt-0.5 flex justify-center">
          <GoogleSignInButton
            onClick={() => void handleSignIn()}
            loading={signingIn}
            disabled={disabled}
            label={isEn ? 'Sign in with Google' : '使用 Google 账号登录'}
            testId="add-source-google-signin-btn"
          />
        </div>
        {error && (
          <p role="alert" className="text-[12px] text-[#A63446]">
            {error}
          </p>
        )}
      </div>
    );
  }

  const isImporting = importingFileId !== null;

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2 text-[12px] px-0.5">
        <span className="inline-flex items-center gap-1.5 text-[#5A606D] truncate">
          <span className="w-1.5 h-1.5 rounded-full bg-[#16A34A] shrink-0" />
          <span className="truncate">
            {authSnap.user?.email ||
              authSnap.user?.displayName ||
              (isEn ? 'Google Drive connected' : '已连接 Google Drive')}
          </span>
        </span>
        <button
          type="button"
          disabled={isImporting || disabled}
          onClick={() => void handleSignOut()}
          className="text-[11.5px] font-medium text-[#5A606D] hover:text-[#111318] inline-flex items-center gap-1 shrink-0 cursor-pointer"
        >
          <LogOut className="w-3 h-3" aria-hidden="true" />
          <span>{isEn ? 'Sign out' : '退出'}</span>
        </button>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setAppliedSearch(searchInput.trim());
        }}
        className="flex items-center gap-2"
      >
        <div className="relative flex-1 min-w-0">
          <Search
            className="w-3.5 h-3.5 text-[#5A606D] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <label htmlFor="add-source-drive-search" className="sr-only">
            {isEn ? 'Search Google Drive files' : '搜索 Google Drive 文件'}
          </label>
          <input
            id="add-source-drive-search"
            type="search"
            value={searchInput}
            disabled={isImporting || disabled}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={
              isEn ? 'Search Google Drive files…' : '搜索 Google Drive 文件…'
            }
            className="w-full h-9 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] pl-8.5 pr-3 text-[13px] text-[#111318] focus:outline-none focus:border-[#1A4BE0]"
          />
        </div>
        <button
          type="submit"
          disabled={loadingFiles || isImporting || disabled}
          className="min-h-[36px] px-3.5 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12.5px] font-medium text-[#111318] cursor-pointer disabled:opacity-45 transition-colors"
        >
          {isEn ? 'Search' : '搜索'}
        </button>
        <button
          type="button"
          disabled={loadingFiles || isImporting || disabled}
          onClick={() => void refreshFiles(appliedSearch)}
          aria-label={
            isEn ? 'Refresh Google Drive files' : '刷新 Google Drive 文件'
          }
          className="h-9 w-9 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] cursor-pointer shrink-0 transition-colors"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${loadingFiles ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
        </button>
      </form>

      {isImporting && (
        <div
          role="status"
          aria-live="polite"
          data-testid="stage01-slicing-progress"
          className="rounded-[8px] border border-[#D8E5FD] bg-[#EEF3FE] p-3 space-y-0.5"
        >
          <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[#1A4BE0]">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
            <span>
              {isEn
                ? 'Stage 01 · Importing from Google Drive & extracting excerpts…'
                : '阶段 01 · 正在从 Google Drive 导入并提取研究摘录…'}
            </span>
          </div>
        </div>
      )}

      <div className="rounded-[8px] border border-[#E8EAEE] bg-[#FFFFFF] divide-y divide-[#F0F2F5] max-h-[260px] overflow-y-auto fn-scroll">
        {loadingFiles && files.length === 0 ? (
          <div className="p-6 text-center text-[12.5px] text-[#5A606D] flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>
              {isEn ? 'Loading Google Drive files…' : '正在加载 Google Drive 文件…'}
            </span>
          </div>
        ) : files.length === 0 ? (
          <div className="p-6 text-center text-[12.5px] text-[#5A606D]">
            {isEn
              ? 'No matching files found in your Google Drive.'
              : '未在 Google Drive 中找到匹配的文件。'}
          </div>
        ) : (
          files.map((item) => {
            const plan = resolveDriveImportPlan(item);
            const sizeLabel = formatBytes(item.size);
            const isThisImporting = importingFileId === item.id;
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
                      <p className="text-[13px] font-semibold text-[#111318] truncate">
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
                              : `在 Google Drive 打开「${item.name}」`
                          }
                          className="text-[#5A606D] hover:text-[#1A4BE0] shrink-0"
                        >
                          <ExternalLink className="w-3 h-3" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                    <p className="text-[11px] text-[#5A606D] tabular-nums truncate">
                      {isEn ? plan.badgeLabelEn : plan.badgeLabelZh}
                      {sizeLabel ? ` · ${sizeLabel}` : ''}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!plan.supported || isImporting || disabled}
                  onClick={() => void handleImport(item)}
                  aria-label={
                    isEn
                      ? `Import and extract '${item.name}'`
                      : `导入并提取「${item.name}」`
                  }
                  className="min-h-[32px] px-3.5 rounded-[6px] bg-[#1A4BE0] hover:bg-[#153DB8] text-[#FFFFFF] disabled:bg-[#F4F5F7] disabled:border disabled:border-[#E8EAEE] disabled:text-[#8A919E] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  {isThisImporting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <UploadCloud className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {isThisImporting
                      ? isEn
                        ? 'Extracting…'
                        : '提取中…'
                      : isEn
                        ? 'Import & Extract'
                        : '导入并提取'}
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>

      {error && (
        <p role="alert" className="text-[12.5px] text-[#A63446]">
          {error}
        </p>
      )}
    </div>
  );
}

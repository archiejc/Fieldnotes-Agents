import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  downloadDriveFileAsBrowserFile,
  formatDriveApiError,
  listGoogleDriveFiles,
  resolveDriveImportPlan,
  type DriveFileItem,
} from '../lib/googleDriveClient';
import type { ModelSetupRedirectInfo } from './AddSourceModal';
import {
  DriveAuthWaitingNotice,
  GoogleDriveClientSetupCard,
  GoogleSignInButton,
} from './GoogleSignInButton';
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

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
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
  const [loadingMore, setLoadingMore] = useState(false);
  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [importingFileId, setImportingFileId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const appliedSearchRef = useRef('');
  const listAbortRef = useRef<AbortController | null>(null);
  const listReqSeqRef = useRef(0);
  const inFlightQueryRef = useRef<string | null>(null);
  const loadingFilesRef = useRef(false);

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
          pageSize: 20,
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
        pageSize: 20,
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

  useEffect(() => {
    if (!authSnap.needsAuth) {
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
  }, [authSnap.needsAuth, refreshFiles]);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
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
    setLoadingFiles(false);
    setLoadingMore(false);
    setError(null);
    setFiles([]);
    setNextPageToken(null);
    await googleDriveLogout();
    setAuthSnap(getDriveAuthSnapshot());
  };

  const handleResetClientConfig = async () => {
    setError(null);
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

      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }

      setError(formatDriveApiError(err, isEn));
    } finally {
      setImportingFileId(null);
    }
  };

  if (authSnap.needsAuth) {
    if (authSnap.statusLoaded && !authSnap.configured) {
      return (
        <GoogleDriveClientSetupCard
          compact
          disabled={disabled}
          signingIn={signingIn}
          authInProgress={authSnap.authInProgress}
          authUrl={authSnap.authUrl}
          externalError={error || authSnap.error}
          onConfiguredAndSignIn={handleSignIn}
        />
      );
    }

    const activeError = error || authSnap.error;
    const isAuthLoading =
      signingIn || (authSnap.authInProgress && Boolean(authSnap.authUrl));

    return (
      <div
        data-testid="add-source-drive-auth-gate"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-5 text-center space-y-3.5"
      >
        <div className="mx-auto w-10 h-10 rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] flex items-center justify-center">
          <CloudUpload className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <h3 className="text-[14.5px] font-semibold text-[var(--ink)]">
            {isEn
              ? 'Import Research Files from Google Drive'
              : '从 Google Drive 添加研究资料'}
          </h3>
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            {isEn
              ? 'Sign in with Google to browse your PDFs, Google Docs, audio recordings, images, and field notes with your permission.'
              : '登录并授权你的 Google 账号后，可直接选择云端 PDF、Google 文档、录音、照片或笔记进行阶段 01 摘录提取。'}
          </p>
        </div>
        <div className="pt-0.5 flex justify-center">
          <GoogleSignInButton
            onClick={() => void handleSignIn()}
            loading={isAuthLoading}
            disabled={disabled}
            label={isEn ? 'Sign in with Google' : '使用 Google 账号登录'}
            testId="add-source-google-signin-btn"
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
              disabled={disabled || isAuthLoading}
              onClick={() => void handleResetClientConfig()}
              className="text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] underline cursor-pointer disabled:opacity-45"
            >
              {isEn ? 'Change OAuth Client ID' : '更换 OAuth Client ID'}
            </button>
          </div>
        )}

        {activeError && (
          <p role="alert" className="text-[12px] text-[var(--danger-text,var(--danger))]">
            {activeError}
          </p>
        )}
      </div>
    );
  }

  const isImporting = importingFileId !== null;

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2 text-[12px] px-0.5">
        <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)] truncate">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)] shrink-0" />
          <span className="truncate">
            {authSnap.user?.email ||
              authSnap.user?.displayName ||
              (isEn ? 'Google Drive connected' : '已连接 Google Drive')}
          </span>
        </span>
        <button
          type="button"
          data-testid="add-source-drive-signout-btn"
          disabled={isImporting || disabled}
          onClick={() => void handleSignOut()}
          className="text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 shrink-0 cursor-pointer"
        >
          <LogOut className="w-3 h-3" aria-hidden="true" />
          <span>{isEn ? 'Sign out' : '退出'}</span>
        </button>
      </div>

      <form
        onSubmit={handleSearchSubmit}
        className="flex items-center gap-2"
      >
        <div className="relative flex-1 min-w-0">
          <Search
            className="w-3.5 h-3.5 text-[var(--ink-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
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
            className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] pl-8.5 pr-3 text-[13px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]"
          />
        </div>
        <button
          type="submit"
          disabled={isImporting || disabled}
          className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12.5px] font-medium text-[var(--ink)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
        >
          {isEn ? 'Search' : '搜索'}
        </button>
        <button
          type="button"
          disabled={loadingFiles || isImporting || disabled}
          onClick={() => void refreshFiles(appliedSearchRef.current)}
          aria-label={
            isEn ? 'Refresh Google Drive files' : '刷新 Google Drive 文件'
          }
          className="h-9 w-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer shrink-0 transition-colors"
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
          className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3 space-y-0.5"
        >
          <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--accent-text)]">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
            <span>
              {isEn
                ? 'Stage 01 · Importing from Google Drive & extracting excerpts…'
                : '阶段 01 · 正在从 Google Drive 导入并提取研究摘录…'}
            </span>
          </div>
        </div>
      )}

      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border-subtle)] max-h-[260px] overflow-y-auto fn-scroll">
        {loadingFiles && files.length === 0 ? (
          <div className="p-6 text-center text-[12.5px] text-[var(--ink-muted)] flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>
              {isEn ? 'Loading Google Drive files…' : '正在加载 Google Drive 文件…'}
            </span>
          </div>
        ) : files.length === 0 ? (
          <div className="p-6 text-center text-[12.5px] text-[var(--ink-muted)]">
            {appliedSearch
              ? isEn
                ? `No Google Drive files matched "${appliedSearch}".`
                : `未在 Google Drive 中找到与「${appliedSearch}」匹配的文件。`
              : isEn
                ? 'No matching files found in your Google Drive.'
                : '未在 Google Drive 中找到匹配的文件。'}
          </div>
        ) : (
          <>
            {files.map((item) => {
              const plan = resolveDriveImportPlan(item);
              const sizeLabel = formatBytes(item.size);
              const isThisImporting = importingFileId === item.id;
              const canDownload = item.capabilities?.canDownload !== false;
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
                                : `在 Google Drive 打开「${item.name}」`
                            }
                            className="text-[var(--ink-muted)] hover:text-[var(--accent-text)] shrink-0"
                          >
                            <ExternalLink className="w-3 h-3" aria-hidden="true" />
                          </a>
                        )}
                      </div>
                      <p className="text-[11px] text-[var(--ink-muted)] tabular-nums truncate">
                        {isEn ? plan.badgeLabelEn : plan.badgeLabelZh}
                        {sizeLabel ? ` · ${sizeLabel}` : ''}
                        {!canDownload
                          ? ` · ${isEn ? 'Download restricted' : '限制下载'}`
                          : ''}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={!plan.supported || !canDownload || isImporting || disabled}
                    onClick={() => void handleImport(item)}
                    title={
                      !canDownload
                        ? isEn
                          ? 'The owner restricted downloading this file.'
                          : '文件所有者已限制下载此文件。'
                        : undefined
                    }
                    aria-label={
                      isEn
                        ? `Import and extract '${item.name}'`
                        : `导入并提取「${item.name}」`
                    }
                    className="min-h-[32px] px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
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
            })}

            {nextPageToken && (
              <div className="p-2.5 flex justify-center bg-[var(--rail-bg)]">
                <button
                  type="button"
                  data-testid="add-source-drive-load-more-btn"
                  disabled={loadingMore || loadingFiles || isImporting || disabled}
                  onClick={() => void handleLoadMore()}
                  className="min-h-[32px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                >
                  {loadingMore && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  )}
                  <span>{isEn ? 'Load more' : '加载更多'}</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {error && (
        <p role="alert" className="text-[12.5px] text-[var(--danger-text,var(--danger))]">
          {error}
        </p>
      )}
    </div>
  );
}

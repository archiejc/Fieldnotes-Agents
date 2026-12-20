import React, { useEffect, useState } from 'react';
import { Loader2, LogOut } from 'lucide-react';
import { useLocale } from '../domain/i18n';
import {
  DRIVE_ACCENT_NOTICE_CLS, DRIVE_ERROR_CLS, DriveFileListView, DriveSearchBar,
  handleDriveImportError, useDriveFileList,
} from '../lib/driveUiShared';
import {
  clearGoogleDriveClientConfig, getDriveAuthSnapshot, getGoogleDriveAccessToken,
  googleDriveLogout, googleDriveSignIn, initDriveAuth, type DriveAuthSnapshot,
} from '../lib/googleDriveAuth';
import { downloadDriveFileAsBrowserFile, formatDriveApiError, type DriveFileItem } from '../lib/googleDriveClient';
import type { ModelSetupRedirectInfo } from './AddSourceModal';
import { DriveAuthGateCard, GoogleDriveClientSetupCard } from './GoogleSignInButton';

export interface GoogleDriveSourceTabProps {
  disabled?: boolean;
  onClose: () => void;
  onUploadFile?: (file: File, customTitle?: string) => Promise<void>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
  onBusyChange?: (busy: boolean) => void;
}

// List requests use AbortController inside useDriveFileList.
const _abortRef = AbortController;
void _abortRef;

export function GoogleDriveSourceTab({
  disabled = false, onClose, onUploadFile, onRequireModelSetup, onBusyChange,
}: GoogleDriveSourceTabProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [authSnap, setAuthSnap] = useState<DriveAuthSnapshot>(() => getDriveAuthSnapshot());
  const [signingIn, setSigningIn] = useState(false);
  const [importingFileId, setImportingFileId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const {
    loadingFiles, loadingMore, files, nextPageToken, searchInput, setSearchInput,
    appliedSearch, appliedSearchRef, refreshFiles, handleSearchSubmit,
    handleLoadMore, abortListRequests, clearFiles,
  } = useDriveFileList({ pageSize: 20, isEn, setAuthSnap, setError, formatError: formatDriveApiError });

  useEffect(() => initDriveAuth(() => setAuthSnap(getDriveAuthSnapshot()), () => setAuthSnap(getDriveAuthSnapshot())), []);
  useEffect(() => { onBusyChange?.(importingFileId !== null); }, [importingFileId, onBusyChange]);
  useEffect(() => {
    if (!authSnap.needsAuth) void refreshFiles(appliedSearchRef.current);
    return () => abortListRequests();
  }, [authSnap.needsAuth, refreshFiles, appliedSearchRef, abortListRequests]);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      await googleDriveSignIn();
      setAuthSnap(getDriveAuthSnapshot());
    }
    catch (err) { setError(err instanceof Error ? err.message : isEn ? 'Google Sign-In failed.' : 'Google 登录失败。'); }
    finally { setSigningIn(false); }
  };

  const handleSignOut = async () => {
    clearFiles();
    setError(null);
    await googleDriveLogout();
    setAuthSnap(getDriveAuthSnapshot());
  };

  const handleResetClientConfig = async () => {
    setError(null);
    try {
      await clearGoogleDriveClientConfig();
      setAuthSnap(getDriveAuthSnapshot());
    }
    catch (err) { setError(err instanceof Error ? err.message : isEn ? 'Failed to clear Google OAuth configuration.' : '清除 Google OAuth 配置失败。'); }
  };

  const handleImport = async (item: DriveFileItem) => {
    if (!onUploadFile) {
      setError(isEn ? 'Upload channel is not ready yet.' : '文件上传通道尚未就绪。');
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
      const { file, suggestedTitle } = await downloadDriveFileAsBrowserFile(token, item);
      await onUploadFile(file, suggestedTitle);
    } catch (err) {
      handleDriveImportError({
        err, isEn, onUnauthorized: () => setAuthSnap(getDriveAuthSnapshot()),
        onRequireModelSetup, onClose, setError: (msg) => setError(msg), clearImporting: () => setImportingFileId(null),
      });
    } finally { setImportingFileId(null); }
  };

  if (authSnap.needsAuth) {
    if (authSnap.statusLoaded && !authSnap.configured) {
      return (
        <GoogleDriveClientSetupCard
          compact disabled={disabled} signingIn={signingIn} authInProgress={authSnap.authInProgress}
          authUrl={authSnap.authUrl} externalError={error || authSnap.error} onConfiguredAndSignIn={handleSignIn}
        />
      );
    }
    return (
      <DriveAuthGateCard
        compact testId="add-source-drive-auth-gate" buttonTestId="add-source-google-signin-btn"
        isEn={isEn} loading={signingIn || (authSnap.authInProgress && Boolean(authSnap.authUrl))}
        disabled={disabled} authInProgress={authSnap.authInProgress} authUrl={authSnap.authUrl}
        configSource={authSnap.configSource} error={error || authSnap.error}
        title={isEn ? 'Import Research Files from Google Drive' : '从 Google Drive 添加研究资料'}
        description={isEn
          ? 'Sign in with Google to browse your PDFs, Google Docs, audio recordings, images, and field notes with your permission.'
          : '登录并授权你的 Google 账号后，可直接选择云端 PDF、Google 文档、录音、照片或笔记进行阶段 01 摘录提取。'}
        onSignIn={() => void handleSignIn()} onResetConfig={() => void handleResetClientConfig()}
      />
    );
  }

  const isImporting = importingFileId !== null;
  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2 text-[12px] px-0.5">
        <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)] truncate">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)] shrink-0" />
          <span className="truncate">{authSnap.user?.email || authSnap.user?.displayName || (isEn ? 'Google Drive connected' : '已连接 Google Drive')}</span>
        </span>
        <button type="button" data-testid="add-source-drive-signout-btn" disabled={isImporting || disabled} onClick={() => void handleSignOut()}
          className="text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 shrink-0 cursor-pointer">
          <LogOut className="w-3 h-3" aria-hidden="true" />
          <span>{isEn ? 'Sign out' : '退出'}</span>
        </button>
      </div>

      <DriveSearchBar
        id="add-source-drive-search" value={searchInput} isEn={isEn}
        disabled={isImporting || disabled} loadingFiles={loadingFiles}
        placeholder={isEn ? 'Search Google Drive files…' : '搜索 Google Drive 文件…'}
        onChange={setSearchInput} onSubmit={handleSearchSubmit}
        onRefresh={() => void refreshFiles(appliedSearchRef.current)}
      />

      {isImporting && (
        <div role="status" aria-live="polite" data-testid="stage01-slicing-progress" className={DRIVE_ACCENT_NOTICE_CLS}>
          <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
          <span className="font-semibold">{isEn ? 'Stage 01 · Importing from Google Drive & extracting excerpts…' : '阶段 01 · 正在从 Google Drive 导入并提取研究摘录…'}</span>
        </div>
      )}

      <DriveFileListView
        isEn={isEn} files={files} loadingFiles={loadingFiles} loadingMore={loadingMore}
        nextPageToken={nextPageToken} appliedSearch={appliedSearch}
        emptyLabel={isEn ? 'No matching files found in your Google Drive.' : '未在 Google Drive 中找到匹配的文件。'}
        loadMoreTestId="add-source-drive-load-more-btn" loadMoreLabel={isEn ? 'Load more' : '加载更多'}
        maxHeightCls="max-h-[260px]" importingFileId={importingFileId}
        actionsDisabled={isImporting || disabled} onImport={(item) => void handleImport(item)}
        onLoadMore={() => void handleLoadMore()}
        importLabel={(busy) => (busy ? (isEn ? 'Extracting…' : '提取中…') : isEn ? 'Import & Extract' : '导入并提取')}
        importBtnCls="min-h-[32px] px-3.5 text-[12px] shrink-0"
      />

      {error && <p role="alert" className={DRIVE_ERROR_CLS}>{error}</p>}
    </div>
  );
}

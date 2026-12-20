import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CloudUpload, ExternalLink, FileJson, FileText,
  FolderSync, Loader2, LogOut, RotateCcw, Trash2, X,
} from 'lucide-react';
import { MAX_PROJECT_BACKUP_BYTES, type ImportProjectMode, type ImportProjectRequest, type ProjectExportBundle } from '../domain/apiTypes';
import { CASE_04_PROJECT_ID } from '../domain/data';
import { formatEditorialProjectTitle, useLocale } from '../domain/i18n';
import {
  DRIVE_ACCENT_NOTICE_CLS, DRIVE_BTN_DANGER, DRIVE_BTN_PRIMARY, DRIVE_BTN_SECONDARY,
  DRIVE_ERROR_CLS, DriveFileListView, DriveSearchBar, compactBackupJsonIfNeeded,
  formatBackupPayloadTooLargeError, formatBytes, formatDateShort, handleDriveImportError,
  isAbortError, measureUtf8Bytes, toSafeFileStem, useDriveFileList,
  validateBackupEnvelopeBudget, validateBackupForSaveAndRestore,
} from '../lib/driveUiShared';
import {
  clearExpiredDriveAccessToken, clearGoogleDriveClientConfig, getDriveAuthSnapshot,
  getGoogleDriveAccessToken, googleDriveLogout, googleDriveSignIn, initDriveAuth, type DriveAuthSnapshot,
} from '../lib/googleDriveAuth';
import {
  GoogleDriveApiError, createGoogleDriveTextFile, deleteGoogleDriveFile,
  downloadDriveFileAsBrowserFile, downloadDriveFileAsText, findGoogleDriveFileByName,
  formatDriveApiError, isLikelyFieldNotesBackupFile, overwriteGoogleDriveTextFile,
  parseFieldNotesProjectBackup, requiresDriveMutationConfirmation,
  type DriveFileItem, type FieldNotesProjectBackupPreview,
} from '../lib/googleDriveClient';
import type { ModelSetupRedirectInfo } from './AddSourceModal';
import { DriveAuthGateCard, GoogleDriveClientSetupCard } from './GoogleSignInButton';

export interface GoogleDriveModalProps {
  open: boolean; projectId: string; projectTitle: string; exportTitle: string; exportMarkdown: string;
  onClose: () => void;
  onUploadFile: (file: File, customTitle?: string) => Promise<void>;
  onBuildProjectBackupJson: () => Promise<string>;
  onRestoreProjectBackup?: (req: ImportProjectRequest) => Promise<void>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
}

type PendingConfirmation =
  | { kind: 'overwrite'; sourceKind: 'brief' | 'backup'; fileId: string; fileName: string; resourceKey?: string; content: string; mimeType: string }
  | { kind: 'delete'; fileId: string; fileName: string; resourceKey?: string }
  | { kind: 'restore_backup'; fileId: string; fileName: string; bundle: ProjectExportBundle; preview: FieldNotesProjectBackupPreview };

export function GoogleDriveModal({
  open, projectId, projectTitle, exportTitle, exportMarkdown,
  onClose, onUploadFile, onBuildProjectBackupJson, onRestoreProjectBackup, onRequireModelSetup,
}: GoogleDriveModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [authSnap, setAuthSnap] = useState<DriveAuthSnapshot>(() => getDriveAuthSnapshot());
  const [signingIn, setSigningIn] = useState(false);
  const [matchedBriefFile, setMatchedBriefFile] = useState<DriveFileItem | null>(null), [matchedBackupFile, setMatchedBackupFile] = useState<DriveFileItem | null>(null);
  const [importingFileId, setImportingFileId] = useState<string | null>(null), [restoringFileId, setRestoringFileId] = useState<string | null>(null);
  const [restoreMode, setRestoreMode] = useState<ImportProjectMode>('create_new');
  const [savingKind, setSavingKind] = useState<'brief' | 'backup' | 'confirm' | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ text: string; link?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
  const matchAbortRef = useRef<AbortController | null>(null), matchReqSeqRef = useRef(0);

  const {
    loadingFiles, loadingMore, files, nextPageToken, searchInput, setSearchInput,
    appliedSearch, appliedSearchRef, refreshFiles, handleSearchSubmit,
    handleLoadMore, abortListRequests, clearFiles,
  } = useDriveFileList({ pageSize: 25, isEn, setAuthSnap, setError, formatError: formatDriveApiError });

  const hasReport = exportMarkdown.trim().length > 0;
  const briefFilename = `${toSafeFileStem(exportTitle || projectTitle, 'fieldnotes-brief')}.md`;
  const backupFilename = `${toSafeFileStem(projectTitle || projectId, 'fieldnotes-project')}-backup.json`;

  const handleApiFailure = (err: unknown) => {
    if (err instanceof GoogleDriveApiError && err.status === 401) { clearExpiredDriveAccessToken(); setAuthSnap(getDriveAuthSnapshot()); }
    setError(formatDriveApiError(err, isEn));
  };

  useEffect(() => initDriveAuth(() => setAuthSnap(getDriveAuthSnapshot()), () => setAuthSnap(getDriveAuthSnapshot())), []);

  const refreshExactMatches = useCallback(async () => {
    matchAbortRef.current?.abort();
    const controller = new AbortController();
    matchAbortRef.current = controller;
    const reqSeq = ++matchReqSeqRef.current;
    try {
      const token = await getGoogleDriveAccessToken();
      if (!token || controller.signal.aborted || reqSeq !== matchReqSeqRef.current) return;
      const [briefMatch, backupMatch] = await Promise.all([
        hasReport ? findGoogleDriveFileByName(token, briefFilename, controller.signal) : Promise.resolve(null),
        findGoogleDriveFileByName(token, backupFilename, controller.signal),
      ]);
      if (controller.signal.aborted || reqSeq !== matchReqSeqRef.current) return;
      setMatchedBriefFile(briefMatch);
      setMatchedBackupFile(backupMatch);
    } catch (err) {
      if (isAbortError(err, controller.signal) || reqSeq !== matchReqSeqRef.current) return;
      if (err instanceof GoogleDriveApiError && err.status === 401) { clearExpiredDriveAccessToken(); setAuthSnap(getDriveAuthSnapshot()); }
    }
  }, [hasReport, briefFilename, backupFilename]);

  useEffect(() => {
    if (open && !authSnap.needsAuth) void refreshFiles(appliedSearchRef.current);
    return () => abortListRequests();
  }, [open, authSnap.needsAuth, refreshFiles, appliedSearchRef, abortListRequests]);

  useEffect(() => {
    if (open && !authSnap.needsAuth) void refreshExactMatches();
    return () => matchAbortRef.current?.abort();
  }, [open, authSnap.needsAuth, refreshExactMatches]);

  if (!open) return null;

  const findExact = (name: string, cached: DriveFileItem | null) =>
    files.find((f) => f.name.toLowerCase() === name.toLowerCase()) ?? (cached && cached.name.toLowerCase() === name.toLowerCase() ? cached : undefined);
  const existingBriefMatch = hasReport ? findExact(briefFilename, matchedBriefFile) : undefined;
  const existingBackupMatch = findExact(backupFilename, matchedBackupFile);
  const isMutatingOrImporting = importingFileId !== null || restoringFileId !== null || savingKind !== null;
  const isBusy = signingIn || isMutatingOrImporting;
  const staleBrief = pendingConfirm?.kind === 'overwrite' && pendingConfirm.sourceKind === 'brief' && (!hasReport || pendingConfirm.content !== exportMarkdown);

  const handleSignIn = async () => {
    setSigningIn(true); setError(null); setStatusMessage(null);
    try { await googleDriveSignIn(); setAuthSnap(getDriveAuthSnapshot()); }
    catch (err) { setError(err instanceof Error ? err.message : isEn ? 'Google Sign-In failed.' : 'Google 登录失败。'); }
    finally { setSigningIn(false); }
  };

  const handleSignOut = async () => {
    matchAbortRef.current?.abort(); clearFiles();
    setError(null); setStatusMessage(null); setPendingConfirm(null);
    setMatchedBriefFile(null); setMatchedBackupFile(null);
    await googleDriveLogout(); setAuthSnap(getDriveAuthSnapshot());
  };

  const handleResetClientConfig = async () => {
    setError(null); setStatusMessage(null);
    try { await clearGoogleDriveClientConfig(); setAuthSnap(getDriveAuthSnapshot()); }
    catch (err) { setError(err instanceof Error ? err.message : isEn ? 'Failed to clear Google OAuth configuration.' : '清除 Google OAuth 配置失败。'); }
  };

  const prepareDeliverable = async (kind: 'brief' | 'backup'): Promise<string | null> => {
    const content = kind === 'brief' ? exportMarkdown : compactBackupJsonIfNeeded(await onBuildProjectBackupJson());
    if (kind === 'backup') {
      const err = validateBackupForSaveAndRestore(content, projectId, isEn);
      if (err) { setError(err); return null; }
    }
    return content;
  };

  const handleSaveDeliverable = async (kind: 'brief' | 'backup') => {
    if (kind === 'brief' && !hasReport) return;
    const token = await getGoogleDriveAccessToken();
    if (!token) { setAuthSnap(getDriveAuthSnapshot()); return; }
    setSavingKind(kind); setError(null); setStatusMessage(null);
    try {
      const content = await prepareDeliverable(kind);
      if (content === null) return;
      const created = await createGoogleDriveTextFile(token, {
        name: kind === 'brief' ? briefFilename : backupFilename, content,
        mimeType: kind === 'brief' ? 'text/markdown; charset=UTF-8' : 'application/json; charset=UTF-8',
        description: `FieldNotes ${kind === 'brief' ? 'grounded research brief' : 'project snapshot'} · ${projectTitle}`,
      });
      if (kind === 'brief') setMatchedBriefFile(created); else setMatchedBackupFile(created);
      setStatusMessage({
        text: isEn
          ? `Saved ${kind === 'backup' ? 'project snapshot ' : ''}"${created.name}" to Google Drive.`
          : `已将${kind === 'backup' ? '项目快照' : ''}「${created.name}」保存至 Google Drive。`,
        link: created.webViewLink,
      });
      await refreshFiles(appliedSearchRef.current);
    } catch (err) { handleApiFailure(err); }
    finally { setSavingKind(null); }
  };

  const requestOverwrite = async (target: DriveFileItem, sourceKind: 'brief' | 'backup') => {
    if (sourceKind === 'brief' && !hasReport) return;
    if (!requiresDriveMutationConfirmation({ kind: 'overwrite', fileId: target.id, fileName: target.name })) return;
    setError(null);
    try {
      const content = await prepareDeliverable(sourceKind);
      if (content === null) return;
      setPendingConfirm({
        kind: 'overwrite', sourceKind, fileId: target.id, fileName: target.name, resourceKey: target.resourceKey,
        content, mimeType: sourceKind === 'brief' ? 'text/markdown; charset=UTF-8' : 'application/json; charset=UTF-8',
      });
    } catch (err) { setError(err instanceof Error ? err.message : isEn ? 'Failed to prepare export payload.' : '准备导出内容失败。'); }
  };

  const requestDelete = (target: DriveFileItem) => {
    if (!requiresDriveMutationConfirmation({ kind: 'delete', fileId: target.id, fileName: target.name })) return;
    setError(null);
    setPendingConfirm({ kind: 'delete', fileId: target.id, fileName: target.name, resourceKey: target.resourceKey });
  };

  const handlePrepareRestoreBackup = async (item: DriveFileItem) => {
    const declared = item.size ? Number(item.size) : NaN;
    if (Number.isFinite(declared) && declared > MAX_PROJECT_BACKUP_BYTES) {
      setPendingConfirm(null); setStatusMessage(null);
      setError(formatBackupPayloadTooLargeError(declared, isEn, MAX_PROJECT_BACKUP_BYTES));
      return;
    }
    const token = await getGoogleDriveAccessToken();
    if (!token) { setAuthSnap(getDriveAuthSnapshot()); return; }
    setRestoringFileId(item.id); setError(null); setStatusMessage(null); setPendingConfirm(null);
    try {
      const rawText = await downloadDriveFileAsText(token, item);
      const rawBytes = measureUtf8Bytes(rawText);
      if (rawBytes > MAX_PROJECT_BACKUP_BYTES) { setError(formatBackupPayloadTooLargeError(rawBytes, isEn, MAX_PROJECT_BACKUP_BYTES)); return; }
      const parsed = parseFieldNotesProjectBackup(rawText);
      if (!parsed.valid) {
        setError(isEn
          ? `"${item.name}" is not a FieldNotes project backup (${parsed.reason}). Use "Import" if you want to add plain JSON text as a research source.`
          : `「${item.name}」不是有效的 FieldNotes 项目备份文件（${parsed.reason}）。如需将普通 JSON 作为研究资料添加，请点击「导入」。`);
        return;
      }
      const err = validateBackupEnvelopeBudget(measureUtf8Bytes(JSON.stringify(parsed.bundle)), { mode: 'create_new', activate: true }, isEn);
      if (err) { setError(err); return; }
      setRestoreMode('create_new');
      setPendingConfirm({ kind: 'restore_backup', fileId: item.id, fileName: item.name, bundle: parsed.bundle, preview: parsed.preview });
    } catch (err) { handleApiFailure(err); }
    finally { setRestoringFileId(null); }
  };

  const handleConfirmRestoreBackup = async () => {
    if (!pendingConfirm || pendingConfirm.kind !== 'restore_backup') return;
    if (!onRestoreProjectBackup) { setError(isEn ? 'Project backup restore is not available in this context.' : '当前上下文暂不支持恢复项目备份。'); return; }
    const req: ImportProjectRequest = { bundle: pendingConfirm.bundle, mode: restoreMode, ...(restoreMode === 'overwrite_existing' ? { targetProjectId: projectId } : {}), activate: true };
    const err = validateBackupEnvelopeBudget(measureUtf8Bytes(JSON.stringify(pendingConfirm.bundle)), req as unknown as Record<string, unknown>, isEn);
    if (err) { setError(err); return; }
    setSavingKind('confirm'); setError(null); setStatusMessage(null);
    try { await onRestoreProjectBackup(req); setPendingConfirm(null); onClose(); }
    catch (e) { setError(e instanceof Error && e.message.trim() ? e.message : isEn ? 'Failed to restore project backup.' : '恢复项目备份失败。'); }
    finally { setSavingKind(null); }
  };

  const handleConfirmMutation = async () => {
    if (!pendingConfirm || pendingConfirm.kind === 'restore_backup' || staleBrief) return;
    const token = await getGoogleDriveAccessToken();
    if (!token) { setPendingConfirm(null); setAuthSnap(getDriveAuthSnapshot()); return; }
    const current = pendingConfirm;
    setSavingKind('confirm'); setError(null); setStatusMessage(null);
    try {
      if (current.kind === 'overwrite') {
        if (current.sourceKind === 'backup') {
          const err = validateBackupForSaveAndRestore(current.content, projectId, isEn);
          if (err) { setPendingConfirm(null); setError(err); return; }
        }
        const updated = await overwriteGoogleDriveTextFile(token, current.fileId, {
          name: current.fileName, content: current.content, mimeType: current.mimeType, resourceKey: current.resourceKey,
        });
        if (current.sourceKind === 'brief') setMatchedBriefFile(updated); else setMatchedBackupFile(updated);
        setPendingConfirm(null);
        setStatusMessage({ text: isEn ? `Updated "${updated.name}" on Google Drive.` : `已更新 Google Drive 中的「${updated.name}」。`, link: updated.webViewLink });
      } else {
        await deleteGoogleDriveFile(token, current.fileId, { resourceKey: current.resourceKey });
        if (matchedBriefFile?.id === current.fileId) setMatchedBriefFile(null);
        if (matchedBackupFile?.id === current.fileId) setMatchedBackupFile(null);
        setPendingConfirm(null);
        setStatusMessage({ text: isEn ? `Deleted "${current.fileName}" from Google Drive.` : `已从 Google Drive 删除「${current.fileName}」。` });
      }
      await refreshFiles(appliedSearchRef.current);
      void refreshExactMatches();
    } catch (err) { setPendingConfirm(null); handleApiFailure(err); }
    finally { setSavingKind(null); }
  };

  const handleImportDriveItem = async (item: DriveFileItem) => {
    const token = await getGoogleDriveAccessToken();
    if (!token) { setAuthSnap(getDriveAuthSnapshot()); return; }
    setImportingFileId(item.id); setError(null); setStatusMessage(null);
    try {
      const { file, suggestedTitle } = await downloadDriveFileAsBrowserFile(token, item);
      await onUploadFile(file, suggestedTitle);
      setStatusMessage({ text: isEn ? `Imported and sliced "${item.name}" into active project.` : `已从 Google Drive 导入并切分「${item.name}」。` });
    } catch (err) {
      handleDriveImportError({ err, isEn, onUnauthorized: () => setAuthSnap(getDriveAuthSnapshot()), onRequireModelSetup, onClose, setError: (msg) => setError(msg), clearImporting: () => setImportingFileId(null) });
    } finally { setImportingFileId(null); }
  };

  const cleanTitle = formatEditorialProjectTitle(projectTitle, isEn, projectId === CASE_04_PROJECT_ID);
  const activeGateError = error || authSnap.error;
  const missingBlobs = pendingConfirm?.kind === 'restore_backup'
    ? pendingConfirm.bundle.sources.filter((s) => Boolean(s.hasBlob || s.missingOriginalBlob || (typeof s.blobKey === 'string' && s.blobKey.trim())))
    : [];

  const deliverableCards = [
    { kind: 'brief' as const, icon: FileText, title: isEn ? 'Research Brief (.md)' : '研究简报 (.md)', subtitle: hasReport ? briefFilename : (isEn ? 'No report yet' : '尚未生成报告'), disabled: isBusy || !hasReport, match: existingBriefMatch, saveTestId: 'drive-save-brief-btn', overwriteTestId: 'drive-overwrite-brief-btn', primary: true, saveLabel: existingBriefMatch ? (isEn ? 'Save New Copy' : '另存新副本') : (isEn ? 'Save to Drive' : '保存到 Drive') },
    { kind: 'backup' as const, icon: FileJson, title: isEn ? 'Project Backup' : '项目完整备份', subtitle: backupFilename, disabled: isBusy, match: existingBackupMatch, saveTestId: 'drive-save-backup-btn', overwriteTestId: 'drive-overwrite-backup-btn', primary: false, saveLabel: existingBackupMatch ? (isEn ? 'Save New Copy' : '另存新副本') : (isEn ? 'Backup to Drive' : '备份到 Drive') },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div aria-hidden="true" onClick={() => { if (!isMutatingOrImporting && !pendingConfirm) onClose(); }} className="fixed inset-0 bg-[var(--scrim)]" />
      <div role="dialog" aria-modal="true" aria-labelledby="google-drive-modal-title" data-testid="google-drive-modal"
        className="relative z-10 w-full sm:max-w-2xl max-h-[88dvh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[var(--shadow-modal)]">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2">
              <FolderSync className="w-5 h-5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <h2 id="google-drive-modal-title" className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]">{isEn ? 'Google Drive Workspace' : 'Google Drive 云端协作'}</h2>
            </div>
            <p className="text-[12.5px] text-[var(--ink-muted)]">{isEn ? `Import research files into "${cleanTitle}" or export deliverables to your Google Drive.` : `从 Google Drive 添加研究资料到「${cleanTitle}」，或将研究简报与项目备份存入云端。`}</p>
          </div>
          <button type="button" disabled={isMutatingOrImporting} onClick={onClose} aria-label={isEn ? 'Close Google Drive dialog' : '关闭 Google Drive 弹窗'} className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] disabled:opacity-45 cursor-pointer transition-colors shrink-0"><X className="w-4 h-4" aria-hidden="true" /></button>
        </div>

        {authSnap.needsAuth ? (
          authSnap.statusLoaded && !authSnap.configured ? (
            <div data-testid="google-drive-auth-gate">
              <GoogleDriveClientSetupCard disabled={isMutatingOrImporting} signingIn={signingIn} authInProgress={authSnap.authInProgress} authUrl={authSnap.authUrl} externalError={activeGateError} onConfiguredAndSignIn={handleSignIn} />
            </div>
          ) : (
            <DriveAuthGateCard
              testId="google-drive-auth-gate" buttonTestId="drive-modal-google-signin-btn"
              isEn={isEn} loading={signingIn || (authSnap.authInProgress && Boolean(authSnap.authUrl))}
              authInProgress={authSnap.authInProgress} authUrl={authSnap.authUrl} configSource={authSnap.configSource}
              title={isEn ? 'Connect your Google Drive' : '连接你的 Google Drive 账号'}
              description={isEn
                ? 'Sign in with Google to browse and import PDFs, Google Docs, audio, photos, or notes into FieldNotes, and save grounded research briefs to Drive with your permission.'
                : '使用 Google 账号登录并授权后，可直接浏览并添加 PDF、Google 文档、录音、照片与田野笔记，或将当前项目的研究简报与备份保存到你的 Google Drive。'}
              onSignIn={() => void handleSignIn()} onResetConfig={() => void handleResetClientConfig()}
            />
          )
        ) : (
          <div className="space-y-4">
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-2 h-2 rounded-full bg-[var(--success)] shrink-0" />
                <div className="min-w-0">
                  <p className="text-[12.5px] font-semibold text-[var(--ink)] truncate">{authSnap.user?.displayName || authSnap.user?.email || (isEn ? 'Google Account Connected' : '已连接 Google 账号')}</p>
                  {authSnap.user?.email && authSnap.user?.displayName && <p className="text-[11px] text-[var(--ink-muted)] truncate">{authSnap.user.email}</p>}
                </div>
              </div>
              <button type="button" data-testid="drive-signout-btn" disabled={isBusy} onClick={() => void handleSignOut()} className={`min-h-[30px] px-3 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink)] ${DRIVE_BTN_SECONDARY}`}>
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{isEn ? 'Sign out' : '退出登录'}</span>
              </button>
            </div>

            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-4 space-y-3">
              <span className="block text-[12px] font-semibold text-[var(--ink-muted)]">{isEn ? 'Save Active Deliverables to Google Drive' : '将当前研究成果保存到 Google Drive'}</span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {deliverableCards.map((card) => {
                  const Icon = card.icon;
                  const SaveIcon = savingKind === card.kind ? Loader2 : CloudUpload;
                  return (
                    <div key={card.kind} className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2.5 flex flex-col justify-between">
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--ink)]">
                          <Icon className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                          <span className="truncate">{card.title}</span>
                        </div>
                        <p className="text-[11.5px] text-[var(--ink-muted)] truncate">{card.subtitle}</p>
                      </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button type="button" data-testid={card.saveTestId} disabled={card.disabled} onClick={() => void handleSaveDeliverable(card.kind)} className={`min-h-[32px] px-3.5 text-[12px] ${card.primary ? DRIVE_BTN_PRIMARY : DRIVE_BTN_SECONDARY}`}>
                    <SaveIcon className={`w-3.5 h-3.5 ${savingKind === card.kind ? 'animate-spin' : ''} ${card.primary ? '' : 'text-[var(--accent-text)]'}`} aria-hidden="true" />
                    <span>{card.saveLabel}</span>
                  </button>
                  {card.match && <button type="button" data-testid={card.overwriteTestId} disabled={isBusy} onClick={() => void requestOverwrite(card.match!, card.kind)} className={`min-h-[32px] px-3 text-[12px] ${DRIVE_BTN_SECONDARY}`}>{isEn ? 'Overwrite Existing' : '覆盖同名文件'}</button>}
                </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="space-y-3">
              <DriveSearchBar
                id="drive-modal-search" value={searchInput} isEn={isEn} loadingFiles={loadingFiles}
                placeholder={isEn ? 'Search files in your Google Drive…' : '搜索 Google Drive 中的文档、PDF、录音、图片…'}
                inputPlaceholderCls="placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100"
                onChange={setSearchInput} onSubmit={handleSearchSubmit}
                onRefresh={() => void refreshFiles(appliedSearchRef.current)}
              />

              {(importingFileId || restoringFileId) && (
                <div role="status" aria-live="polite" className={DRIVE_ACCENT_NOTICE_CLS}>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>{importingFileId ? (isEn ? 'Downloading from Google Drive & running Stage 01 multimodal extraction…' : '正在从 Google Drive 下载并提取阶段 01 多模态摘录…') : (isEn ? 'Downloading and verifying FieldNotes project backup…' : '正在从 Google Drive 读取并校验 FieldNotes 项目备份…')}</span>
                </div>
              )}

              <DriveFileListView
                isEn={isEn} files={files} loadingFiles={loadingFiles} loadingMore={loadingMore}
                nextPageToken={nextPageToken} appliedSearch={appliedSearch}
                emptyLabel={isEn ? 'No files found in your Google Drive.' : '你的 Google Drive 中暂无可显示的文件。'}
                loadMoreTestId="drive-load-more-btn" loadMoreLabel={isEn ? 'Load more' : '加载更多'}
                maxHeightCls="max-h-[290px]" importingFileId={importingFileId} actionsDisabled={isBusy}
                onImport={(item) => void handleImportDriveItem(item)} onLoadMore={() => void handleLoadMore()}
                importLabel={(busy) => (busy ? (isEn ? 'Extracting…' : '提取中…') : isEn ? 'Import' : '导入')}
                importBtnCls="min-h-[30px] px-3 text-[12px]"
                importAriaLabel={(item) => (isEn ? `Import '${item.name}' into FieldNotes` : `将「${item.name}」导入 FieldNotes 并提取`)}
                formatMeta={(item, plan, canDownload) => [
                  isLikelyFieldNotesBackupFile(item) ? (isEn ? 'Project Backup' : '项目备份') : (isEn ? plan.badgeLabelEn : plan.badgeLabelZh),
                  formatBytes(item.size), formatDateShort(item.modifiedTime, isEn),
                  !canDownload ? (isEn ? 'Download restricted' : '限制下载') : null,
                ].filter(Boolean).join(' · ')}
                extraActions={(item, canDownload) => (
                  <>
                    {(item.name.toLowerCase().endsWith('.md') || item.mimeType === 'text/markdown') && (
                      <button type="button" disabled={isBusy || !hasReport} onClick={() => void requestOverwrite(item, 'brief')}
                        aria-label={isEn ? `Update '${item.name}' with active research brief` : `用当前研究简报更新「${item.name}」`}
                        className={`min-h-[30px] px-2.5 text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] ${DRIVE_BTN_SECONDARY}`}>
                        {isEn ? 'Update' : '更新内容'}
                      </button>
                    )}
                    {isLikelyFieldNotesBackupFile(item) && (
                      <button type="button" data-testid={`drive-restore-backup-${item.id}`} disabled={!canDownload || isBusy}
                        onClick={() => void handlePrepareRestoreBackup(item)}
                        title={!canDownload ? (isEn ? 'The owner restricted downloading this file.' : '文件所有者已限制下载此文件。') : undefined}
                        aria-label={isEn ? `Restore backup '${item.name}' as a FieldNotes project` : `将「${item.name}」恢复为项目`}
                        className="min-h-[30px] px-3 rounded-[6px] border border-[var(--accent-border)] bg-[var(--surface)] hover:bg-[var(--accent-tint)] text-[var(--accent-text)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors">
                        {restoringFileId === item.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />}
                        <span>{restoringFileId === item.id ? (isEn ? 'Checking…' : '解析中…') : isEn ? 'Restore Backup' : '恢复为项目'}</span>
                      </button>
                    )}
                    <button type="button" disabled={isBusy} onClick={() => requestDelete(item)}
                      aria-label={isEn ? `Delete '${item.name}' from Google Drive` : `从 Google Drive 删除「${item.name}」`}
                      className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--danger-text,var(--danger))] hover:bg-[var(--danger-tint)] disabled:opacity-45 cursor-pointer transition-colors">
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </>
                )}
              />
            </div>
          </div>
        )}

        {statusMessage && (
          <div role="status" aria-live="polite" className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3.5 py-2.5 text-[12.5px] text-[var(--ink)] flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <Check className="w-4 h-4 text-[var(--success-text,var(--success))] shrink-0" aria-hidden="true" />
              <span>{statusMessage.text}</span>
            </span>
            {statusMessage.link && (
              <a href={statusMessage.link} target="_blank" rel="noopener noreferrer" className="text-[12px] font-semibold text-[var(--accent-text)] hover:underline inline-flex items-center gap-1">
                <span>{isEn ? 'Open in Drive' : '在 Drive 查看'}</span>
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            )}
          </div>
        )}

        {((!authSnap.needsAuth && error) || (authSnap.needsAuth && !(authSnap.statusLoaded && !authSnap.configured) && activeGateError)) && (
          <p role="alert" className={DRIVE_ERROR_CLS}>{authSnap.needsAuth ? activeGateError : error}</p>
        )}

        {pendingConfirm && (
          <div role="alertdialog" aria-modal="true" aria-labelledby="drive-confirm-title" aria-describedby="drive-confirm-desc" data-testid="drive-confirm-dialog"
            className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-4 shadow-[var(--shadow-modal)] space-y-3">
            {pendingConfirm.kind === 'restore_backup' ? (
              <div className="flex items-start gap-2.5">
                <RotateCcw className="w-5 h-5 shrink-0 mt-0.5 text-[var(--accent-text)]" aria-hidden="true" />
                <div className="space-y-1.5 min-w-0 flex-1">
                  <h3 id="drive-confirm-title" className="text-[14px] font-semibold text-[var(--ink)]">{isEn ? `Restore project from "${pendingConfirm.fileName}"` : `从「${pendingConfirm.fileName}」恢复研究项目`}</h3>
                  <p id="drive-confirm-desc" className="text-[13px] font-medium text-[var(--ink)]">{pendingConfirm.preview.title}</p>
                  <p className="text-[12px] text-[var(--ink-muted)] tabular-nums">
                    {isEn
                      ? `${pendingConfirm.preview.sourceCount} sources · ${pendingConfirm.preview.sliceCount} excerpts · ${pendingConfirm.preview.nodeCount} nodes · ${pendingConfirm.preview.edgeCount} edges · ${pendingConfirm.preview.artifactCount} deliverables`
                      : `${pendingConfirm.preview.sourceCount} 份资料 · ${pendingConfirm.preview.sliceCount} 条摘录 · ${pendingConfirm.preview.nodeCount} 个图谱概念 · ${pendingConfirm.preview.edgeCount} 条关联 · ${pendingConfirm.preview.artifactCount} 份报告`}
                  </p>
                  <div className="pt-1.5 space-y-2">
                    {([
                      ['create_new', 'drive-restore-mode-create-new', savingKind === 'confirm', isEn ? 'Create as new project (keep current workspace untouched)' : '恢复为新项目（保留当前工作区不变）'],
                      ['overwrite_existing', 'drive-restore-mode-overwrite', !projectId || savingKind === 'confirm', isEn ? `Overwrite current project ("${cleanTitle}")` : `覆盖当前项目（「${cleanTitle}」）`],
                    ] as const).map(([value, testId, disabled, label]) => (
                      <label key={value} className="flex items-start gap-2 text-[12.5px] text-[var(--ink)] cursor-pointer">
                        <input type="radio" name="drive-restore-mode" value={value} data-testid={testId} checked={restoreMode === value} disabled={disabled} onChange={() => setRestoreMode(value)} className="mt-0.5" />
                        <span>{label}</span>
                      </label>
                    ))}
                    {restoreMode === 'overwrite_existing' && (
                      <p className="text-[12px] text-[var(--tension-text,var(--tension))] pl-5">
                        {isEn ? `Existing sources, excerpts, graph data, and deliverables in "${cleanTitle}" will be replaced.` : `当前项目「${cleanTitle}」中的现有资料、摘录、图谱与报告将被全部替换。`}
                      </p>
                    )}
                    {missingBlobs.length > 0 && (
                      <div data-testid="drive-restore-missing-blobs-notice" className="rounded-[6px] border border-[var(--tension)] bg-[var(--tension-tint)] px-3 py-2.5 space-y-1.5">
                        <div className="flex items-start gap-2 text-[12px] font-semibold text-[var(--tension-text)]">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                          <span>{isEn ? `${missingBlobs.length} source attachment(s) will need re-upload after restore:` : `以下 ${missingBlobs.length} 份原始附件未随 JSON 备份打包，恢复后需按需重新上传：`}</span>
                        </div>
                        <ul className="pl-6 space-y-0.5 text-[12px] text-[var(--ink)] list-disc">
                          {missingBlobs.map((src, idx) => {
                            const rawFn = (typeof src.filename === 'string' ? src.filename.trim() : '') || (typeof (src as { fileName?: unknown }).fileName === 'string' ? ((src as { fileName?: string }).fileName ?? '').trim() : '');
                            const rawT = typeof src.title === 'string' ? src.title.trim() : '';
                            return (
                              <li key={src.id || idx} className="break-words">
                                <span className="font-medium text-[var(--ink)]">{rawFn || rawT || src.id}</span>
                                {rawFn && rawT && rawFn !== rawT && <span className="text-[var(--ink-secondary)]"> · {rawT}</span>}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                    <p className="text-[11.5px] text-[var(--ink-muted)]">
                      {isEn ? 'Structured project data and citations restore immediately; any local PDF or media files can be re-uploaded later if needed.' : '结构化研究数据与溯源记录将完整恢复；如有原始本地 PDF 或音视频文件，后续可按需重新上传。'}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-2.5">
                <AlertTriangle className={`w-5 h-5 shrink-0 mt-0.5 ${pendingConfirm.kind === 'delete' ? 'text-[var(--danger-text,var(--danger))]' : 'text-[var(--tension-text,var(--tension))]'}`} aria-hidden="true" />
                <div className="space-y-1 min-w-0">
                  <h3 id="drive-confirm-title" className="text-[14px] font-semibold text-[var(--ink)]">
                    {pendingConfirm.kind === 'delete'
                      ? (isEn ? `Delete "${pendingConfirm.fileName}" from Google Drive?` : `确认从 Google Drive 删除「${pendingConfirm.fileName}」？`)
                      : (isEn ? `Overwrite "${pendingConfirm.fileName}" on Google Drive?` : `确认覆盖 Google Drive 中的「${pendingConfirm.fileName}」？`)}
                  </h3>
                  <p id="drive-confirm-desc" className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
                    {pendingConfirm.kind === 'delete'
                      ? (isEn ? 'This will permanently delete the file from your Google Drive. This action cannot be undone.' : '此操作将永久删除你 Google Drive 中的该文件，且无法撤销。')
                      : (isEn ? 'This will replace the existing file contents in your Google Drive with the active FieldNotes export.' : '此操作将使用当前 FieldNotes 导出内容替换 Google Drive 中该文件的原有内容。')}
                  </p>
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" data-testid="drive-confirm-cancel-btn" disabled={savingKind === 'confirm'} onClick={() => setPendingConfirm(null)} className={`min-h-[34px] px-4 text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] ${DRIVE_BTN_SECONDARY}`}>{isEn ? 'Cancel' : '取消'}</button>
              <button
                type="button"
                data-testid={pendingConfirm.kind === 'restore_backup' ? 'drive-confirm-restore-btn' : 'drive-confirm-proceed-btn'}
                disabled={savingKind === 'confirm' || (pendingConfirm.kind !== 'restore_backup' && staleBrief)}
                onClick={() => void (pendingConfirm.kind === 'restore_backup' ? handleConfirmRestoreBackup() : handleConfirmMutation())}
                className={`min-h-[34px] px-4 text-[12.5px] ${pendingConfirm.kind === 'delete' ? DRIVE_BTN_DANGER : DRIVE_BTN_PRIMARY}`}
              >
                {savingKind === 'confirm' && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                <span>
                  {pendingConfirm.kind === 'restore_backup' ? (isEn ? 'Confirm Restore' : '确认恢复')
                    : pendingConfirm.kind === 'delete' ? (isEn ? 'Confirm Delete' : '确认删除')
                    : (isEn ? 'Confirm Overwrite' : '确认覆盖')}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

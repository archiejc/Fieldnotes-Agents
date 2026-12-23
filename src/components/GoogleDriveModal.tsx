import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CloudUpload, ExternalLink, FileJson, FileText,
  FolderSync, Loader2, LogOut, RotateCcw, Trash2, X,
} from 'lucide-react';
import { MAX_PROJECT_BACKUP_BYTES, type ImportProjectMode, type ImportProjectRequest, type ProjectExportBundle } from '../domain/apiTypes';
import { isCase04ProjectId } from '../domain/case04Ids';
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
import { CLS_DISABLED, CLS_RAIL_BOX, CLS_SURFACE_BOX, errMessage } from './setupSharedUi';

export interface GoogleDriveModalProps {
  open: boolean, projectId: string, projectTitle: string, exportTitle: string, exportMarkdown: string
  onClose: () => void
  onUploadFile: (file: File, customTitle?: string) => Promise<void>
  onBuildProjectBackupJson: () => Promise<string>
  onRestoreProjectBackup?: (req: ImportProjectRequest) => Promise<void>
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void
}

type PendingConfirmation =
  | { kind: 'overwrite', sourceKind: 'brief' | 'backup', fileId: string, fileName: string, resourceKey?: string, content: string, mimeType: string }
  | { kind: 'delete', fileId: string, fileName: string, resourceKey?: string }
  | { kind: 'restore_backup', fileId: string, fileName: string, bundle: ProjectExportBundle, preview: FieldNotesProjectBackupPreview };

const C_DLG = 'relative z-10 w-full sm:max-w-2xl max-h-[88dvh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[var(--shadow-modal)]';
const C_RESTORE = `min-h-[30px] px-3 rounded-[6px] border border-[var(--accent-border)] bg-[var(--surface)] hover:bg-[var(--accent-tint)] text-[var(--accent-text)] ${CLS_DISABLED} text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer`;
const C_CLOSE = 'h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] disabled:opacity-45 cursor-pointer shrink-0';
const C_TRASH = 'h-7 w-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--danger-text,var(--danger))] hover:bg-[var(--danger-tint)] disabled:opacity-45 cursor-pointer';

function DriveConfirmDialog({
  pending, isEn, projectId, cleanTitle, restoreMode, saving, staleBrief,
  onSetMode, onCancel, onConfirmRestore, onConfirmMutation,
}: {
  pending: PendingConfirmation, isEn: boolean, projectId: string, cleanTitle: string
  restoreMode: ImportProjectMode, saving: boolean, staleBrief: boolean
  onSetMode: (m: ImportProjectMode) => void, onCancel: () => void
  onConfirmRestore: () => void, onConfirmMutation: () => void
}) {
  const t = (en: string, zh: string) => (isEn ? en : zh);
  const missingBlobs = pending.kind === 'restore_backup'
    ? pending.bundle.sources.filter((s) => Boolean(s.hasBlob || s.missingOriginalBlob || (typeof s.blobKey === 'string' && s.blobKey.trim())))
    : [];
  const p = pending.kind === 'restore_backup' ? pending.preview : null;
  const warnCls = pending.kind === 'delete' ? 'text-[var(--danger-text,var(--danger))]' : 'text-[var(--tension-text,var(--tension))]';

  return (
    <div
      role="alertdialog" aria-modal="true" aria-labelledby="drive-confirm-title"
      aria-describedby="drive-confirm-desc" data-testid="drive-confirm-dialog"
      className={`${CLS_RAIL_BOX} p-4 shadow-[var(--shadow-modal)] space-y-3`}
    >
      {pending.kind === 'restore_backup' && p ? (
        <div className="flex items-start gap-2.5">
          <RotateCcw className="w-5 h-5 shrink-0 mt-0.5 text-[var(--accent-text)]" aria-hidden="true" />
          <div className="space-y-1.5 min-w-0 flex-1">
            <h3 id="drive-confirm-title" className="text-[14px] font-semibold text-[var(--ink)]">{t(`Restore project from "${pending.fileName}"`, `从「${pending.fileName}」恢复研究项目`)}</h3>
            <p id="drive-confirm-desc" className="text-[13px] font-medium text-[var(--ink)]">{p.title}</p>
            <p className="text-[12px] text-[var(--ink-muted)] tabular-nums">
              {isEn
                ? `${p.sourceCount} sources · ${p.sliceCount} excerpts · ${p.nodeCount} nodes · ${p.edgeCount} edges · ${p.artifactCount} deliverables`
                : `${p.sourceCount} 份资料 · ${p.sliceCount} 条摘录 · ${p.nodeCount} 个图谱概念 · ${p.edgeCount} 条关联 · ${p.artifactCount} 份报告`}
            </p>
            <div className="pt-1.5 space-y-2">
              {([
                ['create_new', 'drive-restore-mode-create-new', saving, t('Create as new project (keep current workspace untouched)', '恢复为新项目（保留当前工作区不变）')],
                ['overwrite_existing', 'drive-restore-mode-overwrite', !projectId || saving, t(`Overwrite current project ("${cleanTitle}")`, `覆盖当前项目（「${cleanTitle}」）`)],
              ] as const).map(([value, testId, disabled, label]) => (
                <label key={value} className="flex items-start gap-2 text-[12.5px] text-[var(--ink)] cursor-pointer">
                  <input
                    type="radio" name="drive-restore-mode" value={value} data-testid={testId}
                    checked={restoreMode === value} disabled={disabled} onChange={() => onSetMode(value)} className="mt-0.5"
                  />
                  <span>{label}</span>
                </label>
              ))}
              {restoreMode === 'overwrite_existing' && (
                <p className="text-[12px] text-[var(--tension-text,var(--tension))] pl-5">
                  {t(`Existing sources, excerpts, graph data, and deliverables in "${cleanTitle}" will be replaced.`, `当前项目「${cleanTitle}」中的现有资料、摘录、图谱与报告将被全部替换。`)}
                </p>
              )}
              {missingBlobs.length > 0 && (
                <div data-testid="drive-restore-missing-blobs-notice" className="rounded-[6px] border border-[var(--tension)] bg-[var(--tension-tint)] px-3 py-2.5 space-y-1.5">
                  <div className="flex items-start gap-2 text-[12px] font-semibold text-[var(--tension-text)]">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{t(`${missingBlobs.length} source attachment(s) will need re-upload after restore:`, `以下 ${missingBlobs.length} 份原始附件未随 JSON 备份打包，恢复后需按需重新上传：`)}</span>
                  </div>
                  <ul className="pl-6 space-y-0.5 text-[12px] text-[var(--ink)] list-disc">
                    {missingBlobs.map((src, idx) => {
                      const alt = (src as { fileName?: unknown }).fileName;
                      const fn = (typeof src.filename === 'string' ? src.filename.trim() : '') || (typeof alt === 'string' ? alt.trim() : '');
                      const rawT = typeof src.title === 'string' ? src.title.trim() : '';
                      return (
                        <li key={src.id || idx} className="break-words">
                          <span className="font-medium text-[var(--ink)]">{fn || rawT || src.id}</span>
                          {fn && rawT && fn !== rawT && <span className="text-[var(--ink-secondary)]"> · {rawT}</span>}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
              <p className="text-[11.5px] text-[var(--ink-muted)]">
                {t('Structured project data and citations restore immediately; any local PDF or media files can be re-uploaded later if needed.', '结构化研究数据与溯源记录将完整恢复；如有原始本地 PDF 或音视频文件，后续可按需重新上传。')}
              </p>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2.5">
          <AlertTriangle aria-hidden="true" className={`w-5 h-5 shrink-0 mt-0.5 ${warnCls}`} />
          <div className="space-y-1 min-w-0">
            <h3 id="drive-confirm-title" className="text-[14px] font-semibold text-[var(--ink)]">
              {pending.kind === 'delete'
                ? t(`Delete "${pending.fileName}" from Google Drive?`, `确认从 Google Drive 删除「${pending.fileName}」？`)
                : t(`Overwrite "${pending.fileName}" on Google Drive?`, `确认覆盖 Google Drive 中的「${pending.fileName}」？`)}
            </h3>
            <p id="drive-confirm-desc" className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
              {pending.kind === 'delete'
                ? t('This will permanently delete the file from your Google Drive. This action cannot be undone.', '此操作将永久删除你 Google Drive 中的该文件，且无法撤销。')
                : t('This will replace the existing file contents in your Google Drive with the active FieldNotes export.', '此操作将使用当前 FieldNotes 导出内容替换 Google Drive 中该文件的原有内容。')}
            </p>
          </div>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button" data-testid="drive-confirm-cancel-btn" disabled={saving} onClick={onCancel}
          className={`min-h-[34px] px-4 text-[12.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] ${DRIVE_BTN_SECONDARY}`}
        >{t('Cancel', '取消')}</button>
        <button
          type="button" data-testid={pending.kind === 'restore_backup' ? 'drive-confirm-restore-btn' : 'drive-confirm-proceed-btn'}
          disabled={saving || (pending.kind !== 'restore_backup' && staleBrief)}
          onClick={pending.kind === 'restore_backup' ? onConfirmRestore : onConfirmMutation}
          className={`min-h-[34px] px-4 text-[12.5px] ${pending.kind === 'delete' ? DRIVE_BTN_DANGER : DRIVE_BTN_PRIMARY}`}
        >
          {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
          <span>{pending.kind === 'restore_backup' ? t('Confirm Restore', '确认恢复') : pending.kind === 'delete' ? t('Confirm Delete', '确认删除') : t('Confirm Overwrite', '确认覆盖')}</span>
        </button>
      </div>
    </div>
  );
}

export function GoogleDriveModal({
  open, projectId, projectTitle, exportTitle, exportMarkdown,
  onClose, onUploadFile, onBuildProjectBackupJson, onRestoreProjectBackup, onRequireModelSetup,
}: GoogleDriveModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const t = (en: string, zh: string) => (isEn ? en : zh);
  const [authSnap, setAuthSnap] = useState<DriveAuthSnapshot>(() => getDriveAuthSnapshot());
  const [signingIn, setSigningIn] = useState(false);
  const [matchedBriefFile, setMatchedBriefFile] = useState<DriveFileItem | null>(null);
  const [matchedBackupFile, setMatchedBackupFile] = useState<DriveFileItem | null>(null);
  const [importingFileId, setImportingFileId] = useState<string | null>(null);
  const [restoringFileId, setRestoringFileId] = useState<string | null>(null);
  const [restoreMode, setRestoreMode] = useState<ImportProjectMode>('create_new');
  const [savingKind, setSavingKind] = useState<'brief' | 'backup' | 'confirm' | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ text: string, link?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
  const matchAbortRef = useRef<AbortController | null>(null);
  const matchReqSeqRef = useRef(0);

  const {
    loadingFiles, loadingMore, files, nextPageToken, searchInput, setSearchInput,
    appliedSearch, appliedSearchRef, refreshFiles, handleSearchSubmit, handleLoadMore, abortListRequests, clearFiles,
  } = useDriveFileList({ pageSize: 25, isEn, setAuthSnap, setError, formatError: formatDriveApiError });

  const hasReport = exportMarkdown.trim().length > 0;
  const briefFilename = `${toSafeFileStem(exportTitle || projectTitle, 'fieldnotes-brief')}.md`;
  const backupFilename = `${toSafeFileStem(projectTitle || projectId, 'fieldnotes-project')}-backup.json`;
  const clearFeedback = () => {
    setError(null);
    setStatusMessage(null);
  };
  const requireToken = async () => {
    const token = await getGoogleDriveAccessToken();
    if (!token) setAuthSnap(getDriveAuthSnapshot());
    return token;
  };
  const handleApiFailure = (err: unknown) => {
    if (err instanceof GoogleDriveApiError && err.status === 401) {
      clearExpiredDriveAccessToken();
      setAuthSnap(getDriveAuthSnapshot());
    }
    setError(formatDriveApiError(err, isEn));
  };

  useEffect(() => initDriveAuth(() => setAuthSnap(getDriveAuthSnapshot()), () => setAuthSnap(getDriveAuthSnapshot())), []);

  const refreshExactMatches = useCallback(async () => {
    matchAbortRef.current?.abort();
    const ctrl = new AbortController();
    matchAbortRef.current = ctrl;
    const seq = ++matchReqSeqRef.current;
    try {
      const token = await getGoogleDriveAccessToken();
      if (!token || ctrl.signal.aborted || seq !== matchReqSeqRef.current) return;
      const [bMatch, kMatch] = await Promise.all([
        hasReport ? findGoogleDriveFileByName(token, briefFilename, ctrl.signal) : Promise.resolve(null),
        findGoogleDriveFileByName(token, backupFilename, ctrl.signal),
      ]);
      if (ctrl.signal.aborted || seq !== matchReqSeqRef.current) return;
      setMatchedBriefFile(bMatch);
      setMatchedBackupFile(kMatch);
    } catch (err) {
      if (isAbortError(err, ctrl.signal) || seq !== matchReqSeqRef.current) return;
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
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
  const isMutating = importingFileId !== null || restoringFileId !== null || savingKind !== null;
  const isBusy = signingIn || isMutating;
  const staleBrief = pendingConfirm?.kind === 'overwrite' && pendingConfirm.sourceKind === 'brief' && (!hasReport || pendingConfirm.content !== exportMarkdown);

  const handleSignIn = async () => {
    setSigningIn(true);
    clearFeedback();
    try {
      await googleDriveSignIn();
      setAuthSnap(getDriveAuthSnapshot());
    } catch (err) {
      setError(errMessage(err, t('Google Sign-In failed.', 'Google 登录失败。')));
    } finally {
      setSigningIn(false);
    }
  };
  const handleSignOut = async () => {
    matchAbortRef.current?.abort();
    clearFiles();
    clearFeedback();
    setPendingConfirm(null);
    setMatchedBriefFile(null);
    setMatchedBackupFile(null);
    await googleDriveLogout();
    setAuthSnap(getDriveAuthSnapshot());
  };
  const handleResetClientConfig = async () => {
    clearFeedback();
    try {
      await clearGoogleDriveClientConfig();
      setAuthSnap(getDriveAuthSnapshot());
    } catch (err) {
      setError(errMessage(err, t('Failed to clear Google OAuth configuration.', '清除 Google OAuth 配置失败。')));
    }
  };
  const prepareDeliverable = async (kind: 'brief' | 'backup'): Promise<string | null> => {
    const content = kind === 'brief' ? exportMarkdown : compactBackupJsonIfNeeded(await onBuildProjectBackupJson());
    if (kind === 'backup') {
      const err = validateBackupForSaveAndRestore(content, projectId, isEn);
      if (err) {
        setError(err);
        return null;
      }
    }
    return content;
  };
  const handleSaveDeliverable = async (kind: 'brief' | 'backup') => {
    if (kind === 'brief' && !hasReport) return;
    const token = await requireToken();
    if (!token) return;
    setSavingKind(kind);
    clearFeedback();
    try {
      const content = await prepareDeliverable(kind);
      if (content === null) return;
      const created = await createGoogleDriveTextFile(token, {
        name: kind === 'brief' ? briefFilename : backupFilename, content,
        mimeType: kind === 'brief' ? 'text/markdown; charset=UTF-8' : 'application/json; charset=UTF-8',
        description: `FieldNotes ${kind === 'brief' ? 'grounded research brief' : 'project snapshot'} · ${projectTitle}`,
      });
      if (kind === 'brief') setMatchedBriefFile(created);
      else setMatchedBackupFile(created);
      setStatusMessage({
        text: t(
          `Saved ${kind === 'backup' ? 'project snapshot ' : ''}"${created.name}" to Google Drive.`,
          `已将${kind === 'backup' ? '项目快照' : ''}「${created.name}」保存至 Google Drive。`,
        ),
        link: created.webViewLink,
      });
      await refreshFiles(appliedSearchRef.current);
    } catch (err) {
      handleApiFailure(err);
    } finally {
      setSavingKind(null);
    }
  };
  const requestOverwrite = async (target: DriveFileItem, sourceKind: 'brief' | 'backup') => {
    if ((sourceKind === 'brief' && !hasReport) || !requiresDriveMutationConfirmation({ kind: 'overwrite', fileId: target.id, fileName: target.name })) return;
    setError(null);
    try {
      const content = await prepareDeliverable(sourceKind);
      if (content === null) return;
      setPendingConfirm({
        kind: 'overwrite', sourceKind, fileId: target.id, fileName: target.name, resourceKey: target.resourceKey,
        content, mimeType: sourceKind === 'brief' ? 'text/markdown; charset=UTF-8' : 'application/json; charset=UTF-8',
      });
    } catch (err) {
      setError(errMessage(err, t('Failed to prepare export payload.', '准备导出内容失败。')));
    }
  };
  const requestDelete = (target: DriveFileItem) => {
    if (!requiresDriveMutationConfirmation({ kind: 'delete', fileId: target.id, fileName: target.name })) return;
    setError(null);
    setPendingConfirm({ kind: 'delete', fileId: target.id, fileName: target.name, resourceKey: target.resourceKey });
  };
  const handlePrepareRestoreBackup = async (item: DriveFileItem) => {
    const declared = item.size ? Number(item.size) : NaN;
    if (Number.isFinite(declared) && declared > MAX_PROJECT_BACKUP_BYTES) {
      setPendingConfirm(null);
      setStatusMessage(null);
      return setError(formatBackupPayloadTooLargeError(declared, isEn, MAX_PROJECT_BACKUP_BYTES));
    }
    const token = await requireToken();
    if (!token) return;
    setRestoringFileId(item.id);
    clearFeedback();
    setPendingConfirm(null);
    try {
      const rawText = await downloadDriveFileAsText(token, item);
      const rawBytes = measureUtf8Bytes(rawText);
      if (rawBytes > MAX_PROJECT_BACKUP_BYTES) return setError(formatBackupPayloadTooLargeError(rawBytes, isEn, MAX_PROJECT_BACKUP_BYTES));
      const parsed = parseFieldNotesProjectBackup(rawText);
      if (!parsed.valid) {
        return setError(t(
          `"${item.name}" is not a FieldNotes project backup (${parsed.reason}). Use "Import" if you want to add plain JSON text as a research source.`,
          `「${item.name}」不是有效的 FieldNotes 项目备份文件（${parsed.reason}）。如需将普通 JSON 作为研究资料添加，请点击「导入」。`,
        ));
      }
      const err = validateBackupEnvelopeBudget(measureUtf8Bytes(JSON.stringify(parsed.bundle)), { mode: 'create_new', activate: true }, isEn);
      if (err) return setError(err);
      setRestoreMode('create_new');
      setPendingConfirm({ kind: 'restore_backup', fileId: item.id, fileName: item.name, bundle: parsed.bundle, preview: parsed.preview });
    } catch (err) {
      handleApiFailure(err);
    } finally {
      setRestoringFileId(null);
    }
  };
  const handleConfirmRestoreBackup = async () => {
    if (!pendingConfirm || pendingConfirm.kind !== 'restore_backup') return;
    if (!onRestoreProjectBackup) return setError(t('Project backup restore is not available in this context.', '当前上下文暂不支持恢复项目备份。'));
    const req: ImportProjectRequest = { bundle: pendingConfirm.bundle, mode: restoreMode, ...(restoreMode === 'overwrite_existing' ? { targetProjectId: projectId } : {}), activate: true };
    const err = validateBackupEnvelopeBudget(measureUtf8Bytes(JSON.stringify(pendingConfirm.bundle)), req as unknown as Record<string, unknown>, isEn);
    if (err) return setError(err);
    setSavingKind('confirm');
    clearFeedback();
    try {
      await onRestoreProjectBackup(req);
      setPendingConfirm(null);
      onClose();
    } catch (e) {
      setError(e instanceof Error && e.message.trim() ? e.message : t('Failed to restore project backup.', '恢复项目备份失败。'));
    } finally {
      setSavingKind(null);
    }
  };
  const handleConfirmMutation = async () => {
    if (!pendingConfirm || pendingConfirm.kind === 'restore_backup' || staleBrief) return;
    const token = await requireToken();
    if (!token) return setPendingConfirm(null);
    const cur = pendingConfirm;
    setSavingKind('confirm');
    clearFeedback();
    try {
      if (cur.kind === 'overwrite') {
        if (cur.sourceKind === 'backup') {
          const err = validateBackupForSaveAndRestore(cur.content, projectId, isEn);
          if (err) {
            setPendingConfirm(null);
            return setError(err);
          }
        }
        const updated = await overwriteGoogleDriveTextFile(token, cur.fileId, { name: cur.fileName, content: cur.content, mimeType: cur.mimeType, resourceKey: cur.resourceKey });
        if (cur.sourceKind === 'brief') setMatchedBriefFile(updated);
        else setMatchedBackupFile(updated);
        setPendingConfirm(null);
        setStatusMessage({ text: t(`Updated "${updated.name}" on Google Drive.`, `已更新 Google Drive 中的「${updated.name}」。`), link: updated.webViewLink });
      } else {
        await deleteGoogleDriveFile(token, cur.fileId, { resourceKey: cur.resourceKey });
        if (matchedBriefFile?.id === cur.fileId) setMatchedBriefFile(null);
        if (matchedBackupFile?.id === cur.fileId) setMatchedBackupFile(null);
        setPendingConfirm(null);
        setStatusMessage({ text: t(`Deleted "${cur.fileName}" from Google Drive.`, `已从 Google Drive 删除「${cur.fileName}」。`) });
      }
      await refreshFiles(appliedSearchRef.current);
      void refreshExactMatches();
    } catch (err) {
      setPendingConfirm(null);
      handleApiFailure(err);
    } finally {
      setSavingKind(null);
    }
  };
  const handleImportDriveItem = async (item: DriveFileItem) => {
    const token = await requireToken();
    if (!token) return;
    setImportingFileId(item.id);
    clearFeedback();
    try {
      const { file, suggestedTitle } = await downloadDriveFileAsBrowserFile(token, item);
      await onUploadFile(file, suggestedTitle);
      setStatusMessage({ text: t(`Imported and sliced "${item.name}" into active project.`, `已从 Google Drive 导入并切分「${item.name}」。`) });
    } catch (err) {
      handleDriveImportError({ err, isEn, onUnauthorized: () => setAuthSnap(getDriveAuthSnapshot()), onRequireModelSetup, onClose, setError: (m) => setError(m), clearImporting: () => setImportingFileId(null) });
    } finally {
      setImportingFileId(null);
    }
  };

  const cleanTitle = formatEditorialProjectTitle(projectTitle, isEn, isCase04ProjectId(projectId));
  const activeGateError = error || authSnap.error;
  const deliverableCards = [
    {
      kind: 'brief' as const, icon: FileText, title: t('Research Brief (.md)', '研究简报 (.md)'),
      subtitle: hasReport ? briefFilename : t('No report yet', '尚未生成报告'), disabled: isBusy || !hasReport,
      match: existingBriefMatch, saveTestId: 'drive-save-brief-btn', overwriteTestId: 'drive-overwrite-brief-btn',
      primary: true, saveLabel: existingBriefMatch ? t('Save New Copy', '另存新副本') : t('Save to Drive', '保存到 Drive'),
    },
    {
      kind: 'backup' as const, icon: FileJson, title: t('Project Backup', '项目完整备份'),
      subtitle: backupFilename, disabled: isBusy, match: existingBackupMatch,
      saveTestId: 'drive-save-backup-btn', overwriteTestId: 'drive-overwrite-backup-btn',
      primary: false, saveLabel: existingBackupMatch ? t('Save New Copy', '另存新副本') : t('Backup to Drive', '备份到 Drive'),
    },
  ];

  const authedView = (
    <div className="space-y-4">
      <div className={`${CLS_RAIL_BOX} px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2`}>
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-2 h-2 rounded-full bg-[var(--success)] shrink-0" />
          <div className="min-w-0">
            <p className="text-[12.5px] font-semibold text-[var(--ink)] truncate">{authSnap.user?.displayName || authSnap.user?.email || t('Google Account Connected', '已连接 Google 账号')}</p>
            {authSnap.user?.email && authSnap.user?.displayName && <p className="text-[11px] text-[var(--ink-muted)] truncate">{authSnap.user.email}</p>}
          </div>
        </div>
        <button
          type="button" data-testid="drive-signout-btn" disabled={isBusy} onClick={() => void handleSignOut()}
          className={`min-h-[30px] px-3 text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink)] ${DRIVE_BTN_SECONDARY}`}
        >
          <LogOut className="w-3.5 h-3.5" aria-hidden="true" /><span>{t('Sign out', '退出登录')}</span>
        </button>
      </div>
      <div className={`${CLS_RAIL_BOX} p-4 space-y-3`}>
        <span className="block text-[12px] font-semibold text-[var(--ink-muted)]">{t('Save Active Deliverables to Google Drive', '将当前研究成果保存到 Google Drive')}</span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {deliverableCards.map((c) => {
            const Icon = c.icon;
            const SaveIcon = savingKind === c.kind ? Loader2 : CloudUpload;
            return (
              <div key={c.kind} className={`${CLS_SURFACE_BOX} p-3 space-y-2.5 flex flex-col justify-between`}>
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--ink)]">
                    <Icon className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" /><span className="truncate">{c.title}</span>
                  </div>
                  <p className="text-[11.5px] text-[var(--ink-muted)] truncate">{c.subtitle}</p>
                </div>
    <div className="flex flex-wrap items-center gap-1.5">
      <button type="button" data-testid={c.saveTestId} disabled={c.disabled} onClick={() => void handleSaveDeliverable(c.kind)}
        className={`min-h-[32px] px-3.5 text-[12px] ${c.primary ? DRIVE_BTN_PRIMARY : DRIVE_BTN_SECONDARY}`}>
                    <SaveIcon className={`w-3.5 h-3.5 ${savingKind === c.kind ? 'animate-spin' : ''} ${c.primary ? '' : 'text-[var(--accent-text)]'}`} aria-hidden="true" /><span>{c.saveLabel}</span>
                  </button>
                  {c.match && (
                    <button
                      type="button" data-testid={c.overwriteTestId} disabled={isBusy} onClick={() => void requestOverwrite(c.match!, c.kind)}
                      className={`min-h-[32px] px-3 text-[12px] ${DRIVE_BTN_SECONDARY}`}
                    >{t('Overwrite Existing', '覆盖同名文件')}</button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="space-y-3">
        <DriveSearchBar
          id="drive-modal-search" value={searchInput} isEn={isEn} loadingFiles={loadingFiles}
          placeholder={t('Search files in your Google Drive…', '搜索 Google Drive 中的文档、PDF、录音、图片…')}
          inputPlaceholderCls="placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100"
          onChange={setSearchInput} onSubmit={handleSearchSubmit} onRefresh={() => void refreshFiles(appliedSearchRef.current)}
        />
        {(importingFileId || restoringFileId) && (
          <div role="status" aria-live="polite" className={DRIVE_ACCENT_NOTICE_CLS}>
            <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
            <span>
              {importingFileId
                ? t('Downloading from Google Drive & running Stage 01 multimodal extraction…', '正在从 Google Drive 下载并提取阶段 01 多模态摘录…')
                : t('Downloading and verifying FieldNotes project backup…', '正在从 Google Drive 读取并校验 FieldNotes 项目备份…')}
            </span>
          </div>
        )}
        <DriveFileListView
          isEn={isEn} files={files} loadingFiles={loadingFiles} loadingMore={loadingMore}
          nextPageToken={nextPageToken} appliedSearch={appliedSearch} emptyLabel={t('No files found in your Google Drive.', '你的 Google Drive 中暂无可显示的文件。')}
          loadMoreTestId="drive-load-more-btn" loadMoreLabel={t('Load more', '加载更多')} maxHeightCls="max-h-[290px]"
          importingFileId={importingFileId} actionsDisabled={isBusy} onImport={(item) => void handleImportDriveItem(item)}
          onLoadMore={() => void handleLoadMore()} importLabel={(busy) => (busy ? t('Extracting…', '提取中…') : t('Import', '导入'))}
          importBtnCls="min-h-[30px] px-3 text-[12px]" importAriaLabel={(item) => t(`Import '${item.name}' into FieldNotes`, `将「${item.name}」导入 FieldNotes 并提取`)}
          formatMeta={(item, plan, canDl) => [
            isLikelyFieldNotesBackupFile(item) ? t('Project Backup', '项目备份') : (isEn ? plan.badgeLabelEn : plan.badgeLabelZh),
            formatBytes(item.size), formatDateShort(item.modifiedTime, isEn), !canDl ? t('Download restricted', '限制下载') : null,
          ].filter(Boolean).join(' · ')}
          extraActions={(item, canDl) => (
            <>
              {(item.name.toLowerCase().endsWith('.md') || item.mimeType === 'text/markdown') && (
                <button
                  type="button" disabled={isBusy || !hasReport} onClick={() => void requestOverwrite(item, 'brief')}
                  aria-label={t(`Update '${item.name}' with active research brief`, `用当前研究简报更新「${item.name}」`)}
                  className={`min-h-[30px] px-2.5 text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] ${DRIVE_BTN_SECONDARY}`}
                >{t('Update', '更新内容')}</button>
              )}
              {isLikelyFieldNotesBackupFile(item) && (
                <button
                  type="button" data-testid={`drive-restore-backup-${item.id}`} disabled={!canDl || isBusy}
                  onClick={() => void handlePrepareRestoreBackup(item)}
                  title={!canDl ? t('The owner restricted downloading this file.', '文件所有者已限制下载此文件。') : undefined}
                  aria-label={t(`Restore backup '${item.name}' as a FieldNotes project`, `将「${item.name}」恢复为项目`)} className={C_RESTORE}
                >
                  {restoringFileId === item.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />}
                  <span>{restoringFileId === item.id ? t('Checking…', '解析中…') : t('Restore Backup', '恢复为项目')}</span>
                </button>
              )}
              <button
                type="button" disabled={isBusy} onClick={() => requestDelete(item)} className={C_TRASH}
                aria-label={t(`Delete '${item.name}' from Google Drive`, `从 Google Drive 删除「${item.name}」`)}
              ><Trash2 className="w-3.5 h-3.5" aria-hidden="true" /></button>
            </>
          )}
        />
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div aria-hidden="true" onClick={() => { if (!isMutating && !pendingConfirm) onClose(); }} className="fixed inset-0 bg-[var(--scrim)]" />
      <div role="dialog" aria-modal="true" aria-labelledby="google-drive-modal-title" data-testid="google-drive-modal" className={C_DLG}>
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2">
              <FolderSync className="w-5 h-5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <h2 id="google-drive-modal-title" className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]">{t('Google Drive Workspace', 'Google Drive 云端协作')}</h2>
            </div>
            <p className="text-[12.5px] text-[var(--ink-muted)]">
              {t(`Import research files into "${cleanTitle}" or export deliverables to your Google Drive.`, `从 Google Drive 添加研究资料到「${cleanTitle}」，或将研究简报与项目备份存入云端。`)}
            </p>
          </div>
          <button
            type="button" disabled={isMutating} onClick={onClose}
            aria-label={t('Close Google Drive dialog', '关闭 Google Drive 弹窗')} className={C_CLOSE}
          ><X className="w-4 h-4" aria-hidden="true" /></button>
        </div>

        {authSnap.needsAuth ? (
          authSnap.statusLoaded && !authSnap.configured ? (
            <div data-testid="google-drive-auth-gate">
              <GoogleDriveClientSetupCard disabled={isMutating} signingIn={signingIn} authInProgress={authSnap.authInProgress} authUrl={authSnap.authUrl} externalError={activeGateError} onConfiguredAndSignIn={handleSignIn} />
            </div>
          ) : (
            <DriveAuthGateCard
              testId="google-drive-auth-gate" buttonTestId="drive-modal-google-signin-btn"
              isEn={isEn} loading={signingIn || (authSnap.authInProgress && Boolean(authSnap.authUrl))}
              authInProgress={authSnap.authInProgress} authUrl={authSnap.authUrl} configSource={authSnap.configSource}
              title={t('Connect your Google Drive', '连接你的 Google Drive 账号')}
              description={t('Sign in with Google to browse and import PDFs, Google Docs, audio, photos, or notes into FieldNotes, and save grounded research briefs to Drive with your permission.', '使用 Google 账号登录并授权后，可直接浏览并添加 PDF、Google 文档、录音、照片与田野笔记，或将当前项目的研究简报与备份保存到你的 Google Drive。')}
              onSignIn={() => void handleSignIn()} onResetConfig={() => void handleResetClientConfig()}
            />
          )
        ) : authedView}

        {statusMessage && (
          <div
            role="status" aria-live="polite"
            className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3.5 py-2.5 text-[12.5px] text-[var(--ink)] flex flex-wrap items-center justify-between gap-2"
          >
            <span className="inline-flex items-center gap-1.5">
              <Check className="w-4 h-4 text-[var(--success-text,var(--success))] shrink-0" aria-hidden="true" /><span>{statusMessage.text}</span>
            </span>
            {statusMessage.link && (
              <a
                href={statusMessage.link} target="_blank" rel="noopener noreferrer"
                className="text-[12px] font-semibold text-[var(--accent-text)] hover:underline inline-flex items-center gap-1"
              ><span>{t('Open in Drive', '在 Drive 查看')}</span><ExternalLink className="w-3 h-3" aria-hidden="true" /></a>
            )}
          </div>
        )}

        {((!authSnap.needsAuth && error) || (authSnap.needsAuth && !(authSnap.statusLoaded && !authSnap.configured) && activeGateError)) && (
          <p role="alert" className={DRIVE_ERROR_CLS}>{authSnap.needsAuth ? activeGateError : error}</p>
        )}

        {pendingConfirm && (
          <DriveConfirmDialog
            pending={pendingConfirm} isEn={isEn} projectId={projectId} cleanTitle={cleanTitle}
            restoreMode={restoreMode} saving={savingKind === 'confirm'} staleBrief={staleBrief}
            onSetMode={setRestoreMode} onCancel={() => setPendingConfirm(null)}
            onConfirmRestore={() => void handleConfirmRestoreBackup()} onConfirmMutation={() => void handleConfirmMutation()}
          />
        )}
      </div>
    </div>
  );
}

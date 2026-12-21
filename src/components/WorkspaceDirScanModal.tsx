import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, FolderInput, Loader2, X } from 'lucide-react';
import type {
  WorkspaceDirScanCandidate,
  WorkspaceDirScanImportResponse,
} from '../domain/apiTypes';
import { formatShortFolderName } from '../domain/desktopProjectFolder';
import type { AppLocale } from '../domain/i18n';

export interface WorkspaceDirScanModalProps {
  open: boolean;
  locale: AppLocale;
  projectId: string | null;
  projectTitle?: string;
  workspaceDir?: string | null;
  loading?: boolean;
  importing?: boolean;
  error?: string | null;
  scanResult?: WorkspaceDirScanImportResponse | null;
  initialSelectedPaths?: ReadonlyArray<string>;
  onClose: () => void;
  onConfirmImport: (relativePaths: string[]) => void | Promise<void>;
  onRetryScan?: () => void | Promise<void>;
}

const CLS_PRIMARY =
  'h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap disabled:border disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';

const CLS_SECONDARY =
  'h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink-body)] hover:text-[var(--ink)] text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatModalityLabel(
  modality: WorkspaceDirScanCandidate['modality'],
  isEn: boolean,
): string {
  switch (modality) {
    case 'document':
      return isEn ? 'Document' : '文档';
    case 'image':
      return isEn ? 'Image' : '图片';
    case 'audio':
      return isEn ? 'Audio' : '录音';
    case 'video':
      return isEn ? 'Video' : '视频';
    default:
      return isEn ? 'File' : '文件';
  }
}

export function WorkspaceDirScanModal({
  open,
  locale,
  workspaceDir,
  loading = false,
  importing = false,
  error = null,
  scanResult = null,
  initialSelectedPaths,
  onClose,
  onConfirmImport,
  onRetryScan,
}: WorkspaceDirScanModalProps) {
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);

  const candidates = useMemo(() => scanResult?.candidates ?? [], [scanResult]);
  const newCandidates = useMemo(
    () => candidates.filter((c) => c.status === 'new'),
    [candidates],
  );
  const duplicateCandidates = useMemo(
    () => candidates.filter((c) => c.status === 'duplicate'),
    [candidates],
  );
  const skippedCandidates = useMemo(
    () => candidates.filter((c) => c.status === 'unsupported' || c.status === 'too_large' || c.status === 'empty'),
    [candidates],
  );

  const [selectedSet, setSelectedSet] = useState<Set<string>>(() => {
    if (initialSelectedPaths) return new Set(initialSelectedPaths);
    return new Set(newCandidates.map((c) => c.relativePath));
  });

  useEffect(() => {
    if (!open) return;
    if (initialSelectedPaths) {
      setSelectedSet(new Set(initialSelectedPaths));
      return;
    }
    setSelectedSet(new Set(newCandidates.map((c) => c.relativePath)));
  }, [open, scanResult, initialSelectedPaths, newCandidates]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importing) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, importing, onClose]);

  if (!open) return null;

  const displayDir = scanResult?.workspaceDir ?? workspaceDir ?? '';
  const folderName = formatShortFolderName(displayDir);
  const selectedPaths = newCandidates
    .map((c) => c.relativePath)
    .filter((p) => selectedSet.has(p));
  const selectedCount = selectedPaths.length;
  const allSelected = newCandidates.length > 0 && selectedCount === newCandidates.length;

  const newCount = scanResult?.counts?.newCount ?? newCandidates.length;
  const duplicateCount = scanResult?.counts?.duplicateCount ?? duplicateCandidates.length;
  const skippedCount = scanResult?.counts?.skippedCount ?? skippedCandidates.length;

  const togglePath = (relPath: string) => {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const toggleAll = () => {
    if (allSelected) {
      setSelectedSet(new Set());
    } else {
      setSelectedSet(new Set(newCandidates.map((c) => c.relativePath)));
    }
  };

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-[var(--scrim)] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !importing) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-dir-scan-title"
        data-testid="workspace-dir-scan-modal"
        className="w-full max-w-[540px] max-h-[84vh] flex flex-col bg-[var(--surface)] border border-[var(--border)] rounded-[8px] shadow-[var(--shadow-modal)] overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-[var(--border-subtle)] shrink-0">
          <div className="min-w-0 space-y-1">
            <h2
              id="workspace-dir-scan-title"
              className="text-[16px] font-semibold text-[var(--ink)] flex items-center gap-2"
            >
              <FolderInput className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span>{t('扫描并导入文件夹', 'Scan & import folder')}</span>
            </h2>
            {folderName && (
              <p
                className="text-[12.5px] text-[var(--ink-secondary)] truncate"
                title={displayDir}
              >
                {folderName}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label={t('关闭弹窗', 'Close dialog')}
            disabled={importing}
            onClick={onClose}
            className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors disabled:text-[var(--disabled-ink)] disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-5 py-4 space-y-4">
          {loading ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2.5 text-[13px] text-[var(--ink-secondary)]">
              <Loader2 className="w-5 h-5 animate-spin text-[var(--accent-text)]" aria-hidden="true" />
              <span>{t('正在扫描文件夹中的新资料…', 'Scanning folder for new files…')}</span>
            </div>
          ) : error ? (
            <div
              role="alert"
              data-testid="workspace-dir-scan-error"
              className="rounded-[6px] border border-[var(--danger-border)] bg-[var(--danger-tint)] px-3.5 py-3 flex items-start gap-2.5 text-[13px] text-[var(--danger-text)]"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-2">
                <p className="break-words">{error}</p>
                {onRetryScan && (
                  <button
                    type="button"
                    onClick={() => void onRetryScan()}
                    className="h-7 px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                  >
                    {t('重新扫描', 'Scan again')}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div
                data-testid="workspace-dir-scan-summary"
                className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12.5px] text-[var(--ink-secondary)] tabular-nums"
              >
                <span>
                  <strong className="font-semibold text-[var(--ink)]">{newCount}</strong>{' '}
                  {t('份可导入新资料', newCount === 1 ? 'new file ready' : 'new files ready')}
                </span>
                <span>
                  <strong className="font-semibold text-[var(--ink)]">{duplicateCount}</strong>{' '}
                  {t('份已导入跳过', duplicateCount === 1 ? 'duplicate skipped' : 'duplicates skipped')}
                </span>
                <span>
                  <strong className="font-semibold text-[var(--ink)]">{skippedCount}</strong>{' '}
                  {t('份不支持跳过', skippedCount === 1 ? 'unsupported skipped' : 'unsupported skipped')}
                </span>
              </div>

              {newCandidates.length === 0 ? (
                <div className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-4 py-6 text-center space-y-1">
                  <p className="text-[13.5px] font-medium text-[var(--ink)]">
                    {t('没有发现可导入的新文件', 'No new files ready to import')}
                  </p>
                  <p className="text-[12.5px] text-[var(--ink-secondary)]">
                    {t(
                      '放入新的文档、图片、录音或视频后，可再次扫描导入。',
                      'Add new documents, images, audio, or video files to the folder and scan again.',
                    )}
                  </p>
                </div>
              ) : (
                <section className="space-y-2" aria-label={t('待导入新资料', 'New files to import')}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                      {t('选择要导入的资料', 'Select files to import')}
                    </span>
                    <button
                      type="button"
                      disabled={importing}
                      onClick={toggleAll}
                      className="text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer disabled:text-[var(--disabled-ink)] disabled:cursor-not-allowed"
                    >
                      {allSelected ? t('取消全选', 'Clear selection') : t('全选', 'Select all')}
                    </button>
                  </div>
                  <ul className="divide-y divide-[var(--border-subtle)] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                    {newCandidates.map((item) => {
                      const checked = selectedSet.has(item.relativePath);
                      return (
                        <li key={item.relativePath}>
                          <label
                            data-testid="workspace-dir-scan-item"
                            className={`flex items-center gap-3 px-3 py-2.5 cursor-pointer transition-colors ${
                              checked ? 'bg-[var(--accent-tint)]/50' : 'hover:bg-[var(--subtle)]'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={importing}
                              onChange={() => togglePath(item.relativePath)}
                              className="w-4 h-4 rounded-[4px] border-[var(--border-hover)] accent-[var(--accent)] shrink-0 cursor-pointer"
                            />
                            <div className="min-w-0 flex-1">
                              <p
                                className="text-[13px] font-medium text-[var(--ink)] truncate"
                                title={item.relativePath}
                              >
                                {item.filename}
                              </p>
                              <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums truncate">
                                {formatModalityLabel(item.modality, isEn)} · {formatFileSize(item.sizeBytes)}
                                {item.relativePath !== item.filename ? ` · ${item.relativePath}` : ''}
                              </p>
                            </div>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {duplicateCandidates.length > 0 && (
                <section className="space-y-1.5" aria-label={t('已导入相同内容', 'Already in project')}>
                  <p className="text-[12px] font-medium text-[var(--ink-secondary)]">
                    {t('已导入相同内容', 'Already in project')}
                  </p>
                  <ul className="space-y-1">
                    {duplicateCandidates.map((item) => (
                      <li
                        key={item.relativePath}
                        data-testid="workspace-dir-scan-duplicate"
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-[6px] bg-[var(--rail-bg)] text-[12px] text-[var(--ink-secondary)]"
                      >
                        <span className="inline-flex items-center gap-2 min-w-0 truncate" title={item.relativePath}>
                          <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ink-faint)] shrink-0" aria-hidden="true" />
                          <span className="truncate">{item.filename}</span>
                        </span>
                        <span className="shrink-0 text-[11.5px] text-[var(--ink-faint)]">
                          {t('已导入相同内容', 'Already in project')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--rail-bg)] shrink-0">
          <button
            type="button"
            data-testid="workspace-dir-scan-cancel-btn"
            disabled={importing}
            onClick={onClose}
            className={CLS_SECONDARY}
          >
            {t('取消', 'Cancel')}
          </button>
          <button
            type="button"
            data-testid="workspace-dir-scan-import-btn"
            disabled={loading || importing || Boolean(error) || selectedCount === 0}
            onClick={() => void onConfirmImport(selectedPaths)}
            className={`${CLS_PRIMARY} tabular-nums`}
          >
            {importing ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                <span>{t('正在导入…', 'Importing…')}</span>
              </>
            ) : (
              <span>
                {selectedCount > 0
                  ? t(`导入已选（${selectedCount}）`, `Import selected (${selectedCount})`)
                  : t('导入已选', 'Import selected')}
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

import { createElement as h, useCallback, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ExternalLink, Loader2, RefreshCw, Search, UploadCloud } from 'lucide-react';
import { isModelNotConfiguredError } from '../api/client';
import { ModalityVisualIcon } from '../components/ModalityVisualIcon';
import {
  MAX_PROJECT_BACKUP_BYTES, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
  type ModelOnboardingStatus, type TaskModelSlot,
} from '../domain/apiTypes';
import type { ModelSetupRedirectInfo } from '../components/AddSourceModal';
import { clearExpiredDriveAccessToken, getDriveAuthSnapshot, getGoogleDriveAccessToken, type DriveAuthSnapshot } from './googleDriveAuth';
import { GoogleDriveApiError, formatDriveApiError, listGoogleDriveFiles, resolveDriveImportPlan, type DriveFileItem, type DriveImportPlan } from './googleDriveClient';

export const DRIVE_DISABLED_CLS =
  'disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';
export const DRIVE_BTN_PRIMARY =
  `rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${DRIVE_DISABLED_CLS}`;
export const DRIVE_BTN_SECONDARY =
  `rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[var(--ink)] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${DRIVE_DISABLED_CLS}`;
export const DRIVE_BTN_DANGER =
  `rounded-[6px] bg-[var(--danger)] hover:bg-[var(--danger-hover)] text-[var(--accent-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${DRIVE_DISABLED_CLS}`;
export const DRIVE_BTN_ICON =
  'h-9 w-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer shrink-0 transition-colors';
export const DRIVE_INPUT_CLS =
  'w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]';
export const DRIVE_ACCENT_NOTICE_CLS =
  'rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3 text-[12.5px] text-[var(--accent-text)] font-medium flex items-center gap-2';
export const DRIVE_ERROR_CLS = 'text-[12.5px] text-[var(--danger-text,var(--danger))]';

export function formatBytes(rawSize?: string): string | null {
  if (!rawSize) return null;
  const bytes = Number(rawSize);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDateShort(iso?: string, isEn?: boolean): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(isEn ? 'en-US' : 'zh-CN', { month: 'short', day: 'numeric' });
}

export function toSafeFileStem(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 72) : fallback;
}

export const isAbortError = (err: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted || (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError'));

const utf8Encoder = new TextEncoder();
export const measureUtf8Bytes = (str: string): number => utf8Encoder.encode(str).byteLength;

export function compactBackupJsonIfNeeded(raw: string): string {
  if (!/[\r\n\t]/.test(raw) && !raw.startsWith(' ')) return raw;
  try { return JSON.stringify(JSON.parse(raw)); } catch { return raw; }
}

export function formatBackupLimitLabel(limitBytes: number): string {
  if (limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) return '64 KiB';
  if (limitBytes === MAX_PROJECT_BACKUP_BYTES) return '50 MiB';
  if (limitBytes === MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) return '50 MiB + 64 KiB';
  return limitBytes > 0 && limitBytes < 1024 * 1024 ? `${Math.round(limitBytes / 1024)} KiB` : `${Math.round(limitBytes / (1024 * 1024))} MiB`;
}

export function formatBackupPayloadTooLargeError(actualBytes: number, isEn: boolean, limitBytes = MAX_PROJECT_BACKUP_BYTES): string {
  const actual = Math.round(actualBytes);
  const label = formatBackupLimitLabel(limitBytes);
  const excess = Math.max(1, Math.round(actualBytes - limitBytes));
  if (limitBytes === PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
    return isEn
      ? `Restore request outer envelope metadata is ${actual} B, exceeding the ${label} (${limitBytes} B) envelope limit by +${excess} B. Please shorten the project ID or request metadata before continuing.`
      : `恢复请求外层封装元信息体积为 ${actual} B，已超过 ${label}（${limitBytes} B）封装上限（超出 +${excess} B）。请精简项目 ID 或请求参数后再试。`;
  }
  return isEn
    ? `Backup payload is ${actual} B, exceeding the ${label} (${limitBytes} B) backup limit by +${excess} B. Please reduce oversized text or split the project before continuing.`
    : `项目备份体积为 ${actual} B，已超过 ${label}（${limitBytes} B）备份上限（超出 +${excess} B）。请精简过大文本内容或拆分项目后再试。`;
}

export function validateBackupEnvelopeBudget(payloadBytes: number, envelope: Record<string, unknown>, isEn: boolean): string | null {
  if (payloadBytes > MAX_PROJECT_BACKUP_BYTES) return formatBackupPayloadTooLargeError(payloadBytes, isEn, MAX_PROJECT_BACKUP_BYTES);
  const overhead = Math.max(0, measureUtf8Bytes(JSON.stringify({ ...envelope, bundle: null })) - 4);
  if (overhead > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) return formatBackupPayloadTooLargeError(overhead, isEn, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
  const total = payloadBytes + overhead;
  return total > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES ? formatBackupPayloadTooLargeError(total, isEn, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) : null;
}

export const validateBackupForSaveAndRestore = (jsonContent: string, projectId: string, isEn: boolean): string | null =>
  validateBackupEnvelopeBudget(measureUtf8Bytes(jsonContent), {
    mode: 'overwrite_existing', targetProjectId: projectId.length >= 128 ? projectId : projectId.padEnd(128, '0'),
    title: 't'.repeat(256), activate: true,
  }, isEn);

export function handleDriveImportError(opts: {
  err: unknown; isEn: boolean; onUnauthorized: () => void;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
  onClose?: () => void; setError: (msg: string) => void; clearImporting: () => void;
}): void {
  const { err, isEn, onUnauthorized, onRequireModelSetup, onClose, setError, clearImporting } = opts;
  const anyErr = err as { status?: number; errorCode?: string; requiredSlot?: TaskModelSlot; message?: string; modelStatus?: ModelOnboardingStatus } | null;
  if (isModelNotConfiguredError(err) || anyErr?.status === 428 || anyErr?.errorCode === 'MODEL_NOT_CONFIGURED') {
    const requiredSlot: TaskModelSlot = isModelNotConfiguredError(err) ? err.requiredSlot : (anyErr?.requiredSlot ?? 'multimodal_ingest');
    const message = (err instanceof Error && err.message) || anyErr?.message || (isEn
      ? `Configure the "${requiredSlot}" model slot before extracting multimodal files.`
      : `请先配置 "${requiredSlot}" 模型槽位，再对多模态文件进行摘录提取。`);
    const modelStatus = isModelNotConfiguredError(err) ? err.modelStatus : anyErr?.modelStatus;
    clearImporting();
    if (onRequireModelSetup) {
      onRequireModelSetup({ requiredSlot, message, modelStatus });
      onClose?.();
      return;
    }
    setError(message);
    return;
  }
  if (err instanceof GoogleDriveApiError && err.status === 401) {
    clearExpiredDriveAccessToken();
    onUnauthorized();
  }
  setError(formatDriveApiError(err, isEn));
}

export function useDriveFileList(opts: {
  pageSize: number; isEn: boolean;
  setAuthSnap: (snap: DriveAuthSnapshot) => void; setError: (msg: string | null) => void;
  formatError?: (err: unknown, isEn: boolean) => string;
}) {
  const { pageSize, isEn, setAuthSnap, setError, formatError = formatDriveApiError } = opts;
  const [loadingFiles, setLoadingFiles] = useState(false), [loadingMore, setLoadingMore] = useState(false);
  const [files, setFiles] = useState<DriveFileItem[]>([]), [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState(''), [appliedSearch, setAppliedSearch] = useState('');
  const appliedSearchRef = useRef(''), listAbortRef = useRef<AbortController | null>(null);
  const listReqSeqRef = useRef(0), inFlightQueryRef = useRef<string | null>(null), loadingFilesRef = useRef(false);

  const abortListRequests = useCallback(() => {
    listAbortRef.current?.abort();
    listReqSeqRef.current += 1;
    loadingFilesRef.current = false;
    inFlightQueryRef.current = null;
    setLoadingFiles(false);
    setLoadingMore(false);
  }, []);

  const fetchPage = useCallback(async (query: string, pageToken?: string) => {
    const isMore = Boolean(pageToken);
    if (!isMore) {
      appliedSearchRef.current = query;
      listAbortRef.current?.abort();
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    const reqSeq = ++listReqSeqRef.current;

    if (isMore) setLoadingMore(true);
    else {
      inFlightQueryRef.current = query;
      loadingFilesRef.current = true;
      setLoadingFiles(true);
      setLoadingMore(false);
    }
    setError(null);

    try {
      const token = await getGoogleDriveAccessToken();
      if (controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
      if (!token) {
        setAuthSnap(getDriveAuthSnapshot());
        return;
      }
      const res = await listGoogleDriveFiles(token, { search: query, pageSize, ...(pageToken ? { pageToken } : {}), signal: controller.signal });
      if (controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
      if (isMore) setFiles((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        return [...prev, ...res.files.filter((i) => !seen.has(i.id))];
      });
      else setFiles(res.files);
      setNextPageToken(res.nextPageToken);
    } catch (err) {
      if (isAbortError(err, controller.signal) || reqSeq !== listReqSeqRef.current) return;
      if (err instanceof GoogleDriveApiError && err.status === 401) {
        clearExpiredDriveAccessToken();
        setAuthSnap(getDriveAuthSnapshot());
      }
      setError(formatError(err, isEn));
    } finally {
      if (reqSeq === listReqSeqRef.current) {
        if (isMore) setLoadingMore(false);
        else {
          loadingFilesRef.current = false;
          inFlightQueryRef.current = null;
          setLoadingFiles(false);
        }
      }
    }
  }, [formatError, isEn, pageSize, setAuthSnap, setError]);

  const refreshFiles = useCallback(async (query?: string) => {
    await fetchPage((query !== undefined ? query : appliedSearchRef.current).trim());
  }, [fetchPage]);

  const handleSearchSubmit = useCallback((e: FormEvent) => {
    e.preventDefault();
    const next = searchInput.trim();
    if (loadingFilesRef.current && inFlightQueryRef.current === next) return;
    appliedSearchRef.current = next;
    setAppliedSearch(next);
    setNextPageToken(null);
    listAbortRef.current?.abort();
    void refreshFiles(next);
  }, [refreshFiles, searchInput]);

  const handleLoadMore = useCallback(async () => {
    if (!nextPageToken || loadingFilesRef.current || loadingMore) return;
    await fetchPage(appliedSearchRef.current, nextPageToken);
  }, [fetchPage, loadingMore, nextPageToken]);

  const clearFiles = useCallback(() => {
    abortListRequests();
    setFiles([]);
    setNextPageToken(null);
  }, [abortListRequests]);

  return { loadingFiles, loadingMore, files, nextPageToken, searchInput, setSearchInput, appliedSearch, appliedSearchRef, refreshFiles, handleSearchSubmit, handleLoadMore, abortListRequests, clearFiles };
}

export function DriveSearchBar(props: {
  id: string; value: string; isEn: boolean; disabled?: boolean; loadingFiles: boolean;
  placeholder: string; inputPlaceholderCls?: string;
  onChange: (v: string) => void; onSubmit: (e: FormEvent) => void; onRefresh: () => void;
}) {
  return h('form', { onSubmit: props.onSubmit, className: 'flex items-center gap-2' },
    h('div', { className: 'relative flex-1 min-w-0' },
      h(Search, { className: 'w-3.5 h-3.5 text-[var(--ink-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none', 'aria-hidden': true }),
      h('label', { htmlFor: props.id, className: 'sr-only' }, props.isEn ? 'Search Google Drive files' : '搜索 Google Drive 文件'),
      h('input', {
        id: props.id, type: 'search', value: props.value, disabled: props.disabled,
        onChange: (e: { target: { value: string } }) => props.onChange(e.target.value),
        placeholder: props.placeholder,
        className: `${DRIVE_INPUT_CLS} pl-8.5 pr-3 text-[13px] ${props.inputPlaceholderCls ?? 'placeholder:text-[var(--ink-faint)]'}`,
      }),
    ),
    h('button', { type: 'submit', disabled: props.disabled, className: `min-h-[36px] px-3.5 text-[12.5px] ${DRIVE_BTN_SECONDARY}` }, props.isEn ? 'Search' : '搜索'),
    h('button', {
      type: 'button', disabled: props.loadingFiles || props.disabled, onClick: props.onRefresh,
      'aria-label': props.isEn ? 'Refresh Google Drive files' : '刷新 Google Drive 文件',
      className: DRIVE_BTN_ICON,
    }, h(RefreshCw, { className: `w-3.5 h-3.5 ${props.loadingFiles ? 'animate-spin' : ''}`, 'aria-hidden': true })),
  );
}

export function DriveFileListView(props: {
  isEn: boolean; files: DriveFileItem[]; loadingFiles: boolean; loadingMore: boolean;
  nextPageToken: string | null; appliedSearch: string; emptyLabel: string;
  loadMoreTestId: string; loadMoreLabel: string; maxHeightCls: string;
  importingFileId: string | null; actionsDisabled: boolean;
  onImport: (item: DriveFileItem) => void; onLoadMore: () => void;
  importLabel: (busy: boolean) => string; importBtnCls: string;
  formatMeta?: (item: DriveFileItem, plan: DriveImportPlan, canDownload: boolean) => string;
  importAriaLabel?: (item: DriveFileItem) => string;
  extraActions?: (item: DriveFileItem, canDownload: boolean) => ReactNode;
}) {
  const { isEn, files, loadingFiles, loadingMore, nextPageToken, appliedSearch } = props;
  if (loadingFiles && files.length === 0) {
    return h('div', { className: `rounded-[8px] border border-[var(--border)] bg-[var(--surface)] ${props.maxHeightCls} overflow-y-auto fn-scroll` },
      h('div', { className: 'p-6 text-center text-[12.5px] text-[var(--ink-muted)] flex items-center justify-center gap-2' },
        h(Loader2, { className: 'w-4 h-4 animate-spin', 'aria-hidden': true }),
        h('span', null, isEn ? 'Loading Google Drive files…' : '正在加载 Google Drive 文件…'),
      ),
    );
  }
  if (files.length === 0) {
    return h('div', { className: `rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 text-center text-[12.5px] text-[var(--ink-muted)]` },
      appliedSearch
        ? (isEn ? `No Google Drive files matched "${appliedSearch}".` : `未在 Google Drive 中找到与「${appliedSearch}」匹配的文件。`)
        : props.emptyLabel,
    );
  }
  return h('div', { className: `rounded-[8px] border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border-subtle)] ${props.maxHeightCls} overflow-y-auto fn-scroll` },
    ...files.map((item) => {
      const plan = resolveDriveImportPlan(item);
      const canDownload = item.capabilities?.canDownload !== false;
      const isImp = props.importingFileId === item.id;
      const meta = props.formatMeta
        ? props.formatMeta(item, plan, canDownload)
        : [isEn ? plan.badgeLabelEn : plan.badgeLabelZh, formatBytes(item.size), !canDownload ? (isEn ? 'Download restricted' : '限制下载') : null].filter(Boolean).join(' · ');
      return h('div', { key: item.id, className: 'p-3 flex items-center justify-between gap-3' },
        h('div', { className: 'flex items-center gap-2.5 min-w-0' },
          h(ModalityVisualIcon, { kind: plan.supported ? plan.modality : 'curation', size: 'sm', decorative: true }),
          h('div', { className: 'min-w-0' },
            h('div', { className: 'flex items-center gap-1.5' },
              h('p', { className: 'text-[13px] font-semibold text-[var(--ink)] truncate' }, item.name),
              item.webViewLink && h('a', {
                href: item.webViewLink, target: '_blank', rel: 'noopener noreferrer',
                'aria-label': isEn ? `Open '${item.name}' in Google Drive` : `在 Google Drive 打开「${item.name}」`,
                className: 'text-[var(--ink-muted)] hover:text-[var(--accent-text)] shrink-0',
              }, h(ExternalLink, { className: 'w-3 h-3', 'aria-hidden': true })),
            ),
            h('p', { className: 'text-[11px] text-[var(--ink-muted)] tabular-nums truncate' }, meta),
          ),
        ),
        h('div', { className: 'flex items-center gap-1.5 shrink-0' },
          props.extraActions?.(item, canDownload),
          h('button', {
            type: 'button', disabled: !plan.supported || !canDownload || props.actionsDisabled,
            onClick: () => props.onImport(item),
            title: !canDownload ? (isEn ? 'The owner restricted downloading this file.' : '文件所有者已限制下载此文件。') : undefined,
            'aria-label': props.importAriaLabel ? props.importAriaLabel(item) : (isEn ? `Import and extract '${item.name}'` : `导入并提取「${item.name}」`),
            className: `${props.importBtnCls} ${DRIVE_BTN_PRIMARY}`,
          },
            h(isImp ? Loader2 : UploadCloud, { className: `w-3.5 h-3.5 ${isImp ? 'animate-spin' : ''}`, 'aria-hidden': true }),
            h('span', null, props.importLabel(isImp)),
          ),
        ),
      );
    }),
    nextPageToken && h('div', { className: 'p-2.5 flex justify-center bg-[var(--rail-bg)]' },
      h('button', {
        type: 'button', 'data-testid': props.loadMoreTestId,
        disabled: loadingMore || loadingFiles || props.actionsDisabled,
        onClick: props.onLoadMore,
        className: `min-h-[32px] px-4 text-[12px] ${DRIVE_BTN_SECONDARY}`,
      },
        loadingMore && h(Loader2, { className: 'w-3.5 h-3.5 animate-spin', 'aria-hidden': true }),
        h('span', null, props.loadMoreLabel),
      ),
    ),
  );
}

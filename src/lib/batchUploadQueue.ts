import type { SourceModality } from '../domain/data';
import type { DuplicateSourceInfo, ModelOnboardingStatus, TaskModelSlot } from '../domain/apiTypes';
import { extractDuplicateSourceInfo, isModelNotConfiguredError } from '../api/client';

export const MAX_BATCH_UPLOAD_BYTES = 50 * 1024 * 1024;
export const SUPPORTED_UPLOAD_ACCEPT =
  '.pdf,.mp3,.wav,.m4a,.ogg,.jpg,.jpeg,.png,.webp,.mp4,.mov,.webm,.txt,.md';

export const MODALITY_MATCHERS: ReadonlyArray<{
  modality: SourceModality;
  exts: readonly string[];
  mimeExact?: string;
  mimePrefix: string;
}> = [
  { modality: 'document', exts: ['.pdf', '.txt', '.md'], mimeExact: 'application/pdf', mimePrefix: 'text/' },
  { modality: 'audio', exts: ['.mp3', '.wav', '.m4a', '.ogg'], mimePrefix: 'audio/' },
  { modality: 'image', exts: ['.jpg', '.jpeg', '.png', '.webp'], mimePrefix: 'image/' },
  { modality: 'video', exts: ['.mp4', '.mov', '.webm'], mimePrefix: 'video/' },
];

export type UploadFileValidationCode = 'unsupported_format' | 'empty_file' | 'file_too_large';
export type BatchQueueItemStatus = 'pending' | 'uploading' | 'duplicate' | 'succeeded' | 'skipped' | 'cancelled' | 'failed';
export type DuplicateConflictAction = 'skip' | 'replace' | 'keep_both' | 'cancel';

export interface BatchQueueItem {
  id: string;
  file: File;
  name: string;
  size: number;
  modality: SourceModality;
  status: BatchQueueItemStatus;
  error?: string | null;
  customTitle?: string | null;
  duplicateInfo?: DuplicateSourceInfo | null;
}

export interface BatchValidationError {
  id: string;
  name: string;
  size: number;
  code: UploadFileValidationCode;
  message: string;
}

export interface BatchQueueState {
  items: BatchQueueItem[];
  rejected: BatchValidationError[];
}

export interface BatchQueueSummary {
  total: number;
  pendingCount: number;
  uploadingCount: number;
  duplicateCount: number;
  succeededCount: number;
  skippedCount: number;
  cancelledCount: number;
  failedCount: number;
  rejectedCount: number;
  hasPending: boolean;
  hasFailed: boolean;
  hasCancelled: boolean;
  isUploading: boolean;
  allSucceeded: boolean;
}

export interface BatchRunProgress {
  currentIndex: number;
  totalInRun: number;
  currentItemId: string;
  currentFileName: string;
}

export interface ModelNotConfiguredInfo {
  requiredSlot: TaskModelSlot;
  message: string;
  modelStatus?: ModelOnboardingStatus;
}

export interface BatchRunResult {
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  duplicateCount: number;
  cancelledCount: number;
  cancelled: boolean;
  stoppedByModelNotConfigured: boolean;
  modelNotConfiguredInfo?: ModelNotConfiguredInfo;
  items: BatchQueueItem[];
}

let queueIdSeq = 0;

function defaultMakeId(prefix = 'uq'): string {
  queueIdSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${queueIdSeq}`;
}

export function inferModalityFromFile(file: Pick<File, 'name' | 'type'>): SourceModality | null {
  const lower = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();
  return (
    MODALITY_MATCHERS.find(
      (m) =>
        m.exts.some((e) => lower.endsWith(e)) ||
        (m.mimeExact && mime === m.mimeExact) ||
        mime.startsWith(m.mimePrefix),
    )?.modality ?? null
  );
}

export function formatUploadFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

export function suggestSourceTitleFromFilename(filename: string): string {
  return (filename || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
}

export function getValidationErrorMessage(code: UploadFileValidationCode, isEn: boolean): string {
  switch (code) {
    case 'unsupported_format':
      return isEn
        ? 'Unsupported file format. Supports PDF, audio, image, video, TXT, or MD.'
        : '不支持的文件格式，支持 PDF、音频、图片、视频、TXT 或 MD';
    case 'empty_file':
      return isEn
        ? 'File is empty (0 B) and cannot be imported.'
        : '文件为空（0 B），无法导入';
    case 'file_too_large':
      return isEn
        ? 'File exceeds the 50 MB size limit.'
        : '文件超过 50 MB 大小限制';
  }
}

export function validateUploadFile(
  file: Pick<File, 'name' | 'type' | 'size'>,
  isEn: boolean,
): { ok: true; modality: SourceModality } | { ok: false; code: UploadFileValidationCode; message: string } {
  const modality = inferModalityFromFile(file);
  if (!modality) {
    return { ok: false, code: 'unsupported_format', message: getValidationErrorMessage('unsupported_format', isEn) };
  }
  const size = Number.isFinite(file.size) ? file.size : 0;
  if (size <= 0) {
    return { ok: false, code: 'empty_file', message: getValidationErrorMessage('empty_file', isEn) };
  }
  if (size > MAX_BATCH_UPLOAD_BYTES) {
    return { ok: false, code: 'file_too_large', message: getValidationErrorMessage('file_too_large', isEn) };
  }
  return { ok: true, modality };
}

export function createEmptyBatchQueueState(): BatchQueueState {
  return { items: [], rejected: [] };
}

export function enqueueFiles(
  state: BatchQueueState,
  files: ReadonlyArray<File>,
  isEn: boolean,
  makeId: () => string = () => defaultMakeId('uq'),
): BatchQueueState {
  if (!files.length) return state;
  const nextItems = [...state.items];
  const nextRejected = [...state.rejected];
  // Only dedupe exact same File object reference in active queue so distinct File instances
  // that share name/size/lastModified (different contents) are NEVER silently swallowed.
  const seenFileRefs = new Set<File>(
    nextItems
      .filter((it) => it.status === 'pending' || it.status === 'uploading' || it.status === 'duplicate')
      .map((it) => it.file),
  );
  const seenRejected = new Set(nextRejected.map((r) => `${r.name}::${r.size}::${r.code}`));

  for (const file of files) {
    const check = validateUploadFile(file, isEn);
    if (!check.ok) {
      const rKey = `${file.name}::${file.size}::${check.code}`;
      if (!seenRejected.has(rKey)) {
        seenRejected.add(rKey);
        nextRejected.push({
          id: makeId(),
          name: file.name || (isEn ? 'Unnamed file' : '未命名文件'),
          size: Number.isFinite(file.size) ? Math.max(0, file.size) : 0,
          code: check.code,
          message: check.message,
        });
      }
      continue;
    }
    if (seenFileRefs.has(file)) continue;
    seenFileRefs.add(file);
    nextItems.push({
      id: makeId(),
      file,
      name: file.name,
      size: file.size,
      modality: check.modality,
      status: 'pending',
      error: null,
      duplicateInfo: null,
    });
  }
  return { items: nextItems, rejected: nextRejected };
}

export function updateQueueItem(
  state: BatchQueueState,
  id: string,
  patch: Partial<Pick<BatchQueueItem, 'status' | 'error' | 'customTitle' | 'duplicateInfo'>>,
): BatchQueueState {
  return {
    ...state,
    items: state.items.map((it) => (it.id === id ? { ...it, ...patch } : it)),
  };
}

export function removeQueueItem(state: BatchQueueState, id: string): BatchQueueState {
  const target = state.items.find((it) => it.id === id);
  if (!target || target.status === 'uploading') return state;
  return { ...state, items: state.items.filter((it) => it.id !== id) };
}

export function dismissRejectedItem(state: BatchQueueState, id: string): BatchQueueState {
  return { ...state, rejected: state.rejected.filter((r) => r.id !== id) };
}

export function clearRejectedItems(state: BatchQueueState): BatchQueueState {
  if (state.rejected.length === 0) return state;
  return { ...state, rejected: [] };
}

export function resetFailedItemsToPending(state: BatchQueueState, itemId?: string): BatchQueueState {
  return {
    ...state,
    items: state.items.map((it) => {
      if (it.status !== 'failed') return it;
      if (itemId && it.id !== itemId) return it;
      return { ...it, status: 'pending', error: null, duplicateInfo: null };
    }),
  };
}

export function resetCancelledItemsToPending(state: BatchQueueState, itemId?: string): BatchQueueState {
  return {
    ...state,
    items: state.items.map((it) => {
      if (it.status !== 'cancelled') return it;
      if (itemId && it.id !== itemId) return it;
      return { ...it, status: 'pending', error: null, duplicateInfo: null };
    }),
  };
}

export function summarizeBatchQueue(state: BatchQueueState): BatchQueueSummary {
  let pendingCount = 0;
  let uploadingCount = 0;
  let duplicateCount = 0;
  let succeededCount = 0;
  let skippedCount = 0;
  let cancelledCount = 0;
  let failedCount = 0;
  for (const it of state.items) {
    if (it.status === 'pending') pendingCount += 1;
    else if (it.status === 'uploading') uploadingCount += 1;
    else if (it.status === 'duplicate') duplicateCount += 1;
    else if (it.status === 'succeeded') succeededCount += 1;
    else if (it.status === 'skipped') skippedCount += 1;
    else if (it.status === 'cancelled') cancelledCount += 1;
    else if (it.status === 'failed') failedCount += 1;
  }
  const total = state.items.length;
  const rejectedCount = state.rejected.length;
  return {
    total,
    pendingCount,
    uploadingCount,
    duplicateCount,
    succeededCount,
    skippedCount,
    cancelledCount,
    failedCount,
    rejectedCount,
    hasPending: pendingCount > 0,
    hasFailed: failedCount > 0,
    hasCancelled: cancelledCount > 0,
    isUploading: uploadingCount > 0,
    allSucceeded:
      total > 0 &&
      succeededCount === total &&
      pendingCount === 0 &&
      uploadingCount === 0 &&
      duplicateCount === 0 &&
      skippedCount === 0 &&
      cancelledCount === 0 &&
      failedCount === 0 &&
      rejectedCount === 0,
  };
}

export function extractModelNotConfiguredInfo(err: unknown, isEn: boolean): ModelNotConfiguredInfo | null {
  const ae = err as {
    status?: number;
    errorCode?: string;
    requiredSlot?: TaskModelSlot;
    message?: string;
    modelStatus?: ModelOnboardingStatus;
  } | null;
  if (!isModelNotConfiguredError(err) && ae?.status !== 428 && ae?.errorCode !== 'MODEL_NOT_CONFIGURED') {
    return null;
  }
  const requiredSlot: TaskModelSlot = isModelNotConfiguredError(err)
    ? err.requiredSlot
    : (ae?.requiredSlot ?? 'multimodal_ingest');
  const message =
    (err instanceof Error && err.message) ||
    ae?.message ||
    (isEn
      ? `Model slot "${requiredSlot}" needs an active host CLI or provider binding for this action.`
      : `此操作需要为 "${requiredSlot}" 模型槽位绑定本机 CLI 或模型接口。`);
  return {
    requiredSlot,
    message,
    modelStatus: isModelNotConfiguredError(err) ? err.modelStatus : ae?.modelStatus,
  };
}

function defaultFormatError(err: unknown, isEn: boolean): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return isEn ? 'Failed to upload and extract file.' : '上传并提取文件失败。';
}

export interface RunBatchUploadQueueOptions {
  items: ReadonlyArray<BatchQueueItem>;
  isEn: boolean;
  singleCustomTitle?: string;
  signal?: AbortSignal;
  checkDuplicate?: (
    file: File,
    opts?: { signal?: AbortSignal },
  ) => Promise<DuplicateSourceInfo | null>;
  uploadFile: (
    file: File,
    customTitle?: string,
    opts?: { signal?: AbortSignal; duplicatePolicy?: 'replace' | 'keep_both' },
  ) => Promise<void>;
  onItemStatusChange?: (
    id: string,
    patch: Partial<Pick<BatchQueueItem, 'status' | 'error' | 'duplicateInfo'>>,
  ) => void;
  onDuplicateConflict?: (
    item: BatchQueueItem,
    info: DuplicateSourceInfo,
  ) => Promise<DuplicateConflictAction>;
  onProgress?: (progress: BatchRunProgress | null) => void;
  isCancelled?: () => boolean;
  getCurrentItems?: () => ReadonlyArray<BatchQueueItem>;
  targetItemIds?: ReadonlySet<string> | ReadonlyArray<string>;
}

const isAbortLikeError = (err: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError');

/**
 * Executes pending items sequentially (`concurrency = 1`) to serialize PGlite writes
 * and report deterministic per-file progress (1 / N, 2 / N, ...).
 * Supports cooperative/abort cancellation, 409 DUPLICATE_SOURCE resolution callbacks,
 * continues past individual file failures, and halts cleanly on 428 MODEL_NOT_CONFIGURED.
 */
export async function runBatchUploadQueue(options: RunBatchUploadQueueOptions): Promise<BatchRunResult> {
  const {
    items,
    isEn,
    singleCustomTitle,
    signal,
    checkDuplicate,
    uploadFile,
    onItemStatusChange,
    onDuplicateConflict,
    onProgress,
    isCancelled,
    getCurrentItems,
    targetItemIds,
  } = options;
  const targetIdSet = targetItemIds
    ? (targetItemIds instanceof Set ? targetItemIds : new Set(targetItemIds))
    : null;
  const working = items.map((it) => ({ ...it }));
  const pendingIndices = working
    .map((it, idx) => (it.status === 'pending' && (!targetIdSet || targetIdSet.has(it.id)) ? idx : -1))
    .filter((idx) => idx >= 0);

  const totalInitial = pendingIndices.length;
  const useSingleTitle = working.length === 1 && typeof singleCustomTitle === 'string' && singleCustomTitle.trim().length > 0;

  let succeededCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let duplicateCount = 0;
  let cancelledCount = 0;
  let cancelled = false;
  let stoppedByModelNotConfigured = false;
  let modelNotConfiguredInfo: ModelNotConfiguredInfo | undefined;
  let attemptedInRun = 0;

  const countLiveRemainingPending = (fromRunPos: number): number => {
    let count = 0;
    for (let pos = fromRunPos; pos < totalInitial; pos += 1) {
      const candidate = working[pendingIndices[pos]!];
      if (!candidate) continue;
      if (getCurrentItems) {
        const live = getCurrentItems().find((it) => it.id === candidate.id);
        if (live && live.status === 'pending') count += 1;
      } else if (candidate.status === 'pending') {
        count += 1;
      }
    }
    return count;
  };

  for (let runPos = 0; runPos < totalInitial; runPos += 1) {
    if (signal?.aborted || isCancelled?.()) {
      cancelled = true;
      cancelledCount = countLiveRemainingPending(runPos);
      break;
    }
    const idx = pendingIndices[runPos]!;
    const item = working[idx]!;
    if (getCurrentItems) {
      const live = getCurrentItems().find((it) => it.id === item.id);
      if (!live || live.status !== 'pending') {
        skippedCount += 1;
        continue;
      }
    }
    const itemCustomTitle =
      typeof item.customTitle === 'string' && item.customTitle.trim().length > 0
        ? item.customTitle.trim()
        : null;
    const customTitle = itemCustomTitle
      ?? (useSingleTitle
        ? singleCustomTitle!.trim()
        : (suggestSourceTitleFromFilename(item.name) || undefined));

    const remainingAfter = countLiveRemainingPending(runPos + 1);
    attemptedInRun += 1;

    item.status = 'uploading';
    item.error = null;
    item.duplicateInfo = null;
    onItemStatusChange?.(item.id, { status: 'uploading', error: null, duplicateInfo: null });
    onProgress?.({
      currentIndex: attemptedInRun,
      totalInRun: attemptedInRun + remainingAfter,
      currentItemId: item.id,
      currentFileName: item.name,
    });

    let duplicatePolicy: 'replace' | 'keep_both' | undefined;
    let skipUpload = false;

    if (checkDuplicate) {
      let preDup: DuplicateSourceInfo | null = null;
      try {
        preDup = await checkDuplicate(item.file, { signal });
      } catch (err: unknown) {
        if (isAbortLikeError(err, signal)) {
          item.status = 'cancelled';
          item.error = null;
          onItemStatusChange?.(item.id, { status: 'cancelled', error: null });
          cancelled = true;
          cancelledCount = 1 + countLiveRemainingPending(runPos + 1);
          break;
        }
        // Non-abort pre-check error gracefully falls back to normal upload (server 409 check).
        preDup = null;
      }
      if (signal?.aborted || isCancelled?.()) {
        item.status = 'cancelled';
        item.error = null;
        onItemStatusChange?.(item.id, { status: 'cancelled', error: null });
        cancelled = true;
        cancelledCount = 1 + countLiveRemainingPending(runPos + 1);
        break;
      }
      if (preDup && onDuplicateConflict) {
        item.duplicateInfo = preDup;
        item.status = 'duplicate';
        item.error = null;
        onItemStatusChange?.(item.id, { status: 'duplicate', error: null, duplicateInfo: preDup });
        const decision = await onDuplicateConflict({ ...item }, preDup);
        if (decision === 'cancel' || signal?.aborted || isCancelled?.()) {
          item.status = 'cancelled';
          item.error = null;
          onItemStatusChange?.(item.id, { status: 'cancelled', error: null, duplicateInfo: preDup });
          cancelled = true;
          cancelledCount = 1 + countLiveRemainingPending(runPos + 1);
          break;
        }
        if (decision === 'skip') {
          item.status = 'skipped';
          item.error = null;
          duplicateCount += 1;
          skippedCount += 1;
          onItemStatusChange?.(item.id, { status: 'skipped', error: null, duplicateInfo: preDup });
          skipUpload = true;
        } else {
          if (getCurrentItems) {
            const live = getCurrentItems().find((it) => it.id === item.id);
            if (!live) {
              skippedCount += 1;
              skipUpload = true;
            }
          }
          if (!skipUpload) {
            duplicatePolicy = decision;
            item.status = 'uploading';
            item.error = null;
            item.duplicateInfo = null;
            onItemStatusChange?.(item.id, { status: 'uploading', error: null, duplicateInfo: null });
          }
        }
      }
    }

    if (skipUpload) {
      continue;
    }

    let doneWithItem = false;

    while (!doneWithItem) {
      try {
        await uploadFile(item.file, customTitle, { signal, duplicatePolicy });
        item.status = 'succeeded';
        item.error = null;
        item.duplicateInfo = null;
        succeededCount += 1;
        onItemStatusChange?.(item.id, { status: 'succeeded', error: null, duplicateInfo: null });
        doneWithItem = true;
      } catch (err: unknown) {
        if (isAbortLikeError(err, signal)) {
          item.status = 'cancelled';
          item.error = null;
          onItemStatusChange?.(item.id, { status: 'cancelled', error: null });
          cancelled = true;
          cancelledCount = 1 + countLiveRemainingPending(runPos + 1);
          doneWithItem = true;
          break;
        }
        const mnc = extractModelNotConfiguredInfo(err, isEn);
        if (mnc) {
          // Restore interrupted item to pending so it can be resumed after engine setup
          item.status = 'pending';
          item.error = null;
          onItemStatusChange?.(item.id, { status: 'pending', error: null });
          stoppedByModelNotConfigured = true;
          modelNotConfiguredInfo = mnc;
          skippedCount += 1 + countLiveRemainingPending(runPos + 1);
          doneWithItem = true;
          break;
        }
        const dupInfo = extractDuplicateSourceInfo(err);
        if (dupInfo) {
          item.duplicateInfo = dupInfo;
          if (!onDuplicateConflict) {
            const message = defaultFormatError(err, isEn);
            item.status = 'duplicate';
            item.error = message;
            duplicateCount += 1;
            onItemStatusChange?.(item.id, { status: 'duplicate', error: message, duplicateInfo: dupInfo });
            doneWithItem = true;
            break;
          }
          item.status = 'duplicate';
          item.error = null;
          onItemStatusChange?.(item.id, { status: 'duplicate', error: null, duplicateInfo: dupInfo });
          const action = await onDuplicateConflict({ ...item }, dupInfo);
          if (action === 'cancel' || signal?.aborted || isCancelled?.()) {
            item.status = 'cancelled';
            item.error = null;
            onItemStatusChange?.(item.id, { status: 'cancelled', error: null, duplicateInfo: dupInfo });
            cancelled = true;
            cancelledCount = 1 + countLiveRemainingPending(runPos + 1);
            doneWithItem = true;
            break;
          }
          if (action === 'skip') {
            item.status = 'skipped';
            item.error = null;
            duplicateCount += 1;
            skippedCount += 1;
            onItemStatusChange?.(item.id, { status: 'skipped', error: null, duplicateInfo: dupInfo });
            doneWithItem = true;
            break;
          }
          // User chose 'replace' or 'keep_both' -> re-attempt upload with policy
          if (getCurrentItems) {
            const live = getCurrentItems().find((it) => it.id === item.id);
            if (!live) {
              skippedCount += 1;
              doneWithItem = true;
              break;
            }
          }
          duplicatePolicy = action;
          item.status = 'uploading';
          item.error = null;
          item.duplicateInfo = null;
          onItemStatusChange?.(item.id, { status: 'uploading', error: null, duplicateInfo: null });
          continue;
        }
        const message = defaultFormatError(err, isEn);
        item.status = 'failed';
        item.error = message;
        failedCount += 1;
        onItemStatusChange?.(item.id, { status: 'failed', error: message });
        doneWithItem = true;
      }
    }

    if (cancelled || stoppedByModelNotConfigured) {
      break;
    }
  }

  onProgress?.(null);

  return {
    succeededCount,
    failedCount,
    skippedCount,
    duplicateCount,
    cancelledCount,
    cancelled,
    stoppedByModelNotConfigured,
    modelNotConfiguredInfo,
    items: working,
  };
}

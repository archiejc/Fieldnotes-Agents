import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Ban, Check, CheckCircle2, Copy, Loader2, Plus, RotateCcw, Square, UploadCloud, X } from 'lucide-react';
import type { ProjectSource, SourceModality } from '../domain/data';
import type { DuplicateSourceInfo, ModelOnboardingStatus, ParserServiceStatus, TaskModelSlot } from '../domain/apiTypes';
import { case04TemplateId } from '../domain/case04Ids';
import { getStagedPresetSourcesForLocale } from '../domain/case04En';
import { getModalitySingularLabel, useLocale } from '../domain/i18n';
import {
  SUPPORTED_UPLOAD_ACCEPT,
  clearRejectedItems,
  createEmptyBatchQueueState,
  dismissRejectedItem,
  enqueueFiles,
  extractModelNotConfiguredInfo,
  formatUploadFileSize,
  inferModalityFromFile,
  removeQueueItem,
  resetCancelledItemsToPending,
  resetFailedItemsToPending,
  runBatchUploadQueue,
  suggestSourceTitleFromFilename,
  summarizeBatchQueue,
  updateQueueItem,
  type BatchQueueItem,
  type BatchQueueState,
  type BatchRunProgress,
  type DuplicateConflictAction,
} from '../lib/batchUploadQueue';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { GoogleDriveSourceTab } from './GoogleDriveSourceTab';
import { CLS_DISABLED, CLS_SM_RAIL, errMessage } from './setupSharedUi';

export { inferModalityFromFile };

export type AddSourceTabId = 'upload' | 'drive' | 'custom' | 'presets';
export interface ModelSetupRedirectInfo { requiredSlot: TaskModelSlot; message: string; modelStatus?: ModelOnboardingStatus }
export interface UploadParsingBadgeInfo {
  mode: string; isGuaranteedOffline: boolean; mayUseRemoteModel: boolean;
  tone: 'offline_safe' | 'remote_or_vision' | 'neutral'; text: string;
}
export interface AddSourceModalProps {
  open: boolean; existingSources: ProjectSource[]; projectId?: string; isCase04Seed?: boolean;
  initialTab?: AddSourceTabId; defaultUploading?: boolean; parserStatus?: ParserServiceStatus | null;
  modelStatus?: ModelOnboardingStatus | null;
  initialFiles?: ReadonlyArray<File> | null;
  autoStartUpload?: boolean;
  onInitialFilesConsumed?: () => void;
  onClose: () => void;
  onCheckDuplicate?: (file: File, opts?: { signal?: AbortSignal }) => Promise<DuplicateSourceInfo | null>;
  onUploadFile?: (
    file: File,
    customTitle?: string,
    options?: { keepModalOpen?: boolean; signal?: AbortSignal; duplicatePolicy?: 'replace' | 'keep_both' },
  ) => Promise<void>;
  onAddPreset: (presetId: string) => void | Promise<void>;
  onAddCustom: (title: string, modality: SourceModality, content: string) => (string | null) | Promise<string | null>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
}

const MODALITY_OPTIONS: ReadonlyArray<{ value: SourceModality; zh: string; en: string }> = [
  { value: 'document', zh: '文档（.pdf / .txt）', en: 'Document (.pdf / .txt)' },
  { value: 'audio', zh: '音频（.mp3）', en: 'Audio (.mp3)' },
  { value: 'image', zh: '照片（.jpg）', en: 'Photo (.jpg)' },
  { value: 'video', zh: '视频（.mp4）', en: 'Video (.mp4)' },
];
const TABS: ReadonlyArray<{ id: AddSourceTabId; zh: string; en: string; presetOnly?: boolean }> = [
  { id: 'upload', zh: '上传文件', en: 'Upload File' },
  { id: 'drive', zh: 'Google Drive', en: 'Google Drive' },
  { id: 'custom', zh: '粘贴笔记', en: 'Paste Note' },
  { id: 'presets', zh: '示例资料', en: 'Sample sources', presetOnly: true },
];
const REMOTE_BADGE_MAP: Record<string, readonly [string, string]> = {
  pp_structure_v3_remote: ['上传解析路线：PP-StructureV3 远程服务 · 将调用远端版面解析', 'Upload route: PP-StructureV3 Remote · Uses remote parser service'],
  host_cli_vision: ['上传解析路线：宿主机 CLI 视觉 · 将调用已配置的视觉助手', 'Upload route: Host CLI Vision · Uses configured host vision assistant'],
};
const C_INP = 'w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]';
const C_CANCEL = `min-h-[36px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[13px] font-medium text-[var(--ink-secondary)] ${CLS_DISABLED} cursor-pointer`;
const C_SEC_ACCENT = `min-h-[32px] px-3 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 text-[12px] font-semibold text-[var(--accent-text)] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${CLS_DISABLED}`;
const C_SEC_DANGER = `min-h-[30px] px-2.5 rounded-[6px] border border-[var(--danger-border)] bg-[var(--surface)] hover:bg-[var(--danger-tint)] text-[12px] font-semibold text-[var(--danger-text)] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${CLS_DISABLED}`;
const C_SEC_NEUTRAL = `min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${CLS_DISABLED}`;
const C_PRIM = `min-h-[36px] px-5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:border ${CLS_DISABLED} text-[13px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer`;
const C_DLG = 'relative z-10 w-full sm:max-w-xl max-h-[90dvh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-4 shadow-[var(--shadow-modal)]';

function isLoopbackEndpointUrl(endpoint: string | null | undefined): boolean {
  if (!endpoint) return false;
  try {
    const h = new URL(endpoint).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

const mkBadge = (mode: string, isGuaranteedOffline: boolean, mayUseRemoteModel: boolean, tone: UploadParsingBadgeInfo['tone'], text: string): UploadParsingBadgeInfo =>
  ({ mode, isGuaranteedOffline, mayUseRemoteModel, tone, text });

export function resolveUploadParsingBadgeInfo(
  parserStatus: ParserServiceStatus | null | undefined,
  modelStatus: ModelOnboardingStatus | null | undefined,
  isEn: boolean,
): UploadParsingBadgeInfo {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const eff = parserStatus ?? modelStatus?.parserService ?? null;
  const planned = eff?.plannedRoute;
  if (planned) {
    const label = planned.label?.trim() || eff?.mode || 'Local Parser';
    const r = planned.reason?.trim() || '';
    const suf = r ? (isEn ? ` (${r})` : `（${r}）`) : '';
    if (planned.isGuaranteedOffline === true) {
      return mkBadge(planned.mode, true, Boolean(planned.mayUseRemoteModel), 'offline_safe', t(`本地离线解析 · ${label}${suf}`, `Local offline parsing · ${label}${suf}`));
    }
    if (planned.mayUseRemoteModel) {
      return mkBadge(
        planned.mode, false, true, 'remote_or_vision',
        t(`上传解析路线：${label} · 可能调用已配置的多模态/远程模型${suf}`, `Upload route: ${label} · May use configured remote/vision model${suf}`),
      );
    }
    return mkBadge(planned.mode, false, false, 'neutral', t(`上传解析路线：${label}${suf}`, `Upload route: ${label}${suf}`));
  }
  const mm = modelStatus?.slots?.multimodal_ingest;
  const hasExt = Boolean(mm?.configured && ['gemini_api', 'vertex_adc', 'openai_compatible'].includes(mm.providerKind ?? ''));
  if (eff) {
    const rp = REMOTE_BADGE_MAP[eff.mode];
    if (rp) return mkBadge(eff.mode, false, true, 'remote_or_vision', t(rp[0], rp[1]));
    if (eff.mode === 'local_vlm_openai') {
      const loc = isLoopbackEndpointUrl(eff.endpoint) && !hasExt;
      return mkBadge(eff.mode, loc, !loc, loc ? 'offline_safe' : 'remote_or_vision', loc
        ? t('本地离线解析 · 本机视觉模型', 'Local offline parsing · Local VLM')
        : t('上传解析路线：视觉模型 · 可能调用远程或已配置的视觉接口', 'Upload route: Vision Model · May call remote or configured vision endpoint'));
    }
    const label = eff.mode === 'pp_structure_v3_gpu' ? 'PP-StructureV3 GPU' : eff.mode === 'pp_structure_v3_docker' ? 'PP-StructureV3 Docker' : t('内置本地解析', 'Built-in Local Parser');
    return hasExt
      ? mkBadge(eff.mode, false, true, 'remote_or_vision', t(`上传解析路线：${label} + 已配置的${mm?.providerLabel || '视觉'}模型协同`, `Upload route: ${label} + configured ${mm?.providerLabel || 'vision'} model`))
      : mkBadge(eff.mode, true, false, 'offline_safe', t(`本地离线解析 · ${label}`, `Local offline parsing · ${label}`));
  }
  if (hasExt && mm) {
    return mkBadge(
      'hybrid_configured', false, true, 'remote_or_vision',
      t(`上传解析路线：${mm.providerLabel || '已配置视觉模型'}（含本地版面保底）`, `Upload route: ${mm.providerLabel || 'Configured vision model'} with local layout fallback`),
    );
  }
  if (modelStatus) {
    return mkBadge(
      'builtin_local', true, false, 'offline_safe',
      t('本地离线解析 · PP-StructureV3 Docker 或内置本地版面解析', 'Local offline parsing · PP-StructureV3 Docker or built-in local layout parser'),
    );
  }
  return mkBadge(
    'auto', false, false, 'neutral',
    t('本地版面解析（PP-StructureV3 Docker 或内置保底解析）· 若已配置视觉模型将按需协同', 'Local layout parser (PP-StructureV3 Docker or built-in fallback) · Uses configured vision model if enabled'),
  );
}

export function AddSourceModal({
  open, existingSources, projectId, isCase04Seed, initialTab, defaultUploading = false,
  parserStatus = null, modelStatus = null, initialFiles = null, autoStartUpload = false,
  onInitialFilesConsumed, onClose, onCheckDuplicate, onUploadFile, onAddPreset, onAddCustom, onRequireModelSetup,
}: AddSourceModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const showPresets = isCase04Seed !== false;
  const presets = getStagedPresetSourcesForLocale(locale);
  const badge = resolveUploadParsingBadgeInfo(parserStatus, modelStatus, isEn);

  const [tab, setTab] = useState<AddSourceTabId>(initialTab ?? 'upload');
  const [queue, setQueue] = useState<BatchQueueState>(() => createEmptyBatchQueueState());
  const [uploadTitle, setUploadTitle] = useState('');
  const [preservedDraftNotice, setPreservedDraftNotice] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(defaultUploading);
  const [runProgress, setRunProgress] = useState<BatchRunProgress | null>(null);
  const [activeDuplicate, setActiveDuplicate] = useState<{ itemId: string; fileName: string; info: DuplicateSourceInfo } | null>(null);
  const [cancelledSummary, setCancelledSummary] = useState<{ remaining: number; succeeded: number } | null>(null);
  const [driveImporting, setDriveImporting] = useState(false);
  const [submittingNote, setSubmittingNote] = useState(false);
  const [addingPresetId, setAddingPresetId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [modality, setModality] = useState<SourceModality>('document');
  const [content, setContent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const queueRef = useRef<BatchQueueState>(queue);
  const uploadTitleRef = useRef(uploadTitle);
  const runningRef = useRef(false);
  const mountedRef = useRef(true);
  const preserveDraftOnCloseRef = useRef(false);
  const lastProjectIdRef = useRef<string | undefined>(projectId);
  const abortControllerRef = useRef<AbortController | null>(null);
  const pendingDuplicateResolverRef = useRef<((action: DuplicateConflictAction) => void) | null>(null);
  queueRef.current = queue;
  uploadTitleRef.current = uploadTitle;

  const cancelActiveRun = () => {
    if (pendingDuplicateResolverRef.current) {
      const resolve = pendingDuplicateResolverRef.current;
      pendingDuplicateResolverRef.current = null;
      if (mountedRef.current) setActiveDuplicate(null);
      resolve('cancel');
    }
    abortControllerRef.current?.abort();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelActiveRun();
    };
  }, []);

  const updateQueueState = (updater: (prev: BatchQueueState) => BatchQueueState) => {
    const next = updater(queueRef.current);
    queueRef.current = next;
    setQueue(next);
  };

  const stampSingleDraftTitle = (state: BatchQueueState, rawTitle: string): BatchQueueState => {
    const trimmed = rawTitle.trim();
    if (state.items.length === 1 && trimmed && !state.items[0]!.customTitle?.trim()) {
      return updateQueueItem(state, state.items[0]!.id, { customTitle: trimmed });
    }
    return state;
  };

  const resetDraftState = () => {
    cancelActiveRun();
    preserveDraftOnCloseRef.current = false;
    dragDepthRef.current = 0;
    setDragOver(false);
    setRunProgress(null);
    setActiveDuplicate(null);
    setCancelledSummary(null);
    setError(null);
    setPreservedDraftNotice(false);
    setUploadTitle('');
    uploadTitleRef.current = '';
    setUploading(defaultUploading);
    const empty = createEmptyBatchQueueState();
    queueRef.current = empty;
    setQueue(empty);
    if (initialTab) setTab(initialTab);
  };

  const handleExplicitClose = () => {
    cancelActiveRun();
    preserveDraftOnCloseRef.current = false;
    onClose();
  };

  useEffect(() => {
    if (lastProjectIdRef.current !== projectId) {
      lastProjectIdRef.current = projectId;
      resetDraftState();
    }
  }, [projectId, defaultUploading, initialTab]);

  useEffect(() => {
    if (!open) {
      dragDepthRef.current = 0;
      setDragOver(false);
      setRunProgress(null);
      setActiveDuplicate(null);
      setError(null);
      if (!runningRef.current && !preserveDraftOnCloseRef.current) {
        setCancelledSummary(null);
        setPreservedDraftNotice(false);
        setUploadTitle('');
        uploadTitleRef.current = '';
        setUploading(defaultUploading);
        const empty = createEmptyBatchQueueState();
        queueRef.current = empty;
        setQueue(empty);
        if (initialTab) setTab(initialTab);
      }
    } else {
      preserveDraftOnCloseRef.current = false;
    }
  }, [open, defaultUploading, initialTab]);

  const executeBatch = async (
    itemsSnapshot: ReadonlyArray<BatchQueueItem>,
    targetIds?: ReadonlySet<string>,
  ) => {
    if (runningRef.current) return;
    if (!onUploadFile) {
      setError(t('文件上传通道尚未就绪。', 'Upload channel is not ready yet.'));
      return;
    }
    const pendingItems = itemsSnapshot.filter(
      (it) => it.status === 'pending' && (!targetIds || targetIds.has(it.id)),
    );
    if (pendingItems.length === 0) {
      setError(t('请先选择或拖拽至少一份有效文件。', 'Select or drop at least one valid file first.'));
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    runningRef.current = true;
    setUploading(true);
    setError(null);
    setActiveDuplicate(null);
    setCancelledSummary(null);
    const singleTitle = itemsSnapshot.length === 1 ? uploadTitleRef.current : undefined;

    try {
      const result = await runBatchUploadQueue({
        items: itemsSnapshot,
        isEn,
        singleCustomTitle: singleTitle,
        targetItemIds: targetIds,
        signal: controller.signal,
        getCurrentItems: () => queueRef.current.items,
        checkDuplicate: onCheckDuplicate
          ? (file, opts) => onCheckDuplicate(file, { signal: opts?.signal })
          : undefined,
        uploadFile: (file, customTitle, opts) =>
          onUploadFile(file, customTitle, {
            keepModalOpen: true,
            signal: opts?.signal,
            duplicatePolicy: opts?.duplicatePolicy,
          }),
        onItemStatusChange: (id, patch) => {
          if (!mountedRef.current) return;
          updateQueueState((prev) => updateQueueItem(prev, id, patch));
        },
        onDuplicateConflict: (item, info) =>
          new Promise<DuplicateConflictAction>((resolve) => {
            if (!mountedRef.current || controller.signal.aborted) {
              resolve('cancel');
              return;
            }
            setActiveDuplicate({ itemId: item.id, fileName: item.name, info });
            pendingDuplicateResolverRef.current = (choice) => {
              pendingDuplicateResolverRef.current = null;
              if (mountedRef.current) setActiveDuplicate(null);
              resolve(choice);
            };
          }),
        onProgress: (prog) => {
          if (!mountedRef.current) return;
          setRunProgress(prog);
        },
        isCancelled: () => !mountedRef.current || controller.signal.aborted,
      });

      if (!mountedRef.current) return;

      if (result.cancelled) {
        setCancelledSummary({ remaining: result.cancelledCount, succeeded: result.succeededCount });
        return;
      }

      if (result.stoppedByModelNotConfigured && result.modelNotConfiguredInfo) {
        const mnc = result.modelNotConfiguredInfo;
        setUploading(false);
        setRunProgress(null);
        if (onRequireModelSetup) {
          preserveDraftOnCloseRef.current = true;
          onRequireModelSetup(mnc);
          onClose();
          return;
        }
        setError(mnc.message);
        return;
      }

      if (result.succeededCount > 0 && itemsSnapshot.length === 1) {
        setUploadTitle('');
        uploadTitleRef.current = '';
      }

      const finalSummary = summarizeBatchQueue(queueRef.current);
      if (finalSummary.allSucceeded) {
        preserveDraftOnCloseRef.current = false;
        setPreservedDraftNotice(false);
        setCancelledSummary(null);
        const empty = createEmptyBatchQueueState();
        queueRef.current = empty;
        setQueue(empty);
        setUploadTitle('');
        uploadTitleRef.current = '';
        setError(null);
        onClose();
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      if ((err as { name?: string } | null)?.name === 'AbortError' || controller.signal.aborted) {
        const sum = summarizeBatchQueue(queueRef.current);
        setCancelledSummary({ remaining: sum.pendingCount + sum.cancelledCount, succeeded: sum.succeededCount });
        return;
      }
      const mnc = extractModelNotConfiguredInfo(err, isEn);
      if (mnc) {
        setUploading(false);
        setRunProgress(null);
        if (onRequireModelSetup) {
          preserveDraftOnCloseRef.current = true;
          onRequireModelSetup(mnc);
          onClose();
          return;
        }
        setError(mnc.message);
        return;
      }
      setError(errMessage(err, t('上传并提取文件失败。', 'Failed to upload and extract file.')));
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      pendingDuplicateResolverRef.current = null;
      runningRef.current = false;
      if (mountedRef.current) {
        setUploading(false);
        setRunProgress(null);
        setActiveDuplicate(null);
      }
    }
  };

  useEffect(() => {
    if (!open || !initialFiles || initialFiles.length === 0) return;
    setTab('upload');
    setError(null);
    const prevItems = queueRef.current.items;
    const hadExistingDraft = prevItems.length > 0;
    const existingIds = new Set(prevItems.map((it) => it.id));
    const baseQueue = stampSingleDraftTitle(queueRef.current, uploadTitleRef.current);
    const nextQueue = enqueueFiles(baseQueue, initialFiles, isEn);
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    onInitialFilesConsumed?.();

    if (hadExistingDraft) {
      setPreservedDraftNotice(true);
      return;
    }

    const newlyAddedIds = new Set(
      nextQueue.items
        .filter((it) => !existingIds.has(it.id) && it.status === 'pending')
        .map((it) => it.id),
    );
    if (autoStartUpload && !runningRef.current && newlyAddedIds.size > 0) {
      void executeBatch(nextQueue.items, newlyAddedIds);
    }
  }, [open, initialFiles, autoStartUpload]);

  if (!open) return null;

  const effectiveTab: AddSourceTabId = tab === 'presets' && !showPresets ? 'upload' : tab;
  const existingIds = new Set(existingSources.map((s) => case04TemplateId(s.id)));
  const summary = summarizeBatchQueue(queue);
  const singleItem = queue.items.length === 1 ? queue.items[0]! : null;
  const suggested = singleItem ? suggestSourceTitleFromFilename(singleItem.name) : '';
  const slicing = uploading || driveImporting || defaultUploading;
  const dotCls = badge.tone === 'offline_safe' ? 'bg-[var(--success)]' : badge.tone === 'remote_or_vision' ? 'bg-[var(--tension)]' : 'bg-[var(--ink-muted)]';

  const appendFiles = (incoming: FileList | ReadonlyArray<File> | null | undefined) => {
    if (!incoming) return;
    const list = Array.from(incoming);
    if (list.length === 0) return;
    setError(null);
    updateQueueState((prev) => enqueueFiles(stampSingleDraftTitle(prev, uploadTitleRef.current), list, isEn));
  };

  const handleRemoveQueueItem = (itemId: string) => {
    const removedWasPending = queueRef.current.items.some((it) => it.id === itemId && it.status === 'pending');
    if (activeDuplicate?.itemId === itemId && pendingDuplicateResolverRef.current) {
      const resolve = pendingDuplicateResolverRef.current;
      pendingDuplicateResolverRef.current = null;
      setActiveDuplicate(null);
      resolve('skip');
    }
    const next = removeQueueItem(queueRef.current, itemId);
    queueRef.current = next;
    setQueue(next);
    if (removedWasPending && runProgress && runProgress.totalInRun > runProgress.currentIndex) {
      setRunProgress((prev) =>
        prev && prev.totalInRun > prev.currentIndex
          ? { ...prev, totalInRun: prev.totalInRun - 1 }
          : prev,
      );
    }
    if (next.items.length === 1) {
      const restored = next.items[0]!.customTitle?.trim() ?? '';
      uploadTitleRef.current = restored;
      setUploadTitle(restored);
    } else if (next.items.length === 0) {
      uploadTitleRef.current = '';
      setUploadTitle('');
      setPreservedDraftNotice(false);
      setCancelledSummary(null);
    }
  };

  const handleResolveDuplicate = (action: DuplicateConflictAction) => {
    const resolve = pendingDuplicateResolverRef.current;
    if (!resolve) return;
    pendingDuplicateResolverRef.current = null;
    setActiveDuplicate(null);
    resolve(action);
  };

  const handleResumeCancelled = () => {
    if (runningRef.current) return;
    const resumeIds = new Set(
      queueRef.current.items
        .filter((it) => it.status === 'cancelled' || it.status === 'pending')
        .map((it) => it.id),
    );
    if (resumeIds.size === 0) return;
    setError(null);
    setCancelledSummary(null);
    const nextQueue = resetCancelledItemsToPending(queueRef.current);
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    void executeBatch(nextQueue.items, resumeIds);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (slicing) return;
    if (!summary.hasPending && summary.succeededCount > 0 && summary.failedCount === 0) {
      handleExplicitClose();
      return;
    }
    if (!summary.hasPending) {
      return setError(t('请先选择或拖拽至少一份有效文件。', 'Select or drop at least one valid file first.'));
    }
    setPreservedDraftNotice(false);
    const stamped = stampSingleDraftTitle(queueRef.current, uploadTitleRef.current);
    queueRef.current = stamped;
    setQueue(stamped);
    const submitIds = new Set(
      stamped.items.filter((it) => it.status === 'pending').map((it) => it.id),
    );
    await executeBatch(stamped.items, submitIds);
  };

  const handleRetryFailed = (itemId?: string) => {
    if (runningRef.current) return;
    const retryIds = new Set(
      queueRef.current.items
        .filter((it) => it.status === 'failed' && (!itemId || it.id === itemId))
        .map((it) => it.id),
    );
    if (retryIds.size === 0) return;
    setError(null);
    setPreservedDraftNotice(false);
    const nextQueue = resetFailedItemsToPending(queueRef.current, itemId);
    queueRef.current = nextQueue;
    setQueue(nextQueue);
    void executeBatch(nextQueue.items, retryIds);
  };

  const handleCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingNote) return;
    setSubmittingNote(true);
    try {
      const err = await onAddCustom(title, modality, content);
      if (err) return setError(err);
      setTitle('');
      setContent('');
      setError(null);
    } catch (err) {
      setError(errMessage(err, t('保存研究笔记失败。', 'Failed to save note source.')));
    } finally {
      setSubmittingNote(false);
    }
  };

  const handlePreset = async (id: string) => {
    if (addingPresetId) return;
    setAddingPresetId(id);
    setError(null);
    try {
      await onAddPreset(id);
    } catch (err) {
      setError(errMessage(err, t('添加示例资料失败。', 'Failed to add sample source.')));
    } finally {
      setAddingPresetId(null);
    }
  };

  const footer = (btn: React.ReactNode, cancelOff = false, stop?: React.ReactNode) => (
    <>
      {error && <p role="alert" className="text-[12.5px] text-[var(--danger-text)]">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        {stop ?? <button type="button" disabled={cancelOff} onClick={handleExplicitClose} className={C_CANCEL}>{t('取消', 'Cancel')}</button>}
        {btn}
      </div>
    </>
  );

  const hasQueueItems = queue.items.length > 0;
  const primaryLabel = slicing
    ? runProgress
      ? t(`正在提取 (${runProgress.currentIndex}/${runProgress.totalInRun})…`, `Extracting (${runProgress.currentIndex}/${runProgress.totalInRun})…`)
      : t('正在提取…', 'Extracting…')
    : summary.pendingCount > 1
      ? t(`上传并提取 (${summary.pendingCount} 份)`, `Upload & extract (${summary.pendingCount})`)
      : !summary.hasPending && summary.succeededCount > 0 && summary.failedCount === 0
        ? t('完成', 'Done')
        : t('上传并提取', 'Upload & extract');
  const primaryDisabled = slicing || (!summary.hasPending && !(summary.succeededCount > 0 && summary.failedCount === 0));

  const stopImportButton = (
    <button
      type="button"
      data-testid="batch-stop-import-btn"
      onClick={cancelActiveRun}
      className={C_SEC_DANGER}
    >
      <Square className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span>{t('停止导入', 'Stop import')}</span>
    </button>
  );

  const renderStatusCell = (item: BatchQueueItem) => {
    if (item.status === 'uploading' && activeDuplicate?.itemId !== item.id) {
      return (
        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--accent-text)] whitespace-nowrap">
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
          <span>{t('提取中', 'Extracting')}</span>
        </span>
      );
    }
    if (item.status === 'duplicate' || activeDuplicate?.itemId === item.id) {
      return (
        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--tension-text)] whitespace-nowrap">
          <Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{t('存在重复', 'Duplicate')}</span>
        </span>
      );
    }
    if (item.status === 'skipped') {
      return <span className="text-[11.5px] font-medium text-[var(--ink-secondary)] whitespace-nowrap">{t('已跳过', 'Skipped')}</span>;
    }
    if (item.status === 'cancelled') {
      return (
        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--ink-secondary)] whitespace-nowrap">
          <Ban className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{t('已取消', 'Cancelled')}</span>
        </span>
      );
    }
    if (item.status === 'succeeded') {
      return (
        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--success-text)] whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{t('已完成', 'Done')}</span>
        </span>
      );
    }
    if (item.status === 'failed') {
      return (
        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--danger-text)] whitespace-nowrap">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{t('失败', 'Failed')}</span>
        </span>
      );
    }
    return <span className="text-[11.5px] text-[var(--ink-secondary)] whitespace-nowrap">{t('待上传', 'Pending')}</span>;
  };

  const uploadView = (
    <form onSubmit={(e) => void handleUploadSubmit(e)} className="space-y-3.5">
      <input
        ref={fileRef} id="upload-source-file" data-testid="upload-source-file-input" type="file" multiple
        accept={SUPPORTED_UPLOAD_ACCEPT}
        onChange={(e) => {
          appendFiles(e.target.files);
          e.target.value = '';
        }}
        className="sr-only"
      />
      <div
        role="button" tabIndex={0} data-testid="upload-dropzone"
        onClick={() => fileRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileRef.current?.click();
          }
        }}
        onDragEnter={(e) => {
          e.preventDefault();
          dragDepthRef.current += 1;
          setDragOver(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          if (!dragOver) setDragOver(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDragOver(false);
          appendFiles(e.dataTransfer.files);
        }}
        className={`rounded-[8px] border-2 border-dashed text-center transition-colors cursor-pointer ${
          hasQueueItems ? 'px-4 py-3 flex items-center justify-between gap-3 text-left' : 'p-5 space-y-2.5'
        } ${
          dragOver ? 'border-[var(--accent)] bg-[var(--accent-tint)]' : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--accent)]/50'
        }`}
      >
        {hasQueueItems ? (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <UploadCloud className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-[var(--ink)] truncate">
                  {t('拖拽更多文件到此处，或点击继续添加', 'Drop more files here, or click to append')}
                </p>
                <p className="text-[11px] text-[var(--ink-secondary)] tabular-nums">
                  {t(`已加入 ${queue.items.length} 份有效文件 · 单个不超过 50 MB`, `${queue.items.length} valid file${queue.items.length === 1 ? '' : 's'} queued · max 50 MB each`)}
                </p>
              </div>
            </div>
            <button
              type="button"
              data-testid="upload-add-more-btn"
              onClick={(e) => {
                e.stopPropagation();
                fileRef.current?.click();
              }}
              className="h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('继续添加文件', 'Add more files')}</span>
            </button>
          </>
        ) : (
          <>
            <div className="flex justify-center"><ModalityVisualIcon kind="curation" size="md" decorative /></div>
            <div className="space-y-1">
              <p className="text-[13.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5">
                <UploadCloud className="w-4 h-4 text-[var(--accent-text)]" aria-hidden="true" />
                <span>{t('拖拽研究文件到此处，或点击浏览（支持多选）', 'Drop research files here, or click to browse (multi-select)')}</span>
              </p>
              <p className="text-[11.5px] text-[var(--ink-secondary)]">
                {t('支持 PDF、MP3、WAV、M4A、OGG、JPG、PNG、WEBP、MP4、MOV、WEBM、TXT、MD（单个 ≤ 50 MB）', 'Supports PDF, MP3, WAV, M4A, OGG, JPG, PNG, WEBP, MP4, MOV, WEBM, TXT, MD (up to 50 MB each)')}
              </p>
            </div>
          </>
        )}
      </div>

      {preservedDraftNotice && hasQueueItems && (
        <div
          role="status"
          data-testid="batch-preserved-draft-notice"
          className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--ink)]"
        >
          {t(
            '已保留此前未完成的待提取队列，请确认后再点击「上传并提取」。',
            'Your unfinished queue was preserved. Review the list and click Upload & extract when ready.',
          )}
        </div>
      )}

      {queue.rejected.length > 0 && (
        <div
          role="alert"
          data-testid="batch-rejected-list"
          className="rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--danger-text)] tabular-nums">
              {t(`${queue.rejected.length} 份文件未通过校验`, `${queue.rejected.length} file${queue.rejected.length === 1 ? '' : 's'} skipped`)}
            </span>
            {queue.rejected.length > 1 && (
              <button
                type="button"
                data-testid="batch-rejected-clear-all"
                onClick={() => updateQueueState(clearRejectedItems)}
                className="text-[11.5px] font-medium text-[var(--danger-text)] hover:underline cursor-pointer"
              >
                {t('清除全部', 'Clear all')}
              </button>
            )}
          </div>
          <ul className="space-y-1.5">
            {queue.rejected.map((rej) => (
              <li
                key={rej.id}
                data-testid="batch-rejected-item"
                data-error-code={rej.code}
                className="flex items-start justify-between gap-2 text-[12px] text-[var(--ink-body)]"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-[var(--ink)] break-all">{rej.name}</span>
                  <span className="text-[var(--ink-secondary)] tabular-nums"> · {formatUploadFileSize(rej.size)}</span>
                  <p className="text-[11.5px] text-[var(--danger-text)]">{rej.message}</p>
                </div>
                <button
                  type="button"
                  data-testid="batch-rejected-dismiss"
                  aria-label={t(`忽略 ${rej.name} 的错误提示`, `Dismiss error for ${rej.name}`)}
                  onClick={() => updateQueueState((prev) => dismissRejectedItem(prev, rej.id))}
                  className="h-6 w-6 rounded-[6px] inline-flex items-center justify-center text-[var(--danger-text)] hover:bg-[var(--surface)] shrink-0 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {hasQueueItems && (
        <div
          data-testid="batch-upload-queue"
          className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
        >
          <div className="px-3.5 py-2 border-b border-[var(--border-subtle)] bg-[var(--rail-bg)] flex items-center justify-between gap-2 text-[11.5px] text-[var(--ink-secondary)]">
            <span className="font-medium text-[var(--ink)] tabular-nums">
              {t(`待提取队列（${queue.items.length} 份）`, `Upload queue (${queue.items.length})`)}
            </span>
            <span className="tabular-nums">
              {[
                summary.succeededCount > 0 ? `${t('已完成', 'Done')} ${summary.succeededCount}` : '',
                summary.duplicateCount > 0 ? `${t('重复', 'Duplicate')} ${summary.duplicateCount}` : '',
                summary.skippedCount > 0 ? `${t('已跳过', 'Skipped')} ${summary.skippedCount}` : '',
                summary.cancelledCount > 0 ? `${t('已取消', 'Cancelled')} ${summary.cancelledCount}` : '',
                summary.failedCount > 0 ? `${t('失败', 'Failed')} ${summary.failedCount}` : '',
                summary.pendingCount > 0 ? `${t('待上传', 'Pending')} ${summary.pendingCount}` : '',
              ].filter(Boolean).join(' · ')}
            </span>
          </div>
          <ul className="max-h-[220px] overflow-y-auto fn-scroll divide-y divide-[var(--border-subtle)]">
            {queue.items.map((item) => (
              <li
                key={item.id}
                data-testid="batch-queue-item"
                data-file-name={item.name}
                data-status={item.status}
                className="px-3.5 py-2.5 flex items-start justify-between gap-3 bg-[var(--surface)]"
              >
                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                  <ModalityVisualIcon kind={item.modality} size="sm" decorative />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-[13px] font-medium text-[var(--ink)] truncate" title={item.name}>{item.name}</p>
                    <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                      {getModalitySingularLabel(item.modality, locale)} · {formatUploadFileSize(item.size)}
                    </p>
                    {queue.items.length > 1 && item.customTitle?.trim() && (
                      <p
                        data-testid="batch-queue-item-custom-title"
                        className="text-[11.5px] text-[var(--ink-secondary)] truncate"
                        title={item.customTitle.trim()}
                      >
                        {t(`标题：${item.customTitle.trim()}`, `Title: ${item.customTitle.trim()}`)}
                      </p>
                    )}
                    {item.status === 'failed' && item.error && (
                      <p className="text-[11.5px] text-[var(--danger-text)] break-words" data-testid="batch-queue-item-error">
                        {item.error}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                  {renderStatusCell(item)}
                  {item.status === 'failed' && !slicing && (
                    <button
                      type="button"
                      data-testid="batch-queue-retry-item"
                      aria-label={t(`重试 ${item.name}`, `Retry ${item.name}`)}
                      onClick={() => handleRetryFailed(item.id)}
                      className="h-6 w-6 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] inline-flex items-center justify-center hover:bg-[var(--accent-border)]/70 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="batch-queue-remove-item"
                    disabled={item.status === 'uploading'}
                    aria-label={t(`移除 ${item.name}`, `Remove ${item.name}`)}
                    onClick={() => handleRemoveQueueItem(item.id)}
                    className={`h-6 w-6 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)] cursor-pointer ${CLS_DISABLED}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {activeDuplicate && (
        <div
          role="alertdialog"
          aria-live="assertive"
          data-testid="duplicate-source-conflict"
          className="rounded-[8px] border border-[var(--tension)] bg-[var(--tension-tint)] p-3.5 space-y-2.5"
        >
          <div className="space-y-1">
            <p className="text-[13px] font-semibold text-[var(--tension-text)]">
              {t(
                `已存在相同资料「${activeDuplicate.info.title}」（${activeDuplicate.info.sliceCount} 条摘录）`,
                `Duplicate of "${activeDuplicate.info.title}" (${activeDuplicate.info.sliceCount} ${activeDuplicate.info.sliceCount === 1 ? 'excerpt' : 'excerpts'})`,
              )}
            </p>
            <p className="text-[12px] text-[var(--ink-secondary)]">
              {t(
                `当前文件「${activeDuplicate.fileName}」与现有资料内容完全相同，请选择处理方式。`,
                `"${activeDuplicate.fileName}" matches an existing source byte-for-byte. Choose how to proceed.`,
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="duplicate-action-skip"
              onClick={() => handleResolveDuplicate('skip')}
              className={C_SEC_NEUTRAL}
            >
              <span>{t('跳过', 'Skip')}</span>
            </button>
            <button
              type="button"
              data-testid="duplicate-action-replace"
              onClick={() => handleResolveDuplicate('replace')}
              className={C_SEC_ACCENT}
            >
              <span>{t('替换重切', 'Replace & re-extract')}</span>
            </button>
            <button
              type="button"
              data-testid="duplicate-action-keep-both"
              onClick={() => handleResolveDuplicate('keep_both')}
              className={C_SEC_NEUTRAL}
            >
              <span>{t('保留副本', 'Keep both')}</span>
            </button>
            {stopImportButton}
          </div>
        </div>
      )}

      {!slicing && cancelledSummary && (
        <div
          role="status"
          data-testid="batch-cancelled-summary"
          className="rounded-[8px] border border-[var(--border-hover)] bg-[var(--subtle)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
        >
          <p className="text-[12.5px] font-medium text-[var(--ink)] tabular-nums">
            {t(
              `已取消导入，剩余 ${cancelledSummary.remaining} 份未导入，前 ${cancelledSummary.succeeded} 份已导入`,
              `Import cancelled — ${cancelledSummary.remaining} remaining, ${cancelledSummary.succeeded} already imported`,
            )}
          </p>
          {(summary.hasCancelled || summary.hasPending) && (
            <button
              type="button"
              data-testid="batch-resume-cancelled-btn"
              onClick={handleResumeCancelled}
              className={C_SEC_ACCENT}
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('继续导入', 'Resume')}</span>
            </button>
          )}
        </div>
      )}

      {!slicing && summary.failedCount > 0 && (
        <div
          role="status"
          data-testid="batch-upload-summary"
          className="rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
        >
          <p className="text-[12.5px] font-medium text-[var(--danger-text)] tabular-nums">
            {t(
              `已完成 ${summary.succeededCount} / ${summary.total} 份，${summary.failedCount} 份失败`,
              `Completed ${summary.succeededCount} of ${summary.total} files, ${summary.failedCount} failed`,
            )}
          </p>
          <button
            type="button"
            data-testid="batch-retry-failed-btn"
            onClick={() => handleRetryFailed()}
            className={C_SEC_ACCENT}
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('重试失败项', 'Retry failed')}</span>
          </button>
        </div>
      )}

      {!slicing && summary.failedCount === 0 && summary.succeededCount > 0 && summary.rejectedCount > 0 && (
        <div
          role="status"
          data-testid="batch-upload-summary"
          className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--success-text)] tabular-nums"
        >
          {t(
            `已成功提取 ${summary.succeededCount} 份有效资料，另有 ${summary.rejectedCount} 份文件未通过校验`,
            `Extracted ${summary.succeededCount} valid file${summary.succeededCount === 1 ? '' : 's'}; ${summary.rejectedCount} skipped`,
          )}
        </div>
      )}

      <div
        data-testid="local-parser-zero-key-badge" data-planned-mode={badge.mode}
        data-guaranteed-offline={badge.isGuaranteedOffline ? 'true' : 'false'}
        className={`${CLS_SM_RAIL} px-3 py-2 flex items-center gap-2 text-[11.5px] text-[var(--ink-secondary)]`}
      >
        <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
        <span>{badge.text}</span>
      </div>

      {queue.items.length <= 1 ? (
        <div>
          <label htmlFor="upload-src-title" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('自定义标题（可选）', 'Custom Title (Optional)')}</label>
          <input
            id="upload-src-title" type="text" value={uploadTitle} disabled={slicing}
            onChange={(e) => {
              const nextVal = e.target.value;
              uploadTitleRef.current = nextVal;
              setUploadTitle(nextVal);
              if (queueRef.current.items.length === 1) {
                const onlyId = queueRef.current.items[0]!.id;
                updateQueueState((prev) =>
                  prev.items.length === 1
                    ? updateQueueItem(prev, onlyId, { customTitle: nextVal.trim() || null })
                    : prev,
                );
              }
            }}
            placeholder={suggested || t('例如：东巷配电箱夜间巡检录音', 'e.g. East Alley Junction Box Night Patrol Audio')}
            className={`${C_INP} placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100`}
          />
        </div>
      ) : (
        <p className="text-[11.5px] text-[var(--ink-secondary)]">
          {t('批量导入时将自动以各文件名作为默认标题，且仅提取阶段 01 摘录，不触发本体或图谱综合。', 'Batch imports derive each title from its filename and extract Stage 01 excerpts only without triggering Ontology or Graph synthesis.')}
        </p>
      )}

      {slicing && !activeDuplicate && (
        <div role="status" aria-live="polite" data-testid="stage01-slicing-progress" className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--accent-text)] tabular-nums min-w-0 flex-1">
              <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
              <span className="truncate">
                {runProgress
                  ? t(
                    `正在解析第 ${runProgress.currentIndex} / ${runProgress.totalInRun} 份：${runProgress.currentFileName}`,
                    `Extracting ${runProgress.currentIndex} of ${runProgress.totalInRun}: ${runProgress.currentFileName}`,
                  )
                  : t('阶段 01 · 正在提取锚点、主题聚类与证据边界…', 'Stage 01 · Extracting anchors, themes, and evidence boundaries…')}
              </span>
            </div>
          </div>
          <p className="text-[11.5px] text-[var(--ink-secondary)] pl-6">
            {t('先整理后建构：当前仅提取阶段 01 摘录，不触发本体框架或知识图谱综合。', 'Curate first, structure second: only Stage 01 excerpts are extracted now; Ontology and Graph synthesis are not triggered.')}
          </p>
        </div>
      )}

      {!activeDuplicate && footer(
        <button type="submit" data-testid="upload-source-submit" disabled={primaryDisabled} className={C_PRIM}>
          {slicing && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
          <span>{primaryLabel}</span>
        </button>,
        slicing,
        uploading ? stopImportButton : undefined,
      )}
    </form>
  );

  const presetsView = (
    <div className="space-y-2.5">
      {presets.map((p) => {
        const added = existingIds.has(p.source.id);
        const busy = addingPresetId === p.presetId;
        const cls = added ? 'border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)]' : `bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold disabled:border ${CLS_DISABLED}`;
        return (
          <div key={p.presetId} className="rounded-[8px] border border-[var(--border)] p-3.5 flex items-start justify-between gap-4 bg-[var(--surface)]">
            <div className="flex items-start gap-3 min-w-0">
              <ModalityVisualIcon kind={p.source.modality} size="sm" decorative />
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)] tabular-nums">
                  <span>{getModalitySingularLabel(p.source.modality, locale)}</span><span>·</span><span className="truncate">{p.source.filename}</span>
                </div>
                <h3 className="text-[13.5px] font-semibold text-[var(--ink)]">{p.source.title}</h3>
                <p className="text-[12px] leading-relaxed text-[var(--ink-secondary)]">{p.source.summary}</p>
              </div>
            </div>
            <button
              type="button" disabled={addingPresetId !== null} onClick={() => void handlePreset(p.presetId)}
              className={`min-h-[32px] px-3.5 rounded-[6px] text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${cls}`}
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                : added ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <Plus className="w-3.5 h-3.5" aria-hidden="true" />}
              <span>{busy ? t('添加中…', 'Adding…') : added ? t('已添加', 'Added') : t('添加', 'Add')}</span>
            </button>
          </div>
        );
      })}
    </div>
  );

  const customView = (
    <form onSubmit={(e) => void handleCustom(e)} className="space-y-3.5">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div className="sm:col-span-2">
          <label htmlFor="custom-src-title" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('资料标题', 'Source Title')}</label>
          <input id="custom-src-title" type="text" placeholder={t('例如：沿街便利店店主目击备忘', 'e.g. Storekeeper Night Witness Note')} value={title} onChange={(e) => {
            setTitle(e.target.value);
            if (error) setError(null);
          }} className={`${C_INP} placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100`} />
        </div>
        <div>
          <label htmlFor="custom-src-mod" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('资料类型', 'Modality')}</label>
          <select
            id="custom-src-mod" value={modality} onChange={(e) => setModality(e.target.value as SourceModality)}
            className="w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[13px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
          >
            {MODALITY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{t(o.zh, o.en)}</option>)}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor="custom-src-body" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('正文摘录或访谈转录', 'Excerpt or Interview Transcript')}</label>
        <textarea id="custom-src-body" rows={4} value={content} onChange={(e) => {
          setContent(e.target.value);
          if (error) setError(null);
        }} placeholder={t('粘贴访谈记录、田野观察或画面说明（例如涉及 #07 号路灯、东巷路口或南街商业路段）…', 'Paste interview quotes, field observations, or scene notes (e.g. mentioning Streetlamp #07, East Alley Corner, or South Street)…')}
          className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-3 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 resize-none focus:outline-none focus:border-[var(--accent)]" />
      </div>
      {footer(<button type="submit" disabled={submittingNote} className={C_PRIM}>{submittingNote ? t('保存中…', 'Saving…') : t('添加资料', 'Add source')}</button>)}
    </form>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div aria-hidden="true" onClick={() => !slicing && handleExplicitClose()} className="fixed inset-0 bg-[var(--scrim)]" />
      <div role="dialog" aria-modal="true" aria-labelledby="add-source-modal-title" className={C_DLG}>
        <div className="flex items-center justify-between gap-3">
          <h2 id="add-source-modal-title" className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]">{t('添加资料', 'Add source')}</h2>
          <button
            type="button" disabled={slicing} onClick={handleExplicitClose} aria-label={t('关闭添加资料弹窗', 'Close add source dialog')}
            className={`h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:bg-[var(--subtle)] ${CLS_DISABLED} cursor-pointer`}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <div className="inline-flex flex-wrap gap-1 p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]">
          {TABS.filter((i) => !i.presetOnly || showPresets).map((i) => (
            <button
              key={i.id} type="button" data-testid={`add-source-tab-${i.id}`} disabled={slicing}
              onClick={() => {
                setTab(i.id);
                setError(null);
              }}
              className={`min-h-[30px] px-3.5 rounded-[4px] text-[12.5px] cursor-pointer ${
                effectiveTab === i.id
                  ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                  : 'border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              {t(i.zh, i.en)}
            </button>
          ))}
        </div>
        {effectiveTab === 'upload' ? uploadView : effectiveTab === 'drive' ? (
          <GoogleDriveSourceTab disabled={uploading || defaultUploading} onClose={handleExplicitClose} onUploadFile={onUploadFile} onRequireModelSetup={onRequireModelSetup} onBusyChange={setDriveImporting} />
        ) : effectiveTab === 'presets' ? presetsView : customView}
      </div>
    </div>
  );
}

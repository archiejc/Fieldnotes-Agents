import React, { useRef, useState } from 'react';
import { Check, Loader2, Plus, UploadCloud, X } from 'lucide-react';
import type { ProjectSource, SourceModality } from '../domain/data';
import type {
  ModelOnboardingStatus,
  ParserServiceStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
import { case04TemplateId } from '../domain/case04Ids';
import { getStagedPresetSourcesForLocale } from '../domain/case04En';
import { getModalitySingularLabel, useLocale } from '../domain/i18n';
import { isModelNotConfiguredError } from '../api/client';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { GoogleDriveSourceTab } from './GoogleDriveSourceTab';

export type AddSourceTabId = 'upload' | 'drive' | 'custom' | 'presets';

export interface ModelSetupRedirectInfo {
  requiredSlot: TaskModelSlot;
  message: string;
  modelStatus?: ModelOnboardingStatus;
}

export interface AddSourceModalProps {
  open: boolean;
  existingSources: ProjectSource[];
  projectId?: string;
  /** Gating flag for Case #04 staged presets (`true` on Case #04 seed, `false` on blank projects) */
  isCase04Seed?: boolean;
  initialTab?: AddSourceTabId;
  /** Optional initial uploading state for deterministic SSR testing */
  defaultUploading?: boolean;
  parserStatus?: ParserServiceStatus | null;
  modelStatus?: ModelOnboardingStatus | null;
  onClose: () => void;
  onUploadFile?: (file: File, customTitle?: string) => Promise<void>;
  onAddPreset: (presetId: string) => void | Promise<void>;
  onAddCustom: (
    title: string,
    modality: SourceModality,
    content: string,
  ) => (string | null) | Promise<string | null>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
}

function isLoopbackEndpointUrl(endpoint: string | null | undefined): boolean {
  if (!endpoint) return false;
  try {
    const parsed = new URL(endpoint);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface UploadParsingBadgeInfo {
  mode: string;
  isGuaranteedOffline: boolean;
  mayUseRemoteModel: boolean;
  tone: 'offline_safe' | 'remote_or_vision' | 'neutral';
  text: string;
}

export function resolveUploadParsingBadgeInfo(
  parserStatus: ParserServiceStatus | null | undefined,
  modelStatus: ModelOnboardingStatus | null | undefined,
  isEn: boolean,
): UploadParsingBadgeInfo {
  const effectiveParser = parserStatus ?? modelStatus?.parserService ?? null;
  const planned = effectiveParser?.plannedRoute;

  if (planned) {
    const cleanLabel = planned.label?.trim() || effectiveParser?.mode || 'Local Parser';
    const cleanReason = planned.reason?.trim() || null;
    if (planned.isGuaranteedOffline === true) {
      return {
        mode: planned.mode,
        isGuaranteedOffline: true,
        mayUseRemoteModel: Boolean(planned.mayUseRemoteModel),
        tone: 'offline_safe',
        text: isEn
          ? `Local offline parsing · ${cleanLabel}${cleanReason ? ` (${cleanReason})` : ''}`
          : `本地离线解析 · ${cleanLabel}${cleanReason ? `（${cleanReason}）` : ''}`,
      };
    }

    if (planned.mayUseRemoteModel) {
      return {
        mode: planned.mode,
        isGuaranteedOffline: false,
        mayUseRemoteModel: true,
        tone: 'remote_or_vision',
        text: isEn
          ? `Upload route: ${cleanLabel} · May use configured remote/vision model${cleanReason ? ` (${cleanReason})` : ''}`
          : `上传解析路线：${cleanLabel} · 可能调用已配置的多模态/远程模型${cleanReason ? `（${cleanReason}）` : ''}`,
      };
    }

    return {
      mode: planned.mode,
      isGuaranteedOffline: false,
      mayUseRemoteModel: false,
      tone: 'neutral',
      text: isEn
        ? `Upload route: ${cleanLabel}${cleanReason ? ` (${cleanReason})` : ''}`
        : `上传解析路线：${cleanLabel}${cleanReason ? `（${cleanReason}）` : ''}`,
    };
  }

  const multimodalSlot = modelStatus?.slots?.multimodal_ingest;
  const hasCloudOrExternalMultimodal = Boolean(
    multimodalSlot?.configured &&
      (multimodalSlot.providerKind === 'gemini_api' ||
        multimodalSlot.providerKind === 'vertex_adc' ||
        multimodalSlot.providerKind === 'openai_compatible'),
  );

  if (effectiveParser) {
    if (effectiveParser.mode === 'pp_structure_v3_remote') {
      return {
        mode: effectiveParser.mode,
        isGuaranteedOffline: false,
        mayUseRemoteModel: true,
        tone: 'remote_or_vision',
        text: isEn
          ? 'Upload route: PP-StructureV3 Remote · Uses remote parser service'
          : '上传解析路线：PP-StructureV3 远程服务 · 将调用远端版面解析',
      };
    }
    if (effectiveParser.mode === 'host_cli_vision') {
      return {
        mode: effectiveParser.mode,
        isGuaranteedOffline: false,
        mayUseRemoteModel: true,
        tone: 'remote_or_vision',
        text: isEn
          ? 'Upload route: Host CLI Vision · Uses configured host vision assistant'
          : '上传解析路线：宿主机 CLI 视觉 · 将调用已配置的视觉助手',
      };
    }
    if (effectiveParser.mode === 'local_vlm_openai') {
      const localOnly =
        isLoopbackEndpointUrl(effectiveParser.endpoint) && !hasCloudOrExternalMultimodal;
      return {
        mode: effectiveParser.mode,
        isGuaranteedOffline: localOnly,
        mayUseRemoteModel: !localOnly,
        tone: localOnly ? 'offline_safe' : 'remote_or_vision',
        text: localOnly
          ? isEn
            ? 'Local offline parsing · Local VLM'
            : '本地离线解析 · 本机视觉模型'
          : isEn
            ? 'Upload route: Vision Model · May call remote or configured vision endpoint'
            : '上传解析路线：视觉模型 · 可能调用远程或已配置的视觉接口',
      };
    }

    const parserLabel =
      effectiveParser.mode === 'pp_structure_v3_gpu'
        ? 'PP-StructureV3 GPU'
        : effectiveParser.mode === 'pp_structure_v3_docker'
          ? 'PP-StructureV3 Docker'
          : isEn
            ? 'Built-in Local Parser'
            : '内置本地解析';

    if (hasCloudOrExternalMultimodal) {
      return {
        mode: effectiveParser.mode,
        isGuaranteedOffline: false,
        mayUseRemoteModel: true,
        tone: 'remote_or_vision',
        text: isEn
          ? `Upload route: ${parserLabel} + configured ${multimodalSlot?.providerLabel || 'vision'} model`
          : `上传解析路线：${parserLabel} + 已配置的${multimodalSlot?.providerLabel || '视觉'}模型协同`,
      };
    }

    return {
      mode: effectiveParser.mode,
      isGuaranteedOffline: true,
      mayUseRemoteModel: false,
      tone: 'offline_safe',
      text: isEn
        ? `Local offline parsing · ${parserLabel}`
        : `本地离线解析 · ${parserLabel}`,
    };
  }

  if (hasCloudOrExternalMultimodal && multimodalSlot) {
    return {
      mode: 'hybrid_configured',
      isGuaranteedOffline: false,
      mayUseRemoteModel: true,
      tone: 'remote_or_vision',
      text: isEn
        ? `Upload route: ${multimodalSlot.providerLabel || 'Configured vision model'} with local layout fallback`
        : `上传解析路线：${multimodalSlot.providerLabel || '已配置视觉模型'}（含本地版面保底）`,
    };
  }

  if (modelStatus) {
    return {
      mode: 'builtin_local',
      isGuaranteedOffline: true,
      mayUseRemoteModel: false,
      tone: 'offline_safe',
      text: isEn
        ? 'Local offline parsing · PP-StructureV3 Docker or built-in local layout parser'
        : '本地离线解析 · PP-StructureV3 Docker 或内置本地版面解析',
    };
  }

  return {
    mode: 'auto',
    isGuaranteedOffline: false,
    mayUseRemoteModel: false,
    tone: 'neutral',
    text: isEn
      ? 'Local layout parser (PP-StructureV3 Docker or built-in fallback) · Uses configured vision model if enabled'
      : '本地版面解析（PP-StructureV3 Docker 或内置保底解析）· 若已配置视觉模型将按需协同',
  };
}

export function inferModalityFromFile(
  file: Pick<File, 'name' | 'type'>,
): SourceModality | null {
  const lowerName = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();

  if (
    lowerName.endsWith('.pdf') ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.md') ||
    mime === 'application/pdf' ||
    mime.startsWith('text/')
  ) {
    return 'document';
  }
  if (
    lowerName.endsWith('.mp3') ||
    lowerName.endsWith('.wav') ||
    lowerName.endsWith('.m4a') ||
    lowerName.endsWith('.ogg') ||
    mime.startsWith('audio/')
  ) {
    return 'audio';
  }
  if (
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png') ||
    lowerName.endsWith('.webp') ||
    mime.startsWith('image/')
  ) {
    return 'image';
  }
  if (
    lowerName.endsWith('.mp4') ||
    lowerName.endsWith('.mov') ||
    lowerName.endsWith('.webm') ||
    mime.startsWith('video/')
  ) {
    return 'video';
  }
  return null;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AddSourceModal({
  open,
  existingSources,
  isCase04Seed,
  initialTab,
  defaultUploading = false,
  parserStatus = null,
  modelStatus = null,
  onClose,
  onUploadFile,
  onAddPreset,
  onAddCustom,
  onRequireModelSetup,
}: AddSourceModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const showPresets = isCase04Seed !== false;
  const stagedPresets = getStagedPresetSourcesForLocale(locale);
  const uploadBadge = resolveUploadParsingBadgeInfo(
    parserStatus,
    modelStatus,
    isEn,
  );
  const [tab, setTab] = useState<AddSourceTabId>(initialTab ?? 'upload');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(defaultUploading);
  const [driveImporting, setDriveImporting] = useState(false);
  const [submittingNote, setSubmittingNote] = useState(false);
  const [addingPresetId, setAddingPresetId] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [modality, setModality] = useState<SourceModality>('document');
  const [content, setContent] = useState('');
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const effectiveTab: AddSourceTabId =
    tab === 'presets' && !showPresets ? 'upload' : tab;
  const existingIds = new Set(existingSources.map((s) => case04TemplateId(s.id)));
  const inferredModality = selectedFile
    ? inferModalityFromFile(selectedFile)
    : null;
  const suggestedTitleFromFile = selectedFile
    ? selectedFile.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')
    : '';

  const pickFile = (file: File | undefined | null) => {
    if (!file) return;
    const mod = inferModalityFromFile(file);
    if (!mod) {
      setError(
        isEn
          ? 'Unsupported file type. Upload PDF, MP3, WAV, M4A, JPG, PNG, WEBP, MP4, MOV, TXT, or MD.'
          : '不支持的文件类型。请上传 PDF、MP3、WAV、M4A、JPG、PNG、WEBP、MP4、MOV、TXT 或 MD。',
      );
      return;
    }
    setSelectedFile(file);
    setError(null);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    pickFile(e.target.files?.[0]);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      setError(
        isEn
          ? 'Select or drop a multimodal file first.'
          : '请先选择或拖拽一份多模态文件。',
      );
      return;
    }
    if (!onUploadFile) {
      setError(
        isEn ? 'Upload channel is not ready yet.' : '文件上传通道尚未就绪。',
      );
      return;
    }

    setUploading(true);
    setError(null);
    try {
      await onUploadFile(
        selectedFile,
        uploadTitle.trim() || suggestedTitleFromFile || undefined,
      );
      setSelectedFile(null);
      setUploadTitle('');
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
            ? `Model slot "${requiredSlot}" needs an active host CLI or provider binding for this action.`
            : `此操作需要为 "${requiredSlot}" 模型槽位绑定本机 CLI 或模型接口。`);
        const modelStatus = isModelNotConfiguredError(err)
          ? err.modelStatus
          : anyErr?.modelStatus;

        setUploading(false);
        if (onRequireModelSetup) {
          onRequireModelSetup({ requiredSlot, message, modelStatus });
          onClose();
          return;
        }
        setError(message);
        return;
      }

      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to upload and extract file.'
            : '上传并提取文件失败。',
      );
    } finally {
      setUploading(false);
    }
  };

  const handleCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingNote) return;
    setSubmittingNote(true);
    try {
      const err = await onAddCustom(title, modality, content);
      if (err) {
        setError(err);
        return;
      }
      setTitle('');
      setContent('');
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save note source.'
            : '保存研究笔记失败。',
      );
    } finally {
      setSubmittingNote(false);
    }
  };

  const handlePresetClick = async (presetId: string) => {
    if (addingPresetId) return;
    setAddingPresetId(presetId);
    setError(null);
    try {
      await onAddPreset(presetId);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to add sample source.'
            : '添加示例资料失败。',
      );
    } finally {
      setAddingPresetId(null);
    }
  };

  const isSlicingActive = uploading || driveImporting || defaultUploading;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div
        aria-hidden="true"
        onClick={() => {
          if (!isSlicingActive) onClose();
        }}
        className="fixed inset-0 bg-[var(--scrim)]"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-source-modal-title"
        className="relative z-10 w-full sm:max-w-lg rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[var(--shadow-modal)]"
      >
        <div className="flex items-center justify-between gap-3">
          <h2
            id="add-source-modal-title"
            className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]"
          >
            {isEn ? 'Add source' : '添加资料'}
          </h2>
          <button
            type="button"
            disabled={isSlicingActive}
            onClick={onClose}
            aria-label={isEn ? 'Close add source dialog' : '关闭添加资料弹窗'}
            className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="inline-flex flex-wrap gap-1 p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]">
          <button
            type="button"
            data-testid="add-source-tab-upload"
            disabled={isSlicingActive}
            onClick={() => {
              setTab('upload');
              setError(null);
            }}
            className={`min-h-[30px] px-3.5 rounded-[4px] text-[12.5px] transition-colors cursor-pointer ${
              effectiveTab === 'upload'
                ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                : 'border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            {isEn ? 'Upload File' : '上传文件'}
          </button>

          <button
            type="button"
            data-testid="add-source-tab-drive"
            disabled={isSlicingActive}
            onClick={() => {
              setTab('drive');
              setError(null);
            }}
            className={`min-h-[30px] px-3.5 rounded-[4px] text-[12.5px] transition-colors cursor-pointer ${
              effectiveTab === 'drive'
                ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                : 'border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            Google Drive
          </button>

          <button
            type="button"
            data-testid="add-source-tab-custom"
            disabled={isSlicingActive}
            onClick={() => {
              setTab('custom');
              setError(null);
            }}
            className={`min-h-[30px] px-3.5 rounded-[4px] text-[12.5px] transition-colors cursor-pointer ${
              effectiveTab === 'custom'
                ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                : 'border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            {isEn ? 'Paste Note' : '粘贴笔记'}
          </button>

          {showPresets && (
            <button
              type="button"
              data-testid="add-source-tab-presets"
              disabled={isSlicingActive}
              onClick={() => {
                setTab('presets');
                setError(null);
              }}
              className={`min-h-[30px] px-3.5 rounded-[4px] text-[12.5px] transition-colors cursor-pointer ${
                effectiveTab === 'presets'
                  ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                  : 'border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              {isEn ? 'Sample sources' : '示例资料'}
            </button>
          )}
        </div>

        {effectiveTab === 'upload' ? (
          <form onSubmit={(e) => void handleUploadSubmit(e)} className="space-y-4">
            <input
              ref={fileInputRef}
              id="upload-source-file"
              data-testid="upload-source-file-input"
              type="file"
              accept=".pdf,.mp3,.wav,.m4a,.jpg,.jpeg,.png,.webp,.mp4,.mov,.txt,.md"
              onChange={handleFileInputChange}
              className="sr-only"
            />

            <div
              role="button"
              tabIndex={0}
              data-testid="upload-dropzone"
              onClick={() => {
                if (!isSlicingActive) fileInputRef.current?.click();
              }}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && !isSlicingActive) {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                if (!isSlicingActive) setDragOver(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!isSlicingActive) setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (!isSlicingActive) {
                  pickFile(e.dataTransfer.files?.[0]);
                }
              }}
              className={`rounded-[8px] border-2 border-dashed p-5 text-center transition-colors cursor-pointer space-y-2.5 ${
                dragOver
                  ? 'border-[var(--accent)] bg-[var(--accent-tint)]'
                  : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--accent)]/50'
              }`}
            >
              <div className="flex justify-center">
                <ModalityVisualIcon
                  kind={inferredModality ?? 'curation'}
                  size="md"
                  decorative
                />
              </div>

              {selectedFile ? (
                <div className="space-y-0.5">
                  <p className="text-[13.5px] font-semibold text-[var(--ink)] truncate">
                    {selectedFile.name}
                  </p>
                  <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                    {inferredModality
                      ? getModalitySingularLabel(inferredModality, locale)
                      : isEn
                        ? 'File'
                        : '文件'}{' '}
                    · {formatFileSize(selectedFile.size)}
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="text-[13.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5">
                    <UploadCloud
                      className="w-4 h-4 text-[var(--accent-text)]"
                      aria-hidden="true"
                    />
                    <span>
                      {isEn
                        ? 'Drop research files here, or click to browse'
                        : '拖拽研究文件到此处，或点击浏览'}
                    </span>
                  </p>
                  <p className="text-[11.5px] text-[var(--ink-secondary)]">
                    {isEn
                      ? 'Supports PDF, MP3, WAV, M4A, JPG, PNG, WEBP, MP4, MOV, TXT, MD'
                      : '支持 PDF、MP3、WAV、M4A、JPG、PNG、WEBP、MP4、MOV、TXT、MD'}
                  </p>
                </div>
              )}
            </div>

            <div
              data-testid="local-parser-zero-key-badge"
              data-planned-mode={uploadBadge.mode}
              data-guaranteed-offline={uploadBadge.isGuaranteedOffline ? 'true' : 'false'}
              className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 flex items-center gap-2 text-[11.5px] text-[var(--ink-secondary)]"
            >
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  uploadBadge.tone === 'offline_safe'
                    ? 'bg-[var(--success)]'
                    : uploadBadge.tone === 'remote_or_vision'
                      ? 'bg-[var(--tension)]'
                      : 'bg-[var(--ink-muted)]'
                }`}
              />
              <span>{uploadBadge.text}</span>
            </div>

            <div>
              <label
                htmlFor="upload-src-title"
                className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Custom Title (Optional)' : '自定义标题（可选）'}
              </label>
              <input
                id="upload-src-title"
                type="text"
                value={uploadTitle}
                disabled={isSlicingActive}
                onChange={(e) => setUploadTitle(e.target.value)}
                placeholder={
                  suggestedTitleFromFile ||
                  (isEn
                    ? 'e.g. East Alley Junction Box Night Patrol Audio'
                    : '例如：东巷配电箱夜间巡检录音')
                }
                className="w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            {isSlicingActive && (
              <div
                role="status"
                aria-live="polite"
                data-testid="stage01-slicing-progress"
                className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3.5 space-y-1"
              >
                <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--accent-text)]">
                  <Loader2
                    className="w-4 h-4 animate-spin shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {isEn
                      ? 'Stage 01 · Extracting anchors, themes, and evidence boundaries…'
                      : '阶段 01 · 正在提取锚点、主题聚类与证据边界…'}
                  </span>
                </div>
                <p className="text-[11.5px] text-[var(--ink-secondary)] pl-6">
                  {isEn
                    ? 'Curate first, structure second: only Stage 01 excerpts are extracted now; Ontology and Graph await your review.'
                    : '先整理后建构：当前仅提取阶段 01 摘录，本体框架与知识图谱将等待你审阅后生成。'}
                </p>
              </div>
            )}

            {error && (
              <p
                role="alert"
                className="text-[12.5px] text-[var(--danger-text)]"
              >
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isSlicingActive}
                onClick={onClose}
                className="min-h-[36px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer transition-colors"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="submit"
                data-testid="upload-source-submit"
                disabled={!selectedFile || isSlicingActive}
                className="min-h-[36px] px-5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                {isSlicingActive && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>
                  {isSlicingActive
                    ? isEn
                      ? 'Extracting…'
                      : '正在提取…'
                    : isEn
                      ? 'Upload & extract'
                      : '上传并提取'}
                </span>
              </button>
            </div>
          </form>
        ) : effectiveTab === 'drive' ? (
          <GoogleDriveSourceTab
            disabled={uploading || defaultUploading}
            onClose={onClose}
            onUploadFile={onUploadFile}
            onRequireModelSetup={onRequireModelSetup}
            onBusyChange={setDriveImporting}
          />
        ) : effectiveTab === 'presets' ? (
          <div className="space-y-2.5">
            {stagedPresets.map((preset) => {
              const alreadyAdded = existingIds.has(preset.source.id);
              const isAdding = addingPresetId === preset.presetId;
              return (
                <div
                  key={preset.presetId}
                  className="rounded-[8px] border border-[var(--border)] p-3.5 flex items-start justify-between gap-4 bg-[var(--surface)]"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <ModalityVisualIcon
                      kind={preset.source.modality}
                      size="sm"
                      decorative
                    />
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)] tabular-nums">
                        <span>
                          {getModalitySingularLabel(
                            preset.source.modality,
                            locale,
                          )}
                        </span>
                        <span>·</span>
                        <span className="truncate">{preset.source.filename}</span>
                      </div>
                      <h3 className="text-[13.5px] font-semibold text-[var(--ink)]">
                        {preset.source.title}
                      </h3>
                      <p className="text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                        {preset.source.summary}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={addingPresetId !== null}
                    onClick={() => void handlePresetClick(preset.presetId)}
                    className={`min-h-[32px] px-3.5 rounded-[6px] text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                      alreadyAdded
                        ? 'border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)]'
                        : 'bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed'
                    }`}
                  >
                    {isAdding ? (
                      <>
                        <Loader2
                          className="w-3.5 h-3.5 animate-spin"
                          aria-hidden="true"
                        />
                        <span>{isEn ? 'Adding…' : '添加中…'}</span>
                      </>
                    ) : alreadyAdded ? (
                      <>
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{isEn ? 'Added' : '已添加'}</span>
                      </>
                    ) : (
                      <>
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{isEn ? 'Add' : '添加'}</span>
                      </>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <form
            onSubmit={(e) => void handleCustomSubmit(e)}
            className="space-y-3.5"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label
                  htmlFor="custom-src-title"
                  className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Source Title' : '资料标题'}
                </label>
                <input
                  id="custom-src-title"
                  type="text"
                  placeholder={
                    isEn
                      ? 'e.g. Storekeeper Night Witness Note'
                      : '例如：沿街便利店店主目击备忘'
                  }
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (error) setError(null);
                  }}
                  className="w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="custom-src-mod"
                  className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Modality' : '资料类型'}
                </label>
                <select
                  id="custom-src-mod"
                  value={modality}
                  onChange={(e) =>
                    setModality(e.target.value as SourceModality)
                  }
                  className="w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[13px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                >
                  <option value="document">
                    {isEn ? 'Document (.pdf / .txt)' : '文档（.pdf / .txt）'}
                  </option>
                  <option value="audio">
                    {isEn ? 'Audio (.mp3)' : '音频（.mp3）'}
                  </option>
                  <option value="image">
                    {isEn ? 'Photo (.jpg)' : '照片（.jpg）'}
                  </option>
                  <option value="video">
                    {isEn ? 'Video (.mp4)' : '视频（.mp4）'}
                  </option>
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor="custom-src-body"
                className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Excerpt or Interview Transcript' : '正文摘录或访谈转录'}
              </label>
              <textarea
                id="custom-src-body"
                rows={4}
                placeholder={
                  isEn
                    ? 'Paste interview quotes, field observations, or scene notes (e.g. mentioning Streetlamp #07, East Alley Corner, or South Street)…'
                    : '粘贴访谈记录、田野观察或画面说明（例如涉及 #07 号路灯、东巷路口或南街商业路段）…'
                }
                value={content}
                onChange={(e) => {
                  setContent(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-3 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 resize-none focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            {error && (
              <p
                role="alert"
                className="text-[12.5px] text-[var(--danger-text)]"
              >
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[36px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer transition-colors"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="submit"
                disabled={submittingNote}
                className="min-h-[36px] px-5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold whitespace-nowrap cursor-pointer transition-colors"
              >
                {submittingNote
                  ? isEn
                    ? 'Saving…'
                    : '保存中…'
                  : isEn
                    ? 'Add source'
                    : '添加资料'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

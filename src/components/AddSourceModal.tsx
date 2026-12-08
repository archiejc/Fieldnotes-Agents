import React, { useRef, useState } from 'react';
import { Check, Loader2, Plus, UploadCloud, X } from 'lucide-react';
import type { ProjectSource, SourceModality } from '../domain/data';
import type {
  ModelOnboardingStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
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
  const existingIds = new Set(existingSources.map((s) => s.id));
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
            ? 'Failed to upload and slice file.'
            : '上传并切片解析文件失败。',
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
            ? 'Failed to create field note.'
            : '创建田野笔记失败。',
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
            ? 'Failed to add case preset source.'
            : '导入预置案例素材失败。',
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
        className="fixed inset-0 bg-black/30 backdrop-blur-[8px]"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-source-modal-title"
        className="relative z-10 w-full sm:max-w-lg lg-card rounded-t-3xl sm:rounded-[28px] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5"
      >
        <div className="flex items-center justify-between gap-3">
          <h2
            id="add-source-modal-title"
            className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]"
          >
            {isEn ? 'Add Source' : '导入素材'}
          </h2>
          <button
            type="button"
            disabled={isSlicingActive}
            onClick={onClose}
            aria-label={isEn ? 'Close add source dialog' : '关闭导入素材弹窗'}
            className="h-8 w-8 rounded-full inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] disabled:opacity-40 cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="inline-flex flex-wrap p-1 rounded-full lg-track">
          <button
            type="button"
            data-testid="add-source-tab-upload"
            disabled={isSlicingActive}
            onClick={() => {
              setTab('upload');
              setError(null);
            }}
            className={`min-h-[32px] px-4 rounded-full text-[12.5px] transition-all cursor-pointer ${
              effectiveTab === 'upload'
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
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
            className={`min-h-[32px] px-4 rounded-full text-[12.5px] transition-all cursor-pointer ${
              effectiveTab === 'drive'
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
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
            className={`min-h-[32px] px-4 rounded-full text-[12.5px] transition-all cursor-pointer ${
              effectiveTab === 'custom'
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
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
              className={`min-h-[32px] px-4 rounded-full text-[12.5px] transition-all cursor-pointer ${
                effectiveTab === 'presets'
                  ? 'lg-pill-active font-semibold'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              {isEn ? 'Case Presets' : '案例预置素材'}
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
              className={`rounded-2xl border-2 border-dashed p-5 text-center transition-all cursor-pointer space-y-2.5 ${
                dragOver
                  ? 'border-[var(--accent)] bg-[var(--accent)]/8'
                  : 'border-[var(--border)] bg-[var(--surface-solid)]/75 hover:border-[var(--accent)]/45'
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
                  <p className="text-[11.5px] font-mono text-[var(--ink-muted)]">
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
                      className="w-4 h-4 text-[var(--accent)]"
                      aria-hidden="true"
                    />
                    <span>
                      {isEn
                        ? 'Drop research files here, or click to browse'
                        : '拖拽研究文件到此处，或点击浏览'}
                    </span>
                  </p>
                  <p className="text-[11.5px] text-[var(--ink-muted)]">
                    {isEn
                      ? 'Supports PDF, MP3, WAV, M4A, JPG, PNG, WEBP, MP4, MOV, TXT, MD'
                      : '支持 PDF、MP3、WAV、M4A、JPG、PNG、WEBP、MP4、MOV、TXT、MD'}
                  </p>
                </div>
              )}
            </div>

            <div
              data-testid="local-parser-zero-key-badge"
              className="rounded-xl border border-[var(--border)] bg-[var(--subtle)]/60 px-3 py-2 flex items-center gap-2 text-[11.5px] text-[var(--ink-secondary)]"
            >
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-[#34C759] shrink-0"
              />
              <span>
                {isEn
                  ? 'Local parsing · Zero paid API keys required (PP-StructureV3 Docker or built-in local layout parser)'
                  : '本地解析 · 无需付费 API Key（PP-StructureV3 Docker 或内置本地版面解析器）'}
              </span>
            </div>

            <div>
              <label
                htmlFor="upload-src-title"
                className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1"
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
                className="w-full h-10 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13.5px] text-[var(--ink)]"
              />
            </div>

            {isSlicingActive && (
              <div
                role="status"
                aria-live="polite"
                data-testid="stage01-slicing-progress"
                className="rounded-2xl border border-[var(--accent)]/25 bg-[var(--accent)]/8 p-3.5 space-y-1"
              >
                <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--accent)]">
                  <Loader2
                    className="w-4 h-4 animate-spin shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {isEn
                      ? 'Stage 01 · Extracting anchors, themes, and evidence boundaries…'
                      : '阶段 01 · 正在解析锚点、主题聚类与证据边界…'}
                  </span>
                </div>
                <p className="text-[11.5px] text-[var(--ink-muted)] pl-6">
                  {isEn
                    ? 'Curate first, structure second: only Stage 01 slices are extracted now; Ontology and Graph await your review.'
                    : '先整理后建构：当前仅抽取阶段 01 切片，本体框架与知识图谱将等待你审阅后生成。'}
                </p>
              </div>
            )}

            {error && (
              <p
                role="alert"
                className="text-[12.5px] text-[#FF3B30] dark:text-[#FF453A]"
              >
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isSlicingActive}
                onClick={onClose}
                className="lg-btn min-h-[36px] px-4 rounded-full text-[13px] font-medium text-[var(--ink-muted)] disabled:opacity-40 cursor-pointer"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="submit"
                data-testid="upload-source-submit"
                disabled={!selectedFile || isSlicingActive}
                className="min-h-[36px] px-5 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 text-white text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                {isSlicingActive && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>
                  {isSlicingActive
                    ? isEn
                      ? 'Slicing…'
                      : '正在切片…'
                    : isEn
                      ? 'Upload & Slice'
                      : '上传并切片'}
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
                  className="rounded-2xl border border-[var(--border)] p-3.5 flex items-start justify-between gap-4 bg-[var(--surface-solid)]/80"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <ModalityVisualIcon
                      kind={preset.source.modality}
                      size="sm"
                      decorative
                    />
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] font-mono text-[var(--ink-muted)]">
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
                      <p className="text-[12px] leading-relaxed text-[var(--ink-muted)]">
                        {preset.source.summary}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={addingPresetId !== null}
                    onClick={() => void handlePresetClick(preset.presetId)}
                    className={`min-h-[32px] px-3.5 rounded-full text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                      alreadyAdded
                        ? 'lg-btn text-[var(--ink-muted)]'
                        : 'bg-[var(--accent)] hover:opacity-90 text-white'
                    }`}
                  >
                    {isAdding ? (
                      <>
                        <Loader2
                          className="w-3.5 h-3.5 animate-spin"
                          aria-hidden="true"
                        />
                        <span>{isEn ? 'Adding…' : '导入中…'}</span>
                      </>
                    ) : alreadyAdded ? (
                      <>
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{isEn ? 'Added' : '已导入'}</span>
                      </>
                    ) : (
                      <>
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{isEn ? 'Add' : '导入'}</span>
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
                  className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  {isEn ? 'Source Title' : '素材标题'}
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
                  className="w-full h-10 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13.5px] text-[var(--ink)]"
                />
              </div>
              <div>
                <label
                  htmlFor="custom-src-mod"
                  className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1"
                >
                  {isEn ? 'Modality' : '模态类型'}
                </label>
                <select
                  id="custom-src-mod"
                  value={modality}
                  onChange={(e) =>
                    setModality(e.target.value as SourceModality)
                  }
                  className="w-full h-10 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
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
                className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1"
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
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] p-3 text-[13.5px] text-[var(--ink)] resize-none"
              />
            </div>

            {error && (
              <p
                role="alert"
                className="text-[12.5px] text-[#FF3B30] dark:text-[#FF453A]"
              >
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="lg-btn min-h-[36px] px-4 rounded-full text-[13px] font-medium text-[var(--ink-muted)] cursor-pointer"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="submit"
                disabled={submittingNote}
                className="min-h-[36px] px-5 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-45 text-white text-[13px] font-medium whitespace-nowrap cursor-pointer"
              >
                {submittingNote
                  ? isEn
                    ? 'Saving…'
                    : '保存中…'
                  : isEn
                    ? 'Add Source'
                    : '添加素材'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

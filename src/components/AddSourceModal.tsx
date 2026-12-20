import React, { useRef, useState } from 'react';
import { Check, Loader2, Plus, UploadCloud, X } from 'lucide-react';
import type { ProjectSource, SourceModality } from '../domain/data';
import type { ModelOnboardingStatus, ParserServiceStatus, TaskModelSlot } from '../domain/apiTypes';
import { case04TemplateId } from '../domain/case04Ids';
import { getStagedPresetSourcesForLocale } from '../domain/case04En';
import { getModalitySingularLabel, useLocale } from '../domain/i18n';
import { isModelNotConfiguredError } from '../api/client';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { GoogleDriveSourceTab } from './GoogleDriveSourceTab';

export type AddSourceTabId = 'upload' | 'drive' | 'custom' | 'presets';
export interface ModelSetupRedirectInfo { requiredSlot: TaskModelSlot; message: string; modelStatus?: ModelOnboardingStatus; }
export interface UploadParsingBadgeInfo { mode: string; isGuaranteedOffline: boolean; mayUseRemoteModel: boolean; tone: 'offline_safe' | 'remote_or_vision' | 'neutral'; text: string; }
export interface AddSourceModalProps {
  open: boolean;
  existingSources: ProjectSource[];
  projectId?: string;
  isCase04Seed?: boolean;
  initialTab?: AddSourceTabId;
  defaultUploading?: boolean;
  parserStatus?: ParserServiceStatus | null;
  modelStatus?: ModelOnboardingStatus | null;
  onClose: () => void;
  onUploadFile?: (file: File, customTitle?: string) => Promise<void>;
  onAddPreset: (presetId: string) => void | Promise<void>;
  onAddCustom: (title: string, modality: SourceModality, content: string) => (string | null) | Promise<string | null>;
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void;
}

const MODALITY_MATCHERS: ReadonlyArray<{ modality: SourceModality; exts: readonly string[]; mimeExact?: string; mimePrefix: string }> = [
  { modality: 'document', exts: ['.pdf', '.txt', '.md'], mimeExact: 'application/pdf', mimePrefix: 'text/' },
  { modality: 'audio', exts: ['.mp3', '.wav', '.m4a', '.ogg'], mimePrefix: 'audio/' },
  { modality: 'image', exts: ['.jpg', '.jpeg', '.png', '.webp'], mimePrefix: 'image/' },
  { modality: 'video', exts: ['.mp4', '.mov', '.webm'], mimePrefix: 'video/' },
];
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
const INPUT_CLS = 'w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]';
const DISABLED_CLS = 'disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';
const BTN_CANCEL_CLS = `min-h-[36px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[13px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] ${DISABLED_CLS} cursor-pointer transition-colors`;
const BTN_PRIMARY_CLS = `min-h-[36px] px-5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:border ${DISABLED_CLS} text-[13px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors`;

function isLoopbackEndpointUrl(endpoint: string | null | undefined): boolean {
  if (!endpoint) return false;
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch { return false; }
}

const makeBadge = (mode: string, isGuaranteedOffline: boolean, mayUseRemoteModel: boolean, tone: UploadParsingBadgeInfo['tone'], text: string): UploadParsingBadgeInfo =>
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
    const reason = planned.reason?.trim() || '';
    const suffix = reason ? (isEn ? ` (${reason})` : `（${reason}）`) : '';
    if (planned.isGuaranteedOffline === true) return makeBadge(planned.mode, true, Boolean(planned.mayUseRemoteModel), 'offline_safe', t(`本地离线解析 · ${label}${suffix}`, `Local offline parsing · ${label}${suffix}`));
    if (planned.mayUseRemoteModel) return makeBadge(planned.mode, false, true, 'remote_or_vision', t(`上传解析路线：${label} · 可能调用已配置的多模态/远程模型${suffix}`, `Upload route: ${label} · May use configured remote/vision model${suffix}`));
    return makeBadge(planned.mode, false, false, 'neutral', t(`上传解析路线：${label}${suffix}`, `Upload route: ${label}${suffix}`));
  }

  const mmSlot = modelStatus?.slots?.multimodal_ingest;
  const hasExternalMm = Boolean(mmSlot?.configured && ['gemini_api', 'vertex_adc', 'openai_compatible'].includes(mmSlot.providerKind ?? ''));
  if (eff) {
    const remotePair = REMOTE_BADGE_MAP[eff.mode];
    if (remotePair) return makeBadge(eff.mode, false, true, 'remote_or_vision', t(remotePair[0], remotePair[1]));
    if (eff.mode === 'local_vlm_openai') {
      const localOnly = isLoopbackEndpointUrl(eff.endpoint) && !hasExternalMm;
      return makeBadge(eff.mode, localOnly, !localOnly, localOnly ? 'offline_safe' : 'remote_or_vision',
        localOnly ? t('本地离线解析 · 本机视觉模型', 'Local offline parsing · Local VLM') : t('上传解析路线：视觉模型 · 可能调用远程或已配置的视觉接口', 'Upload route: Vision Model · May call remote or configured vision endpoint'));
    }
    const label = eff.mode === 'pp_structure_v3_gpu' ? 'PP-StructureV3 GPU' : eff.mode === 'pp_structure_v3_docker' ? 'PP-StructureV3 Docker' : t('内置本地解析', 'Built-in Local Parser');
    return hasExternalMm
      ? makeBadge(eff.mode, false, true, 'remote_or_vision', t(`上传解析路线：${label} + 已配置的${mmSlot?.providerLabel || '视觉'}模型协同`, `Upload route: ${label} + configured ${mmSlot?.providerLabel || 'vision'} model`))
      : makeBadge(eff.mode, true, false, 'offline_safe', t(`本地离线解析 · ${label}`, `Local offline parsing · ${label}`));
  }
  if (hasExternalMm && mmSlot) {
    return makeBadge('hybrid_configured', false, true, 'remote_or_vision', t(`上传解析路线：${mmSlot.providerLabel || '已配置视觉模型'}（含本地版面保底）`, `Upload route: ${mmSlot.providerLabel || 'Configured vision model'} with local layout fallback`));
  }
  if (modelStatus) {
    return makeBadge('builtin_local', true, false, 'offline_safe', t('本地离线解析 · PP-StructureV3 Docker 或内置本地版面解析', 'Local offline parsing · PP-StructureV3 Docker or built-in local layout parser'));
  }
  return makeBadge('auto', false, false, 'neutral', t('本地版面解析（PP-StructureV3 Docker 或内置保底解析）· 若已配置视觉模型将按需协同', 'Local layout parser (PP-StructureV3 Docker or built-in fallback) · Uses configured vision model if enabled'));
}

export function inferModalityFromFile(file: Pick<File, 'name' | 'type'>): SourceModality | null {
  const lower = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();
  return MODALITY_MATCHERS.find((m) => m.exts.some((ext) => lower.endsWith(ext)) || (m.mimeExact && mime === m.mimeExact) || mime.startsWith(m.mimePrefix))?.modality ?? null;
}

const formatFileSize = (bytes: number) =>
  !Number.isFinite(bytes) || bytes < 1024 ? `${Math.max(0, bytes)} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`;

export function AddSourceModal({
  open, existingSources, isCase04Seed, initialTab, defaultUploading = false,
  parserStatus = null, modelStatus = null, onClose, onUploadFile, onAddPreset,
  onAddCustom, onRequireModelSetup,
}: AddSourceModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const showPresets = isCase04Seed !== false;
  const stagedPresets = getStagedPresetSourcesForLocale(locale);
  const uploadBadge = resolveUploadParsingBadgeInfo(parserStatus, modelStatus, isEn);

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

  const effectiveTab: AddSourceTabId = tab === 'presets' && !showPresets ? 'upload' : tab;
  const existingIds = new Set(existingSources.map((s) => case04TemplateId(s.id)));
  const inferredModality = selectedFile ? inferModalityFromFile(selectedFile) : null;
  const suggestedTitle = selectedFile ? selectedFile.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ') : '';
  const isSlicingActive = uploading || driveImporting || defaultUploading;

  const pickFile = (file: File | undefined | null) => {
    if (!file) return;
    if (!inferModalityFromFile(file)) {
      return setError(t('不支持的文件类型。请上传 PDF、MP3、WAV、M4A、JPG、PNG、WEBP、MP4、MOV、TXT 或 MD。', 'Unsupported file type. Upload PDF, MP3, WAV, M4A, JPG, PNG, WEBP, MP4, MOV, TXT, or MD.'));
    }
    setSelectedFile(file); setError(null);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) return setError(t('请先选择或拖拽一份多模态文件。', 'Select or drop a multimodal file first.'));
    if (!onUploadFile) return setError(t('文件上传通道尚未就绪。', 'Upload channel is not ready yet.'));
    setUploading(true); setError(null);
    try {
      await onUploadFile(selectedFile, uploadTitle.trim() || suggestedTitle || undefined);
      setSelectedFile(null); setUploadTitle('');
    } catch (err: unknown) {
      const anyErr = err as { status?: number; errorCode?: string; requiredSlot?: TaskModelSlot; message?: string; modelStatus?: ModelOnboardingStatus } | null;
      if (isModelNotConfiguredError(err) || anyErr?.status === 428 || anyErr?.errorCode === 'MODEL_NOT_CONFIGURED') {
        const requiredSlot: TaskModelSlot = isModelNotConfiguredError(err) ? err.requiredSlot : anyErr?.requiredSlot ?? 'multimodal_ingest';
        const message = (err instanceof Error && err.message) || anyErr?.message ||
          t(`此操作需要为 "${requiredSlot}" 模型槽位绑定本机 CLI 或模型接口。`, `Model slot "${requiredSlot}" needs an active host CLI or provider binding for this action.`);
        setUploading(false);
        if (onRequireModelSetup) {
          onRequireModelSetup({ requiredSlot, message, modelStatus: isModelNotConfiguredError(err) ? err.modelStatus : anyErr?.modelStatus });
          onClose();
          return;
        }
        return setError(message);
      }
      setError(err instanceof Error ? err.message : t('上传并提取文件失败。', 'Failed to upload and extract file.'));
    } finally { setUploading(false); }
  };

  const handleCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingNote) return;
    setSubmittingNote(true);
    try {
      const err = await onAddCustom(title, modality, content);
      if (err) return setError(err);
      setTitle(''); setContent(''); setError(null);
    } catch (err) { setError(err instanceof Error ? err.message : t('保存研究笔记失败。', 'Failed to save note source.')); }
    finally { setSubmittingNote(false); }
  };

  const handlePresetClick = async (presetId: string) => {
    if (addingPresetId) return;
    setAddingPresetId(presetId); setError(null);
    try { await onAddPreset(presetId); }
    catch (err) { setError(err instanceof Error ? err.message : t('添加示例资料失败。', 'Failed to add sample source.')); }
    finally { setAddingPresetId(null); }
  };

  const renderFooter = (submitEl: React.ReactNode, cancelDisabled = false) => (
    <>
      {error && <p role="alert" className="text-[12.5px] text-[var(--danger-text)]">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" disabled={cancelDisabled} onClick={onClose} className={BTN_CANCEL_CLS}>{t('取消', 'Cancel')}</button>
        {submitEl}
      </div>
    </>
  );

  const badgeDotCls = uploadBadge.tone === 'offline_safe' ? 'bg-[var(--success)]' : uploadBadge.tone === 'remote_or_vision' ? 'bg-[var(--tension)]' : 'bg-[var(--ink-muted)]';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div aria-hidden="true" onClick={() => !isSlicingActive && onClose()} className="fixed inset-0 bg-[var(--scrim)]" />
      <div role="dialog" aria-modal="true" aria-labelledby="add-source-modal-title"
        className="relative z-10 w-full sm:max-w-lg rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[var(--shadow-modal)]">
        <div className="flex items-center justify-between gap-3">
          <h2 id="add-source-modal-title" className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]">{t('添加资料', 'Add source')}</h2>
          <button type="button" disabled={isSlicingActive} onClick={onClose} aria-label={t('关闭添加资料弹窗', 'Close add source dialog')}
            className={`h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] ${DISABLED_CLS} cursor-pointer transition-colors`}>
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="inline-flex flex-wrap gap-1 p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]">
          {TABS.filter((item) => !item.presetOnly || showPresets).map((item) => (
            <button key={item.id} type="button" data-testid={`add-source-tab-${item.id}`} disabled={isSlicingActive}
              onClick={() => { setTab(item.id); setError(null); }}
              className={`min-h-[30px] px-3.5 rounded-[4px] text-[12.5px] transition-colors cursor-pointer ${
                effectiveTab === item.id ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] font-semibold' : 'border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
              }`}>
              {t(item.zh, item.en)}
            </button>
          ))}
        </div>

        {effectiveTab === 'upload' ? (
          <form onSubmit={(e) => void handleUploadSubmit(e)} className="space-y-4">
            <input ref={fileInputRef} id="upload-source-file" data-testid="upload-source-file-input" type="file"
              accept=".pdf,.mp3,.wav,.m4a,.jpg,.jpeg,.png,.webp,.mp4,.mov,.txt,.md" onChange={(e) => pickFile(e.target.files?.[0])} className="sr-only" />
            <div role="button" tabIndex={0} data-testid="upload-dropzone"
              onClick={() => !isSlicingActive && fileInputRef.current?.click()}
              onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !isSlicingActive) { e.preventDefault(); fileInputRef.current?.click(); } }}
              onDragEnter={(e) => { e.preventDefault(); if (!isSlicingActive) setDragOver(true); }}
              onDragOver={(e) => { e.preventDefault(); if (!isSlicingActive) setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!isSlicingActive) pickFile(e.dataTransfer.files?.[0]); }}
              className={`rounded-[8px] border-2 border-dashed p-5 text-center transition-colors cursor-pointer space-y-2.5 ${
                dragOver ? 'border-[var(--accent)] bg-[var(--accent-tint)]' : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--accent)]/50'
              }`}>
              <div className="flex justify-center"><ModalityVisualIcon kind={inferredModality ?? 'curation'} size="md" decorative /></div>
              {selectedFile ? (
                <div className="space-y-0.5">
                  <p className="text-[13.5px] font-semibold text-[var(--ink)] truncate">{selectedFile.name}</p>
                  <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                    {inferredModality ? getModalitySingularLabel(inferredModality, locale) : t('文件', 'File')} · {formatFileSize(selectedFile.size)}
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="text-[13.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5">
                    <UploadCloud className="w-4 h-4 text-[var(--accent-text)]" aria-hidden="true" />
                    <span>{t('拖拽研究文件到此处，或点击浏览', 'Drop research files here, or click to browse')}</span>
                  </p>
                  <p className="text-[11.5px] text-[var(--ink-secondary)]">{t('支持 PDF、MP3、WAV、M4A、JPG、PNG、WEBP、MP4、MOV、TXT、MD', 'Supports PDF, MP3, WAV, M4A, JPG, PNG, WEBP, MP4, MOV, TXT, MD')}</p>
                </div>
              )}
            </div>

            <div data-testid="local-parser-zero-key-badge" data-planned-mode={uploadBadge.mode}
              data-guaranteed-offline={uploadBadge.isGuaranteedOffline ? 'true' : 'false'}
              className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 flex items-center gap-2 text-[11.5px] text-[var(--ink-secondary)]">
              <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${badgeDotCls}`} />
              <span>{uploadBadge.text}</span>
            </div>

            <div>
              <label htmlFor="upload-src-title" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('自定义标题（可选）', 'Custom Title (Optional)')}</label>
              <input id="upload-src-title" type="text" value={uploadTitle} disabled={isSlicingActive} onChange={(e) => setUploadTitle(e.target.value)}
                placeholder={suggestedTitle || t('例如：东巷配电箱夜间巡检录音', 'e.g. East Alley Junction Box Night Patrol Audio')} className={`${INPUT_CLS} placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100`} />
            </div>

            {isSlicingActive && (
              <div role="status" aria-live="polite" data-testid="stage01-slicing-progress" className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3.5 space-y-1">
                <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--accent-text)]">
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  <span>{t('阶段 01 · 正在提取锚点、主题聚类与证据边界…', 'Stage 01 · Extracting anchors, themes, and evidence boundaries…')}</span>
                </div>
                <p className="text-[11.5px] text-[var(--ink-secondary)] pl-6">
                  {t('先整理后建构：当前仅提取阶段 01 摘录，本体框架与知识图谱将等待你审阅后生成。', 'Curate first, structure second: only Stage 01 excerpts are extracted now; Ontology and Graph await your review.')}
                </p>
              </div>
            )}

            {renderFooter(
              <button type="submit" data-testid="upload-source-submit" disabled={!selectedFile || isSlicingActive} className={BTN_PRIMARY_CLS}>
                {isSlicingActive && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                <span>{isSlicingActive ? t('正在提取…', 'Extracting…') : t('上传并提取', 'Upload & extract')}</span>
              </button>,
              isSlicingActive,
            )}
          </form>
        ) : effectiveTab === 'drive' ? (
          <GoogleDriveSourceTab disabled={uploading || defaultUploading} onClose={onClose} onUploadFile={onUploadFile} onRequireModelSetup={onRequireModelSetup} onBusyChange={setDriveImporting} />
        ) : effectiveTab === 'presets' ? (
          <div className="space-y-2.5">
            {stagedPresets.map((preset) => {
              const alreadyAdded = existingIds.has(preset.source.id);
              const isAdding = addingPresetId === preset.presetId;
              return (
                <div key={preset.presetId} className="rounded-[8px] border border-[var(--border)] p-3.5 flex items-start justify-between gap-4 bg-[var(--surface)]">
                  <div className="flex items-start gap-3 min-w-0">
                    <ModalityVisualIcon kind={preset.source.modality} size="sm" decorative />
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)] tabular-nums">
                        <span>{getModalitySingularLabel(preset.source.modality, locale)}</span><span>·</span><span className="truncate">{preset.source.filename}</span>
                      </div>
                      <h3 className="text-[13.5px] font-semibold text-[var(--ink)]">{preset.source.title}</h3>
                      <p className="text-[12px] leading-relaxed text-[var(--ink-secondary)]">{preset.source.summary}</p>
                    </div>
                  </div>
                  <button type="button" disabled={addingPresetId !== null} onClick={() => void handlePresetClick(preset.presetId)}
                    className={`min-h-[32px] px-3.5 rounded-[6px] text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                      alreadyAdded ? 'border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)]' : `bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold disabled:border ${DISABLED_CLS}`
                    }`}>
                    {isAdding ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : alreadyAdded ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <Plus className="w-3.5 h-3.5" aria-hidden="true" />}
                    <span>{isAdding ? t('添加中…', 'Adding…') : alreadyAdded ? t('已添加', 'Added') : t('添加', 'Add')}</span>
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <form onSubmit={(e) => void handleCustomSubmit(e)} className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label htmlFor="custom-src-title" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('资料标题', 'Source Title')}</label>
                <input id="custom-src-title" type="text" placeholder={t('例如：沿街便利店店主目击备忘', 'e.g. Storekeeper Night Witness Note')}
                  value={title} onChange={(e) => { setTitle(e.target.value); if (error) setError(null); }} className={`${INPUT_CLS} placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100`} />
              </div>
              <div>
                <label htmlFor="custom-src-mod" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('资料类型', 'Modality')}</label>
                <select id="custom-src-mod" value={modality} onChange={(e) => setModality(e.target.value as SourceModality)}
                  className="w-full h-10 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[13px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]">
                  {MODALITY_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{t(opt.zh, opt.en)}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label htmlFor="custom-src-body" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('正文摘录或访谈转录', 'Excerpt or Interview Transcript')}</label>
              <textarea id="custom-src-body" rows={4} value={content} onChange={(e) => { setContent(e.target.value); if (error) setError(null); }}
                placeholder={t('粘贴访谈记录、田野观察或画面说明（例如涉及 #07 号路灯、东巷路口或南街商业路段）…', 'Paste interview quotes, field observations, or scene notes (e.g. mentioning Streetlamp #07, East Alley Corner, or South Street)…')}
                className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-3 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 resize-none focus:outline-none focus:border-[var(--accent)]" />
            </div>
            {renderFooter(
              <button type="submit" disabled={submittingNote} className={BTN_PRIMARY_CLS}>{submittingNote ? t('保存中…', 'Saving…') : t('添加资料', 'Add source')}</button>,
            )}
          </form>
        )}
      </div>
    </div>
  );
}

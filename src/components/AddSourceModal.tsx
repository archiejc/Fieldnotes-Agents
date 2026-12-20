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
import { CLS_DISABLED, CLS_SM_RAIL, errMessage } from './setupSharedUi';

export type AddSourceTabId = 'upload' | 'drive' | 'custom' | 'presets';
export interface ModelSetupRedirectInfo { requiredSlot: TaskModelSlot, message: string, modelStatus?: ModelOnboardingStatus }
export interface UploadParsingBadgeInfo {
  mode: string, isGuaranteedOffline: boolean, mayUseRemoteModel: boolean
  tone: 'offline_safe' | 'remote_or_vision' | 'neutral', text: string
}
export interface AddSourceModalProps {
  open: boolean, existingSources: ProjectSource[], projectId?: string, isCase04Seed?: boolean
  initialTab?: AddSourceTabId, defaultUploading?: boolean, parserStatus?: ParserServiceStatus | null
  modelStatus?: ModelOnboardingStatus | null, onClose: () => void
  onUploadFile?: (file: File, customTitle?: string) => Promise<void>
  onAddPreset: (presetId: string) => void | Promise<void>
  onAddCustom: (title: string, modality: SourceModality, content: string) => (string | null) | Promise<string | null>
  onRequireModelSetup?: (info: ModelSetupRedirectInfo) => void
}

const MODALITY_MATCHERS: ReadonlyArray<{ modality: SourceModality, exts: readonly string[], mimeExact?: string, mimePrefix: string }> = [
  { modality: 'document', exts: ['.pdf', '.txt', '.md'], mimeExact: 'application/pdf', mimePrefix: 'text/' },
  { modality: 'audio', exts: ['.mp3', '.wav', '.m4a', '.ogg'], mimePrefix: 'audio/' },
  { modality: 'image', exts: ['.jpg', '.jpeg', '.png', '.webp'], mimePrefix: 'image/' },
  { modality: 'video', exts: ['.mp4', '.mov', '.webm'], mimePrefix: 'video/' },
];
const MODALITY_OPTIONS: ReadonlyArray<{ value: SourceModality, zh: string, en: string }> = [
  { value: 'document', zh: '文档（.pdf / .txt）', en: 'Document (.pdf / .txt)' },
  { value: 'audio', zh: '音频（.mp3）', en: 'Audio (.mp3)' },
  { value: 'image', zh: '照片（.jpg）', en: 'Photo (.jpg)' },
  { value: 'video', zh: '视频（.mp4）', en: 'Video (.mp4)' },
];
const TABS: ReadonlyArray<{ id: AddSourceTabId, zh: string, en: string, presetOnly?: boolean }> = [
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
const C_PRIM = `min-h-[36px] px-5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:border ${CLS_DISABLED} text-[13px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer`;
const C_DLG = 'relative z-10 w-full sm:max-w-lg rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5 shadow-[var(--shadow-modal)]';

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

export function inferModalityFromFile(file: Pick<File, 'name' | 'type'>): SourceModality | null {
  const lower = (file.name || '').toLowerCase();
  const mime = (file.type || '').toLowerCase();
  return MODALITY_MATCHERS.find((m) => m.exts.some((e) => lower.endsWith(e)) || (m.mimeExact && mime === m.mimeExact) || mime.startsWith(m.mimePrefix))?.modality ?? null;
}

const fmtSize = (b: number) =>
  !Number.isFinite(b) || b < 1024 ? `${Math.max(0, b)} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`;

export function AddSourceModal({
  open, existingSources, isCase04Seed, initialTab, defaultUploading = false,
  parserStatus = null, modelStatus = null, onClose, onUploadFile, onAddPreset, onAddCustom, onRequireModelSetup,
}: AddSourceModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const showPresets = isCase04Seed !== false;
  const presets = getStagedPresetSourcesForLocale(locale);
  const badge = resolveUploadParsingBadgeInfo(parserStatus, modelStatus, isEn);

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
  const fileRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const effectiveTab: AddSourceTabId = tab === 'presets' && !showPresets ? 'upload' : tab;
  const existingIds = new Set(existingSources.map((s) => case04TemplateId(s.id)));
  const inferred = selectedFile ? inferModalityFromFile(selectedFile) : null;
  const suggested = selectedFile ? selectedFile.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ') : '';
  const slicing = uploading || driveImporting || defaultUploading;
  const dotCls = badge.tone === 'offline_safe' ? 'bg-[var(--success)]' : badge.tone === 'remote_or_vision' ? 'bg-[var(--tension)]' : 'bg-[var(--ink-muted)]';

  const pickFile = (file: File | undefined | null) => {
    if (!file) return;
    if (!inferModalityFromFile(file)) return setError(t('不支持的文件类型。请上传 PDF、MP3、WAV、M4A、JPG、PNG、WEBP、MP4、MOV、TXT 或 MD。', 'Unsupported file type. Upload PDF, MP3, WAV, M4A, JPG, PNG, WEBP, MP4, MOV, TXT, or MD.'));
    setSelectedFile(file);
    setError(null);
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) return setError(t('请先选择或拖拽一份多模态文件。', 'Select or drop a multimodal file first.'));
    if (!onUploadFile) return setError(t('文件上传通道尚未就绪。', 'Upload channel is not ready yet.'));
    setUploading(true);
    setError(null);
    try {
      await onUploadFile(selectedFile, uploadTitle.trim() || suggested || undefined);
      setSelectedFile(null);
      setUploadTitle('');
    } catch (err: unknown) {
      const ae = err as { status?: number, errorCode?: string, requiredSlot?: TaskModelSlot, message?: string, modelStatus?: ModelOnboardingStatus } | null;
      if (isModelNotConfiguredError(err) || ae?.status === 428 || ae?.errorCode === 'MODEL_NOT_CONFIGURED') {
        const requiredSlot: TaskModelSlot = isModelNotConfiguredError(err) ? err.requiredSlot : (ae?.requiredSlot ?? 'multimodal_ingest');
        const message = (err instanceof Error && err.message) || ae?.message || t(
        `此操作需要为 "${requiredSlot}" 模型槽位绑定本机 CLI 或模型接口。`,
        `Model slot "${requiredSlot}" needs an active host CLI or provider binding for this action.`,
      );
        setUploading(false);
        if (onRequireModelSetup) {
          onRequireModelSetup({ requiredSlot, message, modelStatus: isModelNotConfiguredError(err) ? err.modelStatus : ae?.modelStatus });
          return onClose();
        }
        return setError(message);
      }
      setError(errMessage(err, t('上传并提取文件失败。', 'Failed to upload and extract file.')));
    } finally {
      setUploading(false);
    }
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

  const footer = (btn: React.ReactNode, cancelOff = false) => (
    <>
      {error && <p role="alert" className="text-[12.5px] text-[var(--danger-text)]">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" disabled={cancelOff} onClick={onClose} className={C_CANCEL}>{t('取消', 'Cancel')}</button>
        {btn}
      </div>
    </>
  );

  const uploadView = (
    <form onSubmit={(e) => void handleUpload(e)} className="space-y-4">
      <input
        ref={fileRef} id="upload-source-file" data-testid="upload-source-file-input" type="file"
        accept=".pdf,.mp3,.wav,.m4a,.jpg,.jpeg,.png,.webp,.mp4,.mov,.txt,.md"
        onChange={(e) => pickFile(e.target.files?.[0])} className="sr-only"
      />
      <div
        role="button" tabIndex={0} data-testid="upload-dropzone"
        onClick={() => !slicing && fileRef.current?.click()}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && !slicing) {
            e.preventDefault();
            fileRef.current?.click();
          }
        }}
        onDragEnter={(e) => {
          e.preventDefault();
          if (!slicing) setDragOver(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!slicing) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (!slicing) pickFile(e.dataTransfer.files?.[0]);
        }}
        className={`rounded-[8px] border-2 border-dashed p-5 text-center transition-colors cursor-pointer space-y-2.5 ${
          dragOver ? 'border-[var(--accent)] bg-[var(--accent-tint)]' : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--accent)]/50'
        }`}
      >
        <div className="flex justify-center"><ModalityVisualIcon kind={inferred ?? 'curation'} size="md" decorative /></div>
        {selectedFile ? (
          <div className="space-y-0.5">
            <p className="text-[13.5px] font-semibold text-[var(--ink)] truncate">{selectedFile.name}</p>
            <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">{inferred ? getModalitySingularLabel(inferred, locale) : t('文件', 'File')} · {fmtSize(selectedFile.size)}</p>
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
      <div
        data-testid="local-parser-zero-key-badge" data-planned-mode={badge.mode}
        data-guaranteed-offline={badge.isGuaranteedOffline ? 'true' : 'false'}
        className={`${CLS_SM_RAIL} px-3 py-2 flex items-center gap-2 text-[11.5px] text-[var(--ink-secondary)]`}
      >
        <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
        <span>{badge.text}</span>
      </div>
      <div>
        <label htmlFor="upload-src-title" className="block text-[11.5px] font-medium text-[var(--ink-secondary)] mb-1">{t('自定义标题（可选）', 'Custom Title (Optional)')}</label>
        <input
          id="upload-src-title" type="text" value={uploadTitle} disabled={slicing} onChange={(e) => setUploadTitle(e.target.value)}
          placeholder={suggested || t('例如：东巷配电箱夜间巡检录音', 'e.g. East Alley Junction Box Night Patrol Audio')}
          className={`${C_INP} placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100`}
        />
      </div>
      {slicing && (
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
      {footer(
        <button type="submit" data-testid="upload-source-submit" disabled={!selectedFile || slicing} className={C_PRIM}>
          {slicing && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
          <span>{slicing ? t('正在提取…', 'Extracting…') : t('上传并提取', 'Upload & extract')}</span>
        </button>,
        slicing,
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
      <div aria-hidden="true" onClick={() => !slicing && onClose()} className="fixed inset-0 bg-[var(--scrim)]" />
      <div role="dialog" aria-modal="true" aria-labelledby="add-source-modal-title" className={C_DLG}>
        <div className="flex items-center justify-between gap-3">
          <h2 id="add-source-modal-title" className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]">{t('添加资料', 'Add source')}</h2>
          <button
            type="button" disabled={slicing} onClick={onClose} aria-label={t('关闭添加资料弹窗', 'Close add source dialog')}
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
          <GoogleDriveSourceTab disabled={uploading || defaultUploading} onClose={onClose} onUploadFile={onUploadFile} onRequireModelSetup={onRequireModelSetup} onBusyChange={setDriveImporting} />
        ) : effectiveTab === 'presets' ? presetsView : customView}
      </div>
    </div>
  );
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import {
  CASE_04_PROJECT_ID, CASE_DOSSIER_TITLE, STAGES,
  normalizeWorkspaceStage, resolveLegacySynthesisViewState,
  type AgentActionChip, type AgentMessage, type DeliverableKind, type GeneratedArtifact,
  type OntologyLensId, type PageUpdateNotice, type SliceFocusThemeId,
  type SourceModality, type StageId,
} from './domain/data';
import type { DuplicateSourceInfo, GraphNodeLayoutEntry, ImportProjectRequest, MissingBlobSourceInfo, ModelOnboardingStatus, PatchGraphLayoutRequest, ProjectSummary, SidekickExplicitAction, TaskModelSlot, TrashedSourceItem, WorkspaceDirScanImportResponse } from './domain/apiTypes';
import {
  applyLocalGraphLayoutOverlay, createEmptyGraphLayoutOverlay,
  type GraphLayoutChangePayload, type LocalGraphLayoutOverlay,
} from './domain/graphArrange';
import {
  addCustomNoteSource, addPresetSource, applyCurateFilters, applyOntologyLens,
  applySliceFocusCluster, approveAllHighStakesLeads, approveGraphLead,
  createInitialStudioState, deriveKnowledgeGraph, focusAllSources, formatArtifactAsMarkdown,
  jumpToCuratedSlice, planSidekickThinkingSteps, resetCurateFilters, sendAgentMessage,
  toggleSliceFocus, toggleSourceInclusion,
  type CurateFilterPatch, type EvidenceGapAction, type StudioState,
} from './domain/workspace';
import {
  ApiHttpError, activateProject, buildKnowledgeGraph, checkDuplicateSource, computeFileSha256Hex,
  createProject, createSourceNote,
  deleteProject, deleteSource, downloadProjectExport, emptySourceTrash, fetchProjectExport,
  getBootstrap, getMcpInstallGuide, importProjectBackup, ingestSourcePreset,
  isDuplicateSourceError, isModelNotConfiguredError, listProjects, listTrashedSources,
  patchCuration, patchGraphLayout, rebindSourceBlob, resliceSource, restoreSource, scanImportProjectWorkspaceDir, seedCase04Project,
  streamSidekick, switchOntologyLens, triggerBrowserDownload, updateProjectVisibility,
  updateProjectWorkspaceDir, uploadSourceFile,
} from './api/client';
import type { PluginInstallGuide, SupportedPluginHostId } from '../server/mcp/hostConfigs';
import { TopNav } from './components/TopNav';
import { ProjectHub } from './components/ProjectHub';
import { DeleteProjectConfirmModal } from './components/DeleteProjectConfirmModal';
import { EvidenceLocker } from './components/EvidenceLocker';
import { SourcesStage, type UndoDeleteBannerInfo } from './components/SourcesStage';
import { OntologyStage } from './components/OntologyStage';
import { GraphStudioStage, type GraphFocusRequest } from './components/GraphStudioStage';
import { SynthesisReportWorkbench } from './components/SynthesisReportWorkbench';
import { AgentRail, type AgentWorkingState } from './components/AgentRail';
import { reconcileSlicesAfterLiveUpdate } from './domain/curationHelpers';
import { buildSectionRefinementPrompt, reportMarkdownFilename, resolveReportSelection } from './domain/reportHelpers';
import { AddSourceModal, type ModelSetupRedirectInfo } from './components/AddSourceModal';
import { GoogleDriveModal } from './components/GoogleDriveModal';
import { PluginConnectModal, type UnifiedConnectMode } from './components/PluginConnectModal';
import { SidekickModelSetupCard, type SetupChannelTab } from './components/SidekickModelSetupCard';
import { DesktopUpdateModal } from './components/DesktopUpdateModal';
import { DesktopUpdaterProvider } from './domain/desktopUpdater';
import { retainProjectFolder, formatShortFolderName, getDesktopProjectFolderBridge, isWorkspaceDirDisconnected } from './domain/desktopProjectFolder';
import { WorkspaceDirScanModal } from './components/WorkspaceDirScanModal';
import { useCloudAuth } from './auth/CloudAuthContext';
import { getDriveAuthSnapshot, initDriveAuth } from './lib/googleDriveAuth';
import { LOCALE_STORAGE_KEY, LocaleProvider, formatCurationNotice, getPresetLensShortLabel, resolveInitialLocale, type AppLocale } from './domain/i18n';
import { formatArtifactMarkdownForLocale, localizeProjectsForLocale, localizeStudioStateForLocale, toCanonicalCase04SignalId } from './domain/case04En';
import { KineticReliefCover } from './components/KineticReliefCover';
import {
  markProjectHubEnteredInSession, markProjectWorkbenchEnteredInSession, resetCoverInSession,
  resolveInitialCoverVisibility, resolveInitialPostCoverView, type PostCoverSessionView,
} from './domain/kineticReliefState';

const VALID_URL_STAGES = new Set<StageId>(['sources', 'ontology', 'studio', 'synthesis']);
const SETUP_CHANNELS = new Set<SetupChannelTab>(['google', 'openai_compatible', 'codex_cli', 'antigravity_acp', 'local_deploy']);
const SETUP_FOCUS_TARGETS = new Set<'google-key' | 'openai-key' | 'local-url'>(['google-key', 'openai-key', 'local-url']);
const SETUP_MODES = new Set<UnifiedConnectMode>(['builtin', 'agent', 'api']);
const SETUP_HOSTS = new Set<SupportedPluginHostId>(['codex', 'antigravity', 'claude_code', 'cindy', 'cursor', 'deepseek_harness']);
const MODEL_SETUP_INTENT_RE =
  /配置模型|切换接口|模型设置|切换模型|绑定模型|\b(model\s*setup|setup\s*model|configure\s*models?|switch\s*models?)\b/i;

const REBIND_ACCEPT_BY_MODALITY: Record<SourceModality, string> = {
  image: 'image/*,.png,.jpg,.jpeg,.webp',
  audio: 'audio/*,.mp3,.wav,.m4a,.ogg,.flac',
  video: 'video/*,.mp4,.webm,.mov',
  document: '.txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv',
};

const nowHHMM = (): string => {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
};

export function syncProjectUrlParam(projectId: string | null, stage?: StageId | string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const trimmedId = typeof projectId === 'string' ? projectId.trim() : '';
    if (trimmedId.length > 0) {
      url.searchParams.set('project', trimmedId);
      if (url.searchParams.get('view') === 'hub') url.searchParams.delete('view');
      if (stage === null) {
        url.searchParams.delete('stage');
      } else if (typeof stage === 'string') {
        const norm = stage.trim().toLowerCase();
        if (VALID_URL_STAGES.has(norm as StageId)) url.searchParams.set('stage', norm);
        else url.searchParams.delete('stage');
      } else {
        const existing = url.searchParams.get('stage');
        if (existing !== null && !VALID_URL_STAGES.has(existing.trim().toLowerCase() as StageId)) {
          url.searchParams.delete('stage');
        }
      }
    } else {
      url.searchParams.delete('project');
      url.searchParams.delete('stage');
    }
    const nextUrl = url.toString();
    if (nextUrl !== window.location.href && typeof window.history?.replaceState === 'function') {
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
  } catch { /* ignore restricted history/URL environments */ }
}

function buildFallbackProjectSummary(ws: StudioState): ProjectSummary {
  const graph = deriveKnowledgeGraph(ws, true);
  const nowIso = new Date().toISOString();
  return {
    id: ws.projectId ?? CASE_04_PROJECT_ID,
    title: ws.projectTitle ?? ws.caseDossierTitle ?? CASE_DOSSIER_TITLE,
    description: '案例 #04 · 东巷夜间出行与照明审计。',
    caseDossierTitle: ws.caseDossierTitle ?? CASE_DOSSIER_TITLE,
    isCase04Seed: ws.isCase04Seed !== false,
    isActive: true, activeStage: ws.stage,
    sourceCount: ws.sources.length, sliceCount: ws.slices.length,
    nodeCount: graph.nodes.length, edgeCount: graph.edges.length,
    createdAt: nowIso, updatedAt: nowIso,
  };
}

export function computeMonotonicSeq(prevSeq: number, incomingSeq: number | undefined, messages: ReadonlyArray<{ id: string }>): number {
  let maxMsgNum = 0;
  for (const msg of messages) {
    const m = /^MSG-(\d+)$/.exec(msg.id);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > maxMsgNum) maxMsgNum = n;
    }
  }
  const safePrev = Number.isFinite(prevSeq) ? Math.max(0, prevSeq) : 0;
  const safeIn = incomingSeq !== undefined && Number.isFinite(incomingSeq) ? Math.max(0, incomingSeq) : 0;
  return Math.max(safePrev, safeIn, maxMsgNum);
}

export function mintUniqueMessageId(state: Pick<StudioState, 'seq' | 'agentMessages'>): { id: string; nextSeq: number } {
  const existing = new Set(state.agentMessages.map((msg) => msg.id));
  let n = computeMonotonicSeq(state.seq, undefined, state.agentMessages) + 1;
  while (existing.has(`MSG-${n}`) || existing.has(`MSG-0${n}`)) n += 1;
  return { id: `MSG-${n}`, nextSeq: n };
}

function enrichMessageArtifactMarkdown(ws: StudioState, msg: AgentMessage): AgentMessage {
  if (!msg.artifact || msg.artifactMarkdown) return msg;
  const md = msg.artifact.markdownContent?.trim()
    ? msg.artifact.markdownContent
    : formatArtifactAsMarkdown(ws, msg.artifact, { includeAllDiscovered: true });
  return { ...msg, artifactMarkdown: md };
}

function normalizeWorkspaceMessages(ws: StudioState, prevSeq = 0): StudioState {
  const agentMessages = ws.agentMessages.map((msg) => enrichMessageArtifactMarkdown(ws, msg));
  return {
    ...ws,
    stage: normalizeWorkspaceStage(ws.stage, ws as unknown as Record<string, unknown>),
    seq: computeMonotonicSeq(prevSeq, ws.seq, agentMessages),
    agentMessages,
  };
}

export function mergeWorkspacePreservingUi(
  prev: StudioState,
  incoming: StudioState,
  stage = prev.stage,
  layoutOverlay?: LocalGraphLayoutOverlay | null,
): StudioState {
  const normalized = normalizeWorkspaceMessages(retainProjectFolder(prev, incoming), prev.seq);
  const canonicalNodes = applyLocalGraphLayoutOverlay(normalized.canonicalNodes, layoutOverlay, normalized.projectId);
  const hasNew = normalized.slices.length > prev.slices.length || normalized.sources.length > prev.sources.length;
  const slices = hasNew
    ? reconcileSlicesAfterLiveUpdate(normalized.slices, normalized.sources, {
        sourceFilterId: normalized.sourceFilterId,
        modalityFilter: normalized.curateModalityFilter,
        contentCategoryFilter: normalized.curateContentCategoryFilter ?? null,
        signalFilterId: normalized.curateSignalFilterId,
        activeThemeSlug: normalized.activeThemeSlug ?? normalized.activeSliceTheme ?? 'all',
      }).reconciledSlices
    : normalized.slices;
  return {
    ...normalized,
    ...(canonicalNodes !== undefined ? { canonicalNodes } : {}),
    slices,
    stage: normalizeWorkspaceStage(stage, incoming as unknown as Record<string, unknown>),
    sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
    agentDrawerOpen: prev.agentDrawerOpen,
    addSourceModalOpen: prev.addSourceModalOpen,
  };
}

function mergeWorkspaceWithFinalMessage(
  prev: StudioState,
  incoming: StudioState,
  finalMessage: AgentMessage,
  layoutOverlay?: LocalGraphLayoutOverlay | null,
): StudioState {
  const base = normalizeWorkspaceMessages(retainProjectFolder(prev, incoming), prev.seq);
  const canonicalNodes = applyLocalGraphLayoutOverlay(base.canonicalNodes, layoutOverlay, base.projectId);
  const enriched = enrichMessageArtifactMarkdown(base, finalMessage);
  const agentMessages = base.agentMessages.some((m) => m.id === enriched.id)
    ? base.agentMessages.map((m) => (m.id === enriched.id ? enriched : m))
    : [...base.agentMessages, enriched];
  return {
    ...base,
    ...(canonicalNodes !== undefined ? { canonicalNodes } : {}),
    stage: normalizeWorkspaceStage(enriched.pageUpdate?.stage ?? base.stage, incoming as unknown as Record<string, unknown>),
    seq: computeMonotonicSeq(prev.seq, base.seq, agentMessages),
    agentMessages,
    sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
    agentDrawerOpen: true,
    addSourceModalOpen: prev.addSourceModalOpen,
  };
}

function inferSourceModality(input: { modality?: SourceModality; mimeType?: string | null; fileName?: string; title?: string }): SourceModality {
  if (input.modality && input.modality in REBIND_ACCEPT_BY_MODALITY) return input.modality;
  const mime = (input.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const name = (input.fileName ?? '').trim().toLowerCase();
  const title = (input.title ?? '').trim().toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)$/.test(name) || /\.(png|jpe?g|webp|gif|bmp)$/.test(title)) return 'image';
  if (mime.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|flac|aac|opus|wma)$/.test(name) || /\.(mp3|wav|m4a|ogg|flac)$/.test(title)) return 'audio';
  if (mime.startsWith('video/') || /\.(mp4|webm|mov|m4v|avi|mkv)$/.test(name) || /\.(mp4|webm|mov)$/.test(title)) return 'video';
  return 'document';
}

export function resolveRebindFileAccept(item: MissingBlobSourceInfo): string {
  const mime = (item.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const isPdf = mime === 'application/pdf' || (item.fileName ?? '').trim().toLowerCase().endsWith('.pdf') || (item.title ?? '').trim().toLowerCase().endsWith('.pdf');
  const modality = item.modality ?? inferSourceModality({ mimeType: item.mimeType, fileName: item.fileName, title: item.title });
  return modality === 'document' && isPdf ? '.pdf,application/pdf' : REBIND_ACCEPT_BY_MODALITY[modality];
}

export function deriveActiveMissingBlobSources(params: {
  activeProjectId: string | null;
  sources: ReadonlyArray<{ id: string; title: string; filename: string; modality?: SourceModality; mimeType?: string | null; hasBlob?: boolean; missingOriginalBlob?: boolean }>;
  restoredMissingBlobInfo: { projectId: string; sources: MissingBlobSourceInfo[] } | null;
  knownRestoredSourceIds?: ReadonlySet<string>;
}): MissingBlobSourceInfo[] {
  const { activeProjectId, sources, restoredMissingBlobInfo, knownRestoredSourceIds } = params;
  if (!activeProjectId) return [];
  const activeRestore = restoredMissingBlobInfo?.projectId === activeProjectId ? restoredMissingBlobInfo.sources : [];
  const infoById = new Map(activeRestore.map((info) => [info.sourceId, info]));
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const bySourceId = new Map<string, MissingBlobSourceInfo>();

  const put = (sourceId: string, title: string, fileName?: string, mimeType?: string, modality?: SourceModality) => {
    bySourceId.set(sourceId, { sourceId, title, fileName, mimeType, modality: inferSourceModality({ modality, mimeType, fileName, title }) });
  };

  for (const s of sources) {
    if (s.missingOriginalBlob === true && s.hasBlob === false) {
      const info = infoById.get(s.id);
      const fileName = s.filename || info?.fileName;
      put(s.id, s.title || info?.title || fileName || s.id, fileName, s.mimeType ?? info?.mimeType ?? undefined, s.modality ?? info?.modality);
    }
  }
  for (const info of activeRestore) {
    const hydrated = sourceById.get(info.sourceId);
    if (hydrated) {
      if (hydrated.hasBlob === true || hydrated.missingOriginalBlob === false || bySourceId.has(info.sourceId)) continue;
      put(info.sourceId, hydrated.title || info.title, hydrated.filename || info.fileName, hydrated.mimeType ?? info.mimeType, hydrated.modality ?? info.modality);
    } else if (!knownRestoredSourceIds?.has(info.sourceId) && !bySourceId.has(info.sourceId)) {
      put(info.sourceId, info.title, info.fileName, info.mimeType, info.modality);
    }
  }
  return Array.from(bySourceId.values());
}

export function MissingBlobRestoreBanner(props: {
  missingSources: ReadonlyArray<MissingBlobSourceInfo>;
  locale: AppLocale;
  rebindingSourceId?: string | null;
  rebindError?: string | null;
  onRebindSource: (sourceId: string, file: File) => void | Promise<void>;
  onDismiss: () => void;
}) {
  const { missingSources, locale, rebindingSourceId = null, rebindError = null, onRebindSource, onDismiss } = props;
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>(Object.create(null) as Record<string, HTMLInputElement | null>);
  if (missingSources.length === 0) return null;
  const isEn = locale === 'en';
  const count = missingSources.length;

  return (
    <div role="alert" data-testid="missing-blob-restore-banner" className="shrink-0 bg-[var(--tension-tint)] border-b border-[var(--tension)] text-[var(--ink)] px-4 py-2.5 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[var(--tension-text)]" aria-hidden="true" />
          <div className="min-w-0 flex-1 text-[12.5px] leading-snug whitespace-normal break-words">
            <span className="font-semibold text-[var(--tension-text)]">
              {isEn ? `Restored backup is missing ${count} original attachment${count === 1 ? '' : 's'}:` : `已恢复项目缺少 ${count} 份原始附件：`}
            </span>
          </div>
        </div>
        <button type="button" data-testid="missing-blob-dismiss-btn" aria-label={isEn ? 'Dismiss missing attachment notice' : '关闭缺失附件提示'} onClick={onDismiss}
          className="h-7 w-7 shrink-0 rounded-[6px] inline-flex items-center justify-center border border-transparent cursor-pointer
            text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--surface)] transition-colors">
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-1.5 pl-6">
        {missingSources.map((item) => {
          const fileLabel = item.fileName?.trim();
          const titleLabel = item.title?.trim();
          const primaryLabel = fileLabel || titleLabel || item.sourceId;
          const secondaryTitle = fileLabel && titleLabel && fileLabel !== titleLabel ? titleLabel : null;
          const busy = rebindingSourceId === item.sourceId;
          return (
            <div key={item.sourceId} data-testid="missing-blob-reupload-item" data-source-id={item.sourceId} className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] leading-snug">
              <div className="min-w-0 flex-1 whitespace-normal break-words">
                <span className="font-medium text-[var(--ink)]">{primaryLabel}</span>
                {secondaryTitle && <span className="text-[var(--ink-secondary)]"> · {secondaryTitle}</span>}
                {primaryLabel !== item.sourceId && <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums"> · {item.sourceId}</span>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <input ref={(el) => {
                    if (el) fileInputRefs.current[item.sourceId] = el;
                    else delete fileInputRefs.current[item.sourceId];
                  }}
                  type="file" accept={resolveRebindFileAccept(item)} data-testid={`missing-blob-file-input-${item.sourceId}`}
                  aria-label={isEn ? `Select replacement file for ${primaryLabel} (${item.sourceId})` : `为 ${primaryLabel}（${item.sourceId}）选择附件文件`} className="sr-only" onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void onRebindSource(item.sourceId, f);
                  }} />
                <button type="button" data-testid={`missing-blob-reupload-btn-${item.sourceId}`} data-rebind-source-id={item.sourceId} disabled={busy}
                  onClick={() => fileInputRefs.current[item.sourceId]?.click()}
                  className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border-hover)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)]
                    text-[12px] font-medium text-[var(--ink)] whitespace-nowrap cursor-pointer transition-colors
                    disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)]
                    disabled:opacity-100 disabled:cursor-not-allowed">
                  {busy ? (isEn ? 'Uploading…' : '正在上传…') : (isEn ? 'Re-upload Attachment' : '重新上传附件')}
                </button>
              </div>
            </div>);
        })}
      </div>
      {rebindError && (
        <p data-testid="missing-blob-rebind-error" className="pl-6 text-[12px] text-[var(--danger-text,var(--danger))] whitespace-normal break-words">
          {rebindError}
        </p>
      )}
    </div>);
}

const useLatestRef = <T,>(value: T) => {
  const ref = useRef(value);
  ref.current = value;
  return ref;
};

const resetSourcesScope = (ws: StudioState, highlightedSliceId: string | null): StudioState => ({
  ...ws,
  sourceFilterId: null, curateModalityFilter: null, curateContentCategoryFilter: null,
  curateSignalFilterId: null, activeSliceTheme: 'all', activeThemeSlug: 'all',
  sources: ws.sources.map((src) => ({ ...src, included: true })),
  slices: ws.slices.map((sl) => ({ ...sl, focused: true })),
  stage: 'sources',
  highlightedSliceId,});

export default function App() {
  const [locale, setLocale] = useState<AppLocale>(() => resolveInitialLocale());
  const isEn = locale === 'en';
  const L = (en: string, zh: string) => (isEn ? en : zh);
  const [state, setState] = useState<StudioState>(() => createInitialStudioState());
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [reportVersionKey, setReportVersionKey] = useState<string | null>(null);
  const [postCoverView, setPostCoverView] = useState<PostCoverSessionView>(() => resolveInitialPostCoverView());
  const [pendingDeleteProject, setPendingDeleteProject] = useState<{ id: string; title: string; failed?: boolean } | null>(null);
  const [projectBusy, setProjectBusy] = useState(false);
  const [modelStatus, setModelStatus] = useState<ModelOnboardingStatus | null>(null);
  const [modelSetupOpen, setModelSetupOpen] = useState(false);
  const [modelSetupInitialChannel, setModelSetupInitialChannel] = useState<SetupChannelTab | undefined>(undefined);
  const [modelSetupFocusTarget, setModelSetupFocusTarget] = useState<'google-key' | 'openai-key' | 'local-url' | null>(null);
  const [pluginModalOpen, setPluginModalOpen] = useState(false);
  const [pluginModalInitialMode, setPluginModalInitialMode] = useState<UnifiedConnectMode | undefined>(undefined);
  const [pluginModalInitialHostId, setPluginModalInitialHostId] = useState<SupportedPluginHostId | undefined>(undefined);
  const [mcpInstallGuide, setMcpInstallGuide] = useState<PluginInstallGuide | null>(null);
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [driveConnected, setDriveConnected] = useState(() => !getDriveAuthSnapshot().needsAuth);
  const [setupRequiredSlot, setSetupRequiredSlot] = useState<TaskModelSlot | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  const cloudAuth = useCloudAuth();
  const desktopProjectFolder = getDesktopProjectFolderBridge();
  const desktopFolderAvailable = Boolean(desktopProjectFolder) && !cloudAuth.enabled && !offlineMode;
  const [dismissedWorkspaceDirBannerKey, setDismissedWorkspaceDirBannerKey] = useState<string | null>(null);
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [scanModalProjectId, setScanModalProjectId] = useState<string | null>(null);
  const [scanModalProjectTitle, setScanModalProjectTitle] = useState<string>('');
  const [scanModalWorkspaceDir, setScanModalWorkspaceDir] = useState<string | null>(null);
  const [scanModalLoading, setScanModalLoading] = useState(false);
  const [scanModalImporting, setScanModalImporting] = useState(false);
  const [scanModalError, setScanModalError] = useState<string | null>(null);
  const [scanModalResult, setScanModalResult] = useState<WorkspaceDirScanImportResponse | null>(null);
  const [backendConnected, setBackendConnected] = useState<boolean | null>(null);
  const [showCover, setShowCover] = useState(() => resolveInitialCoverVisibility());
  const [workingState, setWorkingState] = useState<AgentWorkingState | null>(null);
  const [recentPageUpdate, setRecentPageUpdate] = useState<PageUpdateNotice | null>(null);
  const [restoredMissingBlobInfo, setRestoredMissingBlobInfo] = useState<{ projectId: string; sources: MissingBlobSourceInfo[] } | null>(null);
  const [dismissedMissingBlobBannerKey, setDismissedMissingBlobBannerKey] = useState<string | null>(null);
  const [rebindingSourceId, setRebindingSourceId] = useState<string | null>(null);
  const [rebindError, setRebindError] = useState<string | null>(null);
  const [reslicingSourceId, setReslicingSourceId] = useState<string | null>(null);
  const [trashedSources, setTrashedSources] = useState<TrashedSourceItem[]>([]);
  const [deletingSourceId, setDeletingSourceId] = useState<string | null>(null);
  const [restoringSourceId, setRestoringSourceId] = useState<string | null>(null);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const [undoDeleteBanner, setUndoDeleteBanner] = useState<(UndoDeleteBannerInfo & { deletedAt?: string }) | null>(null);
  const [buildingGraph, setBuildingGraph] = useState(false);
  const [buildGraphError, setBuildGraphError] = useState<string | null>(null);
  const [buildGraphNotice, setBuildGraphNotice] = useState<string | null>(null);
  const [synthesisGraphPreviewDefault, setSynthesisGraphPreviewDefault] = useState(false);
  const [graphFocusRequest, setGraphFocusRequest] = useState<GraphFocusRequest | null>(null);
  const [sidekickPrefill, setSidekickPrefill] = useState<{ id: number; text: string } | null>(null);
  const [pendingDroppedFiles, setPendingDroppedFiles] = useState<File[] | null>(null);

  const offlineProjects = useRef(new Map<string, StudioState>());
  const modelSetupEdited = useRef(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const updateBannerTimerRef = useRef<number | null>(null);
  const projectEpochRef = useRef(0);
  const activeProjectIdRef = useRef<string | null>(null);
  const curationReqSeqRef = useRef(0);
  const lensReqSeqRef = useRef(0);
  const restoredKnownSourceIdsRef = useRef<Set<string>>(new Set());
  const graphLayoutOverlayRef = useRef<LocalGraphLayoutOverlay>(createEmptyGraphLayoutOverlay());
  const graphLayoutQueueRef = useRef<{
    projectId: string;
    resetAll: boolean;
    onlyIfUnset: boolean;
    nodes: Map<string, GraphNodeLayoutEntry>;
  } | null>(null);
  const graphLayoutTimerRef = useRef<number | null>(null);
  const graphLayoutInFlightRef = useRef(0);
  const failedGraphLayoutRef = useRef<{ projectId: string; req: PatchGraphLayoutRequest } | null>(null);
  const [graphLayoutSaveError, setGraphLayoutSaveError] = useState<string | null>(null);
  const stageRef = useLatestRef<StageId>(state.stage);
  const showCoverRef = useLatestRef(showCover);
  const addSourceModalOpenRef = useLatestRef(state.addSourceModalOpen);
  const effectiveView: PostCoverSessionView = postCoverView === 'workbench' && activeProjectId !== null && projects.length > 0 ? 'workbench' : 'hub';
  const effectiveViewRef = useLatestRef<PostCoverSessionView>(effectiveView);

  const closeModelSetup = (clearSlot = true) => {
    modelSetupEdited.current = false;
    setModelSetupOpen(false);
    if (clearSlot) setSetupRequiredSlot(null);
    setModelSetupInitialChannel(undefined);
    setModelSetupFocusTarget(null);
  };
  const closePluginModal = () => {
    setPluginModalOpen(false);
    setPluginModalInitialMode(undefined);
    setPluginModalInitialHostId(undefined);
  };
  const openPluginModal = (mode?: UnifiedConnectMode, hostId?: SupportedPluginHostId) => {
    closeModelSetup(false);
    setPluginModalInitialMode(mode);
    setPluginModalInitialHostId(hostId);
    setPluginModalOpen(true);
  };

  const syncCurStageUrl = (stage: StageId) => {
    if (activeProjectIdRef.current) syncProjectUrlParam(activeProjectIdRef.current, stage);
  };
  const syncWorkbenchUrl = (projectId: string | null, stage: StageId) => {
    if (!showCoverRef.current && effectiveViewRef.current === 'workbench' && projectId && activeProjectIdRef.current === projectId) {
      syncProjectUrlParam(projectId, stage);
    }
  };

  const invalidateInFlightProjectRequests = () => {
    projectEpochRef.current += 1;
    curationReqSeqRef.current += 1;
    lensReqSeqRef.current += 1;
    streamAbortRef.current?.abort();
    setWorkingState(null);
    setBuildingGraph(false);
    setBuildGraphError(null);
    setBuildGraphNotice(null);
  };

  const buildPendingGraphLayoutRequest = (): { projectId: string; req: PatchGraphLayoutRequest } | null => {
    const q = graphLayoutQueueRef.current;
    if (!q) return null;
    if (q.resetAll) {
      return { projectId: q.projectId, req: { resetAll: true } };
    }
    const nodes = Array.from(q.nodes.values());
    if (nodes.length === 0) return null;
    return {
      projectId: q.projectId,
      req: {
        nodes,
        ...(q.onlyIfUnset ? { onlyIfUnset: true } : {}),
      },
    };
  };

  const dispatchGraphLayoutSave = (targetProjectId: string, req: PatchGraphLayoutRequest, keepalive = false) => {
    if (!backendConnected) return;
    if (keepalive && typeof fetch === 'function') {
      try {
        void fetch(`/api/projects/${encodeURIComponent(targetProjectId)}/graph/layout`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
          keepalive: true,
        }).catch(() => {});
      } catch { /* ignore unload errors */ }
      return;
    }
    graphLayoutInFlightRef.current += 1;
    void patchGraphLayout(targetProjectId, req)
      .then(() => {
        if (failedGraphLayoutRef.current?.projectId === targetProjectId) {
          failedGraphLayoutRef.current = null;
          setGraphLayoutSaveError(null);
        }
      })
      .catch(() => {
        failedGraphLayoutRef.current = { projectId: targetProjectId, req };
        if (activeProjectIdRef.current === targetProjectId) {
          setGraphLayoutSaveError(L('Positions not saved yet', '位置还没有保存'));
        }
      })
      .finally(() => {
        graphLayoutInFlightRef.current = Math.max(0, graphLayoutInFlightRef.current - 1);
        if (
          graphLayoutInFlightRef.current === 0 &&
          !graphLayoutQueueRef.current &&
          graphLayoutOverlayRef.current.projectId === targetProjectId
        ) {
          graphLayoutOverlayRef.current.hasPendingSave = false;
        }
      });
  };

  const flushGraphLayoutSave = (keepalive = false) => {
    if (graphLayoutTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(graphLayoutTimerRef.current);
      graphLayoutTimerRef.current = null;
    }
    const pending = buildPendingGraphLayoutRequest();
    graphLayoutQueueRef.current = null;
    if (!pending) return;
    dispatchGraphLayoutSave(pending.projectId, pending.req, keepalive);
  };

  const resetGraphLayoutTracking = (nextProjectId: string | null) => {
    flushGraphLayoutSave(false);
    graphLayoutOverlayRef.current = createEmptyGraphLayoutOverlay();
    graphLayoutOverlayRef.current.projectId = nextProjectId;
    failedGraphLayoutRef.current = null;
    setGraphLayoutSaveError(null);
  };

  const handleCommitGraphLayout = (payload: GraphLayoutChangePayload) => {
    const pid = activeProjectIdRef.current;
    if (!pid) return;
    const overlay = graphLayoutOverlayRef.current;
    if (overlay.projectId !== pid) {
      overlay.projectId = pid;
      overlay.resetAll = false;
      overlay.nodes.clear();
    }

    if (payload.resetAll) {
      overlay.resetAll = true;
      overlay.nodes.clear();
    } else {
      for (const entry of payload.entries) {
        overlay.nodes.set(entry.nodeId, {
          userLayoutX: entry.userLayoutX,
          userLayoutY: entry.userLayoutY,
          ...(entry.layoutPinned !== undefined ? { layoutPinned: entry.layoutPinned } : {}),
        });
      }
      if (!payload.onlyIfUnset) overlay.resetAll = false;
    }

    // Update local React state synchronously so Stage 03 & Stage 04 stay immediately consistent
    setState((prev) => {
      if (prev.projectId !== pid) return prev;
      const baseNodes = prev.canonicalNodes ?? [];
      if (payload.resetAll) {
        return {
          ...prev,
          canonicalNodes: baseNodes.map((n) => {
            const next = { ...n };
            delete next.userLayoutX;
            delete next.userLayoutY;
            delete next.layoutPinned;
            return next;
          }),
        };
      }
      const entryById = new Map(payload.entries.map((e) => [e.nodeId, e]));
      return {
        ...prev,
        canonicalNodes: baseNodes.map((n) => {
          const upd = entryById.get(n.id);
          if (!upd) return n;
          if (payload.onlyIfUnset && typeof n.userLayoutX === 'number' && typeof n.userLayoutY === 'number') {
            return n;
          }
          const next = { ...n };
          if (upd.userLayoutX === null || upd.userLayoutY === null) {
            delete next.userLayoutX;
            delete next.userLayoutY;
          } else {
            next.userLayoutX = upd.userLayoutX;
            next.userLayoutY = upd.userLayoutY;
          }
          if (upd.layoutPinned !== undefined) {
            if (upd.layoutPinned === null) delete next.layoutPinned;
            else next.layoutPinned = upd.layoutPinned;
          }
          return next;
        }),
      };
    });

    if (!backendConnected) return;

    overlay.hasPendingSave = true;
    const prevQ = graphLayoutQueueRef.current;
    if (prevQ && prevQ.projectId !== pid) {
      flushGraphLayoutSave(false);
    }

    if (payload.resetAll) {
      graphLayoutQueueRef.current = { projectId: pid, resetAll: true, onlyIfUnset: false, nodes: new Map() };
    } else {
      const cur = graphLayoutQueueRef.current;
      const nextNodes = cur && cur.projectId === pid && !cur.resetAll ? new Map(cur.nodes) : new Map<string, GraphNodeLayoutEntry>();
      for (const e of payload.entries) nextNodes.set(e.nodeId, e);
      const onlyIfUnset = Boolean(payload.onlyIfUnset) && (!cur || cur.onlyIfUnset);
      graphLayoutQueueRef.current = { projectId: pid, resetAll: false, onlyIfUnset, nodes: nextNodes };
    }

    if (payload.immediate || typeof window === 'undefined') {
      flushGraphLayoutSave(false);
      return;
    }
    if (graphLayoutTimerRef.current !== null) window.clearTimeout(graphLayoutTimerRef.current);
    graphLayoutTimerRef.current = window.setTimeout(() => {
      graphLayoutTimerRef.current = null;
      flushGraphLayoutSave(false);
    }, 400);
  };

  const handleRetrySaveGraphLayout = () => {
    const failed = failedGraphLayoutRef.current;
    if (!failed || !backendConnected) return;
    setGraphLayoutSaveError(null);
    dispatchGraphLayoutSave(failed.projectId, failed.req, false);
  };

  const transitionActiveProject = (nextProjectId: string | null) => {
    invalidateInFlightProjectRequests();
    setRebindingSourceId(null);
    setRebindError(null);
    if (nextProjectId !== activeProjectIdRef.current) {
      resetGraphLayoutTracking(nextProjectId);
      setReportVersionKey(null);
      setSidekickPrefill(null);
      setRecentPageUpdate(null);
      setRestoredMissingBlobInfo(null);
      setDismissedMissingBlobBannerKey(null);
      setPendingDroppedFiles(null);
      setTrashedSources([]);
      setDeletingSourceId(null);
      setRestoringSourceId(null);
      setEmptyingTrash(false);
      setUndoDeleteBanner(null);
      restoredKnownSourceIdsRef.current = new Set();
    }
    activeProjectIdRef.current = nextProjectId;
    setActiveProjectId(nextProjectId);
  };

  const isStale = (reqEpoch: number, reqProjectId: string, resWs?: StudioState | null): boolean =>
    reqEpoch !== projectEpochRef.current ||
    activeProjectIdRef.current !== reqProjectId ||
    Boolean(resWs?.projectId && resWs.projectId !== reqProjectId);

  const refreshTrashedSources = (reqProjectId: string, reqEpoch = projectEpochRef.current) => {
    if (!backendConnected || !reqProjectId) return;
    void listTrashedSources(reqProjectId)
      .then((res) => {
        if (!isStale(reqEpoch, reqProjectId)) setTrashedSources(res.sources ?? []);
      })
      .catch(() => {});
  };

  const navigateToHub = (clearProjects = false) => {
    if (clearProjects) {
      transitionActiveProject(null);
      setSynthesisGraphPreviewDefault(false);
      setProjects([]);
    }
    closeModelSetup();
    closePluginModal();
    setDriveModalOpen(false);
    setPendingDeleteProject(null);
    syncProjectUrlParam(null);
    setPendingDroppedFiles(null);
    setState((prev) => (prev.addSourceModalOpen ? { ...prev, addSourceModalOpen: false } : prev));
    markProjectHubEnteredInSession();
    setPostCoverView('hub');
  };

  const refreshProjectsWithFallback = async (epoch: number, fallback: (prev: ProjectSummary[]) => ProjectSummary[]) => {
    try {
      const listed = await listProjects();
      if (epoch === projectEpochRef.current) setProjects(listed.projects);
    } catch {
      if (epoch === projectEpochRef.current) setProjects(fallback);
    }
  };

  const commitActivatedWorkspace = (projectId: string, ws: StudioState, targetStage?: StageId): StageId => {
    transitionActiveProject(projectId);
    const hydrated = normalizeWorkspaceMessages(ws, 0);
    const legacyView = resolveLegacySynthesisViewState(targetStage ?? hydrated.stage, ws as unknown as Record<string, unknown>);
    const finalStage = targetStage ?? legacyView.stage;
    syncProjectUrlParam(projectId, finalStage);
    setSynthesisGraphPreviewDefault(legacyView.graphPreviewOpen);
    setState({ ...hydrated, stage: finalStage });
    return finalStage;
  };

  const syncSummaryFromWorkspace = (ws: StudioState) => {
    const targetId = ws.projectId ?? activeProjectIdRef.current;
    if (!targetId) return;
    const g = deriveKnowledgeGraph(ws, true);
    setProjects((prev) =>
      prev.map((p) =>
        p.id === targetId
          ? {
              ...p, title: ws.projectTitle ?? p.title, activeStage: ws.stage,
            sourceCount: ws.sources.length, sliceCount: ws.slices.length,
            nodeCount: g.nodes.length, edgeCount: g.edges.length,
            workspaceDir: ws.workspaceDir !== undefined ? ws.workspaceDir : p.workspaceDir,
            workspaceDirStatus: ws.workspaceDirStatus !== undefined ? ws.workspaceDirStatus : p.workspaceDirStatus,
            updatedAt: new Date().toISOString(),
            }
          : p,
      ),);
  };

  const showRecentPageUpdate = (update: PageUpdateNotice | undefined) => {
    if (!update) return;
    setRecentPageUpdate(update);
    if (typeof window !== 'undefined') {
      if (updateBannerTimerRef.current !== null) window.clearTimeout(updateBannerTimerRef.current);
      updateBannerTimerRef.current = window.setTimeout(() => {
        setRecentPageUpdate(null);
        updateBannerTimerRef.current = null;
      }, 4500);
    }
  };

  const enterWorkbench = () => {
    markProjectWorkbenchEnteredInSession();
    setPostCoverView('workbench');
  };

  const upsertActiveProject = (project: ProjectSummary) =>
    (prev: ProjectSummary[]) => [
      { ...project, isActive: true },
      ...prev.filter((p) => p.id !== project.id).map((p) => ({ ...p, isActive: false })),];

  const syncWorkspacePatch = (
    seqRef: { current: number },
    run: (projectId: string) => Promise<{ workspace: StudioState }>,
  ) => {
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    const seq = ++seqRef.current;
    void run(reqProjectId)
      .then((res) => {
        if (seq !== seqRef.current || isStale(reqEpoch, reqProjectId, res.workspace)) return;
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, prev.stage, graphLayoutOverlayRef.current));
      })
      .catch(() => {});
  };
  const syncCurationPatch = (payload: Parameters<typeof patchCuration>[1]) =>
    syncWorkspacePatch(curationReqSeqRef, (pid) => patchCuration(pid, payload));
  const syncLensSwitch = (lensId: string) =>
    syncWorkspacePatch(lensReqSeqRef, (pid) => switchOntologyLens(pid, lensId));

  const applyHydratedSourceUpdate = (
    reqProjectId: string,
    workspace: StudioState,
    highlightedSliceId: string | null,
    resetScope: boolean,
    keepModalOpen = false,
  ) => {
    curationReqSeqRef.current += 1;
    const base = normalizeWorkspaceMessages(workspace, state.seq);
    const overlaidCanonicalNodes = applyLocalGraphLayoutOverlay(base.canonicalNodes, graphLayoutOverlayRef.current, base.projectId);
    const nextWsBase = overlaidCanonicalNodes !== undefined ? { ...base, canonicalNodes: overlaidCanonicalNodes } : base;
    const nextWs = resetScope ? resetSourcesScope(nextWsBase, highlightedSliceId) : { ...nextWsBase, stage: 'sources' as StageId, highlightedSliceId };
    setState((prev) => ({
      ...retainProjectFolder(prev, nextWs),
      seq: computeMonotonicSeq(prev.seq, nextWs.seq, nextWs.agentMessages),
      sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
      sourceFilterId: resetScope ? null : prev.sourceFilterId,
      addSourceModalOpen: keepModalOpen ? prev.addSourceModalOpen : false,
    }));
    syncProjectUrlParam(reqProjectId, 'sources');
    syncSummaryFromWorkspace(nextWs);
  };

  const handleOpenModelSetup = () => {
    modelSetupEdited.current = false;
    setPluginModalOpen(false);
    setSetupRequiredSlot(null);
    setModelSetupInitialChannel(undefined);
    setModelSetupFocusTarget(null);
    setModelSetupOpen(true);
  };

  const handleRequireModelSetup = (info: ModelSetupRedirectInfo) => {
    if (info.modelStatus) setModelStatus(info.modelStatus);
    setSetupRequiredSlot(info.requiredSlot);
    openPluginModal();
    setState((prev) => ({ ...prev, addSourceModalOpen: false }));
  };

  // --- Effects ---
  useEffect(() => {
    modelSetupEdited.current = false;
  }, [modelSetupOpen]);

  useEffect(() => {
    if (!pluginModalOpen || offlineMode || !backendConnected) return;
    let cancelled = false;
    void getMcpInstallGuide()
      .then((guide) => {
        if (!cancelled) setMcpInstallGuide(guide);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pluginModalOpen, offlineMode, backendConnected]);

  useEffect(() => {
    if (offlineMode && activeProjectId && activeProjectId === state.projectId) {
      offlineProjects.current.set(activeProjectId, state);
    }
  }, [offlineMode, activeProjectId, state]);

  useEffect(() => {
    const bootAbort = new AbortController();
    void getBootstrap({ signal: bootAbort.signal })
      .then(async (res) => {
        if (bootAbort.signal.aborted) return;
        const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
        const requestedId = params?.get('project')?.trim();
        let openFailed = false;

        if (requestedId && postCoverView === 'workbench' && requestedId !== res.activeProjectId) {
          try {
            if (!res.projects.some((p) => p.id === requestedId)) throw new Error('Unknown project');
            const selected = await activateProject(requestedId, { signal: bootAbort.signal });
            if (bootAbort.signal.aborted) return;
            if (selected.activeProjectId !== requestedId || selected.workspace.projectId !== requestedId) throw new Error('Unexpected project');
            res = { ...res, ...selected, projects: res.projects.map((p) => ({ ...p, isActive: p.id === requestedId })) };
          } catch {
            if (bootAbort.signal.aborted) return;
            openFailed = true;
            syncProjectUrlParam(null);
            setProjectError(L('Could not open the requested project.', '无法打开链接指定的项目。'));
            markProjectHubEnteredInSession();
            setPostCoverView('hub');
          }
        }

        setBackendConnected(true);
        setProjects(res.projects);
        setModelStatus(res.modelStatus);

        if (params?.get('setup') === '1') {
          modelSetupEdited.current = false;
          const ch = params.get('channel') as SetupChannelTab | null;
          if (ch && SETUP_CHANNELS.has(ch)) {
            const focus = params.get('focus') as 'google-key' | 'openai-key' | 'local-url' | null;
            setModelSetupInitialChannel(ch);
            setModelSetupFocusTarget(focus && SETUP_FOCUS_TARGETS.has(focus) ? focus : null);
            setPluginModalOpen(false);
            setModelSetupOpen(true);
          } else {
            const mode = params.get('mode') as UnifiedConnectMode | null;
            const host = params.get('host') as SupportedPluginHostId | null;
            openPluginModal(mode && SETUP_MODES.has(mode) ? mode : undefined, host && SETUP_HOSTS.has(host) ? host : undefined);
          }
        }

        if (res.activeProjectId && res.workspace && res.projects.length > 0) {
          transitionActiveProject(res.activeProjectId);
          const legacyView = resolveLegacySynthesisViewState(res.workspace.stage, res.workspace as unknown as Record<string, unknown>);
          const hydrated = normalizeWorkspaceMessages(res.workspace, 0);
          if (!showCover && !openFailed && postCoverView === 'workbench') markProjectWorkbenchEnteredInSession();
          const rawStage = !openFailed && postCoverView === 'workbench' && params?.get('stage');
          const queryView = rawStage ? resolveLegacySynthesisViewState(rawStage) : null;
          const finalStage = queryView ? queryView.stage : legacyView.stage;
          setSynthesisGraphPreviewDefault(Boolean(queryView?.graphPreviewOpen || legacyView.graphPreviewOpen));
          setState({ ...hydrated, stage: finalStage });
          if (!showCover && !openFailed && postCoverView === 'workbench' && requestedId) {
            syncProjectUrlParam(res.activeProjectId, finalStage);
          }
        } else {
          transitionActiveProject(null);
          if (params?.has('project') || params?.has('stage')) syncProjectUrlParam(null);
          if (!showCover) markProjectHubEnteredInSession();
          setPostCoverView('hub');
        }})
      .catch(() => {
        if (!bootAbort.signal.aborted) setBackendConnected(false);
      });

    return () => {
      bootAbort.abort();
      streamAbortRef.current?.abort();
      if (updateBannerTimerRef.current !== null && typeof window !== 'undefined') window.clearTimeout(updateBannerTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPageHide = () => flushGraphLayoutSave(true);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      flushGraphLayoutSave(true);
    };
  }, [backendConnected]);

  useEffect(() => initDriveAuth(() => setDriveConnected(true), () => setDriveConnected(false)), []);

  useEffect(() => {
    if (!backendConnected || !activeProjectId) return;
    refreshTrashedSources(activeProjectId, projectEpochRef.current);
  }, [backendConnected, activeProjectId]);

  useEffect(() => {
    if (!backendConnected || !activeProjectId || typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/projects/${encodeURIComponent(activeProjectId)}/events`);
    const handleSync = (ev: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(ev.data) as { projectId?: string; stage?: string; workspace?: StudioState; pageUpdate?: PageUpdateNotice };
        if (payload.projectId && payload.projectId !== activeProjectIdRef.current) return;
        if (payload.workspace) {
          const legacyView = resolveLegacySynthesisViewState(payload.stage ?? payload.workspace.stage, payload.workspace as unknown as Record<string, unknown>);
          if (legacyView.graphPreviewOpen) setSynthesisGraphPreviewDefault(true);
          setState((prev) => mergeWorkspacePreservingUi(prev, payload.workspace!, legacyView.stage, graphLayoutOverlayRef.current));
          syncWorkbenchUrl(activeProjectIdRef.current, legacyView.stage);
        } else if (payload.stage) {
          const legacyView = resolveLegacySynthesisViewState(payload.stage);
          if (legacyView.graphPreviewOpen) setSynthesisGraphPreviewDefault(true);
          setState((prev) => ({ ...prev, stage: legacyView.stage }));
          syncWorkbenchUrl(activeProjectIdRef.current, legacyView.stage);
        }
        if (payload.pageUpdate) setRecentPageUpdate(payload.pageUpdate);
      } catch { /* ignore malformed SSE payloads */ }
    };
    es.addEventListener('workspace_updated', handleSync as EventListener);
    es.addEventListener('viewer_navigate', handleSync as EventListener);
    return () => es.close();
  }, [backendConnected, activeProjectId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (showCover || pendingDeleteProject) return;
      if (e.key === 'Escape') {
        if (modelSetupOpen) {
          closeModelSetup();
          return;
        }
        if (pluginModalOpen) {
          closePluginModal();
          return;
        }
        if (effectiveView !== 'workbench') return;
        setState((prev) =>
          prev.addSourceModalOpen ? { ...prev, addSourceModalOpen: false }
            : prev.agentDrawerOpen && !workingState ? { ...prev, agentDrawerOpen: false } : prev,);
        return;
      }
      if (effectiveView !== 'workbench' || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || addSourceModalOpenRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable || target.getAttribute('role') === 'tab')) return;
      const idx = STAGES.findIndex((s) => s.id === stageRef.current);
      if (idx < 0) return;
      const nextStage = STAGES[(idx + (e.key === 'ArrowLeft' ? STAGES.length - 1 : 1)) % STAGES.length]!.id;
      setState((prev) => (prev.addSourceModalOpen ? prev : { ...prev, stage: nextStage }));
      syncCurStageUrl(nextStage);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workingState, modelSetupOpen, pluginModalOpen, showCover, effectiveView, pendingDeleteProject]);

  useEffect(() => {
    try {
      window?.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch { /* ignore */ }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = L('en', 'zh-CN');
      document.title = effectiveView === 'hub'
        ? (L('FieldNotes · Research Project Hub', 'FieldNotes · 研究项目导航'))
        : state.isCase04Seed !== false
          ? (L('FieldNotes · East Alley Lighting Audit', 'FieldNotes · 东巷夜间照明'))
          : `FieldNotes · ${state.projectTitle ?? (L('Research Workspace', '研究工作台'))}`;
    }
  }, [locale, effectiveView, state.isCase04Seed, state.projectTitle]);

  // --- Derived View State ---
  const displayState = useMemo(() => localizeStudioStateForLocale(state, locale), [state, locale]);
  const displayProjects = useMemo(() => localizeProjectsForLocale(projects, locale), [projects, locale]);
  const activeMissingBlobSources = useMemo(
    () => deriveActiveMissingBlobSources({ activeProjectId, sources: displayState.sources, restoredMissingBlobInfo, knownRestoredSourceIds: restoredKnownSourceIdsRef.current }),
    [activeProjectId, displayState.sources, restoredMissingBlobInfo],);
  const missingBlobBannerKey = useMemo(
    () => (!activeProjectId || activeMissingBlobSources.length === 0 ? null : `${activeProjectId}:${activeMissingBlobSources.map((s) => s.sourceId).sort().join(',')}`),
    [activeProjectId, activeMissingBlobSources],);
  const showMissingBlobBanner = Boolean(missingBlobBannerKey) && dismissedMissingBlobBannerKey !== missingBlobBannerKey;
  const workspaceDirBannerKey = useMemo(() => {
    if (!desktopFolderAvailable || !activeProjectId || !displayState.workspaceDir) return null;
    if (!isWorkspaceDirDisconnected(displayState.workspaceDirStatus)) return null;
    return `${activeProjectId}:${displayState.workspaceDir}:${displayState.workspaceDirStatus?.state ?? ''}`;
  }, [desktopFolderAvailable, activeProjectId, displayState.workspaceDir, displayState.workspaceDirStatus]);
  const showWorkspaceDirDisconnectedBanner =
    Boolean(workspaceDirBannerKey) && dismissedWorkspaceDirBannerKey !== workspaceDirBannerKey;
  const previewGraph = useMemo(() => deriveKnowledgeGraph(displayState, true), [displayState]);
  const focusedSliceCount = useMemo(() => displayState.slices.filter((sl) => sl.focused).length, [displayState.slices]);
  const report = useMemo(() => resolveReportSelection(displayState.latestArtifact ?? displayState.generatedArtifact, displayState.artifactHistory, reportVersionKey), [displayState, reportVersionKey]);
  const activeExportArtifact = report.activeArtifact;
  const artifactMarkdown = useMemo(() => {
    if (!activeExportArtifact) return '';
    return activeExportArtifact.markdownContent?.trim()
      ? activeExportArtifact.markdownContent
      : formatArtifactMarkdownForLocale(displayState, activeExportArtifact, locale, { includeAllDiscovered: true });
  }, [displayState, activeExportArtifact, locale]);

  const sidekickContextLabel = useMemo(() => {
    const isEn = locale === 'en';
    if (displayState.stage === 'sources') {
      const total = displayState.slices.length;
      return isEn
        ? `01 Data Curation · ${focusedSliceCount === total ? `${total}` : `${focusedSliceCount}/${total}`} excerpts`
        : `01 线索整理 · ${focusedSliceCount === total ? `共 ${total}` : `${focusedSliceCount}/${total}`} 条摘录`;
    }
    if (displayState.stage === 'ontology') {
      if (displayState.ontologyColdStart) {
        return isEn ? `02 Ontology · Cold Start (${focusedSliceCount} excerpts)` : `02 本体框架 · 冷启动（${focusedSliceCount} 条摘录）`;
      }
      const key = displayState.activeLensId ?? displayState.activeLens;
      const dyn = displayState.lenses?.find((l) => l.id === key || l.slug === key);
      const lensName = dyn?.shortLabel ?? dyn?.name ?? getPresetLensShortLabel(key, locale) ?? (isEn ? 'Custom Lens' : '自定义透镜');
      return isEn ? `02 Ontology · ${lensName} (${displayState.entityTypes.length} entity types)` : `02 本体框架 · ${lensName}（${displayState.entityTypes.length} 类实体）`;
    }
    if (displayState.stage === 'synthesis') {
      if (!activeExportArtifact) return isEn ? '04 Synthesis · No report yet' : '04 综合成果 · 尚未生成报告';
      return isEn
        ? `04 Synthesis · v${report.versionNo} (${activeExportArtifact.groundedNodeCount} entities · ${activeExportArtifact.groundedEdgeCount} relations)`
        : `04 综合成果 · v${report.versionNo}（${activeExportArtifact.groundedNodeCount} 实体 · ${activeExportArtifact.groundedEdgeCount} 关系）`;
    }
    const selEdge = previewGraph.edges.find((e) => e.id === displayState.selectedGraphItemId);
    if (selEdge) return `${isEn ? '03 Knowledge Graph' : '03 知识图谱'} · ${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}`;
    const selNode = previewGraph.nodes.find((n) => n.id === displayState.selectedGraphItemId);
    if (selNode) return `${isEn ? '03 Knowledge Graph' : '03 知识图谱'} · ${selNode.name}`;
    return isEn
      ? `03 Knowledge Graph · ${previewGraph.nodes.length} entities · ${previewGraph.edges.length} relations`
      : `03 知识图谱 · ${previewGraph.nodes.length} 个实体 · ${previewGraph.edges.length} 条关联`;
  }, [
    displayState.stage, displayState.slices.length, displayState.ontologyColdStart,
    displayState.activeLens, displayState.activeLensId, displayState.lenses,
    displayState.entityTypes.length, displayState.selectedGraphItemId,
    activeExportArtifact, report.versionNo, focusedSliceCount, previewGraph.nodes, previewGraph.edges, locale,
  ]);

  // --- Sidekick Streaming ---
  const handleSendSidekickMessage = (rawPrompt: string, explicitAction?: SidekickExplicitAction) => {
    const prompt = rawPrompt.trim();
    if (!prompt || workingState) return;
    const wantsModelSetup = explicitAction?.kind === 'open_model_setup' || MODEL_SETUP_INTENT_RE.test(prompt);
    if (wantsModelSetup) {
      handleOpenModelSetup();
      setModelSetupOpen(true);
      return;
    }

    if (!backendConnected) {
      const safeSeq = computeMonotonicSeq(state.seq, undefined, state.agentMessages);
      const next = sendAgentMessage({ ...state, seq: safeSeq, agentDrawerOpen: true }, prompt, undefined, locale);
      showRecentPageUpdate(next.agentMessages.at(-1)?.pageUpdate);
      syncSummaryFromWorkspace(next);
      setState(next);
      syncWorkbenchUrl(activeProjectIdRef.current, next.stage);
      return;
    }

    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    const reqEpoch = projectEpochRef.current;
    const prevMsgIds = new Set(state.agentMessages.map((msg) => msg.id));
    const hasSubmittedPrompt = (msgs: ReadonlyArray<AgentMessage>) =>
      msgs.some((msg) => msg.role === 'user' && msg.text === prompt && !prevMsgIds.has(msg.id));

    setState((prev) => ({ ...prev, agentDrawerOpen: true }));
    setWorkingState({ prompt, steps: planSidekickThinkingSteps(state, prompt, locale), activeStepIdx: 0, streamingText: '' });

    let errorHandled = false;
    let receivedFinal = false;

    const appendLocalError = (message: string, needsSetup = false) => {
      const timestamp = nowHHMM();
      setState((prev) => {
        let { seq, agentMessages } = prev;
        if (!hasSubmittedPrompt(agentMessages)) {
          const u = mintUniqueMessageId(prev);
          agentMessages = [...agentMessages, { id: `local-${u.id}`, role: 'user', timestamp, text: prompt }];
          seq = u.nextSeq;
        }
        const errId = mintUniqueMessageId({ seq, agentMessages });
        return {
          ...prev, seq: errId.nextSeq, agentDrawerOpen: true,
          agentMessages: [...agentMessages, { id: `local-${errId.id}`, role: 'agent', timestamp, text: message, modelSetupCard: needsSetup || undefined }],
        };
      });
    };

    void (async () => {
      try {
        await streamSidekick(reqProjectId, { prompt, stage: state.stage, selectedGraphItemId: state.selectedGraphItemId, explicitAction }, {
          onStepPlan: (p) => {
            if (!isStale(reqEpoch, reqProjectId)) setWorkingState((prev) => (prev ? { ...prev, steps: p.steps.length > 0 ? p.steps : prev.steps, skillChain: p.skillChain } : null));
          },
          onStepProgress: (p) => {
            if (isStale(reqEpoch, reqProjectId)) return;
            setWorkingState((prev) =>
              prev
                ? {
                    ...prev,
                    steps: p.stepLabel && p.activeStepIdx >= prev.steps.length ? [...prev.steps, p.stepLabel] : prev.steps,
                    activeStepIdx: p.activeStepIdx,
                    activeSkill: p.skill,
                  }
                : null,);
          },
          onTokenDelta: (p) => {
            if (!isStale(reqEpoch, reqProjectId)) setWorkingState((prev) => (prev ? { ...prev, streamingText: `${prev.streamingText ?? ''}${p.delta}` } : null));
          },
          onStatePatch: (p) => {
            if (isStale(reqEpoch, reqProjectId, p.workspace)) return;
            setWorkingState((prev) => (prev ? { ...prev, promptPersisted: hasSubmittedPrompt(p.workspace.agentMessages) } : null));
            const patchedStage = normalizeWorkspaceStage(p.workspace.stage, p.workspace as unknown as Record<string, unknown>);
            setState((prev) => {
              const m = mergeWorkspacePreservingUi(prev, p.workspace, patchedStage, graphLayoutOverlayRef.current);
              syncSummaryFromWorkspace(m);
              if (m.sources.length !== prev.sources.length) refreshTrashedSources(reqProjectId, reqEpoch);
              return m;
            });
            syncWorkbenchUrl(reqProjectId, patchedStage);
          },
          onPageUpdate: (p) => {
            if (isStale(reqEpoch, reqProjectId)) return;
            showRecentPageUpdate(p);
            setWorkingState((prev) => (prev ? { ...prev, pageUpdate: p } : null));
            if (p.stage) {
              const norm = normalizeWorkspaceStage(p.stage);
              setState((prev) => (prev.stage === norm ? prev : { ...prev, stage: norm }));
              syncWorkbenchUrl(reqProjectId, norm);
            }
          },
          onMessageFinal: (p) => {
            if (isStale(reqEpoch, reqProjectId, p.workspace)) return;
            receivedFinal = true;
            setWorkingState(null);
            if (p.modelStatus) setModelStatus(p.modelStatus);
            if (p.message.modelSetupCard && !p.modelStatus?.configured) openPluginModal();
            if (p.message.pageUpdate) showRecentPageUpdate(p.message.pageUpdate);
            const finalStage = normalizeWorkspaceStage(p.message.pageUpdate?.stage ?? p.workspace.stage, p.workspace as unknown as Record<string, unknown>);
            setState((prev) => {
              const m = mergeWorkspaceWithFinalMessage(prev, p.workspace, p.message, graphLayoutOverlayRef.current);
              syncSummaryFromWorkspace(m);
              return m;
            });
            refreshTrashedSources(reqProjectId, reqEpoch);
            syncWorkbenchUrl(reqProjectId, finalStage);
          },
          onError: (p) => {
            if (receivedFinal || errorHandled || isStale(reqEpoch, reqProjectId)) return;
            errorHandled = true;
            setWorkingState(null);
            if (p.modelStatus) setModelStatus(p.modelStatus);
            const needsSetup = Boolean(p.onboardingRequired) || p.code === 'MODEL_NOT_CONFIGURED';
            if (needsSetup) openPluginModal();
            appendLocalError(p.message, needsSetup);
          },
        }, controller.signal);
      } catch (err) {
        if (receivedFinal || (err as { name?: string } | null)?.name === 'AbortError' || isStale(reqEpoch, reqProjectId)) return;
        const needsSetup = isModelNotConfiguredError(err);
        if (needsSetup) {
          setSetupRequiredSlot(err.requiredSlot);
          if (err.modelStatus) setModelStatus(err.modelStatus);
          openPluginModal();
        }
        if (errorHandled) return;
        const msg = err instanceof TypeError
          ? (L('Connection to Sidekick dropped before receiving the final reply. Please retry.', '与 Sidekick 的连接在收到最终回复前中断，请稍后重试。'))
          : err instanceof Error ? err.message : (L('Sidekick request failed.', 'Sidekick 请求失败。'));
        appendLocalError(msg, needsSetup);
      } finally {
        if (streamAbortRef.current === controller) setWorkingState(null);
      }
    })();
  };

  // --- Multi-Project Lifecycle Handlers ---
  const handleSelectProject = async (projectId: string, targetStage?: StageId) => {
    if (projectBusy) return false;
    setProjectError(null);
    if (projectId === activeProjectIdRef.current && state.projectId === projectId && (offlineMode || effectiveView === 'workbench')) {
      if (targetStage && state.stage !== targetStage) {
        setGraphFocusRequest(null);
        setState((prev) => {
          const next = { ...prev, stage: targetStage };
          syncSummaryFromWorkspace(next);
          return next;
        });
      }
      syncProjectUrlParam(projectId, targetStage ?? stageRef.current);
      return true;
    }
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);

    if (offlineMode) {
      const saved = offlineProjects.current.get(projectId);
      if (!saved) return false;
      transitionActiveProject(projectId);
      syncProjectUrlParam(projectId, targetStage ?? saved.stage);
      setSynthesisGraphPreviewDefault(false);
      setProjects((prev) => prev.map((p) => ({ ...p, isActive: p.id === projectId })));
      setState(targetStage ? { ...saved, stage: targetStage } : saved);
      return true;
    }

    setProjectBusy(true);
    try {
      const res = await activateProject(projectId);
      if (res.activeProjectId !== projectId || res.workspace.projectId !== projectId) throw new Error('Unexpected project');
      commitActivatedWorkspace(res.activeProjectId, res.workspace, targetStage);
      setProjects((prev) => prev.map((p) => ({ ...p, isActive: p.id === res.activeProjectId })));
      return true;
    } catch {
      setProjectError(L('Could not open the project. Please try again.', '无法打开项目，请重试。'));
      try {
        const { projects: available } = await listProjects();
        setProjects(available);
        if (!available.some((p) => p.id === activeProjectIdRef.current)) navigateToHub(false);
      } catch { /* retain current list */ }
      return false;
    } finally {
      setProjectBusy(false);
    }
  };

  const handleOpenProjectFromHub = async (projectId: string, targetStage?: StageId) => {
    if (projectBusy || !(await handleSelectProject(projectId, targetStage))) return;
    enterWorkbench();
  };

  const handleCreateProject = async (title: string, description?: string, workspaceDir?: string | null): Promise<boolean | string> => {
    if (projectBusy) return false;
    setProjectError(null);
    const cleanTitle = title.trim() || (L('Untitled Research Project', '未命名研究项目'));
    const cleanWorkspaceDir = desktopFolderAvailable && typeof workspaceDir === 'string' && workspaceDir.trim()
      ? workspaceDir.trim()
      : undefined;
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);
    setSynthesisGraphPreviewDefault(false);
    if (!backendConnected) {
      const newId = `proj-${Date.now()}`;
      const blankState: StudioState = {
        ...createInitialStudioState(), seq: 0, projectId: newId, projectTitle: cleanTitle, caseDossierTitle: cleanTitle,
        isCase04Seed: false, stage: 'sources', sources: [], slices: [], projectThemes: [],
        ontologyColdStart: true, activeLens: 'custom', activeLensId: null, lenses: [],
        entityTypes: [], relationTypes: [], canonicalNodes: [], mentions: [], relations: [],
        selectedGraphItemId: null, generatedArtifact: null, latestArtifact: null, artifactHistory: [], agentMessages: [],
      };
      transitionActiveProject(newId);
      syncProjectUrlParam(newId, 'sources');
      setProjects(upsertActiveProject({ ...buildFallbackProjectSummary(blankState), description: description?.trim() ?? '' }));
      setState(blankState);
      enterWorkbench();
      return true;
    }
    setProjectBusy(true);
    try {
      const res = await createProject({
        title: cleanTitle,
        description,
        ...(cleanWorkspaceDir ? { workspaceDir: cleanWorkspaceDir } : {}),
      });
      if (res.project.id !== res.workspace.projectId) return false;
      commitActivatedWorkspace(res.project.id, res.workspace, 'sources');
      setProjects(upsertActiveProject(res.project));
      enterWorkbench();
      return true;
    } catch (err) {
      const msg = err instanceof ApiHttpError && err.message.trim() ? err.message.trim() : null;
      if (msg) {
        setProjectError(msg);
        return msg;
      }
      return false;
    } finally {
      setProjectBusy(false);
    }
  };

  const handleSelectWorkspaceDirectory = async (defaultPath?: string): Promise<string | null> => {
    if (!desktopProjectFolder || !desktopFolderAvailable) return null;
    try {
      const res = await desktopProjectFolder.selectDirectory(defaultPath ? { defaultPath } : undefined);
      return res.canceled || !res.path ? null : res.path;
    } catch (err) {
      setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not open the folder picker.', '无法打开文件夹选择器。'));
      return null;
    }
  };

  const handleOpenProjectFolder = async (dirPath: string | null | undefined) => {
    if (!desktopProjectFolder || !desktopFolderAvailable || !dirPath) return;
    try {
      const res = await desktopProjectFolder.openDirectory(dirPath);
      if (!res.ok) {
        setProjectError(res.error?.trim() || L('Could not open the local project folder.', '无法打开本地项目文件夹。'));
      }
    } catch (err) {
      setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not open the local project folder.', '无法打开本地项目文件夹。'));
    }
  };

  const handleRelocateProjectFolder = async (projectId: string, currentPath?: string | null) => {
    if (!desktopProjectFolder || !desktopFolderAvailable || !backendConnected || projectBusy) return;
    const picked = await handleSelectWorkspaceDirectory(currentPath ?? undefined);
    if (!picked) return;
    setProjectError(null);
    setProjectBusy(true);
    try {
      const res = await updateProjectWorkspaceDir(projectId, { workspaceDir: picked });
      setProjects((prev) =>
        prev.map((p) => (p.id === projectId ? { ...p, ...res.project, workspaceDir: res.workspaceDir, workspaceDirStatus: res.workspaceDirStatus } : p)),
      );
      if (activeProjectIdRef.current === projectId) {
        setState((prev) => mergeWorkspacePreservingUi(prev, {
          ...res.workspace,
          workspaceDir: res.workspaceDir,
          workspaceDirStatus: res.workspaceDirStatus,
        }, prev.stage, graphLayoutOverlayRef.current));
        setDismissedWorkspaceDirBannerKey(null);
        showRecentPageUpdate({
          stage: stageRef.current,
          summary: L(`Linked folder "${formatShortFolderName(res.workspaceDir)}"`, `已关联文件夹「${formatShortFolderName(res.workspaceDir)}」`),
        });
      }
    } catch (err) {
      setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not update the project folder.', '更新项目文件夹失败。'));
    } finally {
      setProjectBusy(false);
    }
  };

  const handleUnbindProjectFolder = async (projectId: string) => {
    if (!desktopFolderAvailable || !backendConnected || projectBusy) return;
    setProjectError(null);
    setProjectBusy(true);
    try {
      const res = await updateProjectWorkspaceDir(projectId, { workspaceDir: null });
      setProjects((prev) =>
        prev.map((p) => (p.id === projectId ? { ...p, ...res.project, workspaceDir: null, workspaceDirStatus: res.workspaceDirStatus } : p)),
      );
      if (activeProjectIdRef.current === projectId) {
        setState((prev) => mergeWorkspacePreservingUi(prev, {
          ...res.workspace,
          workspaceDir: null,
          workspaceDirStatus: res.workspaceDirStatus,
        }, prev.stage, graphLayoutOverlayRef.current));
        setDismissedWorkspaceDirBannerKey(null);
        showRecentPageUpdate({
          stage: stageRef.current,
          summary: L('Folder unlinked; local files were not modified', '已解除文件夹关联，本地文件保持不变'),
        });
      }
    } catch (err) {
      setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not unlink the project folder.', '解除文件夹关联失败。'));
    } finally {
      setProjectBusy(false);
    }
  };

  const runScanPreview = async (projectId: string) => {
    setScanModalLoading(true);
    setScanModalError(null);
    try {
      const res = await scanImportProjectWorkspaceDir(projectId, { mode: 'preview' });
      setScanModalResult(res);
      setScanModalWorkspaceDir(res.workspaceDir);
    } catch (err) {
      setScanModalError(err instanceof Error && err.message.trim() ? err.message : L('Could not scan the project folder.', '扫描项目文件夹失败。'));
    } finally {
      setScanModalLoading(false);
    }
  };

  const handleOpenScanImportModal = (project: { id: string; title: string; workspaceDir?: string | null }) => {
    if (!desktopFolderAvailable || !backendConnected) return;
    setScanModalProjectId(project.id);
    setScanModalProjectTitle(project.title);
    setScanModalWorkspaceDir(project.workspaceDir ?? null);
    setScanModalResult(null);
    setScanModalError(null);
    setScanModalOpen(true);
    void runScanPreview(project.id);
  };

  const handleConfirmScanImport = async (relativePaths: string[]) => {
    if (!scanModalProjectId || relativePaths.length === 0 || scanModalImporting) return;
    setScanModalImporting(true);
    setScanModalError(null);
    try {
      const res = await scanImportProjectWorkspaceDir(scanModalProjectId, { mode: 'import', relativePaths });
      setScanModalResult(res);
      if (res.project) {
        setProjects((prev) => prev.map((p) => (p.id === res.project!.id ? { ...p, ...res.project! } : p)));
      }
      if (res.workspace && activeProjectIdRef.current === scanModalProjectId) {
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace!, prev.stage, graphLayoutOverlayRef.current));
        syncSummaryFromWorkspace(res.workspace);
      }
      const importedCount = res.imported?.length ?? 0;
      if (res.failed?.length) {
        const names = res.failed.map((file) => file.relativePath).join(', ');
        setScanModalError(L(
          `Imported ${importedCount}. Could not import: ${names}. Check the files and scan again.`,
          `已导入 ${importedCount} 份资料。以下文件导入失败，请检查后重新扫描：${names}。`,
        ));
        return;
      }
      const dupCount = res.skippedDuplicates?.length ?? 0;
      setScanModalOpen(false);
      showRecentPageUpdate({
        stage: stageRef.current,
        summary: L(
          `Imported ${importedCount} file${importedCount === 1 ? '' : 's'}${dupCount > 0 ? ` (${dupCount} duplicate${dupCount === 1 ? '' : 's'} skipped)` : ''}`,
          `已从文件夹导入 ${importedCount} 份资料${dupCount > 0 ? `（跳过 ${dupCount} 份重复内容）` : ''}`,
        ),
      });
    } catch (err) {
      setScanModalError(err instanceof Error && err.message.trim() ? err.message : L('Could not import selected files.', '导入所选文件失败。'));
    } finally {
      setScanModalImporting(false);
    }
  };

  const handleLoadSampleCase04 = async () => {
    if (projectBusy) return;
    setProjectError(null);
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);
    setSynthesisGraphPreviewDefault(false);
    if (!backendConnected) {
      const seedState = offlineProjects.current.get(CASE_04_PROJECT_ID) ?? createInitialStudioState();
      transitionActiveProject(CASE_04_PROJECT_ID);
      syncProjectUrlParam(CASE_04_PROJECT_ID, seedState.stage);
      setProjects(upsertActiveProject(buildFallbackProjectSummary(seedState)));
      setState(seedState);
      enterWorkbench();
      return;
    }
    setProjectBusy(true);
    try {
      const res = await seedCase04Project();
      commitActivatedWorkspace(res.activeProjectId, res.workspace);
      await refreshProjectsWithFallback(projectEpochRef.current, upsertActiveProject(res.project));
      enterWorkbench();
    } catch {
      setProjectError(L('Could not load the sample. Please try again.', '示例加载失败，请重试。'));
    } finally {
      setProjectBusy(false);
    }
  };

  const handleRequestDeleteProject = (projectId: string) => {
    if (projectBusy) return;
    const target = displayProjects.find((p) => p.id === projectId) ?? projects.find((p) => p.id === projectId);
    setPendingDeleteProject({ id: projectId, title: target?.title ?? projectId });
  };

  const handleConfirmDeleteProject = async () => {
    const target = pendingDeleteProject;
    if (!target || projectBusy) return;
    const projectId = target.id;
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);

    if (!backendConnected) {
      offlineProjects.current.delete(projectId);
      const remaining = projects.filter((p) => p.id !== projectId);
      setPendingDeleteProject(null);
      if (remaining.length === 0) {
        navigateToHub(true);
        return;
      }
      const nextActive = remaining.find((p) => p.isActive) ?? remaining[0]!;
      const saved = offlineProjects.current.get(nextActive.id);
      transitionActiveProject(saved ? nextActive.id : null);
      syncProjectUrlParam(saved ? nextActive.id : null, saved?.stage);
      setSynthesisGraphPreviewDefault(false);
      if (saved) setState(saved);
      setProjects(remaining.map((p) => ({ ...p, isActive: p.id === nextActive.id })));
      return;
    }

    setProjectBusy(true);
    try {
      const res = await deleteProject(projectId);
      setPendingDeleteProject(null);
      if (!res.activeProjectId || !res.workspace) {
        navigateToHub(true);
        return;
      }
      commitActivatedWorkspace(res.activeProjectId, res.workspace);
      await refreshProjectsWithFallback(projectEpochRef.current, (prev) =>
        prev.filter((p) => p.id !== projectId).map((p) => ({ ...p, isActive: p.id === res.activeProjectId })),);
    } catch {
      setPendingDeleteProject({ ...target, failed: true });
    } finally {
      setProjectBusy(false);
    }
  };

  const offlineSnapshot = (projectId: string): string => {
    const saved = offlineProjects.current.get(projectId);
    if (!saved || saved.projectId !== projectId) throw new Error('Unknown offline project');
    return JSON.stringify({ project: projects.find((item) => item.id === projectId), workspace: saved });
  };

  const handleToggleProjectVisibility = async (projectId: string, nextVisibility: 'private' | 'team') => {
    setProjectError(null);
    setProjectBusy(true);
    try {
      const res = await updateProjectVisibility(projectId, nextVisibility);
      setProjects((prev) => prev.map((p) => (p.id === projectId ? { ...p, ...res.project } : p)));
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : 'Failed to update project visibility.');
    } finally {
      setProjectBusy(false);
    }
  };

  const handleExportProject = async (projectId?: string) => {
    const targetId = projectId || activeProjectIdRef.current;
    if (!targetId) return;
    setProjectError(null);
    try {
      if (offlineMode) triggerBrowserDownload(offlineSnapshot(targetId), `${targetId}-snapshot.json`, 'application/json;charset=utf-8');
      else await downloadProjectExport(targetId);
    } catch {
      setProjectError(L('Could not export the project. No backup was downloaded.', '项目导出失败，未下载备份。'));
    }
  };

  const handleBuildProjectBackupJson = async (): Promise<string> => {
    const targetId = activeProjectIdRef.current;
    if (!targetId || targetId !== state.projectId) throw new Error('Project changed');
    if (offlineMode) return offlineSnapshot(targetId);
    const bundle = await fetchProjectExport(targetId);
    if (activeProjectIdRef.current !== targetId) throw new Error('Project changed');
    return JSON.stringify(bundle);
  };

  const handleRestoreProjectBackup = async (req: ImportProjectRequest): Promise<void> => {
    if (!backendConnected) throw new Error(L('Restoring a project backup requires the local service.', '恢复项目备份需要连接本地服务。'));
    const res = await importProjectBackup(req);
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);
    const finalStage = commitActivatedWorkspace(res.project.id, res.workspace);
    const missing = res.missingBlobSources ?? res.summary.missingBlobSources ?? [];
    restoredKnownSourceIdsRef.current = new Set(res.workspace.sources.map((s) => s.id));
    setRestoredMissingBlobInfo(missing.length > 0 ? { projectId: res.project.id, sources: missing } : null);
    setDismissedMissingBlobBannerKey(null);
    await refreshProjectsWithFallback(projectEpochRef.current, upsertActiveProject(res.project));
    enterWorkbench();
    setDriveModalOpen(false);
    const mc = res.summary.missingBlobSourceCount;
    showRecentPageUpdate({
      stage: finalStage,
      summary: locale === 'en'
        ? `Restored "${res.project.title}" (${res.summary.sourceCount} sources, ${res.summary.sliceCount} excerpts${mc > 0 ? `; ${mc} media file(s) need re-upload` : ''})`
        : `已恢复项目「${res.project.title}」（${res.summary.sourceCount} 份资料 · ${res.summary.sliceCount} 条摘录${mc > 0 ? `；其中 ${mc} 份原始附件需按需重传` : ''}）`,});
  };

  // --- Stage 01 Uploads, Presets, Rebind, Notes & Curation ---
  const applyServerSourceUpdate = async <T extends { workspace: StudioState; source: { title: string }; slices: ReadonlyArray<{ id: string }> }>(
    call: (pid: string) => Promise<T>,
    resetScope: boolean,
    formatSummary: (res: T) => string,
    opts?: { onError?: (err: unknown) => void; rethrow?: boolean; autoSetup?: boolean; keepModalOpen?: boolean },
  ): Promise<boolean> => {
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return false;
    curationReqSeqRef.current += 1;
    let res: T;
    try {
      res = await call(reqProjectId);
    } catch (err) {
      if (isStale(reqEpoch, reqProjectId)) return false;
      const isAbort = (err as { name?: string } | null)?.name === 'AbortError';
      if (!isAbort && !isDuplicateSourceError(err) && opts?.autoSetup !== false && isModelNotConfiguredError(err)) {
        handleRequireModelSetup({ requiredSlot: err.requiredSlot, message: err.message, modelStatus: err.modelStatus });
      }
      opts?.onError?.(err);
      if (opts?.rethrow) throw err;
      return false;
    }
    if (isStale(reqEpoch, reqProjectId, res.workspace)) return false;
    applyHydratedSourceUpdate(reqProjectId, res.workspace, res.slices[0]?.id ?? res.workspace.highlightedSliceId ?? null, resetScope, Boolean(opts?.keepModalOpen));
    showRecentPageUpdate({ stage: 'sources', summary: formatSummary(res) });
    return true;
  };

  const handleCheckDuplicateSource = async (
    file: File,
    opts?: { signal?: AbortSignal },
  ): Promise<DuplicateSourceInfo | null> => {
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return null;
    try {
      const sha256 = await computeFileSha256Hex(file, opts?.signal);
      if (!sha256) return null;
      if (opts?.signal?.aborted) {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      }
      const res = await checkDuplicateSource(reqProjectId, sha256, { signal: opts?.signal });
      return res?.duplicate && res.existingSource ? res.existingSource : null;
    } catch (err: unknown) {
      if (opts?.signal?.aborted || (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError')) {
        throw err;
      }
      return null;
    }
  };

  const handleUploadSourceFile = async (
    file: File,
    customTitle?: string,
    options?: { keepModalOpen?: boolean; signal?: AbortSignal; duplicatePolicy?: 'replace' | 'keep_both' },
  ) => {
    if (!backendConnected) throw new Error(L('File import requires the local service. Paste a note to work offline.', '文件导入需要连接本地服务。离线时可改用粘贴笔记。'));
    await applyServerSourceUpdate(
      (pid) => uploadSourceFile(pid, file, customTitle, { signal: options?.signal, duplicatePolicy: options?.duplicatePolicy }),
      true,
      (res) => L(`Extracted "${res.source.title}" into ${res.slices.length} excerpts`, `已从「${res.source.title}」提取 ${res.slices.length} 条摘录`),
      { rethrow: true, autoSetup: false, keepModalOpen: options?.keepModalOpen },);
  };

  const handleDeleteSource = async (sourceId: string) => {
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId || deletingSourceId) return;
    const reqEpoch = projectEpochRef.current;
    setDeletingSourceId(sourceId);
    setProjectError(null);
    try {
      const res = await deleteSource(reqProjectId, sourceId);
      if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
      curationReqSeqRef.current += 1;
      setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, prev.stage, graphLayoutOverlayRef.current));
      syncSummaryFromWorkspace(res.workspace);
      setUndoDeleteBanner({
        sourceId: res.sourceId,
        title: res.title,
        sliceCount: res.sliceCount,
        orphanNodeCount: res.orphanNodeCount,
        orphanEdgeCount: res.orphanEdgeCount,
        deletedAt: res.deletedAt,
      });
      refreshTrashedSources(reqProjectId, reqEpoch);
      showRecentPageUpdate({
        stage: 'sources',
        summary: L(
          `Moved "${res.title}" (${res.sliceCount} excerpts) to Trash`,
          `已将「${res.title}」（${res.sliceCount} 条摘录）移入回收站`,
        ),
      });
    } catch (err) {
      if (!isStale(reqEpoch, reqProjectId)) {
        setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not delete the source.', '删除资料失败。'));
      }
    } finally {
      if (projectEpochRef.current === reqEpoch) setDeletingSourceId((curr) => (curr === sourceId ? null : curr));
    }
  };

  const handlePermanentDeleteSource = async (sourceId: string) => {
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId || deletingSourceId) return;
    const reqEpoch = projectEpochRef.current;
    setDeletingSourceId(sourceId);
    setProjectError(null);
    try {
      const res = await deleteSource(reqProjectId, sourceId, { permanent: true });
      if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
      curationReqSeqRef.current += 1;
      setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, prev.stage, graphLayoutOverlayRef.current));
      syncSummaryFromWorkspace(res.workspace);
      setUndoDeleteBanner((curr) => (curr?.sourceId === sourceId ? null : curr));
      refreshTrashedSources(reqProjectId, reqEpoch);
      showRecentPageUpdate({
        stage: 'sources',
        summary: L(`Permanently deleted "${res.title}"`, `已永久删除「${res.title}」`),
      });
    } catch (err) {
      if (!isStale(reqEpoch, reqProjectId)) {
        setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not permanently delete the source.', '永久删除资料失败。'));
      }
    } finally {
      if (projectEpochRef.current === reqEpoch) setDeletingSourceId((curr) => (curr === sourceId ? null : curr));
    }
  };

  const handleRestoreSource = async (sourceIdOrPayload: string, expectedDeletedAtArg?: string | null) => {
    const raw = sourceIdOrPayload.trim();
    const sepIdx = raw.indexOf('::');
    const exactId = (sepIdx >= 0 ? raw.slice(0, sepIdx) : raw).trim();
    const payloadDeletedAt = sepIdx >= 0 ? raw.slice(sepIdx + 2).trim() || undefined : undefined;
    const expectedDeletedAt = (expectedDeletedAtArg ?? payloadDeletedAt)?.trim() || undefined;
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId || !exactId || restoringSourceId) {
      if (!exactId) {
        showRecentPageUpdate({
          stage: stageRef.current,
          summary: L('No source ID was specified for restore.', '未指定要恢复的资料 ID。'),
        });
      }
      return;
    }
    const reqEpoch = projectEpochRef.current;
    setRestoringSourceId(exactId);
    setProjectError(null);
    try {
      const res = await restoreSource(reqProjectId, exactId, expectedDeletedAt);
      if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
      curationReqSeqRef.current += 1;
      setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, prev.stage, graphLayoutOverlayRef.current));
      syncSummaryFromWorkspace(res.workspace);
      setUndoDeleteBanner((curr) => (curr?.sourceId === exactId ? null : curr));
      refreshTrashedSources(reqProjectId, reqEpoch);
      showRecentPageUpdate({
        stage: stageRef.current,
        summary: L(
          `Restored "${res.title}" (${res.sliceCount} excerpts)`,
          `已恢复「${res.title}」（${res.sliceCount} 条摘录）`,
        ),
      });
    } catch (err) {
      if (!isStale(reqEpoch, reqProjectId)) {
        const status = err instanceof ApiHttpError ? err.status : undefined;
        const code = err instanceof ApiHttpError ? err.errorCode : undefined;
        if (status === 404 || status === 409) {
          refreshTrashedSources(reqProjectId, reqEpoch);
          setUndoDeleteBanner((curr) => (curr?.sourceId === exactId ? null : curr));
          showRecentPageUpdate({
            stage: stageRef.current,
            summary: code === 'RESTORE_BATCH_MISMATCH'
              ? L('This undo link is outdated and no longer matches the current Trash entry.', '该撤销操作已过期，与当前回收站记录不匹配，未恢复其他批次。')
              : status === 409
                ? L('This source is already active.', '该资料已在工作区中，无需重复恢复。')
                : L('This source can no longer be restored because it was permanently removed or expired.', '该资料已被永久删除或已过期，无法恢复。'),
          });
        } else {
          setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not restore the source.', '恢复资料失败。'));
        }
      }
    } finally {
      if (projectEpochRef.current === reqEpoch) setRestoringSourceId((curr) => (curr === exactId ? null : curr));
    }
  };

  const handleEmptyTrash = async () => {
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId || emptyingTrash) return;
    const reqEpoch = projectEpochRef.current;
    setEmptyingTrash(true);
    setProjectError(null);
    try {
      const res = await emptySourceTrash(reqProjectId);
      if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
      curationReqSeqRef.current += 1;
      setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, prev.stage, graphLayoutOverlayRef.current));
      syncSummaryFromWorkspace(res.workspace);
      const removedSet = new Set(res.deletedSourceIds);
      setUndoDeleteBanner((curr) => (curr && removedSet.has(curr.sourceId) ? null : curr));
      setTrashedSources([]);
      refreshTrashedSources(reqProjectId, reqEpoch);
      showRecentPageUpdate({
        stage: 'sources',
        summary: L(
          `Emptied Trash (${res.deletedCount} source${res.deletedCount === 1 ? '' : 's'} removed)`,
          `已清空回收站（共永久删除 ${res.deletedCount} 份资料）`,
        ),
      });
    } catch (err) {
      if (!isStale(reqEpoch, reqProjectId)) {
        setProjectError(err instanceof Error && err.message.trim() ? err.message : L('Could not empty Trash.', '清空回收站失败。'));
      }
    } finally {
      if (projectEpochRef.current === reqEpoch) setEmptyingTrash(false);
    }
  };

  const handleDropFilesOnSourcesStage = (files: File[]) => {
    if (!files.length) return;
    setPendingDroppedFiles(files);
    setState((prev) => ({ ...prev, stage: 'sources', addSourceModalOpen: true }));
  };

  const handleResliceSource = async (sourceId: string) => {
    if (!backendConnected || reslicingSourceId || !activeProjectIdRef.current) return;
    setReslicingSourceId(sourceId);
    try {
      await applyServerSourceUpdate(
        (pid) => resliceSource(pid, sourceId),
        false,
        (res) => L(`Re-extracted "${res.source.title}" (${res.slices.length} excerpts)`, `已重新提取「${res.source.title}」（共 ${res.slices.length} 条摘录）`),);
    } finally {
      setReslicingSourceId((curr) => (curr === sourceId ? null : curr));
    }
  };

  const handleRebindSourceBlob = async (sourceId: string, file: File) => {
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    if (!backendConnected) {
      setRebindError(L('Re-uploading attachments requires the local service.', '重新绑定原始附件需要连接本地服务。'));
      return;
    }
    const reqEpoch = projectEpochRef.current;
    setRebindingSourceId(sourceId);
    setRebindError(null);
    try {
      const res = await rebindSourceBlob(reqProjectId, sourceId, file);
      if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
      curationReqSeqRef.current += 1;
      setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, prev.stage, graphLayoutOverlayRef.current));
      setRestoredMissingBlobInfo(res.missingBlobSources.length > 0 ? { projectId: reqProjectId, sources: res.missingBlobSources } : null);
      syncSummaryFromWorkspace(res.workspace);
      showRecentPageUpdate({ stage: stageRef.current, summary: L(`Re-uploaded attachment for "${res.source.title}"`, `已为「${res.source.title}」重新绑定原始附件`) });
    } catch (err) {
      if (!isStale(reqEpoch, reqProjectId)) {
        setRebindError(err instanceof Error && err.message.trim() ? err.message : (L('Failed to re-upload attachment.', '重新上传附件失败。')));
      }
    } finally {
      if (projectEpochRef.current === reqEpoch) setRebindingSourceId((curr) => (curr === sourceId ? null : curr));
    }
  };

  const handleAddPresetSource = async (presetId: string) => {
    if (!backendConnected) {
      const next = addPresetSource(state, presetId, { stayOnStage: state.stage === 'studio' });
      setState(next);
      syncSummaryFromWorkspace(next);
      syncCurStageUrl(next.stage);
      return;
    }
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    curationReqSeqRef.current += 1;
    const res = await ingestSourcePreset(reqProjectId, presetId);
    if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
    curationReqSeqRef.current += 1;
    const hydrated = normalizeWorkspaceMessages(res.workspace, state.seq);
    setState((prev) => ({ ...hydrated, seq: computeMonotonicSeq(prev.seq, hydrated.seq, hydrated.agentMessages), sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed, addSourceModalOpen: false }));
    syncProjectUrlParam(reqProjectId, hydrated.stage);
    syncSummaryFromWorkspace(hydrated);
  };

  const handleAddCustomNoteSource = async (title: string, modality: SourceModality, content: string): Promise<string | null> => {
    if (!title.trim() || !content.trim()) return L('Please fill in both the source title and body excerpt.', '请同时填写资料标题和正文摘录内容。');
    if (!backendConnected) {
      const res = addCustomNoteSource(state, title, modality, content);
      if (!res.error) {
        const next = resetSourcesScope(res.state, res.state.highlightedSliceId);
        setState(next);
        syncSummaryFromWorkspace(next);
        syncCurStageUrl('sources');
      }
      return res.error;
    }
    let saveError: string | null = null;
    await applyServerSourceUpdate(
      (pid) => createSourceNote(pid, { title: title.trim(), modality, content: content.trim() }),
      true,
      (res) => L(`Added "${res.source.title}" (${res.slices.length} excerpts)`, `已添加「${res.source.title}」（${res.slices.length} 条摘录）`),
      {
        onError: (err) => {
          if (!isModelNotConfiguredError(err)) {
            saveError = err instanceof Error ? err.message : (L('Failed to save note source.', '保存文本资料失败。'));
          }
        },
      },);
    return saveError;
  };

  const handleBuildKnowledgeGraph = async (mode: 'full' | 'incremental' = 'full') => {
    if (buildingGraph) return;
    if (!backendConnected) {
      setBuildGraphError(L('Backend server is not connected. Start the local server to build the knowledge graph.', '后端服务尚未连接，请启动本地服务后再构建知识图谱。'));
      return;
    }
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    setBuildingGraph(true);
    setBuildGraphError(null);
    setBuildGraphNotice(null);
    try {
      const res = await buildKnowledgeGraph(reqProjectId, { mode, runEpistemicAudit: true });
      if (isStale(reqEpoch, reqProjectId, res.workspace)) return;
      curationReqSeqRef.current += 1;
      lensReqSeqRef.current += 1;
      const studioWs: StudioState = { ...normalizeWorkspaceMessages(res.workspace, state.seq), stage: 'studio' };
      setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace, 'studio', graphLayoutOverlayRef.current));
      syncProjectUrlParam(reqProjectId, 'studio');
      syncSummaryFromWorkspace(studioWs);
      const g = deriveKnowledgeGraph(studioWs, true);
      const summary = locale === 'en'
        ? `Built knowledge graph (${g.nodes.length} ${g.nodes.length === 1 ? 'entity' : 'entities'} · ${g.edges.length} ${g.edges.length === 1 ? 'relation' : 'relations'})`
        : `知识图谱构建完成（${g.nodes.length} 个实体 · ${g.edges.length} 条关联）`;
      setBuildGraphNotice(res.partialSuccess && res.warnings?.length ? `${summary} · ${res.warnings[0]}` : summary);
      showRecentPageUpdate({ stage: 'studio', summary });
    } catch (err) {
      if (isStale(reqEpoch, reqProjectId)) return;
      if (isModelNotConfiguredError(err)) handleRequireModelSetup({ requiredSlot: err.requiredSlot, message: err.message, modelStatus: err.modelStatus });
      setBuildGraphError(err instanceof Error ? err.message : (L('Failed to build knowledge graph.', '构建知识图谱失败。')));
    } finally {
      if (projectEpochRef.current === reqEpoch) setBuildingGraph(false);
    }
  };

  const handleUpdateFilters = (patch: CurateFilterPatch) => {
    const norm: CurateFilterPatch = state.isCase04Seed !== false && patch.signalFilterId !== undefined
      ? { ...patch, signalFilterId: toCanonicalCase04SignalId(patch.signalFilterId) ?? null }
      : patch;
    setState((prev) => applyCurateFilters(prev, norm));
    syncCurationPatch({
      ...(norm.sourceFilterId !== undefined ? { sourceFilterId: norm.sourceFilterId } : {}),
      ...(norm.modalityFilter !== undefined ? { modalityFilter: norm.modalityFilter } : {}),
      ...(norm.contentCategoryFilter !== undefined ? { contentCategoryFilter: norm.contentCategoryFilter } : {}),
      ...(norm.signalFilterId !== undefined ? { signalFilterId: norm.signalFilterId } : {}),
      ...(norm.themeFilter !== undefined ? { themeFilter: norm.themeFilter } : {}),});
  };

  const handleResetFilters = () => {
    setState((prev) => focusAllSources(resetCurateFilters(prev), true));
    syncCurationPatch({ resetFilters: true, focusAll: true });
  };
  const handleToggleSliceFocus = (sliceId: string) => {
    setState((prev) => toggleSliceFocus(prev, sliceId));
    syncCurationPatch({ toggleSliceId: sliceId });
  };
  const handleToggleSourceInclusion = (sourceId: string) => {
    setState((prev) => toggleSourceInclusion(prev, sourceId));
    syncCurationPatch({ toggleSourceId: sourceId });
  };
  const handleApplyLens = (lensId: OntologyLensId | string) => {
    setState((prev) => applyOntologyLens(prev, lensId));
    syncLensSwitch(lensId);
  };
  const handleInduceLenses = () =>
    handleSendSidekickMessage(L('Induce analytical lenses from focused slices', '从聚焦切片归纳研究透镜'), { kind: 'induce_lenses' });

  const handleRewriteArtifactSection = (artifact: GeneratedArtifact, sectionIndex: number, instruction: string) => {
    const secTitle = artifact.sections[sectionIndex]?.heading ?? (L(`Section ${sectionIndex + 1}`, `第 ${sectionIndex + 1} 节`));
    handleSendSidekickMessage(
      L(`Rewrite "${secTitle}" in "${artifact.title}": ${instruction}`, `改写「${artifact.title}」的「${secTitle}」章节：${instruction}`),
      { kind: 'synthesize_artifact', artifactKind: artifact.kind, parentArtifactId: artifact.id ?? null, targetSectionIndex: sectionIndex },);
  };

  const handleEnterFromCover = () => {
    markProjectHubEnteredInSession();
    setGraphFocusRequest(null);
    setPostCoverView('hub');
    setShowCover(false);
  };
  const handleReturnToCover = () => {
    resetCoverInSession();
    navigateToHub(false);
    setShowCover(true);
  };
  const handleReturnToHub = () => {
    navigateToHub(false);
    if (backendConnected) {
      const epoch = projectEpochRef.current;
      void listProjects()
        .then((listed) => {
          if (epoch === projectEpochRef.current) setProjects(listed.projects);
        })
        .catch(() => {});
    }
  };

  const applyStageChange = (stage: StageId, update: (prev: StudioState) => StudioState, syncUrl = true) => {
    if (stageRef.current === 'studio' && stage !== 'studio') flushGraphLayoutSave(false);
    setState(update);
    if (syncUrl) syncCurStageUrl(stage);
  };
  const navigateStage = (stage: StageId) => applyStageChange(stage, (prev) => ({ ...prev, stage }));

  const handleAgentAction = (act: AgentActionChip) => {
    if (act.actionType === 'open_model_setup') return handleOpenModelSetup();
    if (act.actionType === 'induce_lenses') {
      navigateStage('ontology');
      return handleInduceLenses();
    }
    if (act.actionType === 'generate_artifact') {
      const kind = (act.payload || 'framework') as DeliverableKind;
      const prompts: Record<DeliverableKind, string> = locale === 'en' ? {
        framework: 'Draft a grounded research framework from the current knowledge graph',
        design: 'Draft a grounded design brief from the current knowledge graph',
        contradictions: 'Draft a contradiction and blindspot audit from the current knowledge graph',
        timeline: 'Generate a chronological evidence timeline from the current knowledge graph',
        custom: state.customSynthesisPrompt || 'Summarize core grounded findings from the current knowledge graph',
      } : {
        framework: '基于当前知识图谱起草一份研究框架',
        design: '基于当前知识图谱起草一份设计简报',
        contradictions: '基于当前知识图谱起草一份张力与证据盲区报告',
        timeline: '基于当前知识图谱生成按时间顺序排列的事件时间线',
        custom: state.customSynthesisPrompt || '基于当前知识图谱总结核心研究发现',
      };
      return handleSendSidekickMessage(prompts[kind] ?? prompts.custom, { kind: 'synthesize_artifact', artifactKind: kind });
    }
    if (act.actionType === 'focus_theme') {
      applyStageChange('sources', (prev) => ({
        ...(act.payload === 'all' ? resetCurateFilters(prev) : applySliceFocusCluster(prev, act.payload as SliceFocusThemeId)),
        stage: 'sources', sourcesSubPage: 'curation',
      }));
      return syncCurationPatch(act.payload === 'all' ? { resetFilters: true, focusAll: true } : { themeFilter: act.payload });
    }
    if (act.actionType === 'apply_lens') {
      applyStageChange('ontology', (prev) => ({ ...applyOntologyLens(prev, act.payload), stage: 'ontology' }));
      return syncLensSwitch(act.payload);
    }
    if (act.actionType === 'goto_stage') return navigateStage(normalizeWorkspaceStage(act.payload));
    if (act.actionType === 'inspect_slice') {
      const sl = state.slices.find((s) => s.id === act.payload);
      return applyStageChange('sources', (prev) => ({ ...jumpToCuratedSlice(prev, act.payload), agentDrawerOpen: false }), Boolean(sl && state.sources.some((s) => s.id === sl.sourceId)));
    }
    if (act.actionType === 'inspect_source') {
      return applyStageChange('sources', (prev) => ({
        ...applyCurateFilters(prev, { sourceFilterId: act.payload, modalityFilter: null, signalFilterId: null, themeFilter: 'all' }),
        stage: 'sources',
      }));
    }
    if (act.actionType === 'approve_lead') {
      return applyStageChange('studio', (prev) => ({ ...(act.payload === 'all' ? approveAllHighStakesLeads(prev) : approveGraphLead(prev, act.payload)), stage: 'studio' }));
    }
    if (act.actionType === 'open_add_source') {
      setState((prev) => (act.payload === 'modal' ? { ...prev, addSourceModalOpen: true } : addPresetSource(prev, act.payload, { stayOnStage: true })));
      return;
    }
    if (act.actionType === 'restore_source') {
      void handleRestoreSource(act.payload);
    }
  };

  const handleGapAction = (gap: EvidenceGapAction) => {
    if (gap.actionType === 'ingest_preset') {
      const epoch = projectEpochRef.current;
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      const reqStage = state.stage;
      void handleAddPresetSource(gap.payload).then(() => {
        if (!isStale(epoch, pid)) showRecentPageUpdate({ stage: reqStage, summary: L(`Added ${gap.label}`, `已添加 ${gap.label}`) });
      }).catch(() => {});
    } else if (gap.actionType === 'review_lead') {
      applyStageChange('studio', (prev) => ({ ...prev, stage: 'studio', selectedGraphItemId: gap.payload, graphCanvasFilter: null, agentDrawerOpen: false }));
    } else if (gap.actionType === 'open_add_source') {
      setState((prev) => ({ ...prev, addSourceModalOpen: true }));
    }
  };

  const handleInspectSlice = (sliceId: string) =>
    applyStageChange('sources', (prev) => {
      const target = prev.slices.find((s) => s.id === sliceId);
      const resetNeeded = (target && prev.sourceFilterId !== null && prev.sourceFilterId !== target.sourceId) ||
        prev.curateContentCategoryFilter !== null || prev.curateModalityFilter !== null || prev.curateSignalFilterId !== null;
      return { ...(resetNeeded ? resetSourcesScope(prev, sliceId) : prev), stage: 'sources', highlightedSliceId: sliceId };
    });

  const handleTraceGraphItemFromSynthesis = (itemId: string) => {
    const node = previewGraph.nodes.find((n) => n.id === itemId);
    const focusNodeId = node ? node.id : (previewGraph.edges.find((e) => e.id === itemId)?.fromNodeId ?? null);
    if (focusNodeId) setGraphFocusRequest({ seq: Date.now(), nodeId: focusNodeId, hops: 1 });
    applyStageChange('studio', (prev) => ({ ...prev, stage: 'studio', selectedGraphItemId: itemId, graphCanvasFilter: null }));
  };

  const handleExportReport = () => {
    if (!report.activeArtifact) return;
    triggerBrowserDownload(artifactMarkdown, reportMarkdownFilename(report.activeArtifact.title, report.versionNo), 'text/markdown;charset=utf-8');
  };

  const workspace = activeProjectId !== null ? (
    <div key={activeProjectId} inert={backendConnected === null || showCover}
      className="min-h-dvh lg:h-dvh lg:overflow-hidden grid grid-cols-[minmax(0,1fr)] grid-rows-[52px_1fr] gap-0 p-0 bg-[var(--bg)] text-[var(--ink)]">
      <a href="#main-stage" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-[6px]
          focus:bg-[var(--surface)] focus:text-[var(--accent-text)] focus:border focus:border-[var(--accent)] text-sm font-medium">
        {L('Skip to main workspace', '跳转到主工作区')}
      </a>

      <TopNav stage={displayState.stage} projects={displayProjects} activeProjectId={activeProjectId}
        activeProjectTitle={displayState.projectTitle ?? displayState.caseDossierTitle} projectBusy={projectBusy} onSelectProject={handleSelectProject} onCreateProject={handleCreateProject}
        onDeleteProject={handleRequestDeleteProject} onExportProject={handleExportProject} onExportReport={report.activeArtifact ? handleExportReport : undefined} onSelectStage={(stage) => {
          setGraphFocusRequest(null);
          navigateStage(stage);
        }}
        offline={offlineMode} modelConfigured={offlineMode ? false : Boolean(modelStatus?.configured)} modelStatus={offlineMode ? null : modelStatus}
        onOpenModelSetup={handleOpenModelSetup} onOpenPluginConnect={handleOpenModelSetup} driveConnected={driveConnected} onOpenGoogleDrive={() => setDriveModalOpen(true)}
        onOpenAddSource={() => setState((prev) => ({ ...prev, addSourceModalOpen: true }))} sidekickDockOpen={displayState.agentDrawerOpen}
        desktopFolderAvailable={desktopFolderAvailable}
        activeWorkspaceDir={displayState.workspaceDir ?? null}
        activeWorkspaceDirStatus={displayState.workspaceDirStatus}
        onOpenActiveProjectFolder={() => void handleOpenProjectFolder(displayState.workspaceDir)}
        onScanImportActiveProjectFolder={() => handleOpenScanImportModal({
          id: activeProjectId,
          title: displayState.projectTitle ?? displayState.caseDossierTitle ?? activeProjectId,
          workspaceDir: displayState.workspaceDir ?? null,
        })}
        onRelocateActiveProjectFolder={() => void handleRelocateProjectFolder(activeProjectId, displayState.workspaceDir)}
        onUnbindActiveProjectFolder={() => void handleUnbindProjectFolder(activeProjectId)}
        onToggleSidekickDock={() => setState((prev) => ({ ...prev, agentDrawerOpen: !prev.agentDrawerOpen }))} onReturnToCover={handleReturnToCover} onReturnToHub={handleReturnToHub} />

      <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden pb-[54px] md:pb-0">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {showWorkspaceDirDisconnectedBanner && (
            <div role="status" data-testid="workspace-dir-disconnected-banner" className="shrink-0 bg-[var(--accent-tint)] border-b border-[var(--accent-border)] text-[var(--ink)] px-4 py-2 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 flex-1 text-[12.5px]">
                <AlertTriangle className="w-4 h-4 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
                <span className="truncate">
                  <span className="font-medium text-[var(--accent-text)]">
                    {L('Local project folder is disconnected — editing and analysis are unaffected.', '本地项目文件夹未连接，项目编辑与分析不受影响。')}
                  </span>
                  {displayState.workspaceDir && (
                    <span className="text-[var(--ink-secondary)] ml-1.5" title={displayState.workspaceDir}>
                      ({formatShortFolderName(displayState.workspaceDir)})
                    </span>
                  )}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="workspace-dir-relocate-btn"
                  disabled={projectBusy}
                  onClick={() => void handleRelocateProjectFolder(activeProjectId, displayState.workspaceDir)}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--border-hover)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] text-[12px] font-medium text-[var(--ink)] whitespace-nowrap cursor-pointer transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                >
                  {L('Relocate folder', '重新定位文件夹')}
                </button>
                <button
                  type="button"
                  data-testid="workspace-dir-dismiss-btn"
                  aria-label={L('Dismiss folder notice', '关闭文件夹提示')}
                  onClick={() => setDismissedWorkspaceDirBannerKey(workspaceDirBannerKey)}
                  className="h-7 w-7 rounded-[6px] inline-flex items-center justify-center border border-transparent cursor-pointer text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--surface)] transition-colors"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
          {showMissingBlobBanner && (
            <MissingBlobRestoreBanner missingSources={activeMissingBlobSources} locale={locale} rebindingSourceId={rebindingSourceId} rebindError={rebindError}
              onRebindSource={(sourceId, file) => void handleRebindSourceBlob(sourceId, file)} onDismiss={() => setDismissedMissingBlobBannerKey(missingBlobBannerKey)} />
          )}
          {displayState.stage === 'sources' ? (
            <div className="w-full min-w-0 px-0 py-0 lg:min-h-0 lg:flex-1 lg:overflow-hidden flex flex-col lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:items-stretch gap-0">
              <EvidenceLocker sources={displayState.sources} slices={displayState.slices} sourceFilterId={displayState.sourceFilterId} collapsed={displayState.sourcesSidebarCollapsed}
                reslicingSourceId={reslicingSourceId} trashedSources={trashedSources}
                deletingSourceId={deletingSourceId} restoringSourceId={restoringSourceId} emptyingTrash={emptyingTrash}
                onResliceSource={(sourceId) => void handleResliceSource(sourceId)}
                onDeleteSource={(sourceId) => void handleDeleteSource(sourceId)}
                onRestoreSource={(sourceId) => void handleRestoreSource(sourceId)}
                onPermanentDeleteSource={(sourceId) => void handlePermanentDeleteSource(sourceId)}
                onEmptyTrash={() => void handleEmptyTrash()}
                onSelectSourceFilter={(sourceId) => handleUpdateFilters({ sourceFilterId: sourceId })}
                onToggleCollapsed={() => setState((prev) => ({ ...prev, sourcesSidebarCollapsed: !prev.sourcesSidebarCollapsed }))} />
              <main id="main-stage" role="tabpanel" tabIndex={-1} className="min-w-0 flex-1 lg:h-full lg:min-h-0 flex flex-col lg:overflow-hidden focus:outline-none">
                <SourcesStage projectId={activeProjectId} sources={displayState.sources} slices={displayState.slices}
                  highlightedSliceId={displayState.highlightedSliceId} sourceFilterId={displayState.sourceFilterId}
                  modalityFilter={displayState.curateModalityFilter} contentCategoryFilter={displayState.curateContentCategoryFilter ?? null}
                  signalFilterId={displayState.curateSignalFilterId} activeSliceTheme={displayState.activeSliceTheme}
                  activeThemeSlug={displayState.activeThemeSlug} projectThemes={displayState.projectThemes}
                  reslicingSourceId={reslicingSourceId} deletingSourceId={deletingSourceId}
                  undoDeleteBanner={undoDeleteBanner}
                  onResliceSource={(sourceId) => void handleResliceSource(sourceId)}
                  onDeleteSource={(sourceId) => void handleDeleteSource(sourceId)}
                  onUndoDelete={(sourceId) => void handleRestoreSource(sourceId, undoDeleteBanner?.sourceId === sourceId ? undoDeleteBanner.deletedAt : undefined)}
                  onDismissUndoDelete={() => setUndoDeleteBanner(null)}
                  onUpdateFilters={handleUpdateFilters} onResetFilters={handleResetFilters} onToggleSliceFocus={handleToggleSliceFocus} onToggleSourceInclusion={handleToggleSourceInclusion}
                  onDropFiles={handleDropFilesOnSourcesStage}
                />
              </main>
            </div>
          ) : (
            <div className="w-full min-w-0 px-0 py-0 flex-1 min-h-0 overflow-y-auto lg:overflow-hidden fn-scroll flex flex-col">
              <main id="main-stage" role="tabpanel" tabIndex={-1} className="min-w-0 flex-1 lg:h-full min-h-0 flex flex-col focus:outline-none">
                {displayState.stage === 'ontology' && (
                  <OntologyStage coldStart={displayState.ontologyColdStart} activeLens={displayState.activeLens} activeLensId={displayState.activeLensId} lenses={displayState.lenses}
                    isCase04Seed={displayState.isCase04Seed} activeSliceTheme={displayState.activeSliceTheme}
                    activeThemeSlug={displayState.activeThemeSlug} projectThemes={displayState.projectThemes}
                    focusedSliceCount={focusedSliceCount} totalSliceCount={displayState.slices.length} sources={displayState.sources} slices={displayState.slices}
                    entityTypes={displayState.entityTypes} relationTypes={displayState.relationTypes}
                    previewGraph={previewGraph} mentions={displayState.mentions} relations={displayState.relations}
                    canonicalNodes={displayState.canonicalNodes} onInspectSlice={handleInspectSlice} isInducing={Boolean(workingState && displayState.stage === 'ontology')}
                    onApplyLens={handleApplyLens} onInduceLenses={handleInduceLenses} onGotoCurate={() => navigateStage('sources')} onGotoGraph={(focusNodeId) => {
                      if (focusNodeId) setGraphFocusRequest({ seq: Date.now(), nodeId: focusNodeId, hops: 1 });
                      setState((prev) => ({ ...prev, stage: 'studio', ...(focusNodeId ? { selectedGraphItemId: focusNodeId } : {}) }));
                      syncCurStageUrl('studio');
                    }} />
                )}
                {displayState.stage === 'studio' && (
                  <GraphStudioStage projectId={activeProjectId} activeArtifactId={activeExportArtifact?.id ?? null}
                    artifact={activeExportArtifact} artifactHistory={displayState.artifactHistory} graph={previewGraph} sources={displayState.sources} slices={displayState.slices}
                    selectedItemId={displayState.selectedGraphItemId} canvasFilter={displayState.graphCanvasFilter}
                    exportTitle={activeExportArtifact?.title ?? ''} exportMarkdown={artifactMarkdown} focusRequest={graphFocusRequest} initialRolodexOpen={Boolean(graphFocusRequest)}
                    onSelectGraphItem={(id) => setState((prev) => ({ ...prev, selectedGraphItemId: id }))}
                    onChangeCanvasFilter={(next) => setState((prev) => ({ ...prev, graphCanvasFilter: next }))}
                    onInspectSlice={handleInspectSlice} onOpenGoogleDrive={() => setDriveModalOpen(true)} onBuildKnowledgeGraph={(mode) => void handleBuildKnowledgeGraph(mode)}
                    onCommitGraphLayout={handleCommitGraphLayout} layoutSaveError={graphLayoutSaveError} onRetrySaveLayout={handleRetrySaveGraphLayout}
                    buildingGraph={buildingGraph} buildGraphError={buildGraphError} buildGraphNotice={buildGraphNotice} />
                )}
                {displayState.stage === 'synthesis' && (
                  <SynthesisReportWorkbench projectId={activeProjectId} artifact={report.activeArtifact} selection={report}
                    onSelectVersion={setReportVersionKey} graph={previewGraph} slices={displayState.slices} sources={displayState.sources} exportTitle={activeExportArtifact?.title ?? ''}
                    exportMarkdown={artifactMarkdown} defaultGraphPreviewOpen={synthesisGraphPreviewDefault}
                    onTraceGraphItem={handleTraceGraphItemFromSynthesis} onInspectSlice={handleInspectSlice} onRequestSectionRefinement={(art, idx, heading) => {
                      setSidekickPrefill({ id: Date.now(), text: buildSectionRefinementPrompt(art.title, idx, heading, locale) });
                      setState((prev) => ({ ...prev, agentDrawerOpen: true }));
                    }}
                    onOpenGoogleDrive={() => setDriveModalOpen(true)} onGenerateReport={() => handleSendSidekickMessage(locale === 'en'
                      ? 'Generate a traceable cross-source synthesis report grounded in the current knowledge graph and research excerpts.'
                      : '请基于当前知识图谱与研究摘录，生成可逐句溯源的跨资料综合研究报告。')} />
                )}
              </main>
            </div>
          )}
        </div>

        <AgentRail projectId={activeProjectId} isCase04Seed={displayState.isCase04Seed} stage={displayState.stage}
          contextLabel={sidekickContextLabel} messages={displayState.agentMessages} graph={previewGraph}
          open={displayState.agentDrawerOpen} workingState={workingState} recentPageUpdate={recentPageUpdate} artifactHistory={displayState.artifactHistory} modelStatus={modelStatus}
          modelSetupOpen={false} setupRequiredSlot={setupRequiredSlot} prefillDraft={sidekickPrefill} onOpenReportWorkbench={(artifactId) => {
            setReportVersionKey(artifactId ?? null);
            navigateStage('synthesis');
          }}
          onOpenModelSetup={handleOpenModelSetup} onOpenPluginConnect={() => openPluginModal()} onCloseModelSetup={() => closeModelSetup()} onModelStatusUpdated={(next) => {
            setModelStatus(next);
            if (next.configured) setSetupRequiredSlot(null);
          }}
          onRewriteArtifactSection={handleRewriteArtifactSection} onExportProjectJson={() => void handleExportProject(activeProjectId)}
          onToggleOpen={(nextOpen) => setState((prev) => ({ ...prev, agentDrawerOpen: nextOpen }))} onSendMessage={(text) => handleSendSidekickMessage(text)}
          onTriggerAction={handleAgentAction} onTraceGraphItem={handleTraceGraphItemFromSynthesis} onTriggerGapAction={handleGapAction} />
      </div>

      <AddSourceModal open={displayState.addSourceModalOpen} existingSources={displayState.sources} projectId={activeProjectId} isCase04Seed={displayState.isCase04Seed}
        modelStatus={modelStatus} parserStatus={modelStatus?.parserService ?? null}
        initialFiles={pendingDroppedFiles} autoStartUpload={Boolean(pendingDroppedFiles?.length)}
        onInitialFilesConsumed={() => setPendingDroppedFiles(null)}
        onClose={() => {
          setPendingDroppedFiles(null);
          setState((prev) => ({ ...prev, addSourceModalOpen: false }));
        }}
        onCheckDuplicate={handleCheckDuplicateSource} onUploadFile={handleUploadSourceFile} onAddPreset={handleAddPresetSource} onAddCustom={handleAddCustomNoteSource} onRequireModelSetup={handleRequireModelSetup} />
      <GoogleDriveModal open={driveModalOpen} projectId={activeProjectId} projectTitle={displayState.projectTitle ?? displayState.caseDossierTitle ?? CASE_DOSSIER_TITLE}
        exportTitle={activeExportArtifact?.title ?? ''} exportMarkdown={artifactMarkdown} onClose={() => setDriveModalOpen(false)} onUploadFile={handleUploadSourceFile}
        onBuildProjectBackupJson={handleBuildProjectBackupJson} onRestoreProjectBackup={handleRestoreProjectBackup} onRequireModelSetup={handleRequireModelSetup} />
      <div className="sr-only" role="status" aria-live="polite">{formatCurationNotice(displayState.notice, locale)}</div>
    </div>
  ) : null;

  return (
    <LocaleProvider locale={locale} setLocale={setLocale}>
      <DesktopUpdaterProvider>
      {backendConnected === null && (
        <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-[var(--bg)] text-[var(--ink-secondary)]">
          {L('Loading workspace…', '正在加载工作台…')}
        </div>
      )}
      {projectError && !showCover && (
        <div role="alert" data-testid="project-error" className="fixed z-[60] bottom-6 left-1/2 -translate-x-1/2 flex items-center gap-3 rounded-[8px] border border-[var(--border)]
            bg-[var(--surface-elevated)] p-3 text-sm text-[var(--danger-text,var(--danger))] shadow-[var(--shadow-modal)]">
          {projectError}
          <button type="button" className="underline cursor-pointer" onClick={() => setProjectError(null)}>{L('Dismiss', '关闭')}</button>
        </div>
      )}
      {offlineMode && !showCover && (
        <div role="status" className="bg-[var(--tension-tint)] border-b border-[var(--border)] text-center px-2 py-1 text-xs text-[var(--tension-text,var(--tension))]">
          {L('Offline · Changes are temporary. Export before reloading.', '离线模式 · 更改仅保留在当前页面，刷新前请导出。')}
        </div>
      )}
      {backendConnected === false && !offlineMode ? (
        <main className="min-h-screen grid place-items-center p-6 bg-[var(--bg)] text-[var(--ink)]">
          <div className="space-y-4 max-w-md">
            <h1 role="alert" className="text-xl font-semibold">{L('Could not load your projects', '无法加载项目列表')}</h1>
            <p className="text-sm text-[var(--ink-secondary)]">
              {L('Check the local service and retry. Offline projects are temporary and will be lost on reload.', '请检查本地服务并重试。离线项目仅暂存在当前页面，刷新后会丢失。')}
            </p>
            <div className="flex gap-4 text-sm">
              <button type="button" onClick={() => window.location.reload()}
                className="rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] px-4 py-2 text-[var(--accent-ink)] font-semibold cursor-pointer transition-colors">
                {L('Retry', '重试')}
              </button>
              <button type="button" className="text-[var(--ink-body)] hover:text-[var(--ink)] cursor-pointer" onClick={() => setOfflineMode(true)}>
                {L('Continue offline', '继续离线使用')}
              </button>
            </div>
          </div>
        </main>
      ) : effectiveView === 'workbench' && workspace ? workspace : (
        <div inert={backendConnected === null || showCover}>
          <ProjectHub offline={offlineMode} projects={displayProjects} activeProjectId={activeProjectId} modelConfigured={offlineMode ? false : Boolean(modelStatus?.configured)}
            modelStatus={offlineMode ? null : modelStatus} busy={projectBusy}
            desktopFolderAvailable={desktopFolderAvailable}
            onSelectWorkspaceDirectory={handleSelectWorkspaceDirectory}
            onOpenProjectFolder={(proj) => void handleOpenProjectFolder(proj.workspaceDir)}
            onScanImportProjectFolder={(proj) => handleOpenScanImportModal({ id: proj.id, title: proj.title, workspaceDir: proj.workspaceDir })}
            onRelocateProjectFolder={(proj) => void handleRelocateProjectFolder(proj.id, proj.workspaceDir)}
            onOpenProject={handleOpenProjectFromHub} onCreateProject={handleCreateProject}
            onRequestDeleteProject={handleRequestDeleteProject} onExportProject={handleExportProject}
            onToggleProjectVisibility={handleToggleProjectVisibility} onLoadSampleCase04={handleLoadSampleCase04}
            onOpenModelSetup={handleOpenModelSetup} onReturnToCover={handleReturnToCover} />
        </div>
      )}

      <PluginConnectModal open={pluginModalOpen} onClose={closePluginModal} activeStage={displayState.stage} initialGuide={mcpInstallGuide}
        initialMode={pluginModalInitialMode} initialActiveHostId={pluginModalInitialHostId} modelStatus={modelStatus} onModelStatusUpdated={(next) => {
          setModelStatus(next);
          if (next.configured) {
            setSetupRequiredSlot(null);
            modelSetupEdited.current = false;
            setModelSetupOpen(false);
          }
        }} />

      {modelSetupOpen && (
        <div role="dialog" aria-modal="true" aria-label={L('AI Engine Settings', 'AI 引擎设置')} data-testid="engine-settings-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4" onChangeCapture={() => {
            modelSetupEdited.current = true;
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !modelSetupEdited.current) closeModelSetup();
          }}>
          <div className="w-full max-w-[780px] max-h-[88vh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-modal)]">
            <SidekickModelSetupCard modelStatus={modelStatus} requiredSlot={setupRequiredSlot} initialChannel={modelSetupInitialChannel} focusTarget={modelSetupFocusTarget}
              onStatusUpdated={(next) => {
                modelSetupEdited.current = false;
                setModelStatus(next);
                if (next.configured) setSetupRequiredSlot(null);
              }}
              onOpenPlugins={() => openPluginModal()} onOpenPluginConnect={() => openPluginModal()} onClose={() => closeModelSetup()} />
          </div>
        </div>
      )}

      <DeleteProjectConfirmModal open={pendingDeleteProject !== null} projectId={pendingDeleteProject?.id}
        failed={pendingDeleteProject?.failed} projectTitle={pendingDeleteProject?.title ?? ''} isLastProject={projects.length <= 1} busy={projectBusy} onCancel={() => {
          if (!projectBusy) setPendingDeleteProject(null);
        }}
        onConfirm={() => void handleConfirmDeleteProject()} />
      <DesktopUpdateModal locale={locale} />
      <WorkspaceDirScanModal
        open={scanModalOpen && desktopFolderAvailable}
        locale={locale}
        projectId={scanModalProjectId}
        projectTitle={scanModalProjectTitle}
        workspaceDir={scanModalWorkspaceDir}
        loading={scanModalLoading}
        importing={scanModalImporting}
        error={scanModalError}
        scanResult={scanModalResult}
        onClose={() => {
          if (!scanModalImporting) setScanModalOpen(false);
        }}
        onConfirmImport={handleConfirmScanImport}
        onRetryScan={() => {
          if (scanModalProjectId) return runScanPreview(scanModalProjectId);
        }}
      />
      {showCover && <KineticReliefCover onEnterWorkbench={handleEnterFromCover} />}
      </DesktopUpdaterProvider>
    </LocaleProvider>);
}

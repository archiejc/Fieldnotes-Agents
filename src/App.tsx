/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import {
  CASE_04_PROJECT_ID,
  CASE_DOSSIER_TITLE,
  STAGES,
  normalizeWorkspaceStage,
  resolveLegacySynthesisViewState,
  type AgentActionChip,
  type AgentMessage,
  type DeliverableKind,
  type GeneratedArtifact,
  type OntologyLensId,
  type PageUpdateNotice,
  type SliceFocusThemeId,
  type SourceModality,
  type StageId,
} from './domain/data';
import type {
  ImportProjectRequest,
  MissingBlobSourceInfo,
  ModelOnboardingStatus,
  ProjectSummary,
  SidekickExplicitAction,
  TaskModelSlot,
} from './domain/apiTypes';
import {
  addCustomNoteSource,
  addPresetSource,
  applyCurateFilters,
  applyOntologyLens,
  applySliceFocusCluster,
  approveAllHighStakesLeads,
  approveGraphLead,
  createInitialStudioState,
  deriveKnowledgeGraph,
  focusAllSources,
  formatArtifactAsMarkdown,
  jumpToCuratedSlice,
  planSidekickThinkingSteps,
  resetCurateFilters,
  sendAgentMessage,
  toggleSliceFocus,
  toggleSourceInclusion,
  type CurateFilterPatch,
  type EvidenceGapAction,
  type StudioState,
} from './domain/workspace';
import {
  activateProject,
  fetchProjectExport,
  triggerBrowserDownload,
  buildKnowledgeGraph,
  createProject,
  createSourceNote,
  deleteProject,
  downloadProjectExport,
  getBootstrap,
  getMcpInstallGuide,
  importProjectBackup,
  ingestSourcePreset,
  isModelNotConfiguredError,
  listProjects,
  patchCuration,
  rebindSourceBlob,
  resliceSource,
  seedCase04Project,
  streamSidekick,
  updateProjectVisibility,
  switchOntologyLens,
  uploadSourceFile,
} from './api/client';
import type {
  PluginInstallGuide,
  SupportedPluginHostId,
} from '../server/mcp/hostConfigs';
import { TopNav } from './components/TopNav';
import { ProjectHub } from './components/ProjectHub';
import { DeleteProjectConfirmModal } from './components/DeleteProjectConfirmModal';
import { EvidenceLocker } from './components/EvidenceLocker';
import { SourcesStage } from './components/SourcesStage';
import { OntologyStage } from './components/OntologyStage';
import {
  GraphStudioStage,
  type GraphFocusRequest,
} from './components/GraphStudioStage';
import { SynthesisReportWorkbench } from './components/SynthesisReportWorkbench';
import { AgentRail, type AgentWorkingState } from './components/AgentRail';
import { reconcileSlicesAfterLiveUpdate } from './domain/curationHelpers';
import {
  buildSectionRefinementPrompt,
  reportMarkdownFilename,
  resolveReportSelection,
} from './domain/reportHelpers';
import {
  AddSourceModal,
  type ModelSetupRedirectInfo,
} from './components/AddSourceModal';
import { GoogleDriveModal } from './components/GoogleDriveModal';
import {
  PluginConnectModal,
  type UnifiedConnectMode,
} from './components/PluginConnectModal';
import {
  SidekickModelSetupCard,
  type SetupChannelTab,
} from './components/SidekickModelSetupCard';
import {
  getDriveAuthSnapshot,
  initDriveAuth,
} from './lib/googleDriveAuth';
import {
  LOCALE_STORAGE_KEY,
  LocaleProvider,
  formatCurationNotice,
  getPresetLensShortLabel,
  resolveInitialLocale,
  type AppLocale,
} from './domain/i18n';
import {
  formatArtifactMarkdownForLocale,
  localizeProjectsForLocale,
  localizeStudioStateForLocale,
  toCanonicalCase04SignalId,
} from './domain/case04En';
import { KineticReliefCover } from './components/KineticReliefCover';
import {
  markProjectHubEnteredInSession,
  markProjectWorkbenchEnteredInSession,
  resetCoverInSession,
  resolveInitialCoverVisibility,
  resolveInitialPostCoverView,
  type PostCoverSessionView,
} from './domain/kineticReliefState';

function nowHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes(),
  ).padStart(2, '0')}`;
}

const VALID_URL_STAGES = new Set<StageId>([
  'sources',
  'ontology',
  'studio',
  'synthesis',
]);

export function syncProjectUrlParam(
  projectId: string | null,
  stage?: StageId | string | null,
): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const trimmedId = typeof projectId === 'string' ? projectId.trim() : '';
    if (trimmedId.length > 0) {
      url.searchParams.set('project', trimmedId);
      if (url.searchParams.get('view') === 'hub') {
        url.searchParams.delete('view');
      }
      if (stage === null) {
        url.searchParams.delete('stage');
      } else if (typeof stage === 'string') {
        const normalizedStage = stage.trim().toLowerCase();
        if (VALID_URL_STAGES.has(normalizedStage as StageId)) {
          url.searchParams.set('stage', normalizedStage);
        } else {
          url.searchParams.delete('stage');
        }
      } else {
        const existingStage = url.searchParams.get('stage');
        if (
          existingStage !== null &&
          !VALID_URL_STAGES.has(existingStage.trim().toLowerCase() as StageId)
        ) {
          url.searchParams.delete('stage');
        }
      }
    } else {
      url.searchParams.delete('project');
      url.searchParams.delete('stage');
    }
    const nextUrl = url.toString();
    if (
      nextUrl !== window.location.href &&
      typeof window.history?.replaceState === 'function'
    ) {
      window.history.replaceState(
        window.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
  } catch {
    // Ignore restricted history/URL environments
  }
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
    isActive: true,
    activeStage: ws.stage,
    sourceCount: ws.sources.length,
    sliceCount: ws.slices.length,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function computeMonotonicSeq(
  prevSeq: number,
  incomingSeq: number | undefined,
  messages: ReadonlyArray<{ id: string }>,
): number {
  let maxMsgNum = 0;
  for (const msg of messages) {
    const match = /^MSG-(\d+)$/.exec(msg.id);
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(parsed) && parsed > maxMsgNum) {
        maxMsgNum = parsed;
      }
    }
  }
  const safePrev = Number.isFinite(prevSeq) ? Math.max(0, prevSeq) : 0;
  const safeIncoming =
    incomingSeq !== undefined && Number.isFinite(incomingSeq)
      ? Math.max(0, incomingSeq)
      : 0;
  return Math.max(safePrev, safeIncoming, maxMsgNum);
}

export function mintUniqueMessageId(
  state: Pick<StudioState, 'seq' | 'agentMessages'>,
): { id: string; nextSeq: number } {
  const existingIds = new Set<string>();
  for (const msg of state.agentMessages) {
    existingIds.add(msg.id);
  }
  let n = computeMonotonicSeq(state.seq, undefined, state.agentMessages) + 1;
  while (existingIds.has(`MSG-${n}`) || existingIds.has(`MSG-0${n}`)) {
    n += 1;
  }
  return { id: `MSG-${n}`, nextSeq: n };
}

function normalizeWorkspaceMessages(
  ws: StudioState,
  prevSeq = 0,
): StudioState {
  const agentMessages = ws.agentMessages.map((msg) => {
    if (msg.artifact && !msg.artifactMarkdown) {
      const md =
        msg.artifact.markdownContent &&
        msg.artifact.markdownContent.trim().length > 0
          ? msg.artifact.markdownContent
          : formatArtifactAsMarkdown(ws, msg.artifact, {
              includeAllDiscovered: true,
            });
      return { ...msg, artifactMarkdown: md };
    }
    return msg;
  });
  return {
    ...ws,
    stage: normalizeWorkspaceStage(
      ws.stage,
      ws as unknown as Record<string, unknown>,
    ),
    seq: computeMonotonicSeq(prevSeq, ws.seq, agentMessages),
    agentMessages,
  };
}

function mergeWorkspacePreservingUi(
  prev: StudioState,
  incoming: StudioState,
  stage = prev.stage,
): StudioState {
  const normalized = normalizeWorkspaceMessages(incoming, prev.seq);
  const incomingHasNewSlices =
    normalized.slices.length > prev.slices.length ||
    normalized.sources.length > prev.sources.length;
  const activeThemeSlug =
    normalized.activeThemeSlug ?? normalized.activeSliceTheme ?? 'all';
  const reconciled = incomingHasNewSlices
    ? reconcileSlicesAfterLiveUpdate(normalized.slices, normalized.sources, {
        sourceFilterId: normalized.sourceFilterId,
        modalityFilter: normalized.curateModalityFilter,
        contentCategoryFilter: normalized.curateContentCategoryFilter ?? null,
        signalFilterId: normalized.curateSignalFilterId,
        activeThemeSlug,
      }).reconciledSlices
    : normalized.slices;

  return {
    ...normalized,
    slices: reconciled,
    stage: normalizeWorkspaceStage(
      stage,
      incoming as unknown as Record<string, unknown>,
    ),
    sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
    agentDrawerOpen: prev.agentDrawerOpen,
    addSourceModalOpen: prev.addSourceModalOpen,
  };
}

function mergeWorkspaceWithFinalMessage(
  prev: StudioState,
  incoming: StudioState,
  finalMessage: AgentMessage,
): StudioState {
  const base = normalizeWorkspaceMessages(incoming, prev.seq);
  const enrichedFinal: AgentMessage =
    finalMessage.artifact && !finalMessage.artifactMarkdown
      ? {
          ...finalMessage,
          artifactMarkdown:
            finalMessage.artifact.markdownContent &&
            finalMessage.artifact.markdownContent.trim().length > 0
              ? finalMessage.artifact.markdownContent
              : formatArtifactAsMarkdown(base, finalMessage.artifact, {
                  includeAllDiscovered: true,
                }),
        }
      : finalMessage;

  const hasFinalAlready = base.agentMessages.some(
    (m) => m.id === enrichedFinal.id,
  );
  const agentMessages = hasFinalAlready
    ? base.agentMessages.map((m) =>
        m.id === enrichedFinal.id ? enrichedFinal : m,
      )
    : [...base.agentMessages, enrichedFinal];

  return {
    ...base,
    stage: normalizeWorkspaceStage(
      enrichedFinal.pageUpdate?.stage ?? base.stage,
      incoming as unknown as Record<string, unknown>,
    ),
    seq: computeMonotonicSeq(prev.seq, base.seq, agentMessages),
    agentMessages,
    sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
    agentDrawerOpen: true,
    addSourceModalOpen: prev.addSourceModalOpen,
  };
}

const MODEL_SETUP_INTENT_RE =
  /配置模型|切换接口|模型设置|切换模型|绑定模型|\b(model\s*setup|setup\s*model|configure\s*models?|switch\s*models?)\b/i;

function inferSourceModality(input: {
  modality?: SourceModality;
  mimeType?: string | null;
  fileName?: string;
  title?: string;
}): SourceModality {
  if (
    input.modality === 'document' ||
    input.modality === 'audio' ||
    input.modality === 'image' ||
    input.modality === 'video'
  ) {
    return input.modality;
  }
  const cleanMime =
    (input.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const lowerName = (input.fileName ?? '').trim().toLowerCase();
  const lowerTitle = (input.title ?? '').trim().toLowerCase();
  if (
    cleanMime.startsWith('image/') ||
    /\.(png|jpe?g|webp|gif|bmp|svg|avif|heic|heif)$/.test(lowerName) ||
    /\.(png|jpe?g|webp|gif|bmp)$/.test(lowerTitle)
  ) {
    return 'image';
  }
  if (
    cleanMime.startsWith('audio/') ||
    /\.(mp3|wav|m4a|ogg|flac|aac|opus|wma)$/.test(lowerName) ||
    /\.(mp3|wav|m4a|ogg|flac)$/.test(lowerTitle)
  ) {
    return 'audio';
  }
  if (
    cleanMime.startsWith('video/') ||
    /\.(mp4|webm|mov|m4v|avi|mkv)$/.test(lowerName) ||
    /\.(mp4|webm|mov)$/.test(lowerTitle)
  ) {
    return 'video';
  }
  return 'document';
}

export function resolveRebindFileAccept(item: MissingBlobSourceInfo): string {
  const cleanMime =
    (item.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const lowerName = (item.fileName ?? '').trim().toLowerCase();
  const lowerTitle = (item.title ?? '').trim().toLowerCase();
  const isPdfHint =
    cleanMime === 'application/pdf' ||
    lowerName.endsWith('.pdf') ||
    lowerTitle.endsWith('.pdf');

  if (item.modality === 'image') {
    return 'image/*,.png,.jpg,.jpeg,.webp';
  }
  if (item.modality === 'audio') {
    return 'audio/*,.mp3,.wav,.m4a,.ogg,.flac';
  }
  if (item.modality === 'video') {
    return 'video/*,.mp4,.webm,.mov';
  }
  if (item.modality === 'document') {
    return isPdfHint
      ? '.pdf,application/pdf'
      : '.txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv';
  }

  if (isPdfHint) {
    return '.pdf,application/pdf';
  }
  const inferred = inferSourceModality({
    mimeType: item.mimeType,
    fileName: item.fileName,
    title: item.title,
  });
  if (inferred === 'image') return 'image/*,.png,.jpg,.jpeg,.webp';
  if (inferred === 'audio') return 'audio/*,.mp3,.wav,.m4a,.ogg,.flac';
  if (inferred === 'video') return 'video/*,.mp4,.webm,.mov';
  return '.txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv';
}

export function deriveActiveMissingBlobSources(params: {
  activeProjectId: string | null;
  sources: ReadonlyArray<{
    id: string;
    title: string;
    filename: string;
    modality?: SourceModality;
    mimeType?: string | null;
    hasBlob?: boolean;
    missingOriginalBlob?: boolean;
  }>;
  restoredMissingBlobInfo: {
    projectId: string;
    sources: MissingBlobSourceInfo[];
  } | null;
  knownRestoredSourceIds?: ReadonlySet<string>;
}): MissingBlobSourceInfo[] {
  const { activeProjectId, sources, restoredMissingBlobInfo, knownRestoredSourceIds } = params;
  if (!activeProjectId) return [];

  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const infoById = new Map<string, MissingBlobSourceInfo>(
    restoredMissingBlobInfo && restoredMissingBlobInfo.projectId === activeProjectId
      ? restoredMissingBlobInfo.sources.map((info) => [info.sourceId, info])
      : [],
  );
  const bySourceId = new Map<string, MissingBlobSourceInfo>();

  for (const s of sources) {
    if (s.missingOriginalBlob === true && s.hasBlob === false) {
      const info = infoById.get(s.id);
      const fileName = s.filename || info?.fileName;
      const mimeType = s.mimeType ?? info?.mimeType ?? undefined;
      const title = s.title || info?.title || fileName || s.id;
      bySourceId.set(s.id, {
        sourceId: s.id,
        title,
        modality: inferSourceModality({
          modality: s.modality ?? info?.modality,
          mimeType,
          fileName,
          title,
        }),
        fileName,
        mimeType,
      });
    }
  }

  if (
    restoredMissingBlobInfo &&
    restoredMissingBlobInfo.projectId === activeProjectId
  ) {
    for (const info of restoredMissingBlobInfo.sources) {
      const hydrated = sourceById.get(info.sourceId);
      if (hydrated) {
        if (
          hydrated.hasBlob === true ||
          hydrated.missingOriginalBlob === false
        ) {
          continue;
        }
        if (!bySourceId.has(info.sourceId)) {
          const fileName = hydrated.filename || info.fileName;
          const mimeType = hydrated.mimeType ?? info.mimeType;
          const title = hydrated.title || info.title;
          bySourceId.set(info.sourceId, {
            sourceId: info.sourceId,
            title,
            modality: inferSourceModality({
              modality: hydrated.modality ?? info.modality,
              mimeType,
              fileName,
              title,
            }),
            fileName,
            mimeType,
          });
        }
      } else if (!knownRestoredSourceIds || !knownRestoredSourceIds.has(info.sourceId)) {
        if (!bySourceId.has(info.sourceId)) {
          bySourceId.set(info.sourceId, {
            ...info,
            modality: inferSourceModality({
              modality: info.modality,
              mimeType: info.mimeType,
              fileName: info.fileName,
              title: info.title,
            }),
          });
        }
      }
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
  const {
    missingSources,
    locale,
    rebindingSourceId = null,
    rebindError = null,
    onRebindSource,
    onDismiss,
  } = props;
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>(
    Object.create(null) as Record<string, HTMLInputElement | null>,
  );

  if (missingSources.length === 0) return null;
  const isEn = locale === 'en';
  const count = missingSources.length;

  return (
    <div
      role="alert"
      data-testid="missing-blob-restore-banner"
      className="shrink-0 bg-[var(--tension-tint)] border-b border-[var(--tension)] text-[var(--ink)] px-4 py-2.5 space-y-2"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <AlertTriangle
            className="w-4 h-4 shrink-0 mt-0.5 text-[var(--tension-text)]"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 text-[12.5px] leading-snug whitespace-normal break-words">
            <span className="font-semibold text-[var(--tension-text)]">
              {isEn
                ? `Restored backup is missing ${count} original attachment${count === 1 ? '' : 's'}:`
                : `已恢复项目缺少 ${count} 份原始附件：`}
            </span>
          </div>
        </div>

        <button
          type="button"
          data-testid="missing-blob-dismiss-btn"
          aria-label={
            isEn ? 'Dismiss missing attachment notice' : '关闭缺失附件提示'
          }
          onClick={onDismiss}
          className="h-7 w-7 shrink-0 rounded-[6px] inline-flex items-center justify-center border border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--surface)] cursor-pointer transition-colors"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div className="space-y-1.5 pl-6">
        {missingSources.map((item) => {
          const fileLabel = item.fileName?.trim();
          const titleLabel = item.title?.trim();
          const primaryLabel = fileLabel || titleLabel || item.sourceId;
          const secondaryTitle =
            fileLabel && titleLabel && fileLabel !== titleLabel
              ? titleLabel
              : null;
          const isRebindingThis = rebindingSourceId === item.sourceId;

          return (
            <div
              key={item.sourceId}
              data-testid="missing-blob-reupload-item"
              data-source-id={item.sourceId}
              className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] leading-snug"
            >
              <div className="min-w-0 flex-1 whitespace-normal break-words">
                <span className="font-medium text-[var(--ink)]">
                  {primaryLabel}
                </span>
                {secondaryTitle && (
                  <span className="text-[var(--ink-secondary)]">
                    {' '}
                    · {secondaryTitle}
                  </span>
                )}
                {primaryLabel !== item.sourceId && (
                  <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                    {' '}
                    · {item.sourceId}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <input
                  ref={(el) => {
                    if (el) {
                      fileInputRefs.current[item.sourceId] = el;
                    } else {
                      delete fileInputRefs.current[item.sourceId];
                    }
                  }}
                  type="file"
                  accept={resolveRebindFileAccept(item)}
                  data-testid={`missing-blob-file-input-${item.sourceId}`}
                  aria-label={
                    isEn
                      ? `Select replacement file for ${primaryLabel} (${item.sourceId})`
                      : `为 ${primaryLabel}（${item.sourceId}）选择附件文件`
                  }
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                      void onRebindSource(item.sourceId, f);
                    }
                  }}
                />
                <button
                  type="button"
                  data-testid={`missing-blob-reupload-btn-${item.sourceId}`}
                  data-rebind-source-id={item.sourceId}
                  disabled={isRebindingThis}
                  onClick={() => fileInputRefs.current[item.sourceId]?.click()}
                  className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border-hover)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] text-[12px] font-medium text-[var(--ink)] whitespace-nowrap cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                >
                  {isRebindingThis
                    ? isEn
                      ? 'Uploading…'
                      : '正在上传…'
                    : isEn
                      ? 'Re-upload Attachment'
                      : '重新上传附件'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {rebindError && (
        <p
          data-testid="missing-blob-rebind-error"
          className="pl-6 text-[12px] text-[var(--danger-text,var(--danger))] whitespace-normal break-words"
        >
          {rebindError}
        </p>
      )}
    </div>
  );
}

export default function App() {
  const [locale, setLocale] = useState<AppLocale>(() => resolveInitialLocale());
  const [state, setState] = useState<StudioState>(() =>
    createInitialStudioState(),
  );
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [reportVersionKey, setReportVersionKey] = useState<string | null>(null);
  const [postCoverView, setPostCoverView] = useState<PostCoverSessionView>(() =>
    resolveInitialPostCoverView(),
  );
  const [pendingDeleteProject, setPendingDeleteProject] = useState<{
    id: string;
    title: string;
    failed?: boolean;
  } | null>(null);
  const [projectBusy, setProjectBusy] = useState<boolean>(false);
  const [modelStatus, setModelStatus] =
    useState<ModelOnboardingStatus | null>(null);
  const [modelSetupOpen, setModelSetupOpen] = useState<boolean>(false);
  const [modelSetupInitialChannel, setModelSetupInitialChannel] = useState<
    SetupChannelTab | undefined
  >(undefined);
  const [modelSetupFocusTarget, setModelSetupFocusTarget] = useState<
    'google-key' | 'openai-key' | 'local-url' | null
  >(null);
  const [pluginModalOpen, setPluginModalOpen] = useState<boolean>(false);
  const [pluginModalInitialMode, setPluginModalInitialMode] = useState<
    UnifiedConnectMode | undefined
  >(undefined);
  const [pluginModalInitialHostId, setPluginModalInitialHostId] = useState<
    SupportedPluginHostId | undefined
  >(undefined);
  const [mcpInstallGuide, setMcpInstallGuide] =
    useState<PluginInstallGuide | null>(null);
  const [driveModalOpen, setDriveModalOpen] = useState<boolean>(false);
  const [driveConnected, setDriveConnected] = useState<boolean>(
    () => !getDriveAuthSnapshot().needsAuth,
  );
  const [setupRequiredSlot, setSetupRequiredSlot] =
    useState<TaskModelSlot | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  const offlineProjects = useRef(new Map<string, StudioState>());
  const [backendConnected, setBackendConnected] = useState<boolean | null>(null);
  const [showCover, setShowCover] = useState<boolean>(() =>
    resolveInitialCoverVisibility(),
  );

  const [workingState, setWorkingState] = useState<AgentWorkingState | null>(
    null,
  );
  const [recentPageUpdate, setRecentPageUpdate] =
    useState<PageUpdateNotice | null>(null);
  const [restoredMissingBlobInfo, setRestoredMissingBlobInfo] = useState<{
    projectId: string;
    sources: MissingBlobSourceInfo[];
  } | null>(null);
  const [dismissedMissingBlobBannerKey, setDismissedMissingBlobBannerKey] =
    useState<string | null>(null);
  const [rebindingSourceId, setRebindingSourceId] = useState<string | null>(
    null,
  );
  const [rebindError, setRebindError] = useState<string | null>(null);
  const [reslicingSourceId, setReslicingSourceId] = useState<string | null>(
    null,
  );
  const [buildingGraph, setBuildingGraph] = useState<boolean>(false);
  const [buildGraphError, setBuildGraphError] = useState<string | null>(null);
  const [buildGraphNotice, setBuildGraphNotice] = useState<string | null>(null);
  const [synthesisGraphPreviewDefault, setSynthesisGraphPreviewDefault] =
    useState<boolean>(false);
  const [graphFocusRequest, setGraphFocusRequest] =
    useState<GraphFocusRequest | null>(null);
  const [sidekickPrefill, setSidekickPrefill] = useState<{
    id: number;
    text: string;
  } | null>(null);

  // A stray backdrop click should not discard credentials being entered.
  const modelSetupEdited = useRef(false);
  useEffect(() => {
    modelSetupEdited.current = false;
  }, [modelSetupOpen]);

  useEffect(() => {
    if (!pluginModalOpen || offlineMode || !backendConnected) return;
    let cancelled = false;
    void getMcpInstallGuide()
      .then((guide) => {
        if (!cancelled) {
          setMcpInstallGuide(guide);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pluginModalOpen, offlineMode, backendConnected]);

  const streamAbortRef = useRef<AbortController | null>(null);
  const updateBannerTimerRef = useRef<number | null>(null);
  const projectEpochRef = useRef<number>(0);
  const activeProjectIdRef = useRef<string | null>(null);
  const stageRef = useRef<StageId>(state.stage);
  stageRef.current = state.stage;
  const showCoverRef = useRef<boolean>(showCover);
  showCoverRef.current = showCover;
  const addSourceModalOpenRef = useRef<boolean>(state.addSourceModalOpen);
  addSourceModalOpenRef.current = state.addSourceModalOpen;
  const curationReqSeqRef = useRef<number>(0);
  const lensReqSeqRef = useRef<number>(0);
  const restoredKnownSourceIdsRef = useRef<Set<string>>(new Set());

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

  const transitionActiveProject = (nextProjectId: string | null) => {
    invalidateInFlightProjectRequests();
    setRebindingSourceId(null);
    setRebindError(null);
    if (nextProjectId !== activeProjectIdRef.current) {
      setReportVersionKey(null);
      setSidekickPrefill(null);
      setRecentPageUpdate(null);
      setRestoredMissingBlobInfo(null);
      setDismissedMissingBlobBannerKey(null);
      restoredKnownSourceIdsRef.current = new Set();
    }
    activeProjectIdRef.current = nextProjectId;
    setActiveProjectId(nextProjectId);
  };

  const isStaleProjectResponse = (
    reqEpoch: number,
    reqProjectId: string,
    resWorkspace?: StudioState | null,
  ): boolean =>
    reqEpoch !== projectEpochRef.current ||
    activeProjectIdRef.current !== reqProjectId ||
    (Boolean(resWorkspace?.projectId) &&
      resWorkspace?.projectId !== reqProjectId);

  const effectiveView: PostCoverSessionView =
    postCoverView === 'workbench' &&
    activeProjectId !== null &&
    projects.length > 0
      ? 'workbench'
      : 'hub';
  const effectiveViewRef = useRef<PostCoverSessionView>(effectiveView);
  effectiveViewRef.current = effectiveView;

  useEffect(() => {
    if (offlineMode && activeProjectId && activeProjectId === state.projectId) {
      offlineProjects.current.set(activeProjectId, state);
    }
  }, [offlineMode, activeProjectId, state]);

  // Bootstrap workspace & model routing status from GET /api/bootstrap on mount
  useEffect(() => {
    const bootAbort = new AbortController();
    void getBootstrap({ signal: bootAbort.signal })
      .then(async (res) => {
        if (bootAbort.signal.aborted) return;
        const searchParams =
          typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search)
            : null;
        // Host links name a specific workspace. Never apply their stage to another project.
        const requestedId = searchParams?.get('project')?.trim();
        let openFailed = false;
        if (requestedId && postCoverView === 'workbench' && requestedId !== res.activeProjectId) {
          try {
            if (!res.projects.some((p) => p.id === requestedId)) throw new Error('Unknown project');
            const selected = await activateProject(requestedId, { signal: bootAbort.signal });
            if (bootAbort.signal.aborted) return;
            if (selected.activeProjectId !== requestedId || selected.workspace.projectId !== requestedId) {
              throw new Error('Unexpected project');
            }
            res = {
              ...res,
              ...selected,
              projects: res.projects.map((p) => ({ ...p, isActive: p.id === requestedId })),
            };
          } catch {
            if (bootAbort.signal.aborted) return;
            openFailed = true;
            syncProjectUrlParam(null);
            setProjectError(locale === 'en' ? 'Could not open the requested project.' : '无法打开链接指定的项目。');
            markProjectHubEnteredInSession();
            setPostCoverView('hub');
          }
        }
        setBackendConnected(true);
        setProjects(res.projects);
        setModelStatus(res.modelStatus);
        const shouldOpenSetup = searchParams?.get('setup') === '1';
        const setupChannelParam = searchParams?.get('channel');
        const setupFocusParam = searchParams?.get('focus');
        const setupModeParam = searchParams?.get('mode');
        const setupHostParam = searchParams?.get('host');
        if (shouldOpenSetup) {
          modelSetupEdited.current = false;
          if (
            setupChannelParam === 'google' ||
            setupChannelParam === 'openai_compatible' ||
            setupChannelParam === 'codex_cli' ||
            setupChannelParam === 'antigravity_acp' ||
            setupChannelParam === 'local_deploy'
          ) {
            setModelSetupInitialChannel(setupChannelParam);
            if (
              setupFocusParam === 'google-key' ||
              setupFocusParam === 'openai-key' ||
              setupFocusParam === 'local-url'
            ) {
              setModelSetupFocusTarget(setupFocusParam);
            } else {
              setModelSetupFocusTarget(null);
            }
            setPluginModalOpen(false);
            setModelSetupOpen(true);
          } else {
            setModelSetupOpen(false);
            if (
              setupModeParam === 'builtin' ||
              setupModeParam === 'agent' ||
              setupModeParam === 'api'
            ) {
              setPluginModalInitialMode(setupModeParam);
            }
            if (
              setupHostParam === 'codex' ||
              setupHostParam === 'antigravity' ||
              setupHostParam === 'claude_code' ||
              setupHostParam === 'cindy' ||
              setupHostParam === 'cursor' ||
              setupHostParam === 'deepseek_harness'
            ) {
              setPluginModalInitialHostId(setupHostParam);
            }
            setPluginModalOpen(true);
          }
        }

        if (res.activeProjectId && res.workspace && res.projects.length > 0) {
          transitionActiveProject(res.activeProjectId);
          const legacyView = resolveLegacySynthesisViewState(
            res.workspace.stage,
            res.workspace as unknown as Record<string, unknown>,
          );
          const hydrated = normalizeWorkspaceMessages(res.workspace, 0);
          if (!showCover && !openFailed && postCoverView === 'workbench') {
            markProjectWorkbenchEnteredInSession();
          }
          const rawStageParam = !openFailed && postCoverView === 'workbench' && searchParams?.get('stage');
          const queryView = rawStageParam
            ? resolveLegacySynthesisViewState(rawStageParam)
            : null;
          const finalBootStage = queryView ? queryView.stage : legacyView.stage;
          setSynthesisGraphPreviewDefault(
            Boolean(queryView?.graphPreviewOpen || legacyView.graphPreviewOpen),
          );
          setState({
            ...hydrated,
            stage: finalBootStage,
          });
          if (
            !showCover &&
            !openFailed &&
            postCoverView === 'workbench' &&
            requestedId
          ) {
            syncProjectUrlParam(res.activeProjectId, finalBootStage);
          }
        } else {
          transitionActiveProject(null);
          if (searchParams?.has('project') || searchParams?.has('stage')) {
            syncProjectUrlParam(null);
          }
          if (!showCover) {
            markProjectHubEnteredInSession();
          }
          setPostCoverView('hub');
        }
      })
      .catch(() => {
        if (!bootAbort.signal.aborted) {
          setBackendConnected(false);
        }
      });

    return () => {
      bootAbort.abort();
      streamAbortRef.current?.abort();
      if (
        updateBannerTimerRef.current !== null &&
        typeof window !== 'undefined'
      ) {
        window.clearTimeout(updateBannerTimerRef.current);
      }
    };
  }, []);

  // Initialize Google Drive in-memory Firebase Auth listener on mount
  useEffect(() => {
    return initDriveAuth(
      () => setDriveConnected(true),
      () => setDriveConnected(false),
    );
  }, []);

  // Live SSE auto-sync for external host-agent MCP writes (Codex, Antigravity, Claude Code, DeepSeek Harness)
  useEffect(() => {
    if (
      !backendConnected ||
      !activeProjectId ||
      typeof window === 'undefined' ||
      typeof EventSource === 'undefined'
    ) {
      return;
    }
    const url = `/api/projects/${encodeURIComponent(activeProjectId)}/events`;
    const es = new EventSource(url);
    const handleSyncEvent = (ev: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(ev.data) as {
          projectId?: string;
          stage?: string;
          summary?: string;
          workspace?: StudioState;
          pageUpdate?: PageUpdateNotice;
        };
        if (payload.projectId && payload.projectId !== activeProjectIdRef.current) {
          return;
        }
        if (payload.workspace) {
          const incomingWs = payload.workspace;
          const legacySyncView = resolveLegacySynthesisViewState(
            payload.stage ?? incomingWs.stage,
            incomingWs as unknown as Record<string, unknown>,
          );
          if (legacySyncView.graphPreviewOpen) {
            setSynthesisGraphPreviewDefault(true);
          }
          setState((prev) =>
            mergeWorkspacePreservingUi(
              prev,
              incomingWs,
              legacySyncView.stage,
            ),
          );
          if (
            !showCoverRef.current &&
            effectiveViewRef.current === 'workbench' &&
            activeProjectIdRef.current
          ) {
            syncProjectUrlParam(activeProjectIdRef.current, legacySyncView.stage);
          }
        } else if (payload.stage) {
          const legacyStageView = resolveLegacySynthesisViewState(payload.stage);
          if (legacyStageView.graphPreviewOpen) {
            setSynthesisGraphPreviewDefault(true);
          }
          setState((prev) => ({ ...prev, stage: legacyStageView.stage }));
          if (
            !showCoverRef.current &&
            effectiveViewRef.current === 'workbench' &&
            activeProjectIdRef.current
          ) {
            syncProjectUrlParam(activeProjectIdRef.current, legacyStageView.stage);
          }
        }
        if (payload.pageUpdate) {
          setRecentPageUpdate(payload.pageUpdate);
        }
      } catch {
        // Ignore malformed SSE payloads
      }
    };
    es.addEventListener('workspace_updated', handleSyncEvent as EventListener);
    es.addEventListener('viewer_navigate', handleSyncEvent as EventListener);
    return () => {
      es.close();
    };
  }, [backendConnected, activeProjectId]);

  // Global keyboard shortcuts: [Esc] minimize overlays/thread, [← / →] move between the 4 calm stages
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (showCover || pendingDeleteProject) return;
      if (e.key === 'Escape') {
        if (modelSetupOpen) {
          modelSetupEdited.current = false;
          setModelSetupOpen(false);
          setSetupRequiredSlot(null);
          setModelSetupInitialChannel(undefined);
          setModelSetupFocusTarget(null);
          return;
        }
        if (pluginModalOpen) {
          setPluginModalOpen(false);
          setPluginModalInitialMode(undefined);
          setPluginModalInitialHostId(undefined);
          return;
        }
        if (effectiveView !== 'workbench') return;
        setState((prev) => {
          if (prev.addSourceModalOpen) {
            return { ...prev, addSourceModalOpen: false };
          }
          if (prev.agentDrawerOpen && !workingState) {
            return { ...prev, agentDrawerOpen: false };
          }
          return prev;
        });
        return;
      }

      if (effectiveView !== 'workbench') return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.getAttribute('role') === 'tab')
      ) {
        return;
      }

      if (addSourceModalOpenRef.current) return;
      const idx = STAGES.findIndex((s) => s.id === stageRef.current);
      if (idx < 0) return;
      const nextIdx =
        (idx + (e.key === 'ArrowLeft' ? STAGES.length - 1 : 1)) %
        STAGES.length;
      const nextStage = STAGES[nextIdx].id;
      setState((prev) => {
        if (prev.addSourceModalOpen) return prev;
        return {
          ...prev,
          stage: nextStage,
        };
      });
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, nextStage);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workingState, modelSetupOpen, showCover, effectiveView, pendingDeleteProject]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      } catch {
        // Ignore restricted storage environments
      }
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
      if (effectiveView === 'hub') {
        document.title =
          locale === 'en'
            ? 'FieldNotes · Research Project Hub'
            : 'FieldNotes · 研究项目导航';
      } else if (state.isCase04Seed !== false) {
        document.title =
          locale === 'en'
            ? 'FieldNotes · East Alley Lighting Audit'
            : 'FieldNotes · 东巷夜间照明';
      } else {
        document.title = `FieldNotes · ${
          state.projectTitle ??
          (locale === 'en' ? 'Research Workspace' : '研究工作台')
        }`;
      }
    }
  }, [locale, effectiveView, state.isCase04Seed, state.projectTitle]);

  const displayState = useMemo(
    () => localizeStudioStateForLocale(state, locale),
    [state, locale],
  );
  const displayProjects = useMemo(
    () => localizeProjectsForLocale(projects, locale),
    [projects, locale],
  );
  const activeMissingBlobSources = useMemo(
    () =>
      deriveActiveMissingBlobSources({
        activeProjectId,
        sources: displayState.sources,
        restoredMissingBlobInfo,
        knownRestoredSourceIds: restoredKnownSourceIdsRef.current,
      }),
    [activeProjectId, displayState.sources, restoredMissingBlobInfo],
  );
  const missingBlobBannerKey = useMemo(() => {
    if (!activeProjectId || activeMissingBlobSources.length === 0) return null;
    return `${activeProjectId}:${activeMissingBlobSources
      .map((s) => s.sourceId)
      .sort()
      .join(',')}`;
  }, [activeProjectId, activeMissingBlobSources]);
  const showMissingBlobBanner =
    Boolean(missingBlobBannerKey) &&
    dismissedMissingBlobBannerKey !== missingBlobBannerKey;

  const previewGraph = useMemo(
    () => deriveKnowledgeGraph(displayState, true),
    [displayState],
  );
  const focusedSliceCount = useMemo(
    () => displayState.slices.filter((sl) => sl.focused).length,
    [displayState.slices],
  );
  // Only generated reports belong in the version picker. The graph preview can exist on an empty project.
  const report = useMemo(
    () => resolveReportSelection(
      displayState.latestArtifact ?? displayState.generatedArtifact,
      displayState.artifactHistory,
      reportVersionKey,
    ),
    [displayState, reportVersionKey],
  );
  const activeExportArtifact = report.activeArtifact;
  const artifactMarkdown = useMemo(() => {
    if (!activeExportArtifact) return '';
    if (
      activeExportArtifact.markdownContent &&
      activeExportArtifact.markdownContent.trim().length > 0
    ) {
      return activeExportArtifact.markdownContent;
    }
    return formatArtifactMarkdownForLocale(displayState, activeExportArtifact, locale, {
      includeAllDiscovered: true,
    });
  }, [displayState, activeExportArtifact, locale]);

  const handleExportReport = () => {
    if (!report.activeArtifact) return;
    triggerBrowserDownload(
      artifactMarkdown,
      reportMarkdownFilename(report.activeArtifact.title, report.versionNo),
      'text/markdown;charset=utf-8',
    );
  };

  // Live context badge shown inside the unified floating bottom Sidekick dock
  const sidekickContextLabel = useMemo(() => {
    if (displayState.stage === 'sources') {
      if (locale === 'en') {
        return focusedSliceCount === displayState.slices.length
          ? `01 Data Curation · ${displayState.slices.length} excerpts`
          : `01 Data Curation · ${focusedSliceCount}/${displayState.slices.length} excerpts`;
      }
      return focusedSliceCount === displayState.slices.length
        ? `01 线索整理 · 共 ${displayState.slices.length} 条摘录`
        : `01 线索整理 · ${focusedSliceCount}/${displayState.slices.length} 条摘录`;
    }
    if (displayState.stage === 'ontology') {
      if (displayState.ontologyColdStart) {
        return locale === 'en'
          ? `02 Ontology · Cold Start (${focusedSliceCount} excerpts)`
          : `02 本体框架 · 冷启动（${focusedSliceCount} 条摘录）`;
      }
      const effectiveKey = displayState.activeLensId ?? displayState.activeLens;
      const dynamicMatch = displayState.lenses?.find(
        (l) => l.id === effectiveKey || l.slug === effectiveKey,
      );
      const lensName =
        dynamicMatch?.shortLabel ??
        dynamicMatch?.name ??
        getPresetLensShortLabel(effectiveKey, locale) ??
        (locale === 'en' ? 'Custom Lens' : '自定义透镜');
      return locale === 'en'
        ? `02 Ontology · ${lensName} (${displayState.entityTypes.length} entity types)`
        : `02 本体框架 · ${lensName}（${displayState.entityTypes.length} 类实体）`;
    }
    if (displayState.stage === 'synthesis') {
      if (!activeExportArtifact) {
        return locale === 'en' ? '04 Synthesis · No report yet' : '04 综合成果 · 尚未生成报告';
      }
      const ver = report.versionNo;
      return locale === 'en'
        ? `04 Synthesis · v${ver} (${activeExportArtifact.groundedNodeCount} entities · ${activeExportArtifact.groundedEdgeCount} relations)`
        : `04 综合成果 · v${ver}（${activeExportArtifact.groundedNodeCount} 实体 · ${activeExportArtifact.groundedEdgeCount} 关系）`;
    }
    const selEdge = previewGraph.edges.find(
      (e) => e.id === displayState.selectedGraphItemId,
    );
    if (selEdge) {
      return locale === 'en'
        ? `03 Knowledge Graph · ${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}`
        : `03 知识图谱 · ${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}`;
    }
    const selNode = previewGraph.nodes.find(
      (n) => eNodeMatches(n.id, displayState.selectedGraphItemId),
    );
    if (selNode) {
      return locale === 'en'
        ? `03 Knowledge Graph · ${selNode.name}`
        : `03 知识图谱 · ${selNode.name}`;
    }
    return locale === 'en'
      ? `03 Knowledge Graph · ${previewGraph.nodes.length} entities · ${previewGraph.edges.length} relations`
      : `03 知识图谱 · ${previewGraph.nodes.length} 个实体 · ${previewGraph.edges.length} 条关联`;
  }, [
    displayState.stage,
    displayState.slices.length,
    displayState.ontologyColdStart,
    displayState.activeLens,
    displayState.activeLensId,
    displayState.lenses,
    displayState.entityTypes.length,
    displayState.selectedGraphItemId,
    activeExportArtifact,
    report.versionNo,
    focusedSliceCount,
    previewGraph.nodes,
    previewGraph.edges,
    locale,
  ]);

  const syncSummaryFromWorkspace = (ws: StudioState) => {
    const targetId = ws.projectId ?? activeProjectIdRef.current;
    if (!targetId) return;
    const g = deriveKnowledgeGraph(ws, true);
    setProjects((prev) =>
      prev.map((p) =>
        p.id === targetId
          ? {
              ...p,
              title: ws.projectTitle ?? p.title,
              activeStage: ws.stage,
              sourceCount: ws.sources.length,
              sliceCount: ws.slices.length,
              nodeCount: g.nodes.length,
              edgeCount: g.edges.length,
              updatedAt: new Date().toISOString(),
            }
          : p,
      ),
    );
  };

  const showRecentPageUpdate = (update: PageUpdateNotice | undefined) => {
    if (!update) return;
    setRecentPageUpdate(update);
    if (typeof window !== 'undefined') {
      if (updateBannerTimerRef.current !== null) {
        window.clearTimeout(updateBannerTimerRef.current);
      }
      updateBannerTimerRef.current = window.setTimeout(() => {
        setRecentPageUpdate(null);
        updateBannerTimerRef.current = null;
      }, 4500);
    }
  };

  /**
   * Streams Sidekick tool orchestration over POST /api/projects/:projectId/sidekick/stream (SSE),
   * falling back cleanly to local deterministic workspace transitions only when offline.
   */
  const handleSendSidekickMessage = (
    rawPrompt: string,
    explicitAction?: SidekickExplicitAction,
  ) => {
    const prompt = rawPrompt.trim();
    if (!prompt || workingState) return;

    const wantsModelSetup =
      explicitAction?.kind === 'open_model_setup' ||
      MODEL_SETUP_INTENT_RE.test(prompt);

    if (wantsModelSetup) {
      modelSetupEdited.current = false;
      setPluginModalOpen(false);
      setSetupRequiredSlot(null);
      setModelSetupInitialChannel(undefined);
      setModelSetupFocusTarget(null);
      setModelSetupOpen(true);
      return;
    }

    const resolvedAction: SidekickExplicitAction | undefined = explicitAction;

    if (!backendConnected) {
      const safeSeq = computeMonotonicSeq(
        state.seq,
        undefined,
        state.agentMessages,
      );
      const next = sendAgentMessage(
        { ...state, seq: safeSeq, agentDrawerOpen: true },
        prompt,
        undefined,
        locale,
      );
      const latestUpdate = next.agentMessages.at(-1)?.pageUpdate;
      showRecentPageUpdate(latestUpdate);
      syncSummaryFromWorkspace(next);
      setState(next);
      if (
        !showCoverRef.current &&
        effectiveViewRef.current === 'workbench' &&
        activeProjectIdRef.current
      ) {
        syncProjectUrlParam(activeProjectIdRef.current, next.stage);
      }
      return;
    }

    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    const reqEpoch = projectEpochRef.current;
    const previousMessageIds = new Set(state.agentMessages.map((msg) => msg.id));
    const hasSubmittedPrompt = (messages: ReadonlyArray<AgentMessage>) =>
      messages.some(
        (msg) => msg.role === 'user' && msg.text === prompt && !previousMessageIds.has(msg.id),
      );

    const initialSteps = planSidekickThinkingSteps(state, prompt, locale);
    setState((prev) => ({ ...prev, agentDrawerOpen: true }));
    setWorkingState({
      prompt,
      steps: initialSteps,
      activeStepIdx: 0,
      streamingText: '',
    });

    let errorHandled = false;
    let receivedFinal = false;

    const appendLocalError = (message: string, needsSetup = false) => {
      const timestamp = nowHHMM();
      setState((prev) => {
        let { seq, agentMessages } = prev;
        if (!hasSubmittedPrompt(agentMessages)) {
          const userMsgId = mintUniqueMessageId(prev);
          agentMessages = [
            ...agentMessages,
            { id: `local-${userMsgId.id}`, role: 'user', timestamp, text: prompt },
          ];
          seq = userMsgId.nextSeq;
        }
        const errorId = mintUniqueMessageId({ seq, agentMessages });
        return {
          ...prev,
          seq: errorId.nextSeq,
          agentDrawerOpen: true,
          agentMessages: [
            ...agentMessages,
            {
              id: `local-${errorId.id}`,
              role: 'agent',
              timestamp,
              text: message,
              modelSetupCard: needsSetup || undefined,
            },
          ],
        };
      });
    };

    void (async () => {
      try {
        await streamSidekick(
          reqProjectId,
          {
            prompt,
            stage: state.stage,
            selectedGraphItemId: state.selectedGraphItemId,
            explicitAction: resolvedAction,
          },
          {
            onStepPlan: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              setWorkingState((prev) =>
                prev
                  ? {
                      ...prev,
                      steps:
                        payload.steps.length > 0 ? payload.steps : prev.steps,
                      skillChain: payload.skillChain,
                    }
                  : null,
              );
            },
            onStepProgress: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              setWorkingState((prev) => {
                if (!prev) return null;
                const nextSteps = [...prev.steps];
                if (
                  payload.stepLabel &&
                  payload.activeStepIdx >= nextSteps.length
                ) {
                  nextSteps.push(payload.stepLabel);
                }
                return {
                  ...prev,
                  steps: nextSteps,
                  activeStepIdx: payload.activeStepIdx,
                  activeSkill: payload.skill,
                };
              });
            },
            onTokenDelta: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              setWorkingState((prev) =>
                prev
                  ? {
                      ...prev,
                      streamingText: `${prev.streamingText ?? ''}${payload.delta}`,
                    }
                  : null,
              );
            },
            onStatePatch: (payload) => {
              if (
                isStaleProjectResponse(
                  reqEpoch,
                  reqProjectId,
                  payload.workspace,
                )
              ) {
                return;
              }
              const promptPersisted = hasSubmittedPrompt(payload.workspace.agentMessages);
              setWorkingState((prev) =>
                prev ? { ...prev, promptPersisted } : null,
              );
              const patchedStage = normalizeWorkspaceStage(
                payload.workspace.stage,
                payload.workspace as unknown as Record<string, unknown>,
              );
              setState((prev) => {
                const merged = mergeWorkspacePreservingUi(
                  prev,
                  payload.workspace,
                  patchedStage,
                );
                syncSummaryFromWorkspace(merged);
                return merged;
              });
              if (
                !showCoverRef.current &&
                effectiveViewRef.current === 'workbench' &&
                activeProjectIdRef.current === reqProjectId
              ) {
                syncProjectUrlParam(reqProjectId, patchedStage);
              }
            },
            onPageUpdate: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              showRecentPageUpdate(payload);
              setWorkingState((prev) =>
                prev ? { ...prev, pageUpdate: payload } : null,
              );
              if (payload.stage) {
                const normalizedStage = normalizeWorkspaceStage(payload.stage);
                setState((prev) =>
                  prev.stage === normalizedStage
                    ? prev
                    : { ...prev, stage: normalizedStage },
                );
                if (
                  !showCoverRef.current &&
                  effectiveViewRef.current === 'workbench' &&
                  activeProjectIdRef.current === reqProjectId
                ) {
                  syncProjectUrlParam(reqProjectId, normalizedStage);
                }
              }
            },
            onMessageFinal: (payload) => {
              if (
                isStaleProjectResponse(
                  reqEpoch,
                  reqProjectId,
                  payload.workspace,
                )
              ) {
                return;
              }
              receivedFinal = true;
              setWorkingState(null);
              if (payload.modelStatus) {
                setModelStatus(payload.modelStatus);
              }
              if (payload.message.modelSetupCard && !payload.modelStatus?.configured) {
                modelSetupEdited.current = false;
                setModelSetupOpen(false);
                setPluginModalOpen(true);
              }
              if (payload.message.pageUpdate) {
                showRecentPageUpdate(payload.message.pageUpdate);
              }
              const finalStage = normalizeWorkspaceStage(
                payload.message.pageUpdate?.stage ?? payload.workspace.stage,
                payload.workspace as unknown as Record<string, unknown>,
              );
              setState((prev) => {
                const merged = mergeWorkspaceWithFinalMessage(
                  prev,
                  payload.workspace,
                  payload.message,
                );
                syncSummaryFromWorkspace(merged);
                return merged;
              });
              if (
                !showCoverRef.current &&
                effectiveViewRef.current === 'workbench' &&
                activeProjectIdRef.current === reqProjectId
              ) {
                syncProjectUrlParam(reqProjectId, finalStage);
              }
            },
            onError: (payload) => {
              if (
                receivedFinal ||
                errorHandled ||
                isStaleProjectResponse(reqEpoch, reqProjectId)
              ) {
                return;
              }
              errorHandled = true;
              setWorkingState(null);
              if (payload.modelStatus) {
                setModelStatus(payload.modelStatus);
              }
              const needsSetup =
                Boolean(payload.onboardingRequired) ||
                payload.code === 'MODEL_NOT_CONFIGURED';
              if (needsSetup) {
                modelSetupEdited.current = false;
                setModelSetupOpen(false);
                setPluginModalOpen(true);
              }
              appendLocalError(payload.message, needsSetup);
            },
          },
          controller.signal,
        );
      } catch (err: unknown) {
        if (
          receivedFinal ||
          (err as { name?: string } | null)?.name === 'AbortError'
        ) {
          return;
        }
        if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
          return;
        }
        const needsSetup = isModelNotConfiguredError(err);
        if (needsSetup) {
          setSetupRequiredSlot(err.requiredSlot);
          if (err.modelStatus) {
            setModelStatus(err.modelStatus);
          }
          modelSetupEdited.current = false;
          setModelSetupOpen(false);
          setPluginModalOpen(true);
        }
        if (errorHandled) {
          return;
        }
        const message =
          err instanceof TypeError
            ? locale === 'en'
              ? 'Connection to Sidekick dropped before receiving the final reply. Please retry.'
              : '与 Sidekick 的连接在收到最终回复前中断，请稍后重试。'
            : err instanceof Error
              ? err.message
              : locale === 'en'
                ? 'Sidekick request failed.'
                : 'Sidekick 请求失败。';
        appendLocalError(message, needsSetup);
      } finally {
        if (streamAbortRef.current === controller) {
          setWorkingState(null);
        }
      }
    })();
  };

  // --- Multi-Project Lifecycle Handlers (F17 + hq#9 Hub) ---
  const handleSelectProject = async (
    projectId: string,
    targetStage?: StageId,
  ) => {
    if (projectBusy) return false;
    setProjectError(null);
    if (
      projectId === activeProjectIdRef.current &&
      state.projectId === projectId &&
      (offlineMode || effectiveView === 'workbench')
    ) {
      const resolvedStage = targetStage ?? stageRef.current;
      if (targetStage && state.stage !== targetStage) {
        setGraphFocusRequest(null);
        setState((prev) => {
          const next = { ...prev, stage: targetStage };
          syncSummaryFromWorkspace(next);
          return next;
        });
      }
      syncProjectUrlParam(projectId, resolvedStage);
      return true;
    }
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);

    if (offlineMode) {
      const saved = offlineProjects.current.get(projectId);
      if (!saved) return false;
      const resolvedStage = targetStage ?? saved.stage;
      transitionActiveProject(projectId);
      syncProjectUrlParam(projectId, resolvedStage);
      setSynthesisGraphPreviewDefault(false);
      setProjects((prev) =>
        prev.map((p) => ({ ...p, isActive: p.id === projectId })),
      );
      setState(targetStage ? { ...saved, stage: targetStage } : saved);
      return true;
    }

    setProjectBusy(true);
    try {
      const res = await activateProject(projectId);
      if (res.activeProjectId !== projectId || res.workspace.projectId !== projectId) {
        throw new Error('Unexpected project');
      }
      transitionActiveProject(res.activeProjectId);
      const nextWorkspace = normalizeWorkspaceMessages(res.workspace, 0);
      const legacyView = resolveLegacySynthesisViewState(
        targetStage ?? nextWorkspace.stage,
        res.workspace as unknown as Record<string, unknown>,
      );
      const resolvedStage = targetStage ?? legacyView.stage;
      syncProjectUrlParam(res.activeProjectId, resolvedStage);
      setSynthesisGraphPreviewDefault(legacyView.graphPreviewOpen);
      setProjects((prev) =>
        prev.map((p) => ({ ...p, isActive: p.id === res.activeProjectId })),
      );
      setState({ ...nextWorkspace, stage: resolvedStage });
      return true;
    } catch {
      setProjectError(locale === 'en' ? 'Could not open the project. Please try again.' : '无法打开项目，请重试。');
      try {
        const { projects: available } = await listProjects();
        setProjects(available);
        if (!available.some((p) => p.id === activeProjectIdRef.current)) {
          transitionActiveProject(null);
          syncProjectUrlParam(null);
          markProjectHubEnteredInSession();
          setPostCoverView('hub');
        }
      } catch {
        // Retain the current list until the service recovers.
      }
      return false;
    } finally {
      setProjectBusy(false);
    }
  };

  const handleOpenProjectFromHub = async (
    projectId: string,
    targetStage?: StageId,
  ) => {
    if (projectBusy) return;
    if (!(await handleSelectProject(projectId, targetStage))) return;
    markProjectWorkbenchEnteredInSession();
    setPostCoverView('workbench');
  };

  const handleCreateProject = async (title: string, description?: string) => {
    if (projectBusy) return false;
    setProjectError(null);
    const cleanTitle =
      title.trim() ||
      (locale === 'en' ? 'Untitled Research Project' : '未命名研究项目');
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);
    setSynthesisGraphPreviewDefault(false);

    if (!backendConnected) {
      const newId = `proj-${Date.now()}`;
      const blankState: StudioState = {
        ...createInitialStudioState(),
        seq: 0,
        projectId: newId,
        projectTitle: cleanTitle,
        caseDossierTitle: cleanTitle,
        isCase04Seed: false,
        stage: 'sources',
        sources: [],
        slices: [],
        projectThemes: [],
        ontologyColdStart: true,
        activeLens: 'custom',
        activeLensId: null,
        lenses: [],
        entityTypes: [],
        relationTypes: [],
        canonicalNodes: [],
        mentions: [],
        relations: [],
        selectedGraphItemId: null,
        generatedArtifact: null,
        latestArtifact: null,
        artifactHistory: [],
        agentMessages: [],
      };
      const summary: ProjectSummary = {
        ...buildFallbackProjectSummary(blankState),
        description: description?.trim() ?? '',
      };
      transitionActiveProject(newId);
      syncProjectUrlParam(newId, 'sources');
      setProjects((prev) => [
        { ...summary, isActive: true },
        ...prev.map((p) => ({ ...p, isActive: false })),
      ]);
      setState(blankState);
      markProjectWorkbenchEnteredInSession();
      setPostCoverView('workbench');
      return true;
    }

    setProjectBusy(true);
    try {
      const res = await createProject({ title: cleanTitle, description });
      if (res.project.id !== res.workspace.projectId) return false;
      transitionActiveProject(res.project.id);
      syncProjectUrlParam(res.project.id, 'sources');
      setProjects((prev) => [
        { ...res.project, isActive: true },
        ...prev.map((p) => ({ ...p, isActive: false })),
      ]);
      const hydrated = normalizeWorkspaceMessages(res.workspace, 0);
      setState({ ...hydrated, stage: 'sources' });
      markProjectWorkbenchEnteredInSession();
      setPostCoverView('workbench');
      return true;
    } catch {
      return false;
    } finally {
      setProjectBusy(false);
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
      const summary = buildFallbackProjectSummary(seedState);
      transitionActiveProject(CASE_04_PROJECT_ID);
      syncProjectUrlParam(CASE_04_PROJECT_ID, seedState.stage);
      setProjects((prev) => {
        const filtered = prev.filter((p) => p.id !== CASE_04_PROJECT_ID);
        return [
          { ...summary, isActive: true },
          ...filtered.map((p) => ({ ...p, isActive: false })),
        ];
      });
      setState(seedState);
      markProjectWorkbenchEnteredInSession();
      setPostCoverView('workbench');
      return;
    }

    setProjectBusy(true);
    try {
      const res = await seedCase04Project();
      transitionActiveProject(res.activeProjectId);
      const legacyView = resolveLegacySynthesisViewState(
        res.workspace.stage,
        res.workspace as unknown as Record<string, unknown>,
      );
      const finalStage = legacyView.stage;
      syncProjectUrlParam(res.activeProjectId, finalStage);
      setSynthesisGraphPreviewDefault(legacyView.graphPreviewOpen);
      const seedEpoch = projectEpochRef.current;
      setState({ ...normalizeWorkspaceMessages(res.workspace, 0), stage: finalStage });
      try {
        const listed = await listProjects();
        if (seedEpoch === projectEpochRef.current) {
          setProjects(listed.projects);
        }
      } catch {
        if (seedEpoch === projectEpochRef.current) {
          setProjects((prev) => [
            { ...res.project, isActive: true },
            ...prev.filter((p) => p.id !== res.project.id).map((p) => ({ ...p, isActive: false })),
          ]);
        }
      }
      markProjectWorkbenchEnteredInSession();
      setPostCoverView('workbench');
    } catch {
      setProjectError(locale === 'en' ? 'Could not load the sample. Please try again.' : '示例加载失败，请重试。');
    } finally {
      setProjectBusy(false);
    }
  };

  const handleRequestDeleteProject = (projectId: string) => {
    if (projectBusy) return;
    const target =
      displayProjects.find((p) => p.id === projectId) ??
      projects.find((p) => p.id === projectId);
    setPendingDeleteProject({
      id: projectId,
      title: target?.title ?? projectId,
    });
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
      setSynthesisGraphPreviewDefault(false);
      if (remaining.length === 0) {
        transitionActiveProject(null);
        syncProjectUrlParam(null);
        setProjects([]);
        markProjectHubEnteredInSession();
        setPostCoverView('hub');
        return;
      }
      const nextActive = remaining.find((p) => p.isActive) ?? remaining[0]!;
      const saved = offlineProjects.current.get(nextActive.id);
      transitionActiveProject(saved ? nextActive.id : null);
      syncProjectUrlParam(saved ? nextActive.id : null, saved?.stage);
      if (saved) setState(saved);
      setProjects(remaining.map((p) => ({ ...p, isActive: p.id === nextActive.id })));
      return;
    }

    setProjectBusy(true);
    try {
      const res = await deleteProject(projectId);
      setPendingDeleteProject(null);
      if (!res.activeProjectId || !res.workspace) {
        transitionActiveProject(null);
        syncProjectUrlParam(null);
        setSynthesisGraphPreviewDefault(false);
        setProjects([]);
        markProjectHubEnteredInSession();
        setPostCoverView('hub');
        return;
      }
      transitionActiveProject(res.activeProjectId);
      const legacyView = resolveLegacySynthesisViewState(
        res.workspace.stage,
        res.workspace as unknown as Record<string, unknown>,
      );
      const finalStage = legacyView.stage;
      syncProjectUrlParam(res.activeProjectId, finalStage);
      setSynthesisGraphPreviewDefault(legacyView.graphPreviewOpen);
      const deleteEpoch = projectEpochRef.current;
      setState({ ...normalizeWorkspaceMessages(res.workspace, 0), stage: finalStage });
      try {
        const listed = await listProjects();
        if (deleteEpoch === projectEpochRef.current) {
          setProjects(listed.projects);
        }
      } catch {
        if (deleteEpoch === projectEpochRef.current) {
          setProjects((prev) =>
            prev
              .filter((p) => p.id !== projectId)
              .map((p) => ({ ...p, isActive: p.id === res.activeProjectId })),
          );
        }
      }
    } catch {
      setPendingDeleteProject({ ...target, failed: true });
    } finally {
      setProjectBusy(false);
    }
  };

  const offlineSnapshot = (projectId: string): string => {
    const saved = offlineProjects.current.get(projectId);
    if (!saved || saved.projectId !== projectId) throw new Error('Unknown offline project');
    const project = projects.find((item) => item.id === projectId);
    return JSON.stringify({ project, workspace: saved });
  };

  const handleToggleProjectVisibility = async (
    projectId: string,
    nextVisibility: 'private' | 'team',
  ) => {
    setProjectError(null);
    setProjectBusy(true);
    try {
      const res = await updateProjectVisibility(projectId, nextVisibility);
      setProjects((prev) =>
        prev.map((p) => (p.id === projectId ? { ...p, ...res.project } : p)),
      );
    } catch (err) {
      setProjectError(
        err instanceof Error ? err.message : 'Failed to update project visibility.',
      );
    } finally {
      setProjectBusy(false);
    }
  };

  const handleExportProject = async (projectId?: string) => {
    const targetId = projectId || activeProjectIdRef.current;
    if (!targetId) return;
    setProjectError(null);
    try {
      if (offlineMode) {
        triggerBrowserDownload(
          offlineSnapshot(targetId),
          `${targetId}-snapshot.json`,
          'application/json;charset=utf-8',
        );
      } else {
        await downloadProjectExport(targetId);
      }
    } catch {
      setProjectError(locale === 'en'
        ? 'Could not export the project. No backup was downloaded.'
        : '项目导出失败，未下载备份。');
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

  const handleRestoreProjectBackup = async (
    req: ImportProjectRequest,
  ): Promise<void> => {
    if (!backendConnected) {
      throw new Error(
        locale === 'en'
          ? 'Restoring a project backup requires the local service.'
          : '恢复项目备份需要连接本地服务。',
      );
    }

    const res = await importProjectBackup(req);
    invalidateInFlightProjectRequests();
    setGraphFocusRequest(null);
    transitionActiveProject(res.project.id);

    const legacyView = resolveLegacySynthesisViewState(
      res.workspace.stage,
      res.workspace as unknown as Record<string, unknown>,
    );
    const finalStage = legacyView.stage;
    syncProjectUrlParam(res.project.id, finalStage);
    setSynthesisGraphPreviewDefault(legacyView.graphPreviewOpen);

    const hydrated = normalizeWorkspaceMessages(res.workspace, 0);
    const restoreEpoch = projectEpochRef.current;
    const missingBlobSources =
      res.missingBlobSources ?? res.summary.missingBlobSources ?? [];
    restoredKnownSourceIdsRef.current = new Set(
      hydrated.sources.map((s) => s.id),
    );
    setRestoredMissingBlobInfo(
      missingBlobSources.length > 0
        ? { projectId: res.project.id, sources: missingBlobSources }
        : null,
    );
    setDismissedMissingBlobBannerKey(null);
    setState({ ...hydrated, stage: finalStage });

    try {
      const listed = await listProjects();
      if (restoreEpoch === projectEpochRef.current) {
        setProjects(listed.projects);
      }
    } catch {
      if (restoreEpoch === projectEpochRef.current) {
        setProjects((prev) => [
          { ...res.project, isActive: true },
          ...prev
            .filter((p) => p.id !== res.project.id)
            .map((p) => ({ ...p, isActive: false })),
        ]);
      }
    }

    markProjectWorkbenchEnteredInSession();
    setPostCoverView('workbench');
    setDriveModalOpen(false);

    const missingCount = res.summary.missingBlobSourceCount;
    showRecentPageUpdate({
      stage: finalStage,
      summary:
        locale === 'en'
          ? missingCount > 0
            ? `Restored "${res.project.title}" (${res.summary.sourceCount} sources, ${res.summary.sliceCount} excerpts; ${missingCount} media file(s) need re-upload)`
            : `Restored "${res.project.title}" (${res.summary.sourceCount} sources, ${res.summary.sliceCount} excerpts)`
          : missingCount > 0
            ? `已恢复项目「${res.project.title}」（${res.summary.sourceCount} 份资料 · ${res.summary.sliceCount} 条摘录；其中 ${missingCount} 份原始附件需按需重传）`
            : `已恢复项目「${res.project.title}」（${res.summary.sourceCount} 份资料 · ${res.summary.sliceCount} 条摘录）`,
    });
  };

  // --- Stage 01 Multimodal Upload, Presets & Curation Sync (F18) ---
  const handleUploadSourceFile = async (file: File, customTitle?: string) => {
    if (!backendConnected) {
      throw new Error(locale === 'en'
        ? 'File import requires the local service. Paste a note to work offline.'
        : '文件导入需要连接本地服务。离线时可改用粘贴笔记。');
    }
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    curationReqSeqRef.current += 1;
    let res;
    try {
      res = await uploadSourceFile(reqProjectId, file, customTitle);
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return;
      }
      throw err;
    }
    if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
      return;
    }
    curationReqSeqRef.current += 1;
    const hydratedBase = normalizeWorkspaceMessages(res.workspace, state.seq);
    const resetHydrated: StudioState = {
      ...hydratedBase,
      sourceFilterId: null,
      curateModalityFilter: null,
      curateContentCategoryFilter: null,
      curateSignalFilterId: null,
      activeSliceTheme: 'all',
      activeThemeSlug: 'all',
      sources: hydratedBase.sources.map((src) => ({ ...src, included: true })),
      slices: hydratedBase.slices.map((sl) => ({ ...sl, focused: true })),
      stage: 'sources',
      highlightedSliceId:
        res.slices[0]?.id ?? hydratedBase.highlightedSliceId ?? null,
    };
    setState((prev) => ({
      ...resetHydrated,
      seq: computeMonotonicSeq(
        prev.seq,
        resetHydrated.seq,
        resetHydrated.agentMessages,
      ),
      sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
      addSourceModalOpen: false,
    }));
    syncProjectUrlParam(reqProjectId, 'sources');
    syncSummaryFromWorkspace(resetHydrated);
    showRecentPageUpdate({
      stage: 'sources',
      summary:
        locale === 'en'
          ? `Extracted "${res.source.title}" into ${res.slices.length} excerpts`
          : `已从「${res.source.title}」提取 ${res.slices.length} 条摘录`,
    });
  };

  const handleResliceSource = async (sourceId: string) => {
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || reslicingSourceId || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    setReslicingSourceId(sourceId);
    try {
      const res = await resliceSource(reqProjectId, sourceId);
      if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
        return;
      }
      curationReqSeqRef.current += 1;
      const hydrated = normalizeWorkspaceMessages(res.workspace, state.seq);
      setState((prev) => ({
        ...hydrated,
        seq: computeMonotonicSeq(prev.seq, hydrated.seq, hydrated.agentMessages),
        sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
        sourceFilterId: prev.sourceFilterId,
        stage: 'sources',
        highlightedSliceId:
          res.slices[0]?.id ?? hydrated.highlightedSliceId ?? null,
      }));
      syncProjectUrlParam(reqProjectId, 'sources');
      syncSummaryFromWorkspace(hydrated);
      showRecentPageUpdate({
        stage: 'sources',
        summary:
          locale === 'en'
            ? `Re-extracted "${res.source.title}" (${res.slices.length} excerpts)`
            : `已重新提取「${res.source.title}」（共 ${res.slices.length} 条摘录）`,
      });
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return;
      }
      if (isModelNotConfiguredError(err)) {
        handleRequireModelSetup({
          requiredSlot: err.requiredSlot,
          message: err.message,
          modelStatus: err.modelStatus,
        });
      }
    } finally {
      setReslicingSourceId((curr) => (curr === sourceId ? null : curr));
    }
  };

  const handleRebindSourceBlob = async (sourceId: string, file: File) => {
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    if (!backendConnected) {
      setRebindError(
        locale === 'en'
          ? 'Re-uploading attachments requires the local service.'
          : '重新绑定原始附件需要连接本地服务。',
      );
      return;
    }
    const reqEpoch = projectEpochRef.current;
    setRebindingSourceId(sourceId);
    setRebindError(null);
    try {
      const res = await rebindSourceBlob(reqProjectId, sourceId, file);
      if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
        return;
      }
      curationReqSeqRef.current += 1;
      setState((prev) =>
        mergeWorkspacePreservingUi(prev, res.workspace, prev.stage),
      );
      setRestoredMissingBlobInfo(
        res.missingBlobSources.length > 0
          ? { projectId: reqProjectId, sources: res.missingBlobSources }
          : null,
      );
      syncSummaryFromWorkspace(res.workspace);
      showRecentPageUpdate({
        stage: stageRef.current,
        summary:
          locale === 'en'
            ? `Re-uploaded attachment for "${res.source.title}"`
            : `已为「${res.source.title}」重新绑定原始附件`,
      });
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return;
      }
      setRebindError(
        err instanceof Error && err.message.trim()
          ? err.message
          : locale === 'en'
            ? 'Failed to re-upload attachment.'
            : '重新上传附件失败。',
      );
    } finally {
      if (projectEpochRef.current === reqEpoch) {
        setRebindingSourceId((curr) => (curr === sourceId ? null : curr));
      }
    }
  };

  const handleRequireModelSetup = (info: ModelSetupRedirectInfo) => {
    if (info.modelStatus) {
      setModelStatus(info.modelStatus);
    }
    setSetupRequiredSlot(info.requiredSlot);
    modelSetupEdited.current = false;
    setModelSetupOpen(false);
    setPluginModalInitialMode(undefined);
    setPluginModalInitialHostId(undefined);
    setPluginModalOpen(true);
    setState((prev) => ({
      ...prev,
      addSourceModalOpen: false,
    }));
  };

  const handleAddPresetSource = async (presetId: string) => {
    if (!backendConnected) {
      const next = addPresetSource(state, presetId, {
        stayOnStage: state.stage === 'studio',
      });
      setState(next);
      syncSummaryFromWorkspace(next);
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, next.stage);
      }
      return;
    }

    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    curationReqSeqRef.current += 1;
    const res = await ingestSourcePreset(reqProjectId, presetId);
    if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
      return;
    }
    curationReqSeqRef.current += 1;
    const hydrated = normalizeWorkspaceMessages(res.workspace, state.seq);
    setState((prev) => ({
      ...hydrated,
      seq: computeMonotonicSeq(prev.seq, hydrated.seq, hydrated.agentMessages),
      sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
      addSourceModalOpen: false,
    }));
    syncProjectUrlParam(reqProjectId, hydrated.stage);
    syncSummaryFromWorkspace(hydrated);
  };

  const handleAddCustomNoteSource = async (
    title: string,
    modality: SourceModality,
    content: string,
  ): Promise<string | null> => {
    if (!title.trim() || !content.trim()) {
      return locale === 'en'
        ? 'Please fill in both the source title and body excerpt.'
        : '请同时填写资料标题和正文摘录内容。';
    }

    if (!backendConnected) {
      const res = addCustomNoteSource(state, title, modality, content);
      if (!res.error) {
        const resetLocal: StudioState = {
          ...res.state,
          sourceFilterId: null,
          curateModalityFilter: null,
          curateContentCategoryFilter: null,
          curateSignalFilterId: null,
          activeSliceTheme: 'all',
          activeThemeSlug: 'all',
          sources: res.state.sources.map((src) => ({ ...src, included: true })),
          slices: res.state.slices.map((sl) => ({ ...sl, focused: true })),
          stage: 'sources',
        };
        setState(resetLocal);
        syncSummaryFromWorkspace(resetLocal);
        if (activeProjectIdRef.current) {
          syncProjectUrlParam(activeProjectIdRef.current, 'sources');
        }
      }
      return res.error;
    }

    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return null;
    curationReqSeqRef.current += 1;
    try {
      const res = await createSourceNote(reqProjectId, {
        title: title.trim(),
        modality,
        content: content.trim(),
      });
      if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
        return null;
      }
      curationReqSeqRef.current += 1;
      const hydratedBase = normalizeWorkspaceMessages(res.workspace, state.seq);
      const resetHydrated: StudioState = {
        ...hydratedBase,
        sourceFilterId: null,
        curateModalityFilter: null,
        curateContentCategoryFilter: null,
        curateSignalFilterId: null,
        activeSliceTheme: 'all',
        activeThemeSlug: 'all',
        sources: hydratedBase.sources.map((src) => ({ ...src, included: true })),
        slices: hydratedBase.slices.map((sl) => ({ ...sl, focused: true })),
        stage: 'sources',
        highlightedSliceId:
          res.slices[0]?.id ?? hydratedBase.highlightedSliceId ?? null,
      };
      setState((prev) => ({
        ...resetHydrated,
        seq: computeMonotonicSeq(
          prev.seq,
          resetHydrated.seq,
          resetHydrated.agentMessages,
        ),
        sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
        addSourceModalOpen: false,
      }));
      syncProjectUrlParam(reqProjectId, 'sources');
      syncSummaryFromWorkspace(resetHydrated);
      showRecentPageUpdate({
        stage: 'sources',
        summary:
          locale === 'en'
            ? `Added "${res.source.title}" (${res.slices.length} excerpts)`
            : `已添加「${res.source.title}」（${res.slices.length} 条摘录）`,
      });
      return null;
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return null;
      }
      if (isModelNotConfiguredError(err)) {
        handleRequireModelSetup({
          requiredSlot: err.requiredSlot,
          message: err.message,
          modelStatus: err.modelStatus,
        });
        return null;
      }
      return err instanceof Error
        ? err.message
        : locale === 'en'
          ? 'Failed to save note source.'
          : '保存文本资料失败。';
    }
  };

  // --- Stage 03 Deterministic One-Click Knowledge Graph Build ---
  const handleBuildKnowledgeGraph = async (
    mode: 'full' | 'incremental' = 'full',
  ) => {
    if (buildingGraph) return;
    if (!backendConnected) {
      setBuildGraphError(
        locale === 'en'
          ? 'Backend server is not connected. Start the local server to build the knowledge graph.'
          : '后端服务尚未连接，请启动本地服务后再构建知识图谱。',
      );
      return;
    }

    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    if (!reqProjectId) return;
    setBuildingGraph(true);
    setBuildGraphError(null);
    setBuildGraphNotice(null);

    try {
      const res = await buildKnowledgeGraph(reqProjectId, {
        mode,
        runEpistemicAudit: true,
      });
      if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
        return;
      }
      curationReqSeqRef.current += 1;
      lensReqSeqRef.current += 1;
      const hydrated = normalizeWorkspaceMessages(res.workspace, state.seq);
      const studioWorkspace: StudioState = { ...hydrated, stage: 'studio' };
      setState((prev) =>
        mergeWorkspacePreservingUi(prev, res.workspace, 'studio'),
      );
      syncProjectUrlParam(reqProjectId, 'studio');
      syncSummaryFromWorkspace(studioWorkspace);

      const builtGraph = deriveKnowledgeGraph(studioWorkspace, true);
      const summary =
        locale === 'en'
          ? `Built knowledge graph (${builtGraph.nodes.length} ${builtGraph.nodes.length === 1 ? 'entity' : 'entities'} · ${builtGraph.edges.length} ${builtGraph.edges.length === 1 ? 'relation' : 'relations'})`
          : `知识图谱构建完成（${builtGraph.nodes.length} 个实体 · ${builtGraph.edges.length} 条关联）`;
      if (res.partialSuccess && res.warnings && res.warnings.length > 0) {
        setBuildGraphNotice(`${summary} · ${res.warnings[0]}`);
      } else {
        setBuildGraphNotice(summary);
      }
      showRecentPageUpdate({ stage: 'studio', summary });
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return;
      }
      if (isModelNotConfiguredError(err)) {
        handleRequireModelSetup({
          requiredSlot: err.requiredSlot,
          message: err.message,
          modelStatus: err.modelStatus,
        });
      }
      setBuildGraphError(
        err instanceof Error
          ? err.message
          : locale === 'en'
            ? 'Failed to build knowledge graph.'
            : '构建知识图谱失败。',
      );
    } finally {
      if (projectEpochRef.current === reqEpoch) {
        setBuildingGraph(false);
      }
    }
  };

  const handleUpdateFilters = (patch: CurateFilterPatch) => {
    const normalizedPatch: CurateFilterPatch =
      state.isCase04Seed !== false && patch.signalFilterId !== undefined
        ? {
            ...patch,
            signalFilterId: toCanonicalCase04SignalId(patch.signalFilterId) ?? null,
          }
        : patch;
    setState((prev) => applyCurateFilters(prev, normalizedPatch));
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, {
      ...(normalizedPatch.sourceFilterId !== undefined
        ? { sourceFilterId: normalizedPatch.sourceFilterId }
        : {}),
      ...(normalizedPatch.modalityFilter !== undefined
        ? { modalityFilter: normalizedPatch.modalityFilter }
        : {}),
      ...(normalizedPatch.contentCategoryFilter !== undefined
        ? { contentCategoryFilter: normalizedPatch.contentCategoryFilter }
        : {}),
      ...(normalizedPatch.signalFilterId !== undefined
        ? { signalFilterId: normalizedPatch.signalFilterId }
        : {}),
      ...(normalizedPatch.themeFilter !== undefined
        ? { themeFilter: normalizedPatch.themeFilter }
        : {}),
    })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleResetFilters = () => {
    setState((prev) => focusAllSources(resetCurateFilters(prev), true));
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, { resetFilters: true, focusAll: true })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleToggleSliceFocus = (sliceId: string) => {
    setState((prev) => toggleSliceFocus(prev, sliceId));
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, { toggleSliceId: sliceId })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleToggleSourceInclusion = (sourceId: string) => {
    setState((prev) => toggleSourceInclusion(prev, sourceId));
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, { toggleSourceId: sourceId })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  // --- Stage 02 Lens Switch & Cold-Start Induction (F19) ---
  const handleApplyLens = (lensId: OntologyLensId | string) => {
    setState((prev) => applyOntologyLens(prev, lensId));
    const reqProjectId = activeProjectIdRef.current;
    if (!backendConnected || !reqProjectId) return;
    const reqEpoch = projectEpochRef.current;
    const seq = ++lensReqSeqRef.current;
    void switchOntologyLens(reqProjectId, lensId)
      .then((res) => {
        if (
          seq !== lensReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleInduceLenses = () => {
    handleSendSidekickMessage(
      locale === 'en'
        ? 'Induce analytical lenses from focused slices'
        : '从聚焦切片归纳研究透镜',
      {
        kind: 'induce_lenses',
      },
    );
  };

  const handleRewriteArtifactSection = (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    instruction: string,
  ) => {
    const secTitle =
      artifact.sections[sectionIndex]?.heading ??
      (locale === 'en' ? `Section ${sectionIndex + 1}` : `第 ${sectionIndex + 1} 节`);
    handleSendSidekickMessage(
      locale === 'en'
        ? `Rewrite "${secTitle}" in "${artifact.title}": ${instruction}`
        : `改写「${artifact.title}」的「${secTitle}」章节：${instruction}`,
      {
        kind: 'synthesize_artifact',
        artifactKind: artifact.kind,
        parentArtifactId: artifact.id ?? null,
        targetSectionIndex: sectionIndex,
      },
    );
  };

  const handleOpenModelSetup = () => {
    modelSetupEdited.current = false;
    setPluginModalOpen(false);
    setSetupRequiredSlot(null);
    setModelSetupInitialChannel(undefined);
    setModelSetupFocusTarget(null);
    setModelSetupOpen(true);
  };

  const handleEnterFromCover = () => {
    markProjectHubEnteredInSession();
    setGraphFocusRequest(null);
    setPostCoverView('hub');
    setShowCover(false);
  };

  const handleReturnToCover = () => {
    resetCoverInSession();
    modelSetupEdited.current = false;
    syncProjectUrlParam(null);
    setModelSetupOpen(false);
    setModelSetupInitialChannel(undefined);
    setModelSetupFocusTarget(null);
    setPluginModalOpen(false);
    setPluginModalInitialMode(undefined);
    setPluginModalInitialHostId(undefined);
    setDriveModalOpen(false);
    setPendingDeleteProject(null);
    setSetupRequiredSlot(null);
    setState((prev) =>
      prev.addSourceModalOpen ? { ...prev, addSourceModalOpen: false } : prev,
    );
    setPostCoverView('hub');
    setShowCover(true);
  };

  const handleReturnToHub = () => {
    modelSetupEdited.current = false;
    syncProjectUrlParam(null);
    setModelSetupOpen(false);
    setModelSetupInitialChannel(undefined);
    setModelSetupFocusTarget(null);
    setPluginModalOpen(false);
    setPluginModalInitialMode(undefined);
    setPluginModalInitialHostId(undefined);
    setDriveModalOpen(false);
    setPendingDeleteProject(null);
    setSetupRequiredSlot(null);
    setState((prev) =>
      prev.addSourceModalOpen ? { ...prev, addSourceModalOpen: false } : prev,
    );
    markProjectHubEnteredInSession();
    setPostCoverView('hub');
    if (backendConnected) {
      const hubEpoch = projectEpochRef.current;
      void listProjects()
        .then((listed) => {
          if (hubEpoch === projectEpochRef.current) {
            setProjects(listed.projects);
          }
        })
        .catch(() => {});
    }
  };

  const handleAgentAction = (act: AgentActionChip) => {
    if (act.actionType === 'open_model_setup') {
      handleOpenModelSetup();
      return;
    }

    if (act.actionType === 'induce_lenses') {
      setState((prev) => ({ ...prev, stage: 'ontology' }));
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'ontology');
      }
      handleSendSidekickMessage(
        locale === 'en'
          ? 'Induce analytical lenses from focused slices'
          : '从聚焦切片归纳研究透镜',
        {
          kind: 'induce_lenses',
        },
      );
      return;
    }

    if (act.actionType === 'generate_artifact') {
      const kind = (act.payload || 'framework') as DeliverableKind;
      const promptByKind: Record<DeliverableKind, string> =
        locale === 'en'
          ? {
              framework: 'Draft a grounded research framework from the current knowledge graph',
              design: 'Draft a grounded design brief from the current knowledge graph',
              contradictions: 'Draft a contradiction and blindspot audit from the current knowledge graph',
              timeline: 'Generate a chronological evidence timeline from the current knowledge graph',
              custom:
                state.customSynthesisPrompt ||
                'Summarize core grounded findings from the current knowledge graph',
            }
          : {
              framework: '基于当前知识图谱起草一份研究框架',
              design: '基于当前知识图谱起草一份设计简报',
              contradictions: '基于当前知识图谱起草一份张力与证据盲区报告',
              timeline: '基于当前知识图谱生成按时间顺序排列的事件时间线',
              custom:
                state.customSynthesisPrompt ||
                '基于当前知识图谱总结核心研究发现',
            };
      handleSendSidekickMessage(
        promptByKind[kind] ?? promptByKind.custom,
        {
          kind: 'synthesize_artifact',
          artifactKind: kind,
        },
      );
      return;
    }

    if (act.actionType === 'focus_theme') {
      setState((prev) => {
        const next =
          act.payload === 'all'
            ? resetCurateFilters(prev)
            : applySliceFocusCluster(prev, act.payload as SliceFocusThemeId);
        return {
          ...next,
          stage: 'sources',
          sourcesSubPage: 'curation',
        };
      });
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'sources');
      }
      const reqProjectId = activeProjectIdRef.current;
      if (backendConnected && reqProjectId) {
        const reqEpoch = projectEpochRef.current;
        const seq = ++curationReqSeqRef.current;
        void patchCuration(
          reqProjectId,
          act.payload === 'all'
            ? { resetFilters: true, focusAll: true }
            : { themeFilter: act.payload },
        )
          .then((res) => {
            if (
              seq !== curationReqSeqRef.current ||
              isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
            ) {
              return;
            }
            setState((prev) =>
              mergeWorkspacePreservingUi(prev, res.workspace),
            );
          })
          .catch(() => {});
      }
      return;
    }

    if (act.actionType === 'apply_lens') {
      setState((prev) => ({
        ...applyOntologyLens(prev, act.payload),
        stage: 'ontology',
      }));
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'ontology');
      }
      const reqProjectId = activeProjectIdRef.current;
      if (backendConnected && reqProjectId) {
        const reqEpoch = projectEpochRef.current;
        const seq = ++lensReqSeqRef.current;
        void switchOntologyLens(reqProjectId, act.payload)
          .then((res) => {
            if (
              seq !== lensReqSeqRef.current ||
              isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
            ) {
              return;
            }
            setState((prev) =>
              mergeWorkspacePreservingUi(prev, res.workspace),
            );
          })
          .catch(() => {});
      }
      return;
    }

    if (act.actionType === 'goto_stage') {
      const targetStage = normalizeWorkspaceStage(act.payload);
      setState((prev) => ({
        ...prev,
        stage: targetStage,
      }));
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, targetStage);
      }
      return;
    }

    if (act.actionType === 'inspect_slice') {
      const targetSlice = state.slices.find((sl) => sl.id === act.payload);
      const canJump = Boolean(
        targetSlice && state.sources.some((s) => s.id === targetSlice.sourceId),
      );
      setState((prev) => ({
        ...jumpToCuratedSlice(prev, act.payload),
        agentDrawerOpen: false,
      }));
      if (canJump && activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'sources');
      }
      return;
    }

    if (act.actionType === 'inspect_source') {
      setState((prev) => ({
        ...applyCurateFilters(prev, {
          sourceFilterId: act.payload,
          modalityFilter: null,
          signalFilterId: null,
          themeFilter: 'all',
        }),
        stage: 'sources',
      }));
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'sources');
      }
      return;
    }

    if (act.actionType === 'approve_lead') {
      setState((prev) => {
        const next =
          act.payload === 'all'
            ? approveAllHighStakesLeads(prev)
            : approveGraphLead(prev, act.payload);
        return {
          ...next,
          stage: 'studio',
        };
      });
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'studio');
      }
      return;
    }

    if (act.actionType === 'open_add_source') {
      setState((prev) => {
        if (act.payload === 'modal') {
          return { ...prev, addSourceModalOpen: true };
        }
        return addPresetSource(prev, act.payload, { stayOnStage: true });
      });
    }
  };

  const handleGapAction = (gap: EvidenceGapAction) => {
    if (gap.actionType === 'ingest_preset') {
      const reqEpoch = projectEpochRef.current;
      const reqProjectId = activeProjectIdRef.current;
      if (!reqProjectId) return;
      const reqStage = state.stage;
      void handleAddPresetSource(gap.payload)
        .then(() => {
          if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
          showRecentPageUpdate({
            stage: reqStage,
            summary: locale === 'en' ? `Added ${gap.label}` : `已添加 ${gap.label}`,
          });
        })
        .catch(() => {});
      return;
    }

    if (gap.actionType === 'review_lead') {
      setState((prev) => ({
        ...prev,
        stage: 'studio',
        selectedGraphItemId: gap.payload,
        graphCanvasFilter: null,
        agentDrawerOpen: false,
      }));
      if (activeProjectIdRef.current) {
        syncProjectUrlParam(activeProjectIdRef.current, 'studio');
      }
      return;
    }

    if (gap.actionType === 'open_add_source') {
      setState((prev) => ({ ...prev, addSourceModalOpen: true }));
    }
  };

  const handleInspectSlice = (sliceId: string) => {
    setState((prev) => {
      const target = prev.slices.find((s) => s.id === sliceId);
      const resetNeeded =
        target &&
        (prev.sourceFilterId !== null && prev.sourceFilterId !== target.sourceId) ||
        prev.curateContentCategoryFilter !== null ||
        prev.curateModalityFilter !== null ||
        prev.curateSignalFilterId !== null;
      return {
        ...prev,
        ...(resetNeeded
          ? {
              sourceFilterId: null,
              curateModalityFilter: null,
              curateContentCategoryFilter: null,
              curateSignalFilterId: null,
              activeSliceTheme: 'all',
              activeThemeSlug: 'all',
              slices: prev.slices.map((s) => ({ ...s, focused: true })),
            }
          : {}),
        stage: 'sources',
        highlightedSliceId: sliceId,
      };
    });
    if (activeProjectIdRef.current) {
      syncProjectUrlParam(activeProjectIdRef.current, 'sources');
    }
  };

  const handleRequestSectionRefinement = (
    art: GeneratedArtifact,
    sectionIndex: number,
    sectionHeading: string,
  ) => {
    const promptText = buildSectionRefinementPrompt(
      art.title,
      sectionIndex,
      sectionHeading,
      locale,
    );
    setSidekickPrefill({ id: Date.now(), text: promptText });
    setState((prev) => ({ ...prev, agentDrawerOpen: true }));
  };

  const handleTraceGraphItemFromSynthesis = (itemId: string) => {
    const matchedNode = previewGraph.nodes.find((n) => n.id === itemId);
    const matchedEdge = matchedNode
      ? null
      : (previewGraph.edges.find((e) => e.id === itemId) ?? null);
    const focusNodeId = matchedNode
      ? matchedNode.id
      : matchedEdge
        ? matchedEdge.fromNodeId
        : null;
    if (focusNodeId) {
      setGraphFocusRequest({
        seq: Date.now(),
        nodeId: focusNodeId,
        hops: 1,
      });
    }
    setState((prev) => ({
      ...prev,
      stage: 'studio',
      selectedGraphItemId: itemId,
      graphCanvasFilter: null,
    }));
    if (activeProjectIdRef.current) {
      syncProjectUrlParam(activeProjectIdRef.current, 'studio');
    }
  };

  const workspace =
    activeProjectId !== null ? (
      <div
        key={activeProjectId}
        inert={backendConnected === null || showCover}
        className="min-h-dvh lg:h-dvh lg:overflow-hidden grid grid-cols-[minmax(0,1fr)] grid-rows-[52px_1fr] gap-0 p-0 bg-[var(--bg)] text-[var(--ink)]"
      >
        <a
          href="#main-stage"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-[6px] focus:bg-[var(--surface)] focus:text-[var(--accent-text)] focus:border focus:border-[var(--accent)] text-sm font-medium"
        >
          {locale === 'en' ? 'Skip to main workspace' : '跳转到主工作区'}
        </a>

        <TopNav
          stage={displayState.stage}
          projects={displayProjects}
          activeProjectId={activeProjectId}
          activeProjectTitle={displayState.projectTitle ?? displayState.caseDossierTitle}
          projectBusy={projectBusy}
          onSelectProject={handleSelectProject}
          onCreateProject={handleCreateProject}
          onDeleteProject={handleRequestDeleteProject}
          onExportProject={handleExportProject}
          onExportReport={report.activeArtifact ? handleExportReport : undefined}
          onSelectStage={(stage) => {
            setGraphFocusRequest(null);
            setState((prev) => ({ ...prev, stage }));
            if (activeProjectIdRef.current) {
              syncProjectUrlParam(activeProjectIdRef.current, stage);
            }
          }}
          offline={offlineMode}
          modelConfigured={
            offlineMode ? false : Boolean(modelStatus?.configured)
          }
          modelStatus={offlineMode ? null : modelStatus}
          onOpenModelSetup={handleOpenModelSetup}
          onOpenPluginConnect={handleOpenModelSetup}
          driveConnected={driveConnected}
          onOpenGoogleDrive={() => setDriveModalOpen(true)}
          onOpenAddSource={() =>
            setState((prev) => ({ ...prev, addSourceModalOpen: true }))
          }
          sidekickDockOpen={displayState.agentDrawerOpen}
          onToggleSidekickDock={() =>
            setState((prev) => ({
              ...prev,
              agentDrawerOpen: !prev.agentDrawerOpen,
            }))
          }
          onReturnToCover={handleReturnToCover}
          onReturnToHub={handleReturnToHub}
        />

      {/* Row 2: Flex Main Workspace (flex-1 min-w-0) + Collapsible Fixed Right Sidekick Dock */}
      <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden pb-[54px] md:pb-0">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {showMissingBlobBanner && (
            <MissingBlobRestoreBanner
              missingSources={activeMissingBlobSources}
              locale={locale}
              rebindingSourceId={rebindingSourceId}
              rebindError={rebindError}
              onRebindSource={(sourceId, file) =>
                void handleRebindSourceBlob(sourceId, file)
              }
              onDismiss={() =>
                setDismissedMissingBlobBannerKey(missingBlobBannerKey)
              }
            />
          )}
          {displayState.stage === 'sources' ? (
            /* Stage 01: Equal-Height Seamless Left Rail + Video 1 Breadcrumb Drill-Down Canvas */
            <div className="w-full min-w-0 px-0 py-0 lg:min-h-0 lg:flex-1 lg:overflow-hidden flex flex-col lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:items-stretch gap-0">
              <EvidenceLocker
                sources={displayState.sources}
                slices={displayState.slices}
                sourceFilterId={displayState.sourceFilterId}
                collapsed={displayState.sourcesSidebarCollapsed}
                reslicingSourceId={reslicingSourceId}
                onResliceSource={(sourceId) => void handleResliceSource(sourceId)}
                onSelectSourceFilter={(sourceId) =>
                  handleUpdateFilters({ sourceFilterId: sourceId })
                }
                onToggleCollapsed={() =>
                  setState((prev) => ({
                    ...prev,
                    sourcesSidebarCollapsed: !prev.sourcesSidebarCollapsed,
                  }))
                }
              />

              <main
                id="main-stage"
                role="tabpanel"
                tabIndex={-1}
                className="min-w-0 flex-1 lg:h-full lg:min-h-0 flex flex-col lg:overflow-hidden focus:outline-none"
              >
                <SourcesStage
                  projectId={activeProjectId}
                  sources={displayState.sources}
                  slices={displayState.slices}
                  highlightedSliceId={displayState.highlightedSliceId}
                  sourceFilterId={displayState.sourceFilterId}
                  modalityFilter={displayState.curateModalityFilter}
                  contentCategoryFilter={
                    displayState.curateContentCategoryFilter ?? null
                  }
                  signalFilterId={displayState.curateSignalFilterId}
                  activeSliceTheme={displayState.activeSliceTheme}
                  activeThemeSlug={displayState.activeThemeSlug}
                  projectThemes={displayState.projectThemes}
                  reslicingSourceId={reslicingSourceId}
                  onResliceSource={(sourceId) => void handleResliceSource(sourceId)}
                  onUpdateFilters={handleUpdateFilters}
                  onResetFilters={handleResetFilters}
                  onToggleSliceFocus={handleToggleSliceFocus}
                  onToggleSourceInclusion={handleToggleSourceInclusion}
                />
              </main>
            </div>
          ) : (
            /* Stages 02, 03 & 04: Unified Full-Height Seamless Sheet & Biro Workspace */
            <div className="w-full min-w-0 px-0 py-0 flex-1 min-h-0 overflow-y-auto lg:overflow-hidden fn-scroll flex flex-col">
              <main
                id="main-stage"
                role="tabpanel"
                tabIndex={-1}
                className="min-w-0 flex-1 lg:h-full min-h-0 flex flex-col focus:outline-none"
              >
                {displayState.stage === 'ontology' && (
                  <OntologyStage
                    coldStart={displayState.ontologyColdStart}
                    activeLens={displayState.activeLens}
                    activeLensId={displayState.activeLensId}
                    lenses={displayState.lenses}
                    isCase04Seed={displayState.isCase04Seed}
                    activeSliceTheme={displayState.activeSliceTheme}
                    activeThemeSlug={displayState.activeThemeSlug}
                    projectThemes={displayState.projectThemes}
                    focusedSliceCount={focusedSliceCount}
                    totalSliceCount={displayState.slices.length}
                    sources={displayState.sources}
                    slices={displayState.slices}
                    entityTypes={displayState.entityTypes}
                    relationTypes={displayState.relationTypes}
                    previewGraph={previewGraph}
                    mentions={displayState.mentions}
                    relations={displayState.relations}
                    canonicalNodes={displayState.canonicalNodes}
                    onInspectSlice={handleInspectSlice}
                    isInducing={Boolean(workingState && displayState.stage === 'ontology')}
                    onApplyLens={handleApplyLens}
                    onInduceLenses={handleInduceLenses}
                    onGotoCurate={() => {
                      setState((prev) => ({ ...prev, stage: 'sources' }));
                      if (activeProjectIdRef.current) {
                        syncProjectUrlParam(activeProjectIdRef.current, 'sources');
                      }
                    }}
                    onGotoGraph={(focusNodeId) => {
                      if (focusNodeId) {
                        setGraphFocusRequest({
                          seq: Date.now(),
                          nodeId: focusNodeId,
                          hops: 1,
                        });
                      }
                      setState((prev) => ({
                        ...prev,
                        stage: 'studio',
                        ...(focusNodeId
                          ? { selectedGraphItemId: focusNodeId }
                          : {}),
                      }));
                      if (activeProjectIdRef.current) {
                        syncProjectUrlParam(activeProjectIdRef.current, 'studio');
                      }
                    }}
                  />
                )}

                {displayState.stage === 'studio' && (
                  <GraphStudioStage
                    projectId={activeProjectId}
                    activeArtifactId={activeExportArtifact?.id ?? null}
                    artifact={activeExportArtifact}
                    artifactHistory={displayState.artifactHistory}
                    graph={previewGraph}
                    sources={displayState.sources}
                    slices={displayState.slices}
                    selectedItemId={displayState.selectedGraphItemId}
                    canvasFilter={displayState.graphCanvasFilter}
                    exportTitle={activeExportArtifact?.title ?? ''}
                    exportMarkdown={artifactMarkdown}
                    focusRequest={graphFocusRequest}
                    initialRolodexOpen={Boolean(graphFocusRequest)}
                    onSelectGraphItem={(id) =>
                      setState((prev) => ({ ...prev, selectedGraphItemId: id }))
                    }
                    onChangeCanvasFilter={(next) =>
                      setState((prev) => ({ ...prev, graphCanvasFilter: next }))
                    }
                    onInspectSlice={handleInspectSlice}
                    onOpenGoogleDrive={() => setDriveModalOpen(true)}
                    onBuildKnowledgeGraph={(mode) =>
                      void handleBuildKnowledgeGraph(mode)
                    }
                    buildingGraph={buildingGraph}
                    buildGraphError={buildGraphError}
                    buildGraphNotice={buildGraphNotice}
                  />
                )}

                {displayState.stage === 'synthesis' && (
                  <SynthesisReportWorkbench
                    projectId={activeProjectId}
                    artifact={report.activeArtifact}
                    selection={report}
                    onSelectVersion={setReportVersionKey}
                    graph={previewGraph}
                    slices={displayState.slices}
                    sources={displayState.sources}
                    exportTitle={activeExportArtifact?.title ?? ''}
                    exportMarkdown={artifactMarkdown}
                    defaultGraphPreviewOpen={synthesisGraphPreviewDefault}
                    onTraceGraphItem={handleTraceGraphItemFromSynthesis}
                    onInspectSlice={handleInspectSlice}
                    onRequestSectionRefinement={handleRequestSectionRefinement}
                    onOpenGoogleDrive={() => setDriveModalOpen(true)}
                    onGenerateReport={() =>
                      handleSendSidekickMessage(
                        locale === 'en'
                          ? 'Generate a traceable cross-source synthesis report grounded in the current knowledge graph and research excerpts.'
                          : '请基于当前知识图谱与研究摘录，生成可逐句溯源的跨资料综合研究报告。',
                      )
                    }
                  />
                )}
              </main>
            </div>
          )}
        </div>

        {/* Collapsible Fixed Right Sidekick Dock Across All 4 Stages */}
        <AgentRail
          projectId={activeProjectId}
          isCase04Seed={displayState.isCase04Seed}
          stage={displayState.stage}
          contextLabel={sidekickContextLabel}
          messages={displayState.agentMessages}
          graph={previewGraph}
          open={displayState.agentDrawerOpen}
          workingState={workingState}
          recentPageUpdate={recentPageUpdate}
          artifactHistory={displayState.artifactHistory}
          modelStatus={modelStatus}
          modelSetupOpen={false}
          setupRequiredSlot={setupRequiredSlot}
          prefillDraft={sidekickPrefill}
          onOpenReportWorkbench={(artifactId) => {
            setReportVersionKey(artifactId ?? null);
            setState((prev) => ({ ...prev, stage: 'synthesis' }));
            if (activeProjectIdRef.current) {
              syncProjectUrlParam(activeProjectIdRef.current, 'synthesis');
            }
          }}
          onOpenModelSetup={handleOpenModelSetup}
          onOpenPluginConnect={() => {
            modelSetupEdited.current = false;
            setModelSetupOpen(false);
            setModelSetupInitialChannel(undefined);
            setModelSetupFocusTarget(null);
            setPluginModalOpen(true);
          }}
          onCloseModelSetup={() => {
            modelSetupEdited.current = false;
            setModelSetupOpen(false);
            setSetupRequiredSlot(null);
            setModelSetupInitialChannel(undefined);
            setModelSetupFocusTarget(null);
          }}
          onModelStatusUpdated={(next) => {
            setModelStatus(next);
            if (next.configured) {
              setSetupRequiredSlot(null);
            }
          }}
          onRewriteArtifactSection={handleRewriteArtifactSection}
          onExportProjectJson={() => void handleExportProject(activeProjectId)}
          onToggleOpen={(nextOpen) =>
            setState((prev) => ({ ...prev, agentDrawerOpen: nextOpen }))
          }
          onSendMessage={(text) => handleSendSidekickMessage(text)}
          onTriggerAction={handleAgentAction}
          onTraceGraphItem={handleTraceGraphItemFromSynthesis}
          onTriggerGapAction={handleGapAction}
        />
      </div>

      <AddSourceModal
        open={displayState.addSourceModalOpen}
        existingSources={displayState.sources}
        projectId={activeProjectId}
        isCase04Seed={displayState.isCase04Seed}
        modelStatus={modelStatus}
        parserStatus={modelStatus?.parserService ?? null}
        onClose={() =>
          setState((prev) => ({ ...prev, addSourceModalOpen: false }))
        }
        onUploadFile={handleUploadSourceFile}
        onAddPreset={handleAddPresetSource}
        onAddCustom={handleAddCustomNoteSource}
        onRequireModelSetup={handleRequireModelSetup}
      />

      <GoogleDriveModal
        open={driveModalOpen}
        projectId={activeProjectId}
        projectTitle={
          displayState.projectTitle ??
          displayState.caseDossierTitle ??
          CASE_DOSSIER_TITLE
        }
        exportTitle={activeExportArtifact?.title ?? ''}
        exportMarkdown={artifactMarkdown}
        onClose={() => setDriveModalOpen(false)}
        onUploadFile={handleUploadSourceFile}
        onBuildProjectBackupJson={handleBuildProjectBackupJson}
        onRestoreProjectBackup={handleRestoreProjectBackup}
        onRequireModelSetup={handleRequireModelSetup}
      />

      <div className="sr-only" role="status" aria-live="polite">
        {formatCurationNotice(displayState.notice, locale)}
      </div>
    </div>
    ) : null;
  return (
    <LocaleProvider locale={locale} setLocale={setLocale}>
      {backendConnected === null && (
        <div
          role="status"
          className="fixed inset-0 z-50 grid place-items-center bg-[var(--bg)] text-[var(--ink-secondary)]"
        >
          {locale === 'en' ? 'Loading workspace…' : '正在加载工作台…'}
        </div>
      )}

      {projectError && !showCover && (
        <div role="alert" data-testid="project-error" className="fixed z-[60] bottom-6 left-1/2 -translate-x-1/2 flex items-center gap-3 rounded-[8px] border border-[var(--border)] bg-[var(--surface-elevated)] p-3 text-sm text-[var(--danger-text,var(--danger))] shadow-[var(--shadow-modal)]">
          {projectError}
          <button type="button" className="underline cursor-pointer" onClick={() => setProjectError(null)}>
            {locale === 'en' ? 'Dismiss' : '关闭'}
          </button>
        </div>
      )}
      {offlineMode && !showCover && (
        <div role="status" className="bg-[var(--tension-tint)] border-b border-[var(--border)] text-center px-2 py-1 text-xs text-[var(--tension-text,var(--tension))]">
          {locale === 'en' ? 'Offline · Changes are temporary. Export before reloading.' : '离线模式 · 更改仅保留在当前页面，刷新前请导出。'}
        </div>
      )}
      {backendConnected === false && !offlineMode ? (
        <main className="min-h-screen grid place-items-center p-6 bg-[var(--bg)] text-[var(--ink)]">
          <div className="space-y-4 max-w-md">
            <h1 role="alert" className="text-xl font-semibold">
              {locale === 'en' ? 'Could not load your projects' : '无法加载项目列表'}
            </h1>
            <p className="text-sm text-[var(--ink-secondary)]">
              {locale === 'en'
                ? 'Check the local service and retry. Offline projects are temporary and will be lost on reload.'
                : '请检查本地服务并重试。离线项目仅暂存在当前页面，刷新后会丢失。'}
            </p>
            <div className="flex gap-4 text-sm">
              <button type="button" className="rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] px-4 py-2 text-[var(--accent-ink)] font-semibold cursor-pointer transition-colors" onClick={() => window.location.reload()}>
                {locale === 'en' ? 'Retry' : '重试'}
              </button>
              <button type="button" className="text-[var(--ink-body)] hover:text-[var(--ink)] cursor-pointer" onClick={() => setOfflineMode(true)}>
                {locale === 'en' ? 'Continue offline' : '继续离线使用'}
              </button>
            </div>
          </div>
        </main>
      ) : effectiveView === 'workbench' && workspace ? (
        workspace
      ) : (
        <div inert={backendConnected === null || showCover}>
          <ProjectHub
            offline={offlineMode}
            projects={displayProjects}
            activeProjectId={activeProjectId}
            modelConfigured={
              offlineMode ? false : Boolean(modelStatus?.configured)
            }
            modelStatus={offlineMode ? null : modelStatus}
            busy={projectBusy}
            onOpenProject={handleOpenProjectFromHub}
            onCreateProject={handleCreateProject}
            onRequestDeleteProject={handleRequestDeleteProject}
            onExportProject={handleExportProject}
            onToggleProjectVisibility={handleToggleProjectVisibility}
            onLoadSampleCase04={handleLoadSampleCase04}
            onOpenModelSetup={handleOpenModelSetup}
            onReturnToCover={handleReturnToCover}
          />
        </div>
      )}

      <PluginConnectModal
        open={pluginModalOpen}
        onClose={() => {
          setPluginModalOpen(false);
          setPluginModalInitialMode(undefined);
          setPluginModalInitialHostId(undefined);
        }}
        activeStage={displayState.stage}
        initialGuide={mcpInstallGuide}
        initialMode={pluginModalInitialMode}
        initialActiveHostId={pluginModalInitialHostId}
        modelStatus={modelStatus}
        onModelStatusUpdated={(next) => {
          setModelStatus(next);
          if (next.configured) {
            setSetupRequiredSlot(null);
            modelSetupEdited.current = false;
            setModelSetupOpen(false);
          }
        }}
      />

      {modelSetupOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={locale === 'en' ? 'AI Engine Settings' : 'AI 引擎设置'}
          data-testid="engine-settings-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-4"
          onChangeCapture={() => {
            modelSetupEdited.current = true;
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !modelSetupEdited.current) {
              modelSetupEdited.current = false;
              setModelSetupOpen(false);
              setSetupRequiredSlot(null);
              setModelSetupInitialChannel(undefined);
              setModelSetupFocusTarget(null);
            }
          }}
        >
          <div className="w-full max-w-[780px] max-h-[88vh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-modal)]">
            <SidekickModelSetupCard
              modelStatus={modelStatus}
              requiredSlot={setupRequiredSlot}
              initialChannel={modelSetupInitialChannel}
              focusTarget={modelSetupFocusTarget}
              onStatusUpdated={(next) => {
                modelSetupEdited.current = false;
                setModelStatus(next);
                if (next.configured) {
                  setSetupRequiredSlot(null);
                }
              }}
              onOpenPlugins={() => {
                modelSetupEdited.current = false;
                setModelSetupOpen(false);
                setModelSetupInitialChannel(undefined);
                setModelSetupFocusTarget(null);
                setPluginModalOpen(true);
              }}
              onOpenPluginConnect={() => {
                modelSetupEdited.current = false;
                setModelSetupOpen(false);
                setModelSetupInitialChannel(undefined);
                setModelSetupFocusTarget(null);
                setPluginModalOpen(true);
              }}
              onClose={() => {
                modelSetupEdited.current = false;
                setModelSetupOpen(false);
                setSetupRequiredSlot(null);
                setModelSetupInitialChannel(undefined);
                setModelSetupFocusTarget(null);
              }}
            />
          </div>
        </div>
      )}

      <DeleteProjectConfirmModal
        open={pendingDeleteProject !== null}
        projectId={pendingDeleteProject?.id}
        failed={pendingDeleteProject?.failed}
        projectTitle={pendingDeleteProject?.title ?? ''}
        isLastProject={projects.length <= 1}
        busy={projectBusy}
        onCancel={() => {
          if (!projectBusy) {
            setPendingDeleteProject(null);
          }
        }}
        onConfirm={() => void handleConfirmDeleteProject()}
      />

      {showCover && (
        <KineticReliefCover onEnterWorkbench={handleEnterFromCover} />
      )}
    </LocaleProvider>
  );
}

function eNodeMatches(nodeId: string, selectedId: string | null): boolean {
  return Boolean(selectedId && nodeId === selectedId);
}

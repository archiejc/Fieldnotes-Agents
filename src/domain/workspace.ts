import {
  CASE_04_INITIAL_NODES,
  CASE_04_LENSES,
  CASE_04_PROJECT_ID,
  CASE_04_THEMES,
  CASE_DOSSIER_TITLE,
  INITIAL_AGENT_MESSAGES,
  INITIAL_MENTIONS,
  INITIAL_RELATIONS,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  ONTOLOGY_LENSES,
  SLICE_FOCUS_THEMES,
  STAGED_PRESET_SOURCES,
  getSliceContentCategory,
  type AgentActionChip,
  type AgentMessage,
  type ArtifactKind,
  type CanonicalNodeMeta,
  type DataSlice,
  type DeliverableKind,
  type EdgeNature,
  type EntityColorKey,
  type EntityMention,
  type GraphCanvasFilter,
  type OntologyEntityType,
  type OntologyLensConfig,
  type OntologyLensId,
  type OntologyRelationType,
  type PageUpdateNotice,
  type ProjectSource,
  type ProjectThemeItem,
  type RelationTriple,
  type SliceContentCategory,
  type SliceFocusThemeId,
  type SourceModality,
  type SourcesSubPageId,
  type StageId,
  type VerificationStatus,
} from './data';
import type { AppLocale } from './i18n';
import { computeSliceDistribution } from './distribution';
import {
  simulatedAgentService,
  type ArtifactSection,
  type CanonicalGraphNode,
  type DerivedGraphEdge,
  type DerivedKnowledgeGraph,
  type EvidenceGapAction,
  type FieldnotesAgentService,
  type GeneratedArtifact,
  type StageNudge,
} from './agentService';

export type {
  ArtifactSection,
  CanonicalGraphNode,
  CanonicalNodeMeta,
  DeliverableKind,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
  EdgeNature,
  EvidenceGapAction,
  FieldnotesAgentService,
  GeneratedArtifact,
  OntologyLensConfig,
  ProjectThemeItem,
  StageNudge,
};

function isPresetOntologyLensId(
  id: string | null | undefined,
): id is Exclude<OntologyLensId, 'custom'> {
  return id === 'balanced' || id === 'safety' || id === 'audit';
}

function isPresetSliceFocusThemeId(id: string | null | undefined): id is SliceFocusThemeId {
  return id === 'all' || id === 'contradiction' || id === 'mobility' || id === 'hardware';
}

export interface StudioState {
  projectId?: string;
  projectTitle?: string;
  caseDossierTitle?: string;
  isCase04Seed?: boolean;
  stage: StageId;
  sourcesSubPage: SourcesSubPageId;
  highlightedSliceId: string | null;
  sources: ProjectSource[];
  slices: DataSlice[];
  sourceFilterId: string | null;
  curateModalityFilter: SourceModality | null;
  curateContentCategoryFilter?: SliceContentCategory | null;
  curateSignalFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  activeThemeSlug?: string;
  projectThemes?: ProjectThemeItem[];
  sourcesSidebarCollapsed: boolean;
  ontologyColdStart: boolean;
  activeLens: OntologyLensId | 'custom';
  activeLensId?: string | null;
  lenses?: OntologyLensConfig[];
  schemaVersion: number;
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  canonicalNodes?: CanonicalNodeMeta[];
  mentions: EntityMention[];
  relations: RelationTriple[];
  selectedGraphItemId: string | null;
  graphCanvasFilter: GraphCanvasFilter | null;
  includeSuggestedInGraph: boolean;
  activeArtifactKind: ArtifactKind;
  customSynthesisPrompt: string;
  generatedArtifact: GeneratedArtifact | null;
  latestArtifact?: GeneratedArtifact | null;
  artifactHistory?: GeneratedArtifact[];
  dismissedNudgeIds: string[];
  agentMessages: AgentMessage[];
  agentDrawerOpen: boolean;
  addSourceModalOpen: boolean;
  notice: string;
  seq: number;
}

function syncSourcesWithSlices(sources: ProjectSource[], slices: DataSlice[]): ProjectSource[] {
  return sources.map((src) => {
    const srcSlices = slices.filter((sl) => sl.sourceId === src.id);
    if (srcSlices.length === 0) return src;
    return {
      ...src,
      included: srcSlices.some((sl) => sl.focused),
    };
  });
}

function withSyncedArtifact(
  state: StudioState,
  agent: FieldnotesAgentService = simulatedAgentService,
): StudioState {
  // The local East Alley preview must not overwrite saved reports or appear
  // after an optimistic filter update on a researcher's own project.
  if (state.isCase04Seed === false || state.latestArtifact?.id) return state;
  const generatedArtifact = generateArtifactFromKG(
    state,
    state.activeArtifactKind,
    state.customSynthesisPrompt,
    agent,
  );
  return {
    ...state,
    generatedArtifact,
    latestArtifact: generatedArtifact,
  };
}

export function createInitialStudioState(
  agent: FieldnotesAgentService = simulatedAgentService,
): StudioState {
  const baseLens = ONTOLOGY_LENSES.balanced;
  const initial: StudioState = {
    projectId: CASE_04_PROJECT_ID,
    projectTitle: CASE_DOSSIER_TITLE,
    caseDossierTitle: CASE_DOSSIER_TITLE,
    isCase04Seed: true,
    stage: 'sources',
    sourcesSubPage: 'curation',
    highlightedSliceId: null,
    sources: [...INITIAL_SOURCES],
    slices: [...INITIAL_SLICES],
    sourceFilterId: null,
    curateModalityFilter: null,
    curateContentCategoryFilter: null,
    curateSignalFilterId: null,
    activeSliceTheme: 'all',
    activeThemeSlug: 'all',
    projectThemes: CASE_04_THEMES.map((t) => ({ ...t })),
    sourcesSidebarCollapsed: false,
    ontologyColdStart: false,
    activeLens: 'balanced',
    activeLensId: 'balanced',
    lenses: CASE_04_LENSES.map((l) => ({
      ...l,
      entityTypes: [...l.entityTypes],
      relationTypes: [...l.relationTypes],
    })),
    schemaVersion: 1,
    entityTypes: [...baseLens.entityTypes],
    relationTypes: [...baseLens.relationTypes],
    canonicalNodes: CASE_04_INITIAL_NODES.map((n) => ({
      ...n,
      aliases: n.aliases ? [...n.aliases] : undefined,
    })),
    mentions: [...INITIAL_MENTIONS],
    relations: [...INITIAL_RELATIONS],
    selectedGraphItemId: 'REL-05',
    graphCanvasFilter: null,
    includeSuggestedInGraph: true,
    activeArtifactKind: 'framework',
    customSynthesisPrompt: '',
    generatedArtifact: null,
    latestArtifact: null,
    artifactHistory: [],
    dismissedNudgeIds: [],
    agentMessages: [...INITIAL_AGENT_MESSAGES],
    agentDrawerOpen: false,
    addSourceModalOpen: false,
    notice: '',
    seq: 100,
  };
  const synced = withSyncedArtifact(initial, agent);
  return {
    ...synced,
    artifactHistory: synced.generatedArtifact ? [synced.generatedArtifact] : [],
  };
}

export function toggleSourceInclusion(state: StudioState, sourceId: string): StudioState {
  const current = state.sources.find((s) => s.id === sourceId);
  if (!current) return state;
  const nextIncluded = !current.included;
  const sources = state.sources.map((s) =>
    s.id === sourceId ? { ...s, included: nextIncluded } : s,
  );
  const slices = state.slices.map((sl) =>
    sl.sourceId === sourceId ? { ...sl, focused: nextIncluded } : sl,
  );
  return withSyncedArtifact({
    ...state,
    sources,
    slices,
    notice: `${current.title}已${nextIncluded ? '纳入' : '移出'}当前聚焦范围。`,
  });
}

export interface CurateFilterPatch {
  sourceFilterId?: string | null;
  modalityFilter?: SourceModality | null;
  contentCategoryFilter?: SliceContentCategory | null;
  signalFilterId?: string | null;
  themeFilter?: SliceFocusThemeId | string;
}

/**
 * Unified Stage 01 filter-to-scope ("what you filter is what you analyze"):
 * Any combination of Source × DataType/Modality × Signal × Theme immediately scopes
 * the active slices feeding Stage 02 (Ontology) and Stage 03 (Studio).
 */
export function applyCurateFilters(
  state: StudioState,
  patch: CurateFilterPatch,
): StudioState {
  let nextSourceId =
    patch.sourceFilterId !== undefined ? patch.sourceFilterId : state.sourceFilterId;
  let nextModality =
    patch.modalityFilter !== undefined ? patch.modalityFilter : state.curateModalityFilter;
  let nextContentCategory =
    patch.contentCategoryFilter !== undefined
      ? patch.contentCategoryFilter
      : (state.curateContentCategoryFilter ?? null);
  const nextSignalId =
    patch.signalFilterId !== undefined ? patch.signalFilterId : state.curateSignalFilterId;
  const fallbackThemeSlug =
    state.activeThemeSlug !== undefined
      ? isPresetSliceFocusThemeId(state.activeThemeSlug) &&
        state.activeThemeSlug !== state.activeSliceTheme
        ? state.activeSliceTheme
        : state.activeThemeSlug
      : state.activeSliceTheme;
  const rawThemeSlug =
    patch.themeFilter !== undefined ? patch.themeFilter : fallbackThemeSlug;
  const matchedTheme =
    rawThemeSlug !== 'all'
      ? state.projectThemes?.find((t) => t.slug === rawThemeSlug || t.id === rawThemeSlug)
      : undefined;
  const nextThemeSlug = matchedTheme ? matchedTheme.slug : rawThemeSlug;
  const nextSliceTheme: SliceFocusThemeId = isPresetSliceFocusThemeId(nextThemeSlug)
    ? nextThemeSlug
    : 'all';

  const sourceMap = new Map(state.sources.map((s) => [s.id, s]));

  // Reconcile Source vs Modality vs ContentCategory so picking one never dead-ends against another
  if (patch.contentCategoryFilter !== undefined && patch.contentCategoryFilter !== null) {
    nextModality = null;
  } else if (patch.modalityFilter !== undefined && patch.modalityFilter !== null) {
    nextContentCategory = null;
  }

  if (patch.sourceFilterId !== undefined && patch.sourceFilterId !== null) {
    nextModality = null;
  } else if (patch.modalityFilter !== undefined && patch.modalityFilter !== null && nextSourceId) {
    const activeSrc = sourceMap.get(nextSourceId);
    if (!activeSrc || activeSrc.modality !== patch.modalityFilter) {
      nextSourceId = null;
    }
  }

  if (
    patch.contentCategoryFilter !== undefined &&
    patch.contentCategoryFilter !== null &&
    nextSourceId
  ) {
    const hasMatchInSource = state.slices.some(
      (sl) =>
        sl.sourceId === nextSourceId &&
        getSliceContentCategory(sl, sourceMap.get(sl.sourceId)) ===
          patch.contentCategoryFilter,
    );
    if (!hasMatchInSource) {
      nextSourceId = null;
    }
  }

  let signalSliceIdSet: Set<string> | null = null;
  if (nextSignalId) {
    const sigDist = computeSliceDistribution({
      sources: state.sources,
      slices: state.slices,
      sourceFilterId: null,
      modalityFilter: null,
      mode: 'signals',
    });
    const sigCluster = sigDist.items.find((item) => item.id === nextSignalId);
    signalSliceIdSet = new Set(sigCluster?.sliceIds ?? []);
  }

  const slices = state.slices.map((sl) => {
    const src = sourceMap.get(sl.sourceId);
    const matchesSource = !nextSourceId || sl.sourceId === nextSourceId;
    const matchesModality = !nextModality || src?.modality === nextModality;
    const matchesContentCategory =
      !nextContentCategory ||
      getSliceContentCategory(sl, src) === nextContentCategory;
    const matchesSignal = !signalSliceIdSet || signalSliceIdSet.has(sl.id);
    const matchesTheme =
      nextThemeSlug === 'all' ||
      sl.themes.includes(nextThemeSlug) ||
      sl.themes.includes(rawThemeSlug) ||
      (matchedTheme
        ? sl.themes.includes(matchedTheme.slug) || sl.themes.includes(matchedTheme.id)
        : false);
    return {
      ...sl,
      focused:
        matchesSource &&
        matchesModality &&
        matchesContentCategory &&
        matchesSignal &&
        matchesTheme,
    };
  });

  const sources = syncSourcesWithSlices(state.sources, slices);
  const inScopeCount = slices.filter((sl) => sl.focused).length;
  const hasAnyFilter =
    nextSourceId !== null ||
    nextModality !== null ||
    nextContentCategory !== null ||
    nextSignalId !== null ||
    nextThemeSlug !== 'all';

  return withSyncedArtifact({
    ...state,
    sourceFilterId: nextSourceId,
    curateModalityFilter: nextModality,
    curateContentCategoryFilter: nextContentCategory,
    curateSignalFilterId: nextSignalId,
    activeSliceTheme: nextSliceTheme,
    activeThemeSlug: nextThemeSlug,
    highlightedSliceId: null,
    slices,
    sources,
    notice: hasAnyFilter
      ? `已按当前筛选聚焦 ${inScopeCount} / ${slices.length} 条切片。`
      : `当前范围已包含全部 ${slices.length} 条切片。`,
  });
}

export function resetCurateFilters(state: StudioState): StudioState {
  return applyCurateFilters(state, {
    sourceFilterId: null,
    modalityFilter: null,
    contentCategoryFilter: null,
    signalFilterId: null,
    themeFilter: 'all',
  });
}

export function focusAllSources(state: StudioState, focused: boolean): StudioState {
  const sources = state.sources.map((s) => ({ ...s, included: focused }));
  const slices = state.slices.map((sl) => ({ ...sl, focused }));
  return withSyncedArtifact({
    ...state,
    sources,
    slices,
    sourceFilterId: null,
    curateModalityFilter: null,
    curateContentCategoryFilter: null,
    curateSignalFilterId: null,
    activeSliceTheme: 'all',
    activeThemeSlug: 'all',
    notice: focused
      ? '已恢复全部预处理切片进入聚焦范围。'
      : '已清空当前切片聚焦范围。',
  });
}

export function toggleSliceFocus(state: StudioState, sliceId: string): StudioState {
  const slices = state.slices.map((sl) =>
    sl.id === sliceId ? { ...sl, focused: !sl.focused } : sl,
  );
  const sources = syncSourcesWithSlices(state.sources, slices);
  const target = slices.find((sl) => sl.id === sliceId);
  return withSyncedArtifact({
    ...state,
    slices,
    sources,
    notice: target
      ? `切片 ${target.id} 已${target.focused ? '纳入' : '移出'}聚焦范围。`
      : state.notice,
  });
}

export function applySliceFocusCluster(
  state: StudioState,
  themeId: SliceFocusThemeId | string,
): StudioState {
  const matchedProjectTheme =
    themeId !== 'all'
      ? state.projectThemes?.find((t) => t.slug === themeId || t.id === themeId)
      : undefined;
  const themeMeta =
    matchedProjectTheme ?? SLICE_FOCUS_THEMES.find((t) => t.id === themeId);
  const resolvedSlug = matchedProjectTheme ? matchedProjectTheme.slug : themeId;
  const slices = state.slices.map((sl) => ({
    ...sl,
    focused:
      resolvedSlug === 'all'
        ? true
        : sl.themes.includes(resolvedSlug) ||
          sl.themes.includes(themeId) ||
          (matchedProjectTheme ? sl.themes.includes(matchedProjectTheme.id) : false),
  }));
  const sources = syncSourcesWithSlices(state.sources, slices);
  const focusedCount = slices.filter((sl) => sl.focused).length;
  return withSyncedArtifact({
    ...state,
    activeSliceTheme: isPresetSliceFocusThemeId(resolvedSlug) ? resolvedSlug : 'all',
    activeThemeSlug: resolvedSlug,
    sourceFilterId: null,
    curateModalityFilter: null,
    curateContentCategoryFilter: null,
    curateSignalFilterId: null,
    slices,
    sources,
    notice: `已聚焦主题“${themeMeta?.label ?? themeId}”下的 ${focusedCount} 条切片。`,
  });
}

export function applySliceIdsFocus(
  state: StudioState,
  sliceIds: ReadonlyArray<string>,
  clusterLabel: string,
): StudioState {
  const idSet = new Set(sliceIds);
  const slices = state.slices.map((sl) => ({
    ...sl,
    focused: idSet.has(sl.id),
  }));
  const sources = syncSourcesWithSlices(state.sources, slices);
  const focusedCount = slices.filter((sl) => sl.focused).length;
  return withSyncedArtifact({
    ...state,
    activeSliceTheme: 'all',
    activeThemeSlug: 'all',
    curateModalityFilter: null,
    curateContentCategoryFilter: null,
    curateSignalFilterId: null,
    slices,
    sources,
    notice: `已聚焦匹配“${clusterLabel}”的 ${focusedCount} 条切片。`,
  });
}

export function includeSlicesInFocus(
  state: StudioState,
  sliceIds: ReadonlyArray<string>,
): StudioState {
  const idSet = new Set(sliceIds);
  const slices = state.slices.map((sl) =>
    idSet.has(sl.id) ? { ...sl, focused: true } : sl,
  );
  const sources = syncSourcesWithSlices(state.sources, slices);
  return withSyncedArtifact({
    ...state,
    slices,
    sources,
    notice: `已将 ${sliceIds.length} 条切片纳入聚焦范围。`,
  });
}

export function setSourcesSubPage(
  state: StudioState,
  subPage: SourcesSubPageId,
): StudioState {
  return {
    ...state,
    stage: 'sources',
    sourcesSubPage: subPage,
    sourceFilterId: null,
    highlightedSliceId: null,
  };
}

export function jumpToCuratedSlice(state: StudioState, sliceId: string): StudioState {
  const targetSlice = state.slices.find((sl) => sl.id === sliceId);
  if (!targetSlice) return state;
  const src = state.sources.find((s) => s.id === targetSlice.sourceId);
  if (!src) return state;
  // Ensure the target slice is visible in the unified Curate list if current filters hide it
  const baseState = !targetSlice.focused ? resetCurateFilters(state) : state;
  return {
    ...baseState,
    stage: 'sources',
    sourcesSubPage: src.modality,
    sourceFilterId: null,
    highlightedSliceId: sliceId,
    notice: `已定位切片 ${sliceId} 的原始素材溯源。`,
  };
}

export function jumpToSourceSubPage(
  state: StudioState,
  sourceId: string | null,
): StudioState {
  if (!sourceId) {
    return {
      ...state,
      stage: 'sources',
      sourcesSubPage: 'curation',
      sourceFilterId: null,
      highlightedSliceId: null,
    };
  }
  const src = state.sources.find((s) => s.id === sourceId);
  if (!src) return state;
  return {
    ...state,
    stage: 'sources',
    sourcesSubPage: src.modality,
    sourceFilterId: src.id,
    highlightedSliceId: null,
  };
}

export function addPresetSource(
  state: StudioState,
  presetId: string,
  options?: { stayOnStage?: boolean },
): StudioState {
  const preset = STAGED_PRESET_SOURCES.find((p) => p.presetId === presetId);
  if (!preset) return state;
  if (state.sources.some((s) => s.id === preset.source.id)) {
    return {
      ...state,
      sourcesSubPage: preset.source.modality,
      sourceFilterId: preset.source.id,
      highlightedSliceId: null,
      stage: options?.stayOnStage ? state.stage : 'sources',
      addSourceModalOpen: false,
      notice: `“${preset.source.title}”已在当前工作台中。`,
    };
  }
  const stayInStudio = options?.stayOnStage && state.stage === 'studio';
  const next: StudioState = {
    ...state,
    sources: [...state.sources, preset.source],
    slices: [...state.slices, ...preset.slices],
    mentions: [...state.mentions, ...preset.mentions],
    relations: [...state.relations, ...preset.relations],
    sourcesSubPage: preset.source.modality,
    sourceFilterId: null,
    curateModalityFilter: null,
    curateContentCategoryFilter: null,
    curateSignalFilterId: null,
    highlightedSliceId: preset.slices[0]?.id ?? null,
    selectedGraphItemId: stayInStudio
      ? preset.relations[0]?.id ?? state.selectedGraphItemId
      : state.selectedGraphItemId,
    activeSliceTheme: 'all',
    activeThemeSlug: 'all',
    stage: stayInStudio ? 'studio' : 'sources',
    addSourceModalOpen: false,
    notice: `已导入“${preset.source.title}”，生成 ${preset.slices.length} 条新切片${
      preset.relations.length > 0 ? `与 ${preset.relations.length} 条图谱关联` : ''
    }。`,
  };
  return withSyncedArtifact(next);
}

export function addCustomNoteSource(
  state: StudioState,
  title: string,
  modality: SourceModality,
  rawContent: string,
  agent: FieldnotesAgentService = simulatedAgentService,
): { state: StudioState; error: string | null } {
  const cleanTitle = title.trim();
  const cleanBody = rawContent.trim();
  if (!cleanTitle || !cleanBody) {
    return { state, error: '请填写素材标题与正文摘录内容。' };
  }
  const nextSeq = state.seq + 1;
  const newId = `SRC-0${state.sources.length + 1}`;
  const segId = `${newId}-S1`;
  const ext =
    modality === 'document'
      ? '.txt'
      : modality === 'audio'
      ? '.mp3'
      : modality === 'video'
      ? '.mp4'
      : '.jpg';

  const newSource: ProjectSource = {
    id: newId,
    title: cleanTitle,
    filename: `${cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_')}${ext}`,
    modality,
    included: true,
    meta: `${modality.toUpperCase()} · Field Note`,
    dateRecorded: 'Just added',
    summary: cleanBody.slice(0, 140),
    durationSec: modality === 'audio' ? 24 : modality === 'video' ? 16 : undefined,
    waveform:
      modality === 'audio'
        ? [30, 55, 72, 48, 64, 86, 51, 39, 68, 78, 44, 35, 62, 74, 52, 40]
        : undefined,
    imageUrl:
      modality === 'image' || modality === 'video'
        ? '/src/assets/images/junction_box_inspection_1795848857373.jpg'
        : undefined,
    regions:
      modality === 'image'
        ? [
            {
              id: `${newId}-R1`,
              label: 'Box #1 · Annotated Evidence',
              x: 34,
              y: 28,
              w: 28,
              h: 34,
              caption: cleanBody,
            },
          ]
        : undefined,
    keyframes:
      modality === 'video'
        ? [
            {
              id: `${newId}-KF1`,
              timestampSec: 4,
              locator: '00:00–00:16',
              caption: cleanBody,
              scene: 'alley-approach',
            },
          ]
        : undefined,
    segments:
      modality !== 'image'
        ? [
            {
              id: segId,
              locator:
                modality === 'audio'
                  ? '00:00–00:24'
                  : modality === 'video'
                  ? '00:00–00:16'
                  : 'Section 01',
              startTimeSec: modality === 'audio' || modality === 'video' ? 0 : undefined,
              endTimeSec: modality === 'audio' ? 24 : modality === 'video' ? 16 : undefined,
              speaker: modality === 'document' ? 'Field Researcher' : undefined,
              text: cleanBody,
            },
          ]
        : undefined,
  };

  const anchorId = modality === 'image' ? `${newId}-R1` : segId;
  const extracted = agent.extractSliceSignals(cleanTitle, cleanBody);

  const newSlice: DataSlice = {
    id: `SLC-${state.slices.length + 1}`,
    sourceId: newId,
    anchorId,
    method:
      modality === 'document'
        ? 'OCR / Text Block'
        : modality === 'audio'
        ? 'ASR + Audio'
        : modality === 'video'
        ? 'Video Keyframe'
        : 'Vision Crop',
    locator:
      modality === 'image'
        ? 'Box #1'
        : modality === 'audio'
        ? '00:00–00:24'
        : modality === 'video'
        ? '00:00–00:16'
        : 'Section 01',
    headline: cleanTitle,
    summary: cleanBody.length > 150 ? `${cleanBody.slice(0, 147)}…` : cleanBody,
    fields: [
      { label: 'Source', value: newId },
      { label: 'Signals', value: extracted.signals.slice(0, 2).join(', ') },
    ],
    signals: extracted.signals,
    themes: extracted.themes,
    rawQuote: modality !== 'image' ? cleanBody : undefined,
    audioRangeSec: modality === 'audio' ? [0, 24] : undefined,
    videoRangeSec: modality === 'video' ? [0, 16] : undefined,
    regionId: modality === 'image' ? anchorId : undefined,
    keyframeId: modality === 'video' ? `${newId}-KF1` : undefined,
    boundary: extracted.boundary,
    focused: true,
  };

  // Auto-anchor a mention if a known lighting/corridor asset appears so it links immediately in Studio
  const autoMentions: EntityMention[] = [];
  if (/lamp|07|light/i.test(cleanBody) && state.entityTypes.length > 0) {
    const assetType = state.entityTypes.find((t) => t.id === 'ET-ASSET') ?? state.entityTypes[0];
    autoMentions.push({
      id: `M-${nextSeq}`,
      canonicalNodeId: 'node-lamp-07',
      canonicalName: 'Lamp #07',
      entityTypeId: assetType.id,
      sourceId: newId,
      locator: newSlice.locator,
      segmentId: modality !== 'image' ? segId : undefined,
      regionId: modality === 'image' ? anchorId : undefined,
      excerpt: cleanBody.slice(0, 96),
      confidence: 0.92,
      rationale: 'Routine asset reference anchored from newly added field note.',
      status: 'verified',
    });
  } else if (state.entityTypes.length > 0) {
    const fallbackType = state.entityTypes[0];
    autoMentions.push({
      id: `M-${nextSeq}`,
      canonicalNodeId: `node-custom-${nextSeq}`,
      canonicalName: cleanTitle.slice(0, 28),
      entityTypeId: fallbackType.id,
      sourceId: newId,
      locator: newSlice.locator,
      segmentId: modality !== 'image' ? segId : undefined,
      regionId: modality === 'image' ? anchorId : undefined,
      excerpt: cleanBody.slice(0, 96),
      confidence: 0.85,
      rationale: 'New field note node staged for graph integration.',
      status: 'verified',
    });
  }

  return {
    error: null,
    state: withSyncedArtifact({
      ...state,
      seq: nextSeq + 1,
      sources: [...state.sources, newSource],
      slices: [...state.slices, newSlice],
      mentions: [...state.mentions, ...autoMentions],
      sourcesSubPage: modality,
      sourceFilterId: null,
      curateModalityFilter: null,
      curateContentCategoryFilter: null,
      curateSignalFilterId: null,
      highlightedSliceId: newSlice.id,
      activeSliceTheme: 'all',
      activeThemeSlug: 'all',
      stage: 'sources',
      addSourceModalOpen: false,
      notice: `已将“${cleanTitle}”整理为切片 ${newSlice.id}。`,
    }, agent),
  };
}

export function resetToColdStart(state: StudioState): StudioState {
  return withSyncedArtifact({
    ...state,
    ontologyColdStart: true,
    activeLensId: null,
    entityTypes: [],
    relationTypes: [],
    notice: '已重置为空白本体框架，可选择预设透镜或让 Sidekick 从聚焦切片重新归纳。',
  });
}

export function applyOntologyLens(
  state: StudioState,
  lensId: OntologyLensId | string,
): StudioState {
  const dynamicLens = state.lenses?.find((l) => l.id === lensId || l.slug === lensId);
  const presetLens = isPresetOntologyLensId(lensId) ? ONTOLOGY_LENSES[lensId] : undefined;
  const lens = dynamicLens ?? presetLens;
  if (!lens) {
    return state;
  }
  const resolvedSlug = dynamicLens?.slug ?? dynamicLens?.id ?? lensId;
  return withSyncedArtifact({
    ...state,
    ontologyColdStart: false,
    activeLens: isPresetOntologyLensId(resolvedSlug) ? resolvedSlug : 'custom',
    activeLensId: resolvedSlug,
    schemaVersion: state.schemaVersion + 1,
    entityTypes: [...lens.entityTypes],
    relationTypes: [...lens.relationTypes],
    notice: `已应用“${lens.name}”（版本 v${state.schemaVersion + 1}），已核验决策已保留。`,
  });
}

export function addEntityType(
  state: StudioState,
  name: string,
  color: EntityColorKey,
  description: string,
): { state: StudioState; error: string | null } {
  const trimmed = name.trim();
  if (!trimmed) {
    return { state, error: '请输入实体类型名称。' };
  }
  if (state.entityTypes.some((t) => t.name.toLowerCase() === trimmed.toLowerCase())) {
    return { state, error: '已存在同名的实体类型。' };
  }
  const nextSeq = state.seq + 1;
  const newType: OntologyEntityType = {
    id: `ET-USER-${nextSeq}`,
    name: trimmed,
    color,
    description: description.trim() || '研究者自定义实体维度。',
    examples: '待从聚焦切片归纳',
    origin: 'user',
  };
  return {
    error: null,
    state: withSyncedArtifact({
      ...state,
      seq: nextSeq,
      ontologyColdStart: false,
      activeLens: 'custom',
      activeLensId: 'custom',
      schemaVersion: state.schemaVersion + 1,
      entityTypes: [...state.entityTypes, newType],
      notice: `已向本体 v${state.schemaVersion + 1} 添加实体类型“${trimmed}”。`,
    }),
  };
}

export function removeEntityType(state: StudioState, entityTypeId: string): StudioState {
  return withSyncedArtifact({
    ...state,
    activeLens: 'custom',
    activeLensId: 'custom',
    schemaVersion: state.schemaVersion + 1,
    entityTypes: state.entityTypes.filter((t) => t.id !== entityTypeId),
    relationTypes: state.relationTypes.filter(
      (r) => r.fromTypeId !== entityTypeId && r.toTypeId !== entityTypeId,
    ),
    notice: '已移除该实体类型及其关联规则。',
  });
}

export function addRelationType(
  state: StudioState,
  name: string,
  fromTypeId: string,
  toTypeId: string,
  description: string,
): { state: StudioState; error: string | null } {
  const cleanRaw = name.trim();
  if (!cleanRaw) {
    return { state, error: '请输入关系名称。' };
  }
  if (!fromTypeId || !toTypeId) {
    return { state, error: '请选择关系的起点与终点实体类型。' };
  }
  const formattedName = cleanRaw.toUpperCase().replace(/\s+/g, '_');
  const label = cleanRaw.toLowerCase().replace(/_/g, ' ');
  const nextSeq = state.seq + 1;

  const newRel: OntologyRelationType = {
    id: `RT-USER-${nextSeq}`,
    name: formattedName,
    label,
    fromTypeId,
    toTypeId,
    description: description.trim() || '研究者自定义关系规则。',
    origin: 'user',
  };

  return {
    error: null,
    state: withSyncedArtifact({
      ...state,
      seq: nextSeq,
      ontologyColdStart: false,
      activeLens: 'custom',
      activeLensId: 'custom',
      schemaVersion: state.schemaVersion + 1,
      relationTypes: [...state.relationTypes, newRel],
      notice: `已向本体 v${state.schemaVersion + 1} 添加关系“${formattedName}”。`,
    }),
  };
}

/**
 * Atomically approves a high-stakes relation lead AND any unverified endpoint mentions
 * in currently focused slices so a newly verified edge never vanishes in Verified KG Only
 * or synthesized deliverables.
 */
export function approveGraphLead(state: StudioState, relationId: string): StudioState {
  const target = state.relations.find((r) => r.id === relationId);
  if (!target) return state;

  const includedSourceIds = new Set(
    state.sources.filter((s) => s.included).map((s) => s.id),
  );
  const sliceFocusByAnchor = new Map(
    state.slices.map((sl) => [sl.anchorId, sl.focused]),
  );
  const sliceFocusById = new Map(
    state.slices.map((sl) => [sl.id, sl.focused]),
  );
  const endpointNodeIds = new Set([target.fromNodeId, target.toNodeId]);

  let verifiedEndpointMentions = 0;
  const mentions = state.mentions.map((m) => {
    if (
      m.status === 'suggested' &&
      endpointNodeIds.has(m.canonicalNodeId) &&
      isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor, sliceFocusById)
    ) {
      verifiedEndpointMentions++;
      return { ...m, status: 'verified' as const };
    }
    return m;
  });

  const relations = state.relations.map((r) =>
    r.id === relationId
      ? {
          ...r,
          status: 'verified' as const,
          ...(r.edgeNature === 'hypothesis' ? { edgeNature: 'observed' as const } : {}),
        }
      : r,
  );

  return withSyncedArtifact({
    ...state,
    mentions,
    relations,
    notice:
      verifiedEndpointMentions > 0
        ? `Approved ${relationId} and confirmed ${verifiedEndpointMentions} backing endpoint mention(s) into the KG.`
        : `Approved ${relationId} into the verified Knowledge Graph.`,
  });
}

export function approveAllHighStakesLeads(state: StudioState): StudioState {
  const fullGraph = deriveKnowledgeGraph(state, true);
  const pendingEdges = fullGraph.edges.filter((e) => e.status === 'suggested');
  if (pendingEdges.length === 0) {
    return { ...state, notice: 'No pending high-stakes leads to approve.' };
  }

  let next = state;
  for (const edge of pendingEdges) {
    next = approveGraphLead(next, edge.id);
  }
  return {
    ...next,
    notice: `Approved all ${pendingEdges.length} pending high-stakes lead(s) and backing endpoints into the KG.`,
  };
}

export function reviewRelation(
  state: StudioState,
  relationId: string,
  status: VerificationStatus,
): StudioState {
  if (status === 'verified') {
    return approveGraphLead(state, relationId);
  }
  const relations = state.relations.map((r) =>
    r.id === relationId ? { ...r, status } : r,
  );
  return withSyncedArtifact({
    ...state,
    relations,
    notice:
      status === 'rejected'
        ? `Dismissed lead ${relationId} from Knowledge Graph.`
        : `Moved ${relationId} back to Needs Your Call.`,
  });
}

/**
 * Lightweight inline graph edit escape hatch:
 * Rename a node, re-type its ontology EntityType, or merge duplicate nodes cleanly.
 */
export function updateOrMergeNode(
  state: StudioState,
  nodeId: string,
  params: {
    newName?: string;
    newEntityTypeId?: string;
    mergeIntoNodeId?: string;
  },
): { state: StudioState; error: string | null } {
  const sourceMentions = state.mentions.filter(
    (m) => m.canonicalNodeId === nodeId && m.status !== 'rejected',
  );
  if (sourceMentions.length === 0) {
    return { state, error: 'Target entity node could not be found.' };
  }

  // Case 1: Merge duplicate node into another existing canonical node
  if (params.mergeIntoNodeId && params.mergeIntoNodeId !== nodeId) {
    const targetMention = state.mentions.find(
      (m) => m.canonicalNodeId === params.mergeIntoNodeId && m.status !== 'rejected',
    );
    if (!targetMention) {
      return { state, error: 'Select a valid destination entity to merge into.' };
    }

    const mentions = state.mentions.map((m) =>
      m.canonicalNodeId === nodeId
        ? {
            ...m,
            canonicalNodeId: targetMention.canonicalNodeId,
            canonicalName: targetMention.canonicalName,
            entityTypeId: targetMention.entityTypeId,
          }
        : m,
    );

    const seenKeys = new Set<string>();
    const relations: RelationTriple[] = [];
    for (const r of state.relations) {
      const nextFrom = r.fromNodeId === nodeId ? targetMention.canonicalNodeId : r.fromNodeId;
      const nextTo = r.toNodeId === nodeId ? targetMention.canonicalNodeId : r.toNodeId;
      if (nextFrom === nextTo) continue; // drop self-loops created by merge
      const dedupeKey = `${nextFrom}|${r.relationTypeId}|${nextTo}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      relations.push({ ...r, fromNodeId: nextFrom, toNodeId: nextTo });
    }

    const sourceNodeMeta = state.canonicalNodes?.find((n) => n.id === nodeId);
    const canonicalNodes = state.canonicalNodes
      ?.filter((n) => n.id !== nodeId)
      .map((n) => {
        if (n.id !== targetMention.canonicalNodeId) return n;
        const mergedAliases = Array.from(
          new Set([
            ...(n.aliases ?? []),
            sourceMentions[0].canonicalName,
            ...(sourceNodeMeta?.aliases ?? []),
          ].filter((a) => a && a !== n.canonicalName)),
        );
        return {
          ...n,
          aliases: mergedAliases.length > 0 ? mergedAliases : n.aliases,
        };
      });

    return {
      error: null,
      state: withSyncedArtifact({
        ...state,
        ...(canonicalNodes ? { canonicalNodes } : {}),
        mentions,
        relations,
        selectedGraphItemId: targetMention.canonicalNodeId,
        notice: `Merged "${sourceMentions[0].canonicalName}" into "${targetMention.canonicalName}".`,
      }),
    };
  }

  // Case 2: Rename and/or re-type node
  const trimmedName = params.newName?.trim();
  if (params.newName !== undefined && !trimmedName) {
    return { state, error: 'Entity name cannot be empty.' };
  }
  if (
    params.newEntityTypeId &&
    !state.entityTypes.some((et) => et.id === params.newEntityTypeId)
  ) {
    return { state, error: 'Selected ontology entity type does not exist.' };
  }

  const mentions = state.mentions.map((m) =>
    m.canonicalNodeId === nodeId
      ? {
          ...m,
          canonicalName: trimmedName ?? m.canonicalName,
          entityTypeId: params.newEntityTypeId ?? m.entityTypeId,
        }
      : m,
  );

  const canonicalNodes = state.canonicalNodes?.map((n) =>
    n.id === nodeId
      ? {
          ...n,
          canonicalName: trimmedName ?? n.canonicalName,
          primaryTypeId: params.newEntityTypeId ?? n.primaryTypeId,
        }
      : n,
  );

  return {
    error: null,
    state: withSyncedArtifact({
      ...state,
      ...(canonicalNodes ? { canonicalNodes } : {}),
      mentions,
      notice: `Updated entity "${trimmedName ?? sourceMentions[0].canonicalName}".`,
    }),
  };
}

export function addManualRelation(
  state: StudioState,
  params: {
    fromNodeId: string;
    relationTypeId: string;
    toNodeId: string;
    evidenceNote: string;
    sliceId?: string;
  },
): { state: StudioState; error: string | null } {
  if (!params.fromNodeId || !params.relationTypeId || !params.toNodeId) {
    return { state, error: 'Choose source entity, relation type, and target entity.' };
  }
  if (params.fromNodeId === params.toNodeId) {
    return { state, error: 'Select two distinct entities to connect.' };
  }

  const graph = deriveKnowledgeGraph(state, true);
  const fromNode = graph.nodes.find((n) => n.id === params.fromNodeId);
  const toNode = graph.nodes.find((n) => n.id === params.toNodeId);

  const chosenSlice = params.sliceId
    ? state.slices.find((sl) => sl.id === params.sliceId)
    : undefined;

  const inferredSliceIds = chosenSlice
    ? [chosenSlice.id]
    : Array.from(new Set([...(fromNode?.sliceIds ?? []), ...(toNode?.sliceIds ?? [])])).slice(0, 2);

  const inferredSourceIds = chosenSlice
    ? [chosenSlice.sourceId]
    : Array.from(new Set([...(fromNode?.sourceIds ?? []), ...(toNode?.sourceIds ?? [])]));

  const fallbackSourceId =
    inferredSourceIds[0] ?? state.sources.find((s) => s.included)?.id ?? state.sources[0]?.id;

  const nextSeq = state.seq + 1;
  const newTriple: RelationTriple = {
    id: `REL-${nextSeq}`,
    relationTypeId: params.relationTypeId,
    fromNodeId: params.fromNodeId,
    toNodeId: params.toNodeId,
    sourceIds: inferredSourceIds.length > 0 ? inferredSourceIds : fallbackSourceId ? [fallbackSourceId] : [],
    sliceIds: inferredSliceIds,
    evidenceNote:
      params.evidenceNote.trim() || 'Connected directly by investigator in Graph Studio.',
    confidence: 1.0,
    status: 'verified',
    trustTier: 'routine',
  };

  // Ensure both endpoints are verified in focused slices so the new link is grounded immediately
  const withAdded: StudioState = {
    ...state,
    seq: nextSeq,
    relations: [newTriple, ...state.relations],
    selectedGraphItemId: newTriple.id,
  };

  return {
    error: null,
    state: approveGraphLead(withAdded, newTriple.id),
  };
}

export function isMentionInFocusedSlice(
  mention: EntityMention,
  includedSourceIds: Set<string>,
  sliceFocusByAnchor: Map<string, boolean>,
  sliceFocusById?: Map<string, boolean>,
): boolean {
  if (!includedSourceIds.has(mention.sourceId)) return false;
  if (mention.sliceId && sliceFocusById?.has(mention.sliceId)) {
    return sliceFocusById.get(mention.sliceId) === true;
  }
  const anchor = mention.anchorId ?? mention.segmentId ?? mention.regionId;
  if (anchor && sliceFocusByAnchor.has(anchor)) {
    return sliceFocusByAnchor.get(anchor) === true;
  }
  return true;
}

function inferDefaultEdgeNature(triple: RelationTriple, relationName: string): EdgeNature {
  if (triple.edgeNature) return triple.edgeNature;
  if (
    triple.relationTypeId === 'RT-CONTRADICTS' ||
    relationName.includes('CONTRADICT') ||
    relationName.includes('INVALIDATE') ||
    relationName.includes('矛盾') ||
    relationName.includes('证伪')
  ) {
    return 'tension';
  }
  if (triple.status === 'suggested' || triple.trustTier === 'high_stakes') {
    return 'hypothesis';
  }
  return 'observed';
}

export function deriveKnowledgeGraph(
  state: StudioState,
  includeSuggested = state.includeSuggestedInGraph,
): DerivedKnowledgeGraph {
  const includedSources = new Map(
    state.sources.filter((s) => s.included).map((s) => [s.id, s]),
  );
  const includedSourceIds = new Set(includedSources.keys());
  const sliceFocusByAnchor = new Map(
    state.slices.map((sl) => [sl.anchorId, sl.focused]),
  );
  const sliceFocusById = new Map(
    state.slices.map((sl) => [sl.id, sl.focused]),
  );
  const sliceIdByAnchor = new Map(
    state.slices.map((sl) => [sl.anchorId, sl.id]),
  );
  const allSliceIds = new Set(state.slices.map((sl) => sl.id));
  const focusedSliceIds = new Set(
    state.slices.filter((sl) => sl.focused).map((sl) => sl.id),
  );
  const entityTypeMap = new Map(state.entityTypes.map((t) => [t.id, t]));
  const relationTypeMap = new Map(state.relationTypes.map((r) => [r.id, r]));

  const fallbackMeta = state.isCase04Seed !== false ? CASE_04_INITIAL_NODES : [];
  const canonicalNodeMetaMap = new Map<string, CanonicalNodeMeta>(
    (state.canonicalNodes ?? fallbackMeta).map((n) => [n.id, n]),
  );

  const nodeMap = new Map<string, CanonicalGraphNode>();

  for (const m of state.mentions) {
    if (!isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor, sliceFocusById)) continue;
    const et = entityTypeMap.get(m.entityTypeId);
    if (!et) continue;
    if (m.status === 'rejected') continue;
    if (!includeSuggested && m.status !== 'verified') continue;

    const source = includedSources.get(m.sourceId)!;
    const anchor = m.anchorId ?? m.segmentId ?? m.regionId;
    const resolvedSliceId =
      m.sliceId && allSliceIds.has(m.sliceId)
        ? m.sliceId
        : anchor
        ? sliceIdByAnchor.get(anchor)
        : undefined;

    const existing = nodeMap.get(m.canonicalNodeId);
    if (existing) {
      existing.mentions.push(m);
      if (!existing.sourceIds.includes(m.sourceId)) {
        existing.sourceIds.push(m.sourceId);
      }
      if (resolvedSliceId && !existing.sliceIds.includes(resolvedSliceId)) {
        existing.sliceIds.push(resolvedSliceId);
      }
      if (!existing.modalities.includes(source.modality)) {
        existing.modalities.push(source.modality);
      }
      if (m.status === 'verified') existing.verifiedCount++;
      if (m.status === 'suggested') existing.suggestedCount++;
    } else {
      const meta = canonicalNodeMetaMap.get(m.canonicalNodeId);
      nodeMap.set(m.canonicalNodeId, {
        id: m.canonicalNodeId,
        name: m.canonicalName,
        entityTypeId: et.id,
        entityTypeName: et.name,
        color: et.color,
        modalities: [source.modality],
        sourceIds: [m.sourceId],
        sliceIds: resolvedSliceId ? [resolvedSliceId] : [],
        verifiedCount: m.status === 'verified' ? 1 : 0,
        suggestedCount: m.status === 'suggested' ? 1 : 0,
        mentions: [m],
        ...(meta ? { layoutX: meta.layoutX, layoutY: meta.layoutY } : {}),
        ...(meta?.aliases ? { aliases: [...meta.aliases] } : {}),
      });
    }
  }

  const edges: DerivedGraphEdge[] = [];
  for (const r of state.relations) {
    if (r.status === 'rejected') continue;
    if (!includeSuggested && r.status !== 'verified') continue;
    const rt = relationTypeMap.get(r.relationTypeId);
    if (!rt) continue;
    const fromNode = nodeMap.get(r.fromNodeId);
    const toNode = nodeMap.get(r.toNodeId);
    if (!fromNode || !toNode) continue;

    const activeSliceIds = r.sliceIds.filter((sid) => focusedSliceIds.has(sid));
    const activeSourceIds = r.sourceIds.filter((sid) => includedSources.has(sid));
    if (r.sliceIds.length > 0) {
      if (activeSliceIds.length === 0) continue;
    } else if (activeSourceIds.length === 0) {
      continue;
    }

    edges.push({
      id: r.id,
      relationTypeId: rt.id,
      relationName: rt.name,
      relationLabel: rt.label,
      fromNodeId: fromNode.id,
      toNodeId: toNode.id,
      fromName: fromNode.name,
      toName: toNode.name,
      sourceIds: activeSourceIds,
      sliceIds: activeSliceIds,
      evidenceNote: r.evidenceNote,
      confidence: r.confidence,
      status: r.status,
      trustTier: r.trustTier,
      edgeNature: inferDefaultEdgeNature(r, rt.name),
      judgmentReason: r.judgmentReason,
    });
  }

  return {
    nodes: Array.from(nodeMap.values()),
    edges,
  };
}

export function getActiveStageNudge(
  state: StudioState,
  agent: FieldnotesAgentService = simulatedAgentService,
): StageNudge | null {
  const activeLensKey = state.activeLensId ?? state.activeLens;
  const dynamicLens = state.lenses?.find(
    (l) => l.id === activeLensKey || l.slug === activeLensKey,
  );
  const activeLensName =
    dynamicLens?.name ??
    (state.activeLens === 'custom'
      ? '自定义本体'
      : ONTOLOGY_LENSES[state.activeLens]?.name ?? '自定义本体');
  const verifiedGraph = deriveKnowledgeGraph(state, false);
  const fullGraph = deriveKnowledgeGraph(state, true);
  const nudge = agent.computeStageNudge({
    stage: state.stage,
    ontologyColdStart: state.ontologyColdStart,
    activeLensName,
    slices: state.slices,
    sources: state.sources,
    verifiedGraph,
    fullGraph,
  });
  if (!nudge) return null;
  if (state.dismissedNudgeIds.includes(nudge.id)) return null;
  return nudge;
}

export function dismissStageNudge(state: StudioState, nudgeId: string): StudioState {
  if (state.dismissedNudgeIds.includes(nudgeId)) return state;
  return {
    ...state,
    dismissedNudgeIds: [...state.dismissedNudgeIds, nudgeId],
  };
}

export function generateArtifactFromKG(
  state: StudioState,
  kind: DeliverableKind,
  customPrompt?: string,
  agent: FieldnotesAgentService = simulatedAgentService,
  options?: { includeAllDiscovered?: boolean },
): GeneratedArtifact {
  const fullGraph = deriveKnowledgeGraph(state, true);
  const activeGraph = options?.includeAllDiscovered
    ? fullGraph
    : deriveKnowledgeGraph(state, false);
  const pendingLeads = options?.includeAllDiscovered
    ? []
    : fullGraph.edges.filter((e) => e.status === 'suggested');
  return agent.synthesizeDeliverable({
    kind,
    customPrompt: customPrompt ?? state.customSynthesisPrompt,
    schemaVersion: state.schemaVersion,
    entityTypes: state.entityTypes,
    sources: state.sources,
    verifiedGraph: activeGraph,
    pendingLeads,
  });
}

export function formatArtifactAsMarkdown(
  state: StudioState,
  artifact: GeneratedArtifact,
  options?: { includeAllDiscovered?: boolean },
): string {
  const activeGraph = deriveKnowledgeGraph(
    state,
    Boolean(options?.includeAllDiscovered),
  );
  const edgeMap = new Map(activeGraph.edges.map((e) => [e.id, e]));
  const nodeMap = new Map(activeGraph.nodes.map((n) => [n.id, n]));
  const sliceMap = new Map(state.slices.map((sl) => [sl.id, sl]));

  const lines: string[] = [
    `# ${artifact.title}`,
    '',
    `> ${artifact.subtitle}`,
    '',
  ];

  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '', sec.body, '');
    const traceParts: string[] = [];
    for (const eid of sec.citedEdgeIds) {
      const edge = edgeMap.get(eid);
      if (edge) {
        const sliceRefs = edge.sliceIds
          .map((sid) => {
            const sl = sliceMap.get(sid);
            return sl ? `${sl.id} (${sl.locator})` : sid;
          })
          .join(', ');
        traceParts.push(
          `- **${edge.id}**: ${edge.fromName} \`${edge.relationName}\` ${edge.toName}${
            sliceRefs ? ` — *${sliceRefs}*` : ''
          }`,
        );
      }
    }
    if (traceParts.length === 0 && sec.citedNodeIds.length > 0) {
      const nodeNames = sec.citedNodeIds
        .map((nid) => nodeMap.get(nid)?.name ?? nid)
        .join(', ');
      traceParts.push(`- **引用实体**：${nodeNames}`);
    }
    if (traceParts.length > 0) {
      lines.push('**图谱证据溯源：**', ...traceParts, '');
    }
  }

  return lines.join('\n').trim() + '\n';
}

export function planSidekickThinkingSteps(
  state: StudioState,
  rawPrompt: string,
  locale: AppLocale = 'zh',
): string[] {
  const text = rawPrompt.trim();
  const lower = text.toLowerCase();
  const focusedCount = state.slices.filter((sl) => sl.focused).length;
  const fullGraph = deriveKnowledgeGraph(state, true);

  if (
    state.isCase04Seed &&
    /r-04.*(photo|image|pic|cabinet)|巡检照片|加入.*r-04|footfall|sensor|counter|客流/i.test(
      text,
    )
  ) {
    if (locale === 'en') {
      return ['Finding sample sources…', 'Importing excerpts and refreshing the view…'];
    }
    return [
      '正在定位预置多模态田野素材…',
      '正在导入证据切片并刷新当前视图…',
    ];
  }

  const wantsDeliverable =
    /\b(draft|summarize|summary|write|synthesize|framework|design brief|timeline|memo|report)\b/i.test(
      lower,
    ) ||
    /\b(generate|create)\s+(a\s+)?(brief|framework|timeline|memo|report|summary)\b/i.test(
      lower,
    ) ||
    /简报|总结|框架|备忘录|时间线|报告|草稿|摘要/.test(text);

  if (wantsDeliverable) {
    if (locale === 'en') {
      return ['Reviewing the knowledge graph…', 'Drafting a brief with citations…'];
    }
    return [
      `正在遍历图谱中的 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条证据关联…`,
      '正在起草带证据溯源的结构化简报…',
    ];
  }

  if (state.stage === 'sources') {
    if (locale === 'en') {
      return ['Searching sources and excerpts…', 'Updating excerpt filters…'];
    }
    return [
      `正在检索 ${state.sources.length} 份素材中的 ${state.slices.length} 条切片…`,
      '正在更新线索整理筛选范围…',
    ];
  }

  if (state.stage === 'ontology') {
    if (locale === 'en') {
      return ['Reviewing the excerpts in scope…', 'Updating lenses and schema types…'];
    }
    return [
      `正在基于当前本体评估 ${focusedCount} 条聚焦切片…`,
      '正在更新本体透镜与结构类型…',
    ];
  }

  if (state.stage === 'synthesis') {
    if (locale === 'en') {
      return ['Checking entity and relation provenance…', 'Organizing the report and its citations…'];
    }
    return [
      `正在校验 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条关系溯源…`,
      '正在整理可溯源综合成果章节与交付物…',
    ];
  }

  if (locale === 'en') {
    return ['Searching the knowledge graph…', 'Updating the graph and its evidence…'];
  }
  return [
    `正在检索图谱中的 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条关联…`,
    '正在更新知识图谱焦点与证据档案…',
  ];
}

function buildCustomDimensionFromPrompt(text: string): {
  entityName: string;
  entityDesc: string;
  relationName: string;
  relationDesc: string;
  color: EntityColorKey;
} {
  const lower = text.toLowerCase();
  if (/trust|信任|居民信心|口碑/.test(lower)) {
    return {
      entityName: '社区信任',
      entityDesc: '居民对市政报修响应速度与夜间出行安全保障的信赖程度。',
      relationName: '削弱信任',
      relationDesc: '久拖未决的熄灯故障与行政验收缺口持续削弱居民信任。',
      color: 'plum',
    };
  }
  if (/govern|accountab|policy|治理|责任|流程|制度/.test(lower)) {
    return {
      entityName: '治理流程盲区',
      entityDesc: '日间台架验收结单与夜间实测缺位之间的制度缝隙。',
      relationName: '延误整改',
      relationDesc: '流程盲区延误了针对上游继电故障的有效根治。',
      color: 'amber',
    };
  }
  if (/acoustic|sound|noise|audio|声学|声音|异响/.test(lower)) {
    return {
      entityName: '声学故障线索',
      entityDesc: '现场录音捕捉到的继电器空跳、电流声等机械异常信号。',
      relationName: '提示故障',
      relationDesc: '规律声学异响直接指向配电或光控硬件异常。',
      color: 'lapis',
    };
  }
  if (/spatial|corridor|zone|空间|动线|区域/.test(lower)) {
    return {
      entityName: '微空间阈值',
      entityDesc: '照明明暗骤变从而改变行人夜间路线选择的关键街角边界。',
      relationName: '引导人流',
      relationDesc: '微空间光环境反差直接引导夜间步行流向。',
      color: 'forest',
    };
  }
  const cleaned = text
    .replace(
      /^(add|create|propose|explore|new|try|focus on|looking at.*?on|加一个|新增|探索|添加一个|围绕|关于)\s*/i,
      '',
    )
    .replace(/^(a|an|the|another|lens|angle|dimension|perspective|视角|维度)\s*/i, '')
    .trim();
  const label =
    cleaned.length >= 2 && cleaned.length <= 28
      ? cleaned.replace(/[.?!。？！]+$/, '')
      : '情境因素';
  return {
    entityName: label,
    entityDesc: `由 Sidekick 根据“${text.slice(0, 48)}”提出的自定义分析维度。`,
    relationName: '影响',
    relationDesc: `将“${label}”关联至夜间出行与照明故障模式。`,
    color: 'plum',
  };
}

export function sendAgentMessage(
  state: StudioState,
  rawPrompt: string,
  agent: FieldnotesAgentService = simulatedAgentService,
  locale: AppLocale = 'zh',
): StudioState {
  const text = rawPrompt.trim();
  if (!text) return state;

  const nextSeq = state.seq + 1;
  const now = new Date();
  const timestamp = `${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes(),
  ).padStart(2, '0')}`;

  const userMsg: AgentMessage = {
    id: `MSG-${nextSeq}`,
    role: 'user',
    timestamp,
    text,
  };

  const attachReply = (
    nextState: StudioState,
    replyText: string,
    opts?: {
      pageUpdate?: PageUpdateNotice;
      actions?: AgentActionChip[];
      artifact?: GeneratedArtifact;
      artifactMarkdown?: string;
    },
  ): StudioState => {
    const agentMsg: AgentMessage = {
      id: `MSG-${nextSeq + 1}`,
      role: 'agent',
      timestamp,
      text: replyText,
      pageUpdate: opts?.pageUpdate,
      actions: opts?.actions,
      artifact: opts?.artifact,
      artifactMarkdown: opts?.artifactMarkdown,
    };
    return {
      ...nextState,
      seq: Math.max(nextState.seq, nextSeq + 2),
      agentMessages: [...nextState.agentMessages, userMsg, agentMsg],
    };
  };

  if (state.isCase04Seed === false && agent === simulatedAgentService) {
    return attachReply(state, locale === 'en'
      ? 'Sidekick needs the local service for this project. You can still paste notes and export a snapshot offline.'
      : '此项目的 Sidekick 分析需要本地服务。离线时仍可粘贴笔记和导出快照。');
  }

  const lower = text.toLowerCase();

  // 1. Universal Source Ingestion (stays on active stage and updates live)
  if (
    (/(add|ingest|import|include|load|bring|加|导入|补充)/i.test(text) &&
      /(r-04|relay|cabinet|photo|inspection|巡检|照片)/i.test(text)) ||
    /r-04\s*(inspection\s*)?photo/i.test(lower)
  ) {
    const alreadyAdded = state.sources.some((s) => s.id === 'SRC-06');
    const updated = addPresetSource(state, 'PRESET-IMG-RELAY', { stayOnStage: true });
    const withSelection =
      updated.stage === 'studio'
        ? { ...updated, selectedGraphItemId: 'REL-07', graphCanvasFilter: null }
        : updated;
    return attachReply(
      withSelection,
      alreadyAdded
        ? 'R-04 继电箱巡检照片已在当前工作台中，已在当前视图高亮其关联。'
        : '已导入 R-04 继电箱巡检照片（SRC-06），生成 2 条视觉证据切片，并将 R-04 触点氧化直接关联至 #07 号路灯。',
      {
        pageUpdate: {
          stage: withSelection.stage,
          summary: alreadyAdded
            ? 'R-04 继电箱巡检照片已在工作台中'
            : '已导入 R-04 巡检照片（+2 切片，+1 关联）',
        },
        actions:
          withSelection.stage !== 'studio'
            ? [{ id: `ACT-${nextSeq}-g`, label: '查看知识图谱 →', actionType: 'goto_stage', payload: 'studio' }]
            : undefined,
      },
    );
  }

  if (
    (/(add|ingest|import|include|load|bring|加|导入|补充)/i.test(text) &&
      /(footfall|sensor|counter|pdf|corridor|客流|人流)/i.test(text)) ||
    /footfall\s*counter/i.test(lower)
  ) {
    const alreadyAdded = state.sources.some((s) => s.id === 'SRC-07');
    const updated = addPresetSource(state, 'PRESET-PDF-SENSOR', { stayOnStage: true });
    const withSelection =
      updated.stage === 'studio'
        ? { ...updated, selectedGraphItemId: 'REL-08', graphCanvasFilter: null }
        : updated;
    return attachReply(
      withSelection,
      alreadyAdded
        ? '夜间红外客流统计 PDF 已在工作台中，已为你高亮外溢关联。'
        : '已导入夜间红外客流统计 PDF（SRC-07）：东巷客流下降 62% 与南街客流上升 48% 已实时同步至当前视图。',
      {
        pageUpdate: {
          stage: withSelection.stage,
          summary: alreadyAdded
            ? '夜间客流统计 PDF 已在工作台中'
            : '已导入夜间客流 PDF（+1 切片，+1 关联）',
        },
        actions:
          withSelection.stage !== 'studio'
            ? [{ id: `ACT-${nextSeq}-g`, label: '查看知识图谱 →', actionType: 'goto_stage', payload: 'studio' }]
            : undefined,
      },
    );
  }

  // 2. Grounded Deliverable Drafting (inline card inside Sidekick)
  const wantsDeliverable =
    /\b(draft|summarize|summary|write|synthesize|framework|design brief|timeline|memo|report)\b/i.test(
      lower,
    ) ||
    /\b(generate|create)\s+(a\s+)?(brief|framework|timeline|memo|report|summary)\b/i.test(
      lower,
    ) ||
    /简报|总结|框架|备忘录|时间线|报告|草稿|摘要/.test(text);

  if (wantsDeliverable) {
    let kind: ArtifactKind = 'custom';
    if (lower.includes('framework') || /框架/.test(text)) {
      kind = 'framework';
    } else if (lower.includes('design') || /设计/.test(text)) {
      kind = 'design';
    } else if (
      (lower.includes('tension') ||
        lower.includes('blindspot') ||
        lower.includes('contradict') ||
        /矛盾|张力|盲区/.test(text)) &&
      !lower.includes('timeline') &&
      !lower.includes('memo') &&
      !/时间线|备忘录/.test(text)
    ) {
      kind = 'contradictions';
    }

    const artifact = generateArtifactFromKG(
      state,
      kind,
      kind === 'custom' ? text : undefined,
      agent,
      { includeAllDiscovered: true },
    );
    const artifactMarkdown = formatArtifactAsMarkdown(state, artifact, {
      includeAllDiscovered: true,
    });

    const nextState: StudioState = {
      ...state,
      activeArtifactKind: kind,
      customSynthesisPrompt: kind === 'custom' ? text : state.customSynthesisPrompt,
      generatedArtifact: artifact,
      graphCanvasFilter:
        state.stage === 'studio' && kind === 'contradictions'
          ? { kind: 'edgeNature', nature: 'hypothesis' }
          : state.graphCanvasFilter,
    };

    return attachReply(
      nextState,
      `已基于当前图谱的 ${artifact.groundedNodeCount} 个实体与 ${artifact.groundedEdgeCount} 条关联起草《${artifact.title}》。`,
      {
        pageUpdate:
          state.stage === 'studio' && kind === 'contradictions'
            ? { stage: 'studio', summary: '已高亮图谱张力并起草审计简报' }
            : undefined,
        artifact,
        artifactMarkdown,
      },
    );
  }

  // 3. Stage 01 (Curate) Live Page Mutations
  if (state.stage === 'sources') {
    if (/\b(reset|clear filter|show all|all slices|restore)\b|恢复全部|清空筛选|全部切片/i.test(text)) {
      const updated = resetCurateFilters(state);
      return attachReply(
        updated,
        `已恢复全部 ${updated.sources.length} 份多模态素材下的 ${updated.slices.length} 条证据切片。`,
        {
          pageUpdate: { stage: 'sources', summary: `已恢复全部 ${updated.slices.length} 条切片` },
          actions: [
            { id: `ACT-${nextSeq}-o`, label: '进入本体框架 →', actionType: 'goto_stage', payload: 'ontology' },
          ],
        },
      );
    }

    if (/\b(tensions?|contradict\w*|conflicts?|wo-612|repair)\b|矛盾|冲突|工单/i.test(text)) {
      const updated = applyCurateFilters(state, {
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        themeFilter: 'contradiction',
      });
      const count = updated.slices.filter((sl) => sl.focused).length;
      return attachReply(
        updated,
        `已将线索整理筛选为 ${count} 条聚焦“报修与熄灯矛盾”的切片，跨 4 种模态对比工单 #WO-612 与 6 月 16–18 日夜间实测。`,
        {
          pageUpdate: { stage: 'sources', summary: `已聚焦 ${count} 条报修与熄灯矛盾切片` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: '恢复全部', actionType: 'focus_theme', payload: 'all' },
            { id: `ACT-${nextSeq}-o`, label: '进入本体框架 →', actionType: 'goto_stage', payload: 'ontology' },
          ],
        },
      );
    }

    if (/\b(detours?|mobility|pedestrians?|south street|walk\w*|resident lin)\b|绕行|行人|动线/i.test(text)) {
      const updated = applyCurateFilters(state, {
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        themeFilter: 'mobility',
      });
      const count = updated.slices.filter((sl) => sl.focused).length;
      return attachReply(
        updated,
        `已筛选出 ${count} 条记录夜间避开东巷、人流向南街外溢的切片。`,
        {
          pageUpdate: { stage: 'sources', summary: `已聚焦 ${count} 条夜间绕行轨迹切片` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: '恢复全部', actionType: 'focus_theme', payload: 'all' },
          ],
        },
      );
    }

    if (/\b(hardware|relays?|r-04|lamps?|grid|outages?|faults?)\b|硬件|继电器|故障|路灯/i.test(text)) {
      const updated = applyCurateFilters(state, {
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        themeFilter: 'hardware',
      });
      const count = updated.slices.filter((sl) => sl.focused).length;
      return attachReply(
        updated,
        `已筛选出 ${count} 条覆盖 #07 号路灯与 R-04 壁挂继电箱的硬件诊断切片。`,
        {
          pageUpdate: { stage: 'sources', summary: `已聚焦 ${count} 条继电器与硬件切片` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: '恢复全部', actionType: 'focus_theme', payload: 'all' },
          ],
        },
      );
    }

    const modalityMatch: SourceModality | null =
      /\b(videos?|clips?|footage)\b|视频/i.test(text)
        ? 'video'
        : /\b(audio|recordings?|sounds?|voice|patrol)\b|音频|录音/i.test(text)
        ? 'audio'
        : /\b(photos?|images?|pictures?)\b|照片|图片/i.test(text)
        ? 'image'
        : /\b(docs?|documents?|pdfs?|logs?|notes?|transcripts?)\b|文档|记录|笔记/i.test(text)
        ? 'document'
        : null;

    if (modalityMatch) {
      const updated = applyCurateFilters(state, {
        sourceFilterId: null,
        modalityFilter: modalityMatch,
        signalFilterId: null,
        themeFilter: 'all',
      });
      const count = updated.slices.filter((sl) => sl.focused).length;
      const modLabel =
        modalityMatch === 'document'
          ? '文档'
          : modalityMatch === 'audio'
          ? '音频'
          : modalityMatch === 'image'
          ? '照片'
          : '视频';
      return attachReply(
        updated,
        `已筛选出 ${count} 条${modLabel}切片，本体框架与知识图谱也将同步限定在此范围。`,
        {
          pageUpdate: { stage: 'sources', summary: `已筛选为${modLabel}切片（${count} 条）` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: '恢复全部', actionType: 'focus_theme', payload: 'all' },
          ],
        },
      );
    }
  }

  // 4. Stage 02 (Ontology) Live Page Mutations
  if (state.stage === 'ontology') {
    if (
      /\b(safety|perception|behavior|detour)\b|安全|感知|行为/i.test(text) &&
      !/compare|对比/i.test(text)
    ) {
      const updated = applyOntologyLens(state, 'safety');
      return attachReply(
        updated,
        `已将本体切换为“安全与感知视角”（${updated.entityTypes.length} 类实体、${updated.relationTypes.length} 类关系），重点突出行人心理安全感、照度反差与南街绕行。`,
        {
          pageUpdate: { stage: 'ontology', summary: '已切换至安全与感知视角' },
          actions: [
            { id: `ACT-${nextSeq}-g`, label: '查看知识图谱 →', actionType: 'goto_stage', payload: 'studio' },
          ],
        },
      );
    }

    if (
      /\b(maintenance|hardware|root cause|ticket|relay|grid)\b|维修|运维|硬件|根因|工单/i.test(text) &&
      !/compare|对比/i.test(text)
    ) {
      const updated = applyOntologyLens(state, 'audit');
      return attachReply(
        updated,
        `已将本体切换为“运维故障链视角”（${updated.entityTypes.length} 类实体、${updated.relationTypes.length} 类关系），聚焦 #07 号路灯、工单 #WO-612 验收漏洞与 R-04 壁挂继电箱。`,
        {
          pageUpdate: { stage: 'ontology', summary: '已切换至运维故障链视角' },
          actions: [
            { id: `ACT-${nextSeq}-g`, label: '查看知识图谱 →', actionType: 'goto_stage', payload: 'studio' },
          ],
        },
      );
    }

    if (/\b(socio|balanced|default|reset|original)\b|综合|社会技术|默认|恢复|重置/i.test(text)) {
      const updated = applyOntologyLens(state, 'balanced');
      return attachReply(
        updated,
        '已恢复“社会技术综合视角”，同步覆盖照明设备、市政工单、现场故障与夜间出行轨迹。',
        {
          pageUpdate: { stage: 'ontology', summary: '已切换至社会技术综合视角' },
        },
      );
    }

    if (
      /\b(angle|new lens|custom|dimension|add|create|propose|trust|govern|policy|acoustic|spatial|reframe)\b|新视角|维度|加一个|新增|信任|治理|另一个角度|重构/i.test(
        text,
      )
    ) {
      const dim = buildCustomDimensionFromPrompt(text);
      const addedEt = addEntityType(state, dim.entityName, dim.color, dim.entityDesc);
      let updated = addedEt.state;
      const newEtId = updated.entityTypes.at(-1)?.id;
      const anchorEtId = updated.entityTypes[0]?.id;
      if (!addedEt.error && newEtId && anchorEtId && newEtId !== anchorEtId) {
        const addedRel = addRelationType(
          updated,
          dim.relationName,
          anchorEtId,
          newEtId,
          dim.relationDesc,
        );
        if (!addedRel.error) updated = addedRel.state;
      }
      return attachReply(
        updated,
        addedEt.error
          ? `“${dim.entityName}”已在当前的自定义本体框架中。`
          : `已向本体框架（v${updated.schemaVersion}）新增实体类型“${dim.entityName}”与关系“${dim.relationName}”，可用于分析当前 ${updated.slices.filter((s) => s.focused).length} 条聚焦切片。`,
        {
          pageUpdate: {
            stage: 'ontology',
            summary: addedEt.error
              ? `本体已包含“${dim.entityName}”`
              : `已新增“${dim.entityName}”与“${dim.relationName}”（v${updated.schemaVersion}）`,
          },
          actions: [
            { id: `ACT-${nextSeq}-b`, label: '恢复社会技术视角', actionType: 'apply_lens', payload: 'balanced' },
            { id: `ACT-${nextSeq}-g`, label: '打开知识图谱 →', actionType: 'goto_stage', payload: 'studio' },
          ],
        },
      );
    }
  }

  // 5. Stage 03 (Graph) Live Page Mutations
  const fullGraph = deriveKnowledgeGraph(state, true);

  if (state.stage === 'studio') {
    if (/\b(clear|reset|show all|unfilter|all links)\b|取消高亮|显示全部|全部关系|恢复/i.test(text)) {
      const updated: StudioState = { ...state, graphCanvasFilter: null };
      return attachReply(
        updated,
        `已取消子图高亮，当前完整展示全部 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条关联。`,
        {
          pageUpdate: { stage: 'studio', summary: '已取消子图高亮' },
        },
      );
    }

    if (/\b(tensions?|hypothes(?:is|es)|dashed|contradict\w*|conflicts?)\b|冲突|假设|虚线|矛盾|张力/i.test(text)) {
      const targetEdge =
        fullGraph.edges.find((e) => e.id === 'REL-05') ??
        fullGraph.edges.find((e) => e.trustTier === 'high_stakes' || e.status === 'suggested');
      const updated: StudioState = {
        ...state,
        graphCanvasFilter: { kind: 'edgeNature', nature: 'hypothesis' },
        selectedGraphItemId: targetEdge?.id ?? state.selectedGraphItemId,
      };
      const tensionCount = fullGraph.edges.filter(
        (e) =>
          e.trustTier === 'high_stakes' ||
          e.status === 'suggested' ||
          e.relationTypeId === 'RT-CONTRADICTS' ||
          e.relationName.includes('CONTRADICT') ||
          e.relationName.includes('矛盾'),
      ).length;
      return attachReply(
        updated,
        `已在图谱上高亮 ${tensionCount} 条张力/假设关联（琥珀色虚线），并在右侧证据档案中打开${targetEdge ? `“${targetEdge.fromName} ${targetEdge.relationLabel} ${targetEdge.toName}”` : '核心矛盾关联'}。`,
        {
          pageUpdate: { stage: 'studio', summary: '已高亮图谱张力与假设子图' },
        },
      );
    }

    if (/\b(observed|solid|factual|baseline)\b|已观察|已观测|实线|事实/i.test(text)) {
      const updated: StudioState = {
        ...state,
        graphCanvasFilter: { kind: 'edgeNature', nature: 'observed' },
      };
      return attachReply(
        updated,
        '已在图谱上高亮直接观测到的实线关联，并淡化未决假设连线。',
        {
          pageUpdate: { stage: 'studio', summary: '已高亮直接观测关联' },
        },
      );
    }

    const graphModMatch: SourceModality | null =
      /\b(videos?|clips?)\b|视频/i.test(text)
        ? 'video'
        : /\b(audio|recordings?|sounds?)\b|音频|录音/i.test(text)
        ? 'audio'
        : /\b(photos?|images?|pictures?)\b|照片|图片/i.test(text)
        ? 'image'
        : /\b(docs?|documents?|pdfs?|logs?)\b|文档|记录/i.test(text)
        ? 'document'
        : null;

    if (graphModMatch) {
      const modLabel =
        graphModMatch === 'document'
          ? '文档'
          : graphModMatch === 'audio'
          ? '音频'
          : graphModMatch === 'image'
          ? '照片'
          : '视频';
      const updated: StudioState = {
        ...state,
        graphCanvasFilter: { kind: 'modality', modality: graphModMatch },
      };
      return attachReply(
        updated,
        `已在图谱上高亮全部由${modLabel}证据支撑的实体与关联。`,
        {
          pageUpdate: { stage: 'studio', summary: `已高亮${modLabel}证据子图` },
        },
      );
    }

    // Switch lens while watching the live Graph
    if (/\b(maintenance lens|maintenance chain)\b|维修链路|运维故障链/i.test(text)) {
      const updated = { ...applyOntologyLens(state, 'audit'), stage: 'studio' as StageId, graphCanvasFilter: null };
      const nextG = deriveKnowledgeGraph(updated, true);
      return attachReply(
        updated,
        `已通过“运维故障链视角”重构实时图谱（共 ${nextG.nodes.length} 个实体、${nextG.edges.length} 条关联）。`,
        {
          pageUpdate: { stage: 'studio', summary: '已按运维故障链视角重构图谱' },
        },
      );
    }

    if (/\b(safety lens|safety & perception|perception lens)\b|安全感知|安全与感知/i.test(text)) {
      const updated = { ...applyOntologyLens(state, 'safety'), stage: 'studio' as StageId, graphCanvasFilter: null };
      const nextG = deriveKnowledgeGraph(updated, true);
      return attachReply(
        updated,
        `已通过“安全与感知视角”重构实时图谱（共 ${nextG.nodes.length} 个实体、${nextG.edges.length} 条关联）。`,
        {
          pageUpdate: { stage: 'studio', summary: '已按安全与感知视角重构图谱' },
        },
      );
    }

    // Focus a specific entity or link live on the Graph & Dossier
    const nodeTargetMap: ReadonlyArray<{ re: RegExp; id: string }> = [
      { re: /r-04|relay|cabinet|继电/i, id: 'node-relay-r04' },
      { re: /lamp\s*#?07|lamp 07|路灯|7\s*号灯|#07/i, id: 'node-lamp-07' },
      { re: /wo-612|work order|ticket|工单/i, id: 'node-wo-612' },
      { re: /resident lin|lin|居民|林/i, id: 'node-lin' },
      { re: /south street|south st|南街/i, id: 'node-south-street' },
      { re: /east alley|东巷/i, id: 'node-east-alley' },
      { re: /blackout|darkness|dark|漆黑|停电|未亮|熄灯/i, id: 'node-blackout' },
    ];
    for (const entry of nodeTargetMap) {
      if (entry.re.test(text)) {
        const matchedNode = fullGraph.nodes.find((n) => n.id === entry.id);
        if (matchedNode) {
          const updated: StudioState = {
            ...state,
            selectedGraphItemId: matchedNode.id,
            graphCanvasFilter: null,
          };
          const relCount = fullGraph.edges.filter(
            (e) => e.fromNodeId === matchedNode.id || e.toNodeId === matchedNode.id,
          ).length;
          return attachReply(
            updated,
            `已在图谱中定位“${matchedNode.name}”（${matchedNode.entityTypeName}），并在右侧证据档案展开其 ${matchedNode.sliceIds.length} 条支撑切片与 ${relCount} 条关联。`,
            {
              pageUpdate: { stage: 'studio', summary: `已在图谱聚焦“${matchedNode.name}”` },
            },
          );
        }
      }
    }

    // Explain / inspect currently selected graph item
    if (/\b(explain|why|selected|this|current|refine|trust|confidence)\b|解释|为什么|这个|当前|可信/i.test(text)) {
      const selEdge = fullGraph.edges.find((e) => e.id === state.selectedGraphItemId);
      const selNode = fullGraph.nodes.find((n) => n.id === state.selectedGraphItemId);
      if (selEdge) {
        return attachReply(
          state,
          `“${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}”由来自 ${selEdge.sourceIds.length} 份素材的 ${selEdge.sliceIds.length} 条切片共同支撑（模型置信度 ${Math.round(selEdge.confidence * 100)}%）。${selEdge.evidenceNote}`,
        );
      }
      if (selNode) {
        const rels = fullGraph.edges.filter(
          (e) => e.fromNodeId === selNode.id || e.toNodeId === selNode.id,
        );
        return attachReply(
          state,
          `“${selNode.name}”（${selNode.entityTypeName}）出现于 ${selNode.sourceIds.length} 份素材中，在当前图谱中连接 ${rels.length} 条关系。`,
        );
      }
    }
  }

  // Fallback to FieldnotesAgentService conversational reply
  const verifiedGraph = deriveKnowledgeGraph(state, false);
  const pendingLeads = fullGraph.edges.filter((e) => e.status === 'suggested');

  const { replyText, actions } = agent.replyToInvestigator({
    stage: state.stage,
    prompt: text,
    schemaVersion: state.schemaVersion,
    entityTypes: state.entityTypes,
    relationTypes: state.relationTypes,
    slices: state.slices,
    sources: state.sources,
    verifiedGraph,
    pendingLeads,
    seq: nextSeq,
  });

  return attachReply(state, replyText, { actions });
}

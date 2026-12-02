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
  type SliceFocusThemeId,
  type SourceModality,
  type SourcesSubPageId,
  type StageId,
  type VerificationStatus,
} from './data';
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

function isPresetOntologyLensId(id: string | null | undefined): id is OntologyLensId {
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
    notice: `${current.title} ${nextIncluded ? 'included in' : 'excluded from'} active focus.`,
  });
}

export interface CurateFilterPatch {
  sourceFilterId?: string | null;
  modalityFilter?: SourceModality | null;
  signalFilterId?: string | null;
  themeFilter?: SliceFocusThemeId | string;
}

/**
 * Unified Stage 01 filter-to-scope ("what you filter is what you analyze"):
 * Any combination of Source × Modality × Signal × Theme immediately scopes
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

  // Reconcile Source vs Modality so picking one never dead-ends against the other
  if (patch.sourceFilterId !== undefined && patch.sourceFilterId !== null) {
    nextModality = null;
  } else if (patch.modalityFilter !== undefined && patch.modalityFilter !== null && nextSourceId) {
    const activeSrc = sourceMap.get(nextSourceId);
    if (!activeSrc || activeSrc.modality !== patch.modalityFilter) {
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
      focused: matchesSource && matchesModality && matchesSignal && matchesTheme,
    };
  });

  const sources = syncSourcesWithSlices(state.sources, slices);
  const inScopeCount = slices.filter((sl) => sl.focused).length;
  const hasAnyFilter =
    nextSourceId !== null ||
    nextModality !== null ||
    nextSignalId !== null ||
    nextThemeSlug !== 'all';

  return withSyncedArtifact({
    ...state,
    sourceFilterId: nextSourceId,
    curateModalityFilter: nextModality,
    curateSignalFilterId: nextSignalId,
    activeSliceTheme: nextSliceTheme,
    activeThemeSlug: nextThemeSlug,
    highlightedSliceId: null,
    slices,
    sources,
    notice: hasAnyFilter
      ? `${inScopeCount} of ${slices.length} slices in scope.`
      : `All ${slices.length} slices in scope.`,
  });
}

export function resetCurateFilters(state: StudioState): StudioState {
  return applyCurateFilters(state, {
    sourceFilterId: null,
    modalityFilter: null,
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
    curateSignalFilterId: null,
    activeSliceTheme: 'all',
    activeThemeSlug: 'all',
    notice: focused
      ? 'All preprocessed slices selected for focus.'
      : 'Cleared slice focus selection.',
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
      ? `Slice ${target.id} ${target.focused ? 'added to' : 'removed from'} focus.`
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
    curateSignalFilterId: null,
    slices,
    sources,
    notice: `Focused ${focusedCount} slices under "${themeMeta?.label ?? themeId}".`,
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
    curateSignalFilterId: null,
    slices,
    sources,
    notice: `Focused ${focusedCount} slices matching "${clusterLabel}".`,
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
    notice: `Included ${sliceIds.length} modality slices in active focus.`,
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
    notice: `Opened ${src.modality.toUpperCase()} provenance for ${sliceId}.`,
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
      notice: `${preset.source.title} is already curated.`,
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
    curateSignalFilterId: null,
    highlightedSliceId: preset.slices[0]?.id ?? null,
    selectedGraphItemId: stayInStudio
      ? preset.relations[0]?.id ?? state.selectedGraphItemId
      : state.selectedGraphItemId,
    activeSliceTheme: 'all',
    activeThemeSlug: 'all',
    stage: stayInStudio ? 'studio' : 'sources',
    addSourceModalOpen: false,
    notice: `Curated ${preset.source.title} into ${preset.slices.length} new slice(s)${
      preset.relations.length > 0 ? ` and ${preset.relations.length} new lead(s)` : ''
    }.`,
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
    return { state, error: 'Please provide both a source title and excerpt content.' };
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
      curateSignalFilterId: null,
      highlightedSliceId: newSlice.id,
      activeSliceTheme: 'all',
      activeThemeSlug: 'all',
      stage: 'sources',
      addSourceModalOpen: false,
      notice: `Curated "${cleanTitle}" into slice ${newSlice.id}.`,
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
    notice:
      'Reset to Blank Start — apply a proposed lens or talk with the Co-Investigator to frame an ontology.',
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
    notice: `Applied "${lens.name}" (Schema v${state.schemaVersion + 1}). Verified decisions preserved.`,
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
    return { state, error: 'Entity type name is required.' };
  }
  if (state.entityTypes.some((t) => t.name.toLowerCase() === trimmed.toLowerCase())) {
    return { state, error: 'An entity type with this name already exists.' };
  }
  const nextSeq = state.seq + 1;
  const newType: OntologyEntityType = {
    id: `ET-USER-${nextSeq}`,
    name: trimmed,
    color,
    description: description.trim() || 'Custom researcher-defined entity class.',
    examples: 'User-defined instances',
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
      notice: `Added entity type "${trimmed}" to Ontology v${state.schemaVersion + 1}.`,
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
    notice: 'Removed entity type and dependent relation rules.',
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
    return { state, error: 'Relation name is required.' };
  }
  if (!fromTypeId || !toTypeId) {
    return { state, error: 'Select both domain and range entity types.' };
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
    description: description.trim() || 'Custom relational link defined during investigation.',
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
      notice: `Added relation "${formattedName}" to Ontology v${state.schemaVersion + 1}.`,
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
    r.id === relationId ? { ...r, status: 'verified' as const } : r,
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
  if (relationName.includes('CONTRADICT') || relationName.includes('INVALIDATE')) {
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
      ? 'Custom Ontology'
      : ONTOLOGY_LENSES[state.activeLens]?.name ?? 'Custom Ontology');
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
      traceParts.push(`- **Cited entities**: ${nodeNames}`);
    }
    if (traceParts.length > 0) {
      lines.push('**Verified KG Trace:**', ...traceParts, '');
    }
  }

  return lines.join('\n').trim() + '\n';
}

export function planSidekickThinkingSteps(
  state: StudioState,
  rawPrompt: string,
): string[] {
  const text = rawPrompt.trim();
  const lower = text.toLowerCase();
  const focusedCount = state.slices.filter((sl) => sl.focused).length;
  const fullGraph = deriveKnowledgeGraph(state, true);

  if (
    /r-04.*(photo|image|pic|cabinet)|巡检照片|加入.*r-04|footfall|sensor|counter|客流/i.test(
      text,
    )
  ) {
    return [
      'Locating staged multimodal field file…',
      'Ingesting slices & refreshing active view…',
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
    return [
      `Traversing ${fullGraph.nodes.length} entities & ${fullGraph.edges.length} grounded links…`,
      'Drafting structured deliverable with graph trace…',
    ];
  }

  if (state.stage === 'sources') {
    return [
      `Scanning ${state.slices.length} slices across ${state.sources.length} sources…`,
      'Updating Curate scope & filters…',
    ];
  }

  if (state.stage === 'ontology') {
    return [
      `Evaluating ${focusedCount} Curate slices under active schema…`,
      'Updating Ontology lens & structural types…',
    ];
  }

  return [
    `Tracing ${fullGraph.nodes.length} entities & ${fullGraph.edges.length} links on Graph…`,
    'Updating Graph focus & Evidence Dossier…',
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
      entityName: 'Community Trust',
      entityDesc: 'Resident confidence in municipal maintenance responsiveness and nighttime safety.',
      relationName: 'ERODES',
      relationDesc: 'Unresolved outages or administrative gaps erode resident trust.',
      color: 'plum',
    };
  }
  if (/govern|accountab|policy|治理|责任|流程|制度/.test(lower)) {
    return {
      entityName: 'Governance Gap',
      entityDesc: 'Procedural blindspots between daytime maintenance sign-off and nighttime verification.',
      relationName: 'DELAYS',
      relationDesc: 'Procedural gaps delay effective root-cause remediation.',
      color: 'amber',
    };
  }
  if (/acoustic|sound|noise|audio|声学|声音|异响/.test(lower)) {
    return {
      entityName: 'Acoustic Cue',
      entityDesc: 'Field-recorded mechanical or environmental sound signatures pointing to faults.',
      relationName: 'SIGNALS',
      relationDesc: 'Acoustic cues signal upstream electrical or mechanical failure.',
      color: 'teal',
    };
  }
  if (/spatial|corridor|zone|空间|动线|区域/.test(lower)) {
    return {
      entityName: 'Micro-Zone',
      entityDesc: 'Fine-grained spatial thresholds where lighting transitions alter pedestrian choice.',
      relationName: 'CHANNELS',
      relationDesc: 'Micro-zone illumination channels nighttime pedestrian flow.',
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
    cleaned.length >= 3 && cleaned.length <= 28
      ? cleaned.replace(/[.?!。？！]+$/, '')
      : 'Contextual Factor';
  return {
    entityName: label.charAt(0).toUpperCase() + label.slice(1),
    entityDesc: `Custom analytical dimension proposed with Sidekick from "${text.slice(0, 64)}".`,
    relationName: 'SHAPES',
    relationDesc: `Links "${label}" to observed nighttime mobility and grid patterns.`,
    color: 'plum',
  };
}

export function sendAgentMessage(
  state: StudioState,
  rawPrompt: string,
  agent: FieldnotesAgentService = simulatedAgentService,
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
        ? 'R-04 Inspection Photo is already active in your workspace—highlighted its link on the current view.'
        : 'Ingested R-04 Cabinet Inspection Photo (SRC-06) with 2 grounded visual slices and linked R-04 relay corrosion directly to Lamp #07.',
      {
        pageUpdate: {
          stage: withSelection.stage,
          summary: alreadyAdded
            ? 'R-04 Inspection Photo already active'
            : 'Added R-04 Inspection Photo (+2 slices, +1 link)',
        },
        actions:
          withSelection.stage !== 'studio'
            ? [{ id: `ACT-${nextSeq}-g`, label: 'View on Graph →', actionType: 'goto_stage', payload: 'studio' }]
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
        ? 'Footfall Counter PDF is already active in your workspace—highlighted its spillover link.'
        : 'Ingested Night Footfall Counter PDF (SRC-07): -62% East Alley traffic and +48% South Street spillover now live in this view.',
      {
        pageUpdate: {
          stage: withSelection.stage,
          summary: alreadyAdded
            ? 'Footfall Counter PDF already active'
            : 'Added Footfall Counter PDF (+2 slices, +1 link)',
        },
        actions:
          withSelection.stage !== 'studio'
            ? [{ id: `ACT-${nextSeq}-g`, label: 'View on Graph →', actionType: 'goto_stage', payload: 'studio' }]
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
        lower.includes('contradict')) &&
      !lower.includes('timeline') &&
      !lower.includes('memo')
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
      `Drafted "${artifact.title}" from ${artifact.groundedNodeCount} entities and ${artifact.groundedEdgeCount} links in your active graph.`,
      {
        pageUpdate:
          state.stage === 'studio' && kind === 'contradictions'
            ? { stage: 'studio', summary: 'Highlighted tensions on Graph & drafted brief' }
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
        `Restored all ${updated.slices.length} slices across ${updated.sources.length} multimodal sources in Curate.`,
        {
          pageUpdate: { stage: 'sources', summary: `Restored all ${updated.slices.length} slices` },
          actions: [
            { id: `ACT-${nextSeq}-o`, label: 'Open Ontology →', actionType: 'goto_stage', payload: 'ontology' },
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
        `Filtered Curate to the ${count} slices contrasting #WO-612's June 12 daytime closure against June 16–18 nighttime darkness across all 4 modalities.`,
        {
          pageUpdate: { stage: 'sources', summary: `Focused ${count} slices on Repair vs. Darkness` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: 'Restore All', actionType: 'focus_theme', payload: 'all' },
            { id: `ACT-${nextSeq}-o`, label: 'Open Ontology →', actionType: 'goto_stage', payload: 'ontology' },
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
        `Filtered Curate to ${count} slices capturing nighttime avoidance of East Alley and pedestrian spillover onto South Street.`,
        {
          pageUpdate: { stage: 'sources', summary: `Focused ${count} slices on Nighttime Detours` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: 'Restore All', actionType: 'focus_theme', payload: 'all' },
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
        `Filtered Curate to ${count} hardware & relay slices covering Lamp #07 and Wall Relay Cabinet R-04.`,
        {
          pageUpdate: { stage: 'sources', summary: `Focused ${count} slices on Hardware & Grid` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: 'Restore All', actionType: 'focus_theme', payload: 'all' },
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
          ? 'Documents'
          : modalityMatch === 'audio'
          ? 'Audio'
          : modalityMatch === 'image'
          ? 'Photos'
          : 'Video';
      return attachReply(
        updated,
        `Filtered Curate to ${count} ${modLabel} ${count === 1 ? 'slice' : 'slices'}. Ontology & Graph will now scope to this selection.`,
        {
          pageUpdate: { stage: 'sources', summary: `Filtered Curate to ${modLabel} (${count} slices)` },
          actions: [
            { id: `ACT-${nextSeq}-r`, label: 'Restore All', actionType: 'focus_theme', payload: 'all' },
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
        `Switched Ontology to the Safety & Perception lens (${updated.entityTypes.length} entity types, ${updated.relationTypes.length} relations) to emphasize pedestrian fear, lighting cues, and South Street detours.`,
        {
          pageUpdate: { stage: 'ontology', summary: 'Switched lens to Safety & Perception' },
          actions: [
            { id: `ACT-${nextSeq}-g`, label: 'View on Graph →', actionType: 'goto_stage', payload: 'studio' },
          ],
        },
      );
    }

    if (
      /\b(maintenance|hardware|root cause|ticket|relay|grid)\b|维修|硬件|根因|工单/i.test(text) &&
      !/compare|对比/i.test(text)
    ) {
      const updated = applyOntologyLens(state, 'audit');
      return attachReply(
        updated,
        `Switched Ontology to the Maintenance Chain lens (${updated.entityTypes.length} entity types, ${updated.relationTypes.length} relations) isolating Lamp #07, #WO-612 closure gaps, and Wall Relay Cabinet R-04.`,
        {
          pageUpdate: { stage: 'ontology', summary: 'Switched lens to Maintenance Chain' },
          actions: [
            { id: `ACT-${nextSeq}-g`, label: 'View on Graph →', actionType: 'goto_stage', payload: 'studio' },
          ],
        },
      );
    }

    if (/\b(socio|balanced|default|reset|original)\b|综合|默认|恢复|重置/i.test(text)) {
      const updated = applyOntologyLens(state, 'balanced');
      return attachReply(
        updated,
        'Restored the Socio-Technical lens balancing infrastructure assets, municipal records, field faults, and lived nighttime mobility.',
        {
          pageUpdate: { stage: 'ontology', summary: 'Switched lens to Socio-Technical' },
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
          ? `"${dim.entityName}" is already part of your active custom Ontology.`
          : `Added "${dim.entityName}" and relation "${dim.relationName.toLowerCase()}" to your Ontology (v${updated.schemaVersion}) so you can explore this angle across your ${updated.slices.filter((s) => s.focused).length} Curate slices.`,
        {
          pageUpdate: {
            stage: 'ontology',
            summary: addedEt.error
              ? `Ontology already includes ${dim.entityName}`
              : `Added "${dim.entityName}" + "${dim.relationName.toLowerCase()}" (v${updated.schemaVersion})`,
          },
          actions: [
            { id: `ACT-${nextSeq}-b`, label: 'Reset to Socio-Technical', actionType: 'apply_lens', payload: 'balanced' },
            { id: `ACT-${nextSeq}-g`, label: 'Open Graph →', actionType: 'goto_stage', payload: 'studio' },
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
        `Cleared subgraph highlight—all ${fullGraph.nodes.length} entities and ${fullGraph.edges.length} links are now visible at full prominence.`,
        {
          pageUpdate: { stage: 'studio', summary: 'Cleared subgraph highlight' },
        },
      );
    }

    if (/\b(tensions?|hypothes(?:is|es)|dashed|contradict\w*|conflicts?)\b|冲突|假设|虚线|矛盾/i.test(text)) {
      const targetEdge =
        fullGraph.edges.find((e) => e.id === 'REL-05') ??
        fullGraph.edges.find((e) => e.trustTier === 'high_stakes' || e.status === 'suggested');
      const updated: StudioState = {
        ...state,
        graphCanvasFilter: { kind: 'edgeNature', nature: 'hypothesis' },
        selectedGraphItemId: targetEdge?.id ?? state.selectedGraphItemId,
      };
      const tensionCount = fullGraph.edges.filter(
        (e) => e.trustTier === 'high_stakes' || e.status === 'suggested' || e.relationName.includes('CONTRADICT'),
      ).length;
      return attachReply(
        updated,
        `Highlighted the ${tensionCount} Tension / Hypothesis links (dashed amber) on the graph and opened ${targetEdge ? `"${targetEdge.fromName} ${targetEdge.relationLabel} ${targetEdge.toName}"` : 'the primary tension'} in the Evidence Dossier.`,
        {
          pageUpdate: { stage: 'studio', summary: 'Highlighted Tension / Hypothesis subgraph' },
        },
      );
    }

    if (/\b(observed|solid|factual|baseline)\b|已观察|实线|事实/i.test(text)) {
      const updated: StudioState = {
        ...state,
        graphCanvasFilter: { kind: 'edgeNature', nature: 'observed' },
      };
      return attachReply(
        updated,
        'Highlighted directly Observed (solid blue) links on the graph and dimmed unresolved hypotheses.',
        {
          pageUpdate: { stage: 'studio', summary: 'Highlighted Observed links on Graph' },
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
          ? 'Documents'
          : graphModMatch === 'audio'
          ? 'Audio'
          : graphModMatch === 'image'
          ? 'Photos'
          : 'Video';
      const updated: StudioState = {
        ...state,
        graphCanvasFilter: { kind: 'modality', modality: graphModMatch },
      };
      return attachReply(
        updated,
        `Highlighted all entities and links backed by ${modLabel} evidence on the graph.`,
        {
          pageUpdate: { stage: 'studio', summary: `Highlighted ${modLabel} evidence subgraph` },
        },
      );
    }

    // Switch lens while watching the live Graph
    if (/\b(maintenance lens|maintenance chain)\b|维修链路/i.test(text)) {
      const updated = { ...applyOntologyLens(state, 'audit'), stage: 'studio' as StageId, graphCanvasFilter: null };
      const nextG = deriveKnowledgeGraph(updated, true);
      return attachReply(
        updated,
        `Reframed the live Graph through the Maintenance Chain lens (${nextG.nodes.length} entities, ${nextG.edges.length} links).`,
        {
          pageUpdate: { stage: 'studio', summary: 'Reframed Graph via Maintenance Chain lens' },
        },
      );
    }

    if (/\b(safety lens|safety & perception|perception lens)\b|安全感知/i.test(text)) {
      const updated = { ...applyOntologyLens(state, 'safety'), stage: 'studio' as StageId, graphCanvasFilter: null };
      const nextG = deriveKnowledgeGraph(updated, true);
      return attachReply(
        updated,
        `Reframed the live Graph through the Safety & Perception lens (${nextG.nodes.length} entities, ${nextG.edges.length} links).`,
        {
          pageUpdate: { stage: 'studio', summary: 'Reframed Graph via Safety & Perception lens' },
        },
      );
    }

    // Focus a specific entity or link live on the Graph & Dossier
    const nodeTargetMap: ReadonlyArray<{ re: RegExp; id: string }> = [
      { re: /r-04|relay|cabinet|继电器/i, id: 'node-relay-r04' },
      { re: /lamp\s*#?07|lamp 07|路灯|7号灯/i, id: 'node-lamp-07' },
      { re: /wo-612|work order|ticket|工单/i, id: 'node-wo-612' },
      { re: /resident lin|lin|居民|林/i, id: 'node-lin' },
      { re: /south street|south st|南街/i, id: 'node-south-street' },
      { re: /east alley|东巷/i, id: 'node-east-alley' },
      { re: /blackout|darkness|dark|漆黑|停电|未亮/i, id: 'node-blackout' },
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
            `Focused "${matchedNode.name}" (${matchedNode.entityTypeName}) on the graph and opened its ${matchedNode.sliceIds.length} backing slices and ${relCount} connections in the Evidence Dossier.`,
            {
              pageUpdate: { stage: 'studio', summary: `Focused ${matchedNode.name} on Graph & Dossier` },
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
          `"${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}" is grounded in ${selEdge.sliceIds.length} slices across ${selEdge.sourceIds.length} sources (${Math.round(selEdge.confidence * 100)}% model confidence). ${selEdge.evidenceNote}`,
        );
      }
      if (selNode) {
        const rels = fullGraph.edges.filter(
          (e) => e.fromNodeId === selNode.id || e.toNodeId === selNode.id,
        );
        return attachReply(
          state,
          `"${selNode.name}" (${selNode.entityTypeName}) appears across ${selNode.sourceIds.length} sources (${selNode.modalities.join(', ')}) and connects to ${rels.length} ${rels.length === 1 ? 'relation' : 'relations'} on the graph.`,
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

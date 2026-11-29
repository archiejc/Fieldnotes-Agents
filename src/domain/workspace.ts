import {
  INITIAL_AGENT_MESSAGES,
  INITIAL_MENTIONS,
  INITIAL_RELATIONS,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  ONTOLOGY_LENSES,
  SLICE_FOCUS_THEMES,
  STAGED_PRESET_SOURCES,
  type AgentMessage,
  type ArtifactKind,
  type DataSlice,
  type EntityColorKey,
  type EntityMention,
  type OntologyEntityType,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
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
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
  EvidenceGapAction,
  FieldnotesAgentService,
  GeneratedArtifact,
  StageNudge,
};

export interface StudioState {
  stage: StageId;
  sourcesSubPage: SourcesSubPageId;
  highlightedSliceId: string | null;
  sources: ProjectSource[];
  slices: DataSlice[];
  sourceFilterId: string | null;
  curateModalityFilter: SourceModality | null;
  curateSignalFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  sourcesSidebarCollapsed: boolean;
  ontologyColdStart: boolean;
  activeLens: OntologyLensId | 'custom';
  schemaVersion: number;
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  mentions: EntityMention[];
  relations: RelationTriple[];
  selectedGraphItemId: string | null;
  includeSuggestedInGraph: boolean;
  activeArtifactKind: ArtifactKind;
  customSynthesisPrompt: string;
  generatedArtifact: GeneratedArtifact | null;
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
  return {
    ...state,
    generatedArtifact: generateArtifactFromKG(
      state,
      state.activeArtifactKind,
      state.customSynthesisPrompt,
      agent,
    ),
  };
}

export function createInitialStudioState(
  agent: FieldnotesAgentService = simulatedAgentService,
): StudioState {
  const baseLens = ONTOLOGY_LENSES.balanced;
  const initial: StudioState = {
    stage: 'sources',
    sourcesSubPage: 'curation',
    highlightedSliceId: null,
    sources: [...INITIAL_SOURCES],
    slices: [...INITIAL_SLICES],
    sourceFilterId: null,
    curateModalityFilter: null,
    curateSignalFilterId: null,
    activeSliceTheme: 'all',
    sourcesSidebarCollapsed: false,
    ontologyColdStart: false,
    activeLens: 'balanced',
    schemaVersion: 1,
    entityTypes: [...baseLens.entityTypes],
    relationTypes: [...baseLens.relationTypes],
    mentions: [...INITIAL_MENTIONS],
    relations: [...INITIAL_RELATIONS],
    selectedGraphItemId: 'REL-05',
    includeSuggestedInGraph: true,
    activeArtifactKind: 'framework',
    customSynthesisPrompt: '',
    generatedArtifact: null,
    dismissedNudgeIds: [],
    agentMessages: [...INITIAL_AGENT_MESSAGES],
    agentDrawerOpen: false,
    addSourceModalOpen: false,
    notice: '',
    seq: 100,
  };
  return withSyncedArtifact(initial, agent);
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
  themeFilter?: SliceFocusThemeId;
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
  const nextTheme =
    patch.themeFilter !== undefined ? patch.themeFilter : state.activeSliceTheme;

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
    const matchesTheme = nextTheme === 'all' || sl.themes.includes(nextTheme);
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
    nextTheme !== 'all';

  return withSyncedArtifact({
    ...state,
    sourceFilterId: nextSourceId,
    curateModalityFilter: nextModality,
    curateSignalFilterId: nextSignalId,
    activeSliceTheme: nextTheme,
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
  themeId: SliceFocusThemeId,
): StudioState {
  const slices = state.slices.map((sl) => ({
    ...sl,
    focused: themeId === 'all' ? true : sl.themes.includes(themeId),
  }));
  const sources = syncSourcesWithSlices(state.sources, slices);
  const focusedCount = slices.filter((sl) => sl.focused).length;
  const themeMeta = SLICE_FOCUS_THEMES.find((t) => t.id === themeId);
  return withSyncedArtifact({
    ...state,
    activeSliceTheme: themeId,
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
    entityTypes: [],
    relationTypes: [],
    notice:
      'Reset to Blank Start — apply a proposed lens or talk with the Co-Investigator to frame an ontology.',
  });
}

export function applyOntologyLens(state: StudioState, lensId: OntologyLensId): StudioState {
  const lens = ONTOLOGY_LENSES[lensId];
  return withSyncedArtifact({
    ...state,
    ontologyColdStart: false,
    activeLens: lensId,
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
  const endpointNodeIds = new Set([target.fromNodeId, target.toNodeId]);

  let verifiedEndpointMentions = 0;
  const mentions = state.mentions.map((m) => {
    if (
      m.status === 'suggested' &&
      endpointNodeIds.has(m.canonicalNodeId) &&
      isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor)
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

    return {
      error: null,
      state: withSyncedArtifact({
        ...state,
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

  return {
    error: null,
    state: withSyncedArtifact({
      ...state,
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
): boolean {
  if (!includedSourceIds.has(mention.sourceId)) return false;
  const anchor = mention.segmentId ?? mention.regionId;
  if (anchor && sliceFocusByAnchor.has(anchor)) {
    return sliceFocusByAnchor.get(anchor) === true;
  }
  return true;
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
  const sliceIdByAnchor = new Map(
    state.slices.map((sl) => [sl.anchorId, sl.id]),
  );
  const focusedSliceIds = new Set(
    state.slices.filter((sl) => sl.focused).map((sl) => sl.id),
  );
  const entityTypeMap = new Map(state.entityTypes.map((t) => [t.id, t]));
  const relationTypeMap = new Map(state.relationTypes.map((r) => [r.id, r]));

  const nodeMap = new Map<string, CanonicalGraphNode>();

  for (const m of state.mentions) {
    if (!isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor)) continue;
    const et = entityTypeMap.get(m.entityTypeId);
    if (!et) continue;
    if (m.status === 'rejected') continue;
    if (!includeSuggested && m.status !== 'verified') continue;

    const source = includedSources.get(m.sourceId)!;
    const anchor = m.segmentId ?? m.regionId;
    const resolvedSliceId = anchor ? sliceIdByAnchor.get(anchor) : undefined;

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
  const activeLensName =
    state.activeLens === 'custom'
      ? 'Custom Ontology'
      : ONTOLOGY_LENSES[state.activeLens].name;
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
  kind: ArtifactKind,
  customPrompt?: string,
  agent: FieldnotesAgentService = simulatedAgentService,
): GeneratedArtifact {
  const verifiedGraph = deriveKnowledgeGraph(state, false);
  const fullGraph = deriveKnowledgeGraph(state, true);
  const pendingLeads = fullGraph.edges.filter((e) => e.status === 'suggested');
  return agent.synthesizeDeliverable({
    kind,
    customPrompt: customPrompt ?? state.customSynthesisPrompt,
    schemaVersion: state.schemaVersion,
    entityTypes: state.entityTypes,
    sources: state.sources,
    verifiedGraph,
    pendingLeads,
  });
}

export function formatArtifactAsMarkdown(
  state: StudioState,
  artifact: GeneratedArtifact,
): string {
  const verifiedGraph = deriveKnowledgeGraph(state, false);
  const edgeMap = new Map(verifiedGraph.edges.map((e) => [e.id, e]));
  const nodeMap = new Map(verifiedGraph.nodes.map((n) => [n.id, n]));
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

  const verifiedGraph = deriveKnowledgeGraph(state, false);
  const fullGraph = deriveKnowledgeGraph(state, true);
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

  const agentMsg: AgentMessage = {
    id: `MSG-${nextSeq + 1}`,
    role: 'agent',
    timestamp,
    text: replyText,
    actions,
  };

  return {
    ...state,
    seq: nextSeq + 2,
    agentMessages: [...state.agentMessages, userMsg, agentMsg],
  };
}

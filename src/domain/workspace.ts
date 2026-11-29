import {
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

export interface CanonicalGraphNode {
  id: string;
  name: string;
  entityTypeId: string;
  entityTypeName: string;
  color: EntityColorKey;
  modalities: SourceModality[];
  sourceIds: string[];
  verifiedCount: number;
  suggestedCount: number;
  mentions: EntityMention[];
}

export interface DerivedGraphEdge {
  id: string;
  relationTypeId: string;
  relationName: string;
  relationLabel: string;
  fromNodeId: string;
  toNodeId: string;
  fromName: string;
  toName: string;
  sourceIds: string[];
  evidenceNote: string;
  confidence: number;
  status: VerificationStatus;
}

export interface DerivedKnowledgeGraph {
  nodes: CanonicalGraphNode[];
  edges: DerivedGraphEdge[];
}

export interface ArtifactSection {
  heading: string;
  body: string;
  citedEdgeIds: string[];
  citedNodeIds: string[];
}

export interface GeneratedArtifact {
  kind: ArtifactKind;
  title: string;
  subtitle: string;
  generatedAtVersion: number;
  groundedNodeCount: number;
  groundedEdgeCount: number;
  sections: ArtifactSection[];
}

export interface StudioState {
  stage: StageId;
  sourcesSubPage: SourcesSubPageId;
  highlightedSliceId: string | null;
  sources: ProjectSource[];
  slices: DataSlice[];
  sourceFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  sourcesSidebarCollapsed: boolean;
  selectedSourceId: string;
  ontologyColdStart: boolean;
  activeLens: OntologyLensId | 'custom';
  schemaVersion: number;
  schemaLocked: boolean;
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  mentions: EntityMention[];
  relations: RelationTriple[];
  selectedGraphItemId: string | null;
  includeSuggestedInGraph: boolean;
  activeArtifactKind: ArtifactKind;
  generatedArtifact: GeneratedArtifact | null;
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

export function createInitialStudioState(): StudioState {
  const baseLens = ONTOLOGY_LENSES.balanced;
  const initial: StudioState = {
    stage: 'sources',
    sourcesSubPage: 'curation',
    highlightedSliceId: null,
    sources: [...INITIAL_SOURCES],
    slices: [...INITIAL_SLICES],
    sourceFilterId: null,
    activeSliceTheme: 'all',
    sourcesSidebarCollapsed: false,
    selectedSourceId: 'SRC-01',
    ontologyColdStart: false,
    activeLens: 'balanced',
    schemaVersion: 1,
    schemaLocked: true,
    entityTypes: [...baseLens.entityTypes],
    relationTypes: [...baseLens.relationTypes],
    mentions: [...INITIAL_MENTIONS],
    relations: [...INITIAL_RELATIONS],
    selectedGraphItemId: 'REL-02',
    includeSuggestedInGraph: true,
    activeArtifactKind: 'framework',
    generatedArtifact: null,
    agentMessages: [...INITIAL_AGENT_MESSAGES],
    agentDrawerOpen: false,
    addSourceModalOpen: false,
    notice: '',
    seq: 100,
  };
  return {
    ...initial,
    generatedArtifact: generateArtifactFromKG(initial, 'framework'),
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
  return {
    ...state,
    sources,
    slices,
    notice: `${current.title} ${nextIncluded ? 'included in' : 'excluded from'} active focus.`,
  };
}

export function focusAllSources(state: StudioState, focused: boolean): StudioState {
  const sources = state.sources.map((s) => ({ ...s, included: focused }));
  const slices = state.slices.map((sl) => ({ ...sl, focused }));
  return {
    ...state,
    sources,
    slices,
    notice: focused ? 'All preprocessed slices selected for focus.' : 'Cleared slice focus selection.',
  };
}

export function toggleSliceFocus(state: StudioState, sliceId: string): StudioState {
  const slices = state.slices.map((sl) =>
    sl.id === sliceId ? { ...sl, focused: !sl.focused } : sl,
  );
  const sources = syncSourcesWithSlices(state.sources, slices);
  const target = slices.find((sl) => sl.id === sliceId);
  return {
    ...state,
    slices,
    sources,
    notice: target
      ? `Slice ${target.id} ${target.focused ? 'added to' : 'removed from'} focus.`
      : state.notice,
  };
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
  return {
    ...state,
    activeSliceTheme: themeId,
    sourceFilterId: null,
    slices,
    sources,
    notice: `Focused ${focusedCount} preprocessed slices under "${themeMeta?.label ?? themeId}".`,
  };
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
  return {
    ...state,
    activeSliceTheme: 'all',
    slices,
    sources,
    notice: `Focused ${focusedCount} preprocessed slices mentioning "${clusterLabel}".`,
  };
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
  return {
    ...state,
    slices,
    sources,
    notice: `Included ${sliceIds.length} modality slices in active focus.`,
  };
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
  return {
    ...state,
    stage: 'sources',
    sourcesSubPage: src.modality,
    sourceFilterId: null,
    highlightedSliceId: sliceId,
    notice: `Opened ${src.modality.toUpperCase()} curation result for ${sliceId}.`,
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

export function addPresetSource(state: StudioState, presetId: string): StudioState {
  const preset = STAGED_PRESET_SOURCES.find((p) => p.presetId === presetId);
  if (!preset) return state;
  if (state.sources.some((s) => s.id === preset.source.id)) {
    return {
      ...state,
      selectedSourceId: preset.source.id,
      sourcesSubPage: preset.source.modality,
      sourceFilterId: preset.source.id,
      highlightedSliceId: null,
      stage: 'sources',
      addSourceModalOpen: false,
      notice: `${preset.source.title} is already preprocessed.`,
    };
  }
  return {
    ...state,
    sources: [...state.sources, preset.source],
    slices: [...state.slices, ...preset.slices],
    mentions: [...state.mentions, ...preset.mentions],
    relations: [...state.relations, ...preset.relations],
    selectedSourceId: preset.source.id,
    sourcesSubPage: preset.source.modality,
    sourceFilterId: null,
    highlightedSliceId: preset.slices[0]?.id ?? null,
    activeSliceTheme: 'all',
    stage: 'sources',
    addSourceModalOpen: false,
    notice: `Preprocessed ${preset.source.title} into ${preset.slices.length} new data slice(s).`,
  };
}

export function addCustomNoteSource(
  state: StudioState,
  title: string,
  modality: SourceModality,
  rawContent: string,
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
    modality === 'pdf'
      ? '.pdf'
      : modality === 'audio'
      ? '.mp3'
      : modality === 'image'
      ? '.jpg'
      : '.txt';

  const newSource: ProjectSource = {
    id: newId,
    title: cleanTitle,
    filename: `${cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_')}${ext}`,
    modality,
    included: true,
    meta: `${modality.toUpperCase()} · Field Note`,
    dateRecorded: 'Just added',
    summary: cleanBody.slice(0, 140),
    durationSec: modality === 'audio' ? 24 : undefined,
    waveform:
      modality === 'audio'
        ? [30, 55, 72, 48, 64, 86, 51, 39, 68, 78, 44, 35, 62, 74, 52, 40]
        : undefined,
    imageUrl:
      modality === 'image'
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
    segments:
      modality !== 'image'
        ? [
            {
              id: segId,
              locator: modality === 'audio' ? '00:00–00:24' : 'Section 01',
              startTimeSec: modality === 'audio' ? 0 : undefined,
              endTimeSec: modality === 'audio' ? 24 : undefined,
              speaker: modality === 'transcript' ? 'Field Researcher' : undefined,
              text: cleanBody,
            },
          ]
        : undefined,
  };

  // Auto-detect if Lamp #07, South Street, or East Alley is mentioned for instant detective delight
  const autoMentions: EntityMention[] = [];
  if (/lamp|07|light/i.test(cleanBody) && state.entityTypes[0]) {
    const assetType = state.entityTypes.find((t) => t.id === 'ET-ASSET') ?? state.entityTypes[0];
    autoMentions.push({
      id: `M-${nextSeq}`,
      canonicalNodeId: 'node-lamp-07',
      canonicalName: 'Lamp #07',
      entityTypeId: assetType.id,
      sourceId: newId,
      locator: modality === 'image' ? 'Box #1 · Annotated Evidence' : newSource.segments![0].locator,
      segmentId: modality !== 'image' ? segId : undefined,
      regionId: modality === 'image' ? `${newId}-R1` : undefined,
      excerpt: cleanBody.slice(0, 90),
      confidence: 0.88,
      rationale: 'Auto-detected lighting reference in newly added source.',
      status: 'suggested',
    });
  }

  const anchorId = modality === 'image' ? `${newId}-R1` : segId;
  const inferredThemes: Array<Exclude<SliceFocusThemeId, 'all'>> = [];
  if (/dark|unlit|wo-612|contradict/i.test(cleanBody)) inferredThemes.push('contradiction');
  if (/street|walk|detour|pedestrian|route/i.test(cleanBody)) inferredThemes.push('mobility');
  if (/lamp|07|relay|fuse|power|driver/i.test(cleanBody)) inferredThemes.push('hardware');
  if (inferredThemes.length === 0) inferredThemes.push('hardware');

  const newSlice: DataSlice = {
    id: `SLC-${state.slices.length + 1}`,
    sourceId: newId,
    anchorId,
    method:
      modality === 'pdf'
        ? 'OCR Block'
        : modality === 'audio'
        ? 'ASR + Audio'
        : modality === 'image'
        ? 'Vision Crop'
        : 'Speaker Turn',
    locator: modality === 'image' ? 'Region #1' : modality === 'audio' ? '00:00–00:24' : 'Section 01',
    headline: cleanTitle,
    summary: cleanBody.length > 150 ? `${cleanBody.slice(0, 147)}…` : cleanBody,
    fields: [
      { label: 'Source', value: newId },
      { label: 'Status', value: 'Normalized' },
    ],
    themes: inferredThemes,
    rawQuote: modality !== 'image' ? cleanBody : undefined,
    audioRangeSec: modality === 'audio' ? [0, 24] : undefined,
    regionId: modality === 'image' ? anchorId : undefined,
    boundary: 'Newly ingested field slice; cross-source corroboration pending ontology review.',
    focused: true,
  };

  return {
    error: null,
    state: {
      ...state,
      seq: nextSeq + 1,
      sources: [...state.sources, newSource],
      slices: [...state.slices, newSlice],
      mentions: [...state.mentions, ...autoMentions],
      selectedSourceId: newId,
      sourcesSubPage: modality,
      sourceFilterId: null,
      highlightedSliceId: newSlice.id,
      activeSliceTheme: 'all',
      stage: 'sources',
      addSourceModalOpen: false,
      notice: `Preprocessed "${cleanTitle}" into slice ${newSlice.id}.`,
    },
  };
}

export function resetToColdStart(state: StudioState): StudioState {
  return {
    ...state,
    ontologyColdStart: true,
    schemaLocked: false,
    entityTypes: [],
    relationTypes: [],
    notice: 'Reset to Cold Start — talk with the Co-Investigator or pick a lens to discover an ontology.',
  };
}

export function applyOntologyLens(state: StudioState, lensId: OntologyLensId): StudioState {
  const lens = ONTOLOGY_LENSES[lensId];
  return {
    ...state,
    ontologyColdStart: false,
    activeLens: lensId,
    schemaVersion: state.schemaVersion + 1,
    schemaLocked: true,
    entityTypes: [...lens.entityTypes],
    relationTypes: [...lens.relationTypes],
    notice: `Applied "${lens.name}" (Schema v${state.schemaVersion + 1}).`,
  };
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
    state: {
      ...state,
      seq: nextSeq,
      ontologyColdStart: false,
      activeLens: 'custom',
      schemaVersion: state.schemaVersion + 1,
      entityTypes: [...state.entityTypes, newType],
      notice: `Added entity type "${trimmed}" to Ontology v${state.schemaVersion + 1}.`,
    },
  };
}

export function removeEntityType(state: StudioState, entityTypeId: string): StudioState {
  return {
    ...state,
    activeLens: 'custom',
    schemaVersion: state.schemaVersion + 1,
    entityTypes: state.entityTypes.filter((t) => t.id !== entityTypeId),
    relationTypes: state.relationTypes.filter(
      (r) => r.fromTypeId !== entityTypeId && r.toTypeId !== entityTypeId,
    ),
    notice: 'Removed entity type and dependent relation rules.',
  };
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
    state: {
      ...state,
      seq: nextSeq,
      ontologyColdStart: false,
      activeLens: 'custom',
      schemaVersion: state.schemaVersion + 1,
      relationTypes: [...state.relationTypes, newRel],
      notice: `Added relation "${formattedName}" to Ontology v${state.schemaVersion + 1}.`,
    },
  };
}

export function reviewMention(
  state: StudioState,
  mentionId: string,
  status: VerificationStatus,
  overrideEntityTypeId?: string,
): StudioState {
  const mentions = state.mentions.map((m) =>
    m.id === mentionId
      ? {
          ...m,
          status,
          entityTypeId: overrideEntityTypeId ?? m.entityTypeId,
        }
      : m,
  );
  return {
    ...state,
    mentions,
    notice: `Mention ${mentionId} marked as ${status}.`,
  };
}

export function reviewRelation(
  state: StudioState,
  relationId: string,
  status: VerificationStatus,
): StudioState {
  const relations = state.relations.map((r) => (r.id === relationId ? { ...r, status } : r));
  return {
    ...state,
    relations,
    notice: `Relation ${relationId} marked as ${status}.`,
  };
}

export function approveHighConfidence(state: StudioState): StudioState {
  const includedIds = new Set(state.sources.filter((s) => s.included).map((s) => s.id));
  const validEntityTypes = new Set(state.entityTypes.map((e) => e.id));
  const validRelTypes = new Set(state.relationTypes.map((r) => r.id));

  let count = 0;
  const mentions = state.mentions.map((m) => {
    if (
      m.status === 'suggested' &&
      m.confidence >= 0.9 &&
      includedIds.has(m.sourceId) &&
      validEntityTypes.has(m.entityTypeId)
    ) {
      count++;
      return { ...m, status: 'verified' as const };
    }
    return m;
  });

  const relations = state.relations.map((r) => {
    if (
      r.status === 'suggested' &&
      r.confidence >= 0.9 &&
      r.sourceIds.some((sid) => includedIds.has(sid)) &&
      validRelTypes.has(r.relationTypeId)
    ) {
      count++;
      return { ...r, status: 'verified' as const };
    }
    return r;
  });

  return {
    ...state,
    mentions,
    relations,
    notice: count > 0 ? `Verified ${count} high-confidence NER & REL clues.` : 'No pending ≥90% clues to approve.',
  };
}

export function addManualMention(
  state: StudioState,
  params: {
    canonicalName: string;
    entityTypeId: string;
    sourceId: string;
    locator: string;
    excerpt: string;
    segmentId?: string;
    regionId?: string;
  },
): { state: StudioState; error: string | null } {
  const name = params.canonicalName.trim();
  const excerpt = params.excerpt.trim();
  if (!name || !excerpt) {
    return { state, error: 'Entity label and evidence excerpt are required.' };
  }
  if (!params.entityTypeId) {
    return { state, error: 'Select an ontology entity type first.' };
  }

  const nextSeq = state.seq + 1;
  // Reuse canonical node ID if same canonical name already exists
  const existingNode = state.mentions.find(
    (m) => m.canonicalName.toLowerCase() === name.toLowerCase(),
  );
  const canonicalNodeId =
    existingNode?.canonicalNodeId ??
    `node-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${nextSeq}`;

  const mention: EntityMention = {
    id: `M-${nextSeq}`,
    canonicalNodeId,
    canonicalName: name,
    entityTypeId: params.entityTypeId,
    sourceId: params.sourceId,
    locator: params.locator,
    segmentId: params.segmentId,
    regionId: params.regionId,
    excerpt,
    confidence: 1.0,
    rationale: 'Manually tagged by investigator.',
    status: 'verified',
  };

  return {
    error: null,
    state: {
      ...state,
      seq: nextSeq,
      mentions: [mention, ...state.mentions],
      notice: `Tagged "${name}" as verified entity.`,
    },
  };
}

export function addManualRelation(
  state: StudioState,
  params: {
    fromNodeId: string;
    relationTypeId: string;
    toNodeId: string;
    sourceId: string;
    evidenceNote: string;
  },
): { state: StudioState; error: string | null } {
  if (!params.fromNodeId || !params.relationTypeId || !params.toNodeId) {
    return { state, error: 'Choose source entity, relation type, and target entity.' };
  }
  if (params.fromNodeId === params.toNodeId) {
    return { state, error: 'Select two distinct entities to connect.' };
  }
  const nextSeq = state.seq + 1;
  const newTriple: RelationTriple = {
    id: `REL-${nextSeq}`,
    relationTypeId: params.relationTypeId,
    fromNodeId: params.fromNodeId,
    toNodeId: params.toNodeId,
    sourceIds: [params.sourceId],
    evidenceNote: params.evidenceNote.trim() || 'Linked manually on detective labeling board.',
    confidence: 1.0,
    status: 'verified',
  };

  return {
    error: null,
    state: {
      ...state,
      seq: nextSeq,
      relations: [newTriple, ...state.relations],
      notice: 'Connected verified relation triple into Knowledge Graph.',
    },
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
    const existing = nodeMap.get(m.canonicalNodeId);
    if (existing) {
      existing.mentions.push(m);
      if (!existing.sourceIds.includes(m.sourceId)) {
        existing.sourceIds.push(m.sourceId);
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
    const activeSourceIds = r.sourceIds.filter((sid) => includedSources.has(sid));
    if (activeSourceIds.length === 0) continue;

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
      evidenceNote: r.evidenceNote,
      confidence: r.confidence,
      status: r.status,
    });
  }

  return {
    nodes: Array.from(nodeMap.values()),
    edges,
  };
}

export function generateArtifactFromKG(
  state: StudioState,
  kind: ArtifactKind,
): GeneratedArtifact {
  // Artifacts strictly consume VERIFIED Knowledge Graph nodes & triples!
  const verifiedGraph = deriveKnowledgeGraph(state, false);
  const nodes = verifiedGraph.nodes;
  const edges = verifiedGraph.edges;

  const hasContradictionVerified = edges.some((e) => e.relationName.includes('CONTRADICT') || e.relationName.includes('INVALIDATE'));
  const hasRelayCauseVerified = edges.some((e) => e.fromNodeId === 'node-relay-r04');
  const multiModalNodes = nodes.filter((n) => n.modalities.length >= 2);

  if (kind === 'framework') {
    return {
      kind: 'framework',
      title: 'Socio-Technical Nighttime Mobility Research Framework',
      subtitle: `Synthesized strictly from ${nodes.length} verified KG entities & ${edges.length} verified relational triples (Ontology v${state.schemaVersion}).`,
      generatedAtVersion: state.schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      sections: [
        {
          heading: '1. Core Theoretical Constructs (Mapped from Ontology)',
          body:
            state.entityTypes.length > 0
              ? `Active ontology establishes ${state.entityTypes.length} structural dimensions (${state.entityTypes
                  .map((e) => e.name)
                  .join(', ')}). Cross-modal entity resolution links ${
                  multiModalNodes.length
                } shared anchors (${multiModalNodes.map((n) => n.name).join(', ') || 'Lamp #07'}) across documentary, acoustic, and visual evidence.`
              : 'No ontology entities are currently defined. Discover or lock an ontology first to ground constructs.',
          citedNodeIds: nodes.slice(0, 3).map((n) => n.id),
          citedEdgeIds: edges.slice(0, 2).map((e) => e.id),
        },
        {
          heading: '2. Verified Behavioral & Operational Mechanism',
          body: hasContradictionVerified
            ? 'Verified KG triples demonstrate an "Administrative Closure vs. Lived Darkness" gap: daytime component swaps (Work Order #WO-612) fail to restore nighttime perceived safety when dusk control loops go untested, sustaining pedestrian detours toward commercial storefront spillover on South Street.'
            : 'Current verified triples confirm nighttime pedestrian rerouting away from East Alley Junction toward South Street alongside logged maintenance on Lamp #07. Note: Pending contradiction clues between the June 18 patrol audio and Work Order #WO-612 are not yet verified in the KG.',
          citedNodeIds: ['node-lin', 'node-east-alley', 'node-south-street'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges
            .filter((e) => ['REL-02', 'REL-03', 'REL-04', 'REL-05'].includes(e.id))
            .map((e) => e.id),
        },
        {
          heading: '3. Next Empirical Sampling Protocol',
          body: hasRelayCauseVerified
            ? 'Because Wall Relay Cabinet R-04 is verified in the KG as triggering the blackout, field sampling should pair post-21:00 lux metering with photoresistor latch diagnostics across all R-series cabinets.'
            : 'Verify the candidate Wall Relay Cabinet R-04 clues in Labeling (PDF p.2 + MP3 00:15) or add sensor footfall data to complete the causal mechanism.',
          citedNodeIds: nodes.filter((n) => n.id === 'node-lamp-07' || n.id === 'node-relay-r04').map((n) => n.id),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-01' || e.id === 'REL-06').map((e) => e.id),
        },
      ],
    };
  }

  if (kind === 'design') {
    return {
      kind: 'design',
      title: 'Urban Lighting & Maintenance Redesign Brief',
      subtitle: `Actionable system & spatial interventions traced to ${edges.length} verified KG triples.`,
      generatedAtVersion: state.schemaVersion,
      groundedNodeCount: nodes.length,
      groundedEdgeCount: edges.length,
      sections: [
        {
          heading: 'Intervention A · Dusk-Verified Work Order Protocol',
          body: hasContradictionVerified
            ? 'Replace daytime-only bench sign-off on tickets like #WO-612 with mandatory post-dusk luminaire telemetry or resident QR check-in before a ticket can transition to CLOSED.'
            : 'Link municipal work-order closure (#WO-612) to nighttime illumination confirmation at Lamp #07 so daytime bench tests cannot mask nocturnal outages.',
          citedNodeIds: ['node-wo-612', 'node-lamp-07'].filter((id) => nodes.some((n) => n.id === id)),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-05').map((e) => e.id),
        },
        {
          heading: 'Intervention B · Relay Cabinet R-04 Contactor Retrofit',
          body: hasRelayCauseVerified
            ? 'Verified acoustic & inspection triples isolate Wall Relay Cabinet R-04 dusk contactor chatter as the single point of failure; prioritize sealed solid-state photo-relays at East Alley Junction.'
            : 'Inspect upstream relay control hardware at East Alley Junction (currently queued in candidate clues) rather than repeatedly swapping Lamp #07 internal drivers.',
          citedNodeIds: ['node-lamp-07', 'node-east-alley', 'node-relay-r04'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-01' || e.id === 'REL-06' || e.id === 'REL-07').map((e) => e.id),
        },
        {
          heading: 'Intervention C · Transitional Wayfinding Along South Street Threshold',
          body: 'Bridge the dark corner threshold between East Alley Junction and South Street commercial spillover with secondary low-glare pedestrian bollards.',
          citedNodeIds: ['node-east-alley', 'node-south-street'].filter((id) =>
            nodes.some((n) => n.id === id),
          ),
          citedEdgeIds: edges.filter((e) => e.id === 'REL-03' || e.id === 'REL-04').map((e) => e.id),
        },
      ],
    };
  }

  const pendingMentions = state.mentions.filter((m) => m.status === 'suggested').length;
  const pendingRelations = state.relations.filter((r) => r.status === 'suggested').length;

  return {
    kind: 'contradictions',
    title: 'Detective Cross-Source Discrepancy & Blindspot Audit',
    subtitle: `Cross-examining PDF logs, interview transcripts, MP3 audio, and site photography.`,
    generatedAtVersion: state.schemaVersion,
    groundedNodeCount: nodes.length,
    groundedEdgeCount: edges.length,
    sections: [
      {
        heading: 'Discrepancy 01 · June 12 Repair Log vs. June 18 Night Reality',
        body: hasContradictionVerified
          ? 'CONFIRMED CONFLICT IN KG: Work Order #WO-612 claims Lamp #07 was repaired June 12, directly contradicted by verified Post-Repair Darkness observed on June 16 (Transcript) and June 18 (MP3 & Night Photo).'
          : 'UNVERIFIED LEAD: Work Order #WO-612 logs a June 12 fix on Lamp #07, but Post-Repair Darkness is present in the June 18 audio. Approve relation REL-05 (CONTRADICTS) in Labeling to lock this conflict into the KG.',
        citedNodeIds: ['node-wo-612', 'node-lamp-07', 'node-blackout'].filter((id) =>
          nodes.some((n) => n.id === id),
        ),
        citedEdgeIds: edges.filter((e) => e.id === 'REL-02' || e.id === 'REL-05').map((e) => e.id),
      },
      {
        heading: 'Discrepancy 02 · Unverified Queue & Missing Population Scope',
        body: `There are currently ${pendingMentions} unverified NER mentions and ${pendingRelations} unverified REL links awaiting human review. Additionally, Resident Lin's transcript documents individual avoidance, but population-wide pedestrian volume requires adding the Mobility Sensor PDF source.`,
        citedNodeIds: ['node-lin', 'node-east-alley'].filter((id) => nodes.some((n) => n.id === id)),
        citedEdgeIds: edges.filter((e) => e.id === 'REL-03').map((e) => e.id),
      },
    ],
  };
}

export function sendAgentMessage(state: StudioState, rawPrompt: string): StudioState {
  const text = rawPrompt.trim();
  if (!text) return state;

  const nextSeq = state.seq + 1;
  const now = new Date();
  const timestamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const userMsg: AgentMessage = {
    id: `MSG-${nextSeq}`,
    role: 'user',
    timestamp,
    text,
  };

  const lower = text.toLowerCase();
  let replyText = '';
  let actions: AgentActionChip[] = [];

  if (lower.includes('ontology') || lower.includes('schema') || lower.includes('idea') || lower.includes('start')) {
    replyText =
      'Looking across your PDF work order, interview, MP3 recording, and alley photo, a 5-part Socio-Technical Ontology works best: Actor, Corridor, GridAsset, Condition, and OfficialRecord—especially with a CONTRADICTS relation so you can capture when field audio disproves a closed ticket.';
    actions = [
      {
        id: `ACT-${nextSeq}-1`,
        label: 'Apply Socio-Technical Schema',
        actionType: 'apply_lens',
        payload: 'balanced',
      },
      {
        id: `ACT-${nextSeq}-2`,
        label: 'Try Safety Perception Schema',
        actionType: 'apply_lens',
        payload: 'safety',
      },
    ];
  } else if (lower.includes('contradict') || lower.includes('mp3') || lower.includes('why') || lower.includes('dark')) {
    replyText =
      'Here is the smoking gun across modalities: PDF Page 2 admits Relay Cabinet R-04 dusk trigger went untested on June 12, and in the June 18 MP3 (00:15–00:29) you can hear R-04 clicking without latching power to Lamp #07.';
    actions = [
      {
        id: `ACT-${nextSeq}-1`,
        label: 'Open MP3 Clue (00:15)',
        actionType: 'inspect_source',
        payload: 'SRC-03',
      },
      {
        id: `ACT-${nextSeq}-2`,
        label: 'Approve ≥90% Clues into KG',
        actionType: 'approve_high_conf',
        payload: 'all',
      },
    ];
  } else if (lower.includes('framework') || lower.includes('design') || lower.includes('report') || lower.includes('generate')) {
    replyText =
      'I can synthesize either a Research Framework or an Urban & Grid Redesign Brief strictly grounded in your verified Knowledge Graph triples—so every claim traces back to labeled PDF, audio, or photo evidence.';
    actions = [
      {
        id: `ACT-${nextSeq}-1`,
        label: 'Generate Research Framework',
        actionType: 'generate_artifact',
        payload: 'framework',
      },
      {
        id: `ACT-${nextSeq}-2`,
        label: 'Generate Design Brief',
        actionType: 'generate_artifact',
        payload: 'design',
      },
    ];
  } else {
    const pendingCount =
      state.mentions.filter((m) => m.status === 'suggested').length +
      state.relations.filter((r) => r.status === 'suggested').length;
    replyText = `Noted. With ${state.entityTypes.length} entity types active in Ontology v${state.schemaVersion}, you currently have ${pendingCount} suggested NER/REL clues ready to verify before locking your final Knowledge Graph artifact.`;
    actions = [
      {
        id: `ACT-${nextSeq}-1`,
        label: 'Go to NER/REL Labeling',
        actionType: 'goto_stage',
        payload: 'labeling',
      },
      {
        id: `ACT-${nextSeq}-2`,
        label: 'Open Graph Studio',
        actionType: 'goto_stage',
        payload: 'studio',
      },
    ];
  }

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

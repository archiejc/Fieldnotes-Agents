import {
  CASE_04_INITIAL_NODES, CASE_04_LENSES, CASE_04_PROJECT_ID, CASE_04_THEMES, CASE_DOSSIER_TITLE,
  INITIAL_AGENT_MESSAGES, INITIAL_MENTIONS, INITIAL_RELATIONS, INITIAL_SLICES, INITIAL_SOURCES,
  ONTOLOGY_LENSES, SLICE_FOCUS_THEMES, STAGED_PRESET_SOURCES, getSliceContentCategory,
  type AgentActionChip, type AgentMessage, type ArtifactKind, type CanonicalNodeMeta,
  type DataSlice, type DeliverableKind, type EdgeNature, type EntityColorKey,
  type EntityMention, type GraphCanvasFilter, type OntologyEntityType, type OntologyLensConfig,
  type OntologyLensId, type OntologyRelationType, type PageUpdateNotice, type ProjectSource,
  type ProjectThemeItem, type RelationTriple, type SliceContentCategory, type SliceFocusThemeId,
  type SourceModality, type SourcesSubPageId, type StageId, type VerificationStatus,
} from './data';
import type { AppLocale } from './i18n';
import { case04TemplateId } from './case04Ids';
import { computeSliceDistribution } from './distribution';
import {
  simulatedAgentService,
  type ArtifactSection, type CanonicalGraphNode, type DerivedGraphEdge,
  type DerivedKnowledgeGraph, type EvidenceGapAction, type FieldnotesAgentService,
  type GeneratedArtifact, type StageNudge,
} from './agentService';

export type {
  ArtifactSection, CanonicalGraphNode, CanonicalNodeMeta, DeliverableKind, DerivedGraphEdge,
  DerivedKnowledgeGraph, EdgeNature, EvidenceGapAction, FieldnotesAgentService,
  GeneratedArtifact, OntologyLensConfig, ProjectThemeItem, StageNudge,
};

const PRESET_LENSES = new Set<string>(['balanced', 'safety', 'audit']);
const PRESET_THEMES = new Set<string>(['all', 'contradiction', 'mobility', 'hardware']);
const isPresetOntologyLensId = (id: string | null | undefined): id is Exclude<OntologyLensId, 'custom'> => Boolean(id && PRESET_LENSES.has(id));
const isPresetSliceFocusThemeId = (id: string | null | undefined): id is SliceFocusThemeId => Boolean(id && PRESET_THEMES.has(id));

const CLEARED_CURATE_FILTERS = {
  sourceFilterId: null, curateModalityFilter: null, curateContentCategoryFilter: null, curateSignalFilterId: null, activeSliceTheme: 'all' as SliceFocusThemeId, activeThemeSlug: 'all',
};

import type { ProjectWorkspaceDirStatus } from './apiTypes';

export interface StudioState {
  projectId?: string;
  projectTitle?: string;
  caseDossierTitle?: string;
  isCase04Seed?: boolean;
  workspaceDir?: string | null;
  workspaceDirStatus?: ProjectWorkspaceDirStatus;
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

export interface CurateFilterPatch {
  sourceFilterId?: string | null;
  modalityFilter?: SourceModality | null;
  contentCategoryFilter?: SliceContentCategory | null;
  signalFilterId?: string | null;
  themeFilter?: SliceFocusThemeId | string;
}

function syncSourcesWithSlices(sources: ProjectSource[], slices: DataSlice[]): ProjectSource[] {
  return sources.map((src) => {
    const srcSlices = slices.filter((sl) => sl.sourceId === src.id);
    return srcSlices.length === 0 ? src : { ...src, included: srcSlices.some((sl) => sl.focused) };
  });
}

function withSyncedArtifact(state: StudioState, agent: FieldnotesAgentService = simulatedAgentService): StudioState {
  if (state.isCase04Seed === false || state.latestArtifact?.id) return state;
  const generatedArtifact = generateArtifactFromKG(state, state.activeArtifactKind, state.customSynthesisPrompt, agent);
  return { ...state, generatedArtifact, latestArtifact: generatedArtifact };
}

export function createInitialStudioState(agent: FieldnotesAgentService = simulatedAgentService): StudioState {
  const baseLens = ONTOLOGY_LENSES.balanced;
  const initial: StudioState = {
    projectId: CASE_04_PROJECT_ID, projectTitle: CASE_DOSSIER_TITLE, caseDossierTitle: CASE_DOSSIER_TITLE, isCase04Seed: true,
    stage: 'sources', sourcesSubPage: 'curation', highlightedSliceId: null, sources: [...INITIAL_SOURCES], slices: [...INITIAL_SLICES],
    ...CLEARED_CURATE_FILTERS,
    projectThemes: CASE_04_THEMES.map((t) => ({ ...t })), sourcesSidebarCollapsed: false, ontologyColdStart: false, activeLens: 'balanced', activeLensId: 'balanced',
    lenses: CASE_04_LENSES.map((l) => ({ ...l, entityTypes: [...l.entityTypes], relationTypes: [...l.relationTypes] })), schemaVersion: 1,
    entityTypes: [...baseLens.entityTypes], relationTypes: [...baseLens.relationTypes],
    canonicalNodes: CASE_04_INITIAL_NODES.map((n) => ({ ...n, aliases: n.aliases ? [...n.aliases] : undefined })), mentions: [...INITIAL_MENTIONS],
    relations: [...INITIAL_RELATIONS], selectedGraphItemId: 'REL-05', graphCanvasFilter: null, includeSuggestedInGraph: true,
    activeArtifactKind: 'framework', customSynthesisPrompt: '', generatedArtifact: null, latestArtifact: null,
    artifactHistory: [], dismissedNudgeIds: [], agentMessages: [...INITIAL_AGENT_MESSAGES], agentDrawerOpen: false, addSourceModalOpen: false, notice: '', seq: 100,
  };
  const synced = withSyncedArtifact(initial, agent);
  return { ...synced, artifactHistory: synced.generatedArtifact ? [synced.generatedArtifact] : [] };
}

export function toggleSourceInclusion(state: StudioState, sourceId: string): StudioState {
  const current = state.sources.find((s) => s.id === sourceId);
  if (!current) return state;
  const nextIncluded = !current.included;
  return withSyncedArtifact({
    ...state,
    sources: state.sources.map((s) => (s.id === sourceId ? { ...s, included: nextIncluded } : s)),
    slices: state.slices.map((sl) => (sl.sourceId === sourceId ? { ...sl, focused: nextIncluded } : sl)),
    notice: `${current.title}已${nextIncluded ? '纳入' : '移出'}当前聚焦范围。`,
  });
}

export function applyCurateFilters(state: StudioState, patch: CurateFilterPatch): StudioState {
  let nextSourceId = patch.sourceFilterId !== undefined ? patch.sourceFilterId : state.sourceFilterId;
  let nextModality = patch.modalityFilter !== undefined ? patch.modalityFilter : state.curateModalityFilter;
  let nextContentCategory =
    patch.contentCategoryFilter !== undefined ? patch.contentCategoryFilter : (state.curateContentCategoryFilter ?? null);
  const nextSignalId = patch.signalFilterId !== undefined ? patch.signalFilterId : state.curateSignalFilterId;

  const fallbackThemeSlug = state.activeThemeSlug !== undefined
    ? (isPresetSliceFocusThemeId(state.activeThemeSlug) && state.activeThemeSlug !== state.activeSliceTheme
      ? state.activeSliceTheme
      : state.activeThemeSlug)
    : state.activeSliceTheme;
  const rawThemeSlug = patch.themeFilter !== undefined ? patch.themeFilter : fallbackThemeSlug;
  const matchedTheme = rawThemeSlug !== 'all'
    ? state.projectThemes?.find((t) => t.slug === rawThemeSlug || t.id === rawThemeSlug)
    : undefined;
  const nextThemeSlug = matchedTheme ? matchedTheme.slug : rawThemeSlug;
  const nextSliceTheme: SliceFocusThemeId = isPresetSliceFocusThemeId(nextThemeSlug) ? nextThemeSlug : 'all';
  const sourceMap = new Map(state.sources.map((s) => [s.id, s]));

  if (patch.contentCategoryFilter != null) nextModality = null;
  else if (patch.modalityFilter != null) nextContentCategory = null;

  if (patch.sourceFilterId != null) {
    nextModality = null;
  } else if (patch.modalityFilter != null && nextSourceId) {
    if (sourceMap.get(nextSourceId)?.modality !== patch.modalityFilter) nextSourceId = null;
  }
  if (patch.contentCategoryFilter != null && nextSourceId) {
    const hasMatch = state.slices.some((sl) => sl.sourceId === nextSourceId && getSliceContentCategory(sl, sourceMap.get(sl.sourceId)) === patch.contentCategoryFilter);
    if (!hasMatch) nextSourceId = null;
  }

  let signalSliceIdSet: Set<string> | null = null;
  if (nextSignalId) {
    const sigDist = computeSliceDistribution({ sources: state.sources, slices: state.slices, sourceFilterId: null, modalityFilter: null, mode: 'signals' });
    signalSliceIdSet = new Set(sigDist.items.find((item) => item.id === nextSignalId)?.sliceIds ?? []);
  }

  const slices = state.slices.map((sl) => {
    const src = sourceMap.get(sl.sourceId);
    const focused =
      (!nextSourceId || sl.sourceId === nextSourceId) &&
      (!nextModality || src?.modality === nextModality) &&
      (!nextContentCategory || getSliceContentCategory(sl, src) === nextContentCategory) &&
      (!signalSliceIdSet || signalSliceIdSet.has(sl.id)) &&
      (nextThemeSlug === 'all' ||
        sl.themes.includes(nextThemeSlug) ||
        sl.themes.includes(rawThemeSlug) ||
        Boolean(matchedTheme && (sl.themes.includes(matchedTheme.slug) || sl.themes.includes(matchedTheme.id))));
    return { ...sl, focused };
  });

  const inScopeCount = slices.filter((sl) => sl.focused).length;
  const hasFilter = nextSourceId !== null || nextModality !== null || nextContentCategory !== null || nextSignalId !== null || nextThemeSlug !== 'all';
  return withSyncedArtifact({
    ...state,
    sourceFilterId: nextSourceId, curateModalityFilter: nextModality, curateContentCategoryFilter: nextContentCategory, curateSignalFilterId: nextSignalId,
    activeSliceTheme: nextSliceTheme, activeThemeSlug: nextThemeSlug, highlightedSliceId: null,
    slices,
    sources: syncSourcesWithSlices(state.sources, slices),
    notice: hasFilter ? `已按当前筛选聚焦 ${inScopeCount} / ${slices.length} 条切片。` : `当前范围已包含全部 ${slices.length} 条切片。`,
  });
}

export const resetCurateFilters = (state: StudioState): StudioState =>
  applyCurateFilters(state, { sourceFilterId: null, modalityFilter: null, contentCategoryFilter: null, signalFilterId: null, themeFilter: 'all' });

export function focusAllSources(state: StudioState, focused: boolean): StudioState {
  return withSyncedArtifact({
    ...state,
    sources: state.sources.map((s) => ({ ...s, included: focused })),
    slices: state.slices.map((sl) => ({ ...sl, focused })),
    ...CLEARED_CURATE_FILTERS,
    notice: focused ? '已恢复全部预处理切片进入聚焦范围。' : '已清空当前切片聚焦范围。',
  });
}

export function toggleSliceFocus(state: StudioState, sliceId: string): StudioState {
  const slices = state.slices.map((sl) => (sl.id === sliceId ? { ...sl, focused: !sl.focused } : sl));
  const target = slices.find((sl) => sl.id === sliceId);
  return withSyncedArtifact({
    ...state, slices, sources: syncSourcesWithSlices(state.sources, slices),
    notice: target ? `切片 ${target.id} 已${target.focused ? '纳入' : '移出'}聚焦范围。` : state.notice,
  });
}

export function applySliceFocusCluster(state: StudioState, themeId: SliceFocusThemeId | string): StudioState {
  const matched = themeId !== 'all' ? state.projectThemes?.find((t) => t.slug === themeId || t.id === themeId) : undefined;
  const meta = matched ?? SLICE_FOCUS_THEMES.find((t) => t.id === themeId);
  const resolvedSlug = matched ? matched.slug : themeId;
  const slices = state.slices.map((sl) => ({
    ...sl,
    focused: resolvedSlug === 'all' || sl.themes.includes(resolvedSlug) || sl.themes.includes(themeId) || Boolean(matched && sl.themes.includes(matched.id)),
  }));
  return withSyncedArtifact({
    ...state,
    ...CLEARED_CURATE_FILTERS,
    activeSliceTheme: isPresetSliceFocusThemeId(resolvedSlug) ? resolvedSlug : 'all', activeThemeSlug: resolvedSlug,
    slices,
    sources: syncSourcesWithSlices(state.sources, slices),
    notice: `已聚焦主题“${meta?.label ?? themeId}”下的 ${slices.filter((sl) => sl.focused).length} 条切片。`,
  });
}

export function applySliceIdsFocus(state: StudioState, sliceIds: ReadonlyArray<string>, clusterLabel: string): StudioState {
  const idSet = new Set(sliceIds);
  const slices = state.slices.map((sl) => ({ ...sl, focused: idSet.has(sl.id) }));
  return withSyncedArtifact({
    ...state,
    ...CLEARED_CURATE_FILTERS,
    sourceFilterId: state.sourceFilterId,
    slices,
    sources: syncSourcesWithSlices(state.sources, slices),
    notice: `已聚焦匹配“${clusterLabel}”的 ${slices.filter((sl) => sl.focused).length} 条切片。`,
  });
}

export function includeSlicesInFocus(state: StudioState, sliceIds: ReadonlyArray<string>): StudioState {
  const idSet = new Set(sliceIds);
  const slices = state.slices.map((sl) => (idSet.has(sl.id) ? { ...sl, focused: true } : sl));
  return withSyncedArtifact({
    ...state, slices, sources: syncSourcesWithSlices(state.sources, slices),
    notice: `已将 ${sliceIds.length} 条切片纳入聚焦范围。`,
  });
}

export const setSourcesSubPage = (state: StudioState, subPage: SourcesSubPageId): StudioState => ({
  ...state, stage: 'sources', sourcesSubPage: subPage, sourceFilterId: null, highlightedSliceId: null,
});

export function jumpToCuratedSlice(state: StudioState, sliceId: string): StudioState {
  const target = state.slices.find((sl) => sl.id === sliceId);
  const src = target ? state.sources.find((s) => s.id === target.sourceId) : undefined;
  if (!target || !src) return state;
  const base = !target.focused ? resetCurateFilters(state) : state;
  return { ...base, stage: 'sources', sourcesSubPage: src.modality, sourceFilterId: null, highlightedSliceId: sliceId, notice: `已定位切片 ${sliceId} 的原始素材溯源。` };
}

export function jumpToSourceSubPage(state: StudioState, sourceId: string | null): StudioState {
  if (!sourceId) return setSourcesSubPage(state, 'curation');
  const src = state.sources.find((s) => s.id === sourceId);
  return src ? { ...state, stage: 'sources', sourcesSubPage: src.modality, sourceFilterId: src.id, highlightedSliceId: null } : state;
}

export function addPresetSource(state: StudioState, presetId: string, options?: { stayOnStage?: boolean }): StudioState {
  const preset = STAGED_PRESET_SOURCES.find((p) => p.presetId === presetId);
  if (!preset) return state;
  if (state.sources.some((s) => s.id === preset.source.id)) {
    return {
      ...state, sourcesSubPage: preset.source.modality, sourceFilterId: preset.source.id, highlightedSliceId: null,
      stage: options?.stayOnStage ? state.stage : 'sources', addSourceModalOpen: false,
      notice: `“${preset.source.title}”已在当前工作台中。`,
    };
  }
  const stayInStudio = options?.stayOnStage && state.stage === 'studio';
  return withSyncedArtifact({
    ...state,
    ...CLEARED_CURATE_FILTERS,
    sources: [...state.sources, preset.source], slices: [...state.slices, ...preset.slices],
    mentions: [...state.mentions, ...preset.mentions], relations: [...state.relations, ...preset.relations],
    sourcesSubPage: preset.source.modality, highlightedSliceId: preset.slices[0]?.id ?? null,
    selectedGraphItemId: stayInStudio ? preset.relations[0]?.id ?? state.selectedGraphItemId : state.selectedGraphItemId, stage: stayInStudio ? 'studio' : 'sources',
    addSourceModalOpen: false,
    notice: `已导入“${preset.source.title}”，生成 ${preset.slices.length} 条新切片${preset.relations.length > 0 ? `与 ${preset.relations.length} 条图谱关联` : ''}。`,
  });
}

const MODALITY_NOTE_META: Record<SourceModality, { ext: string; method: string; locator: string; durationSec?: number }> = {
  document: { ext: '.txt', method: 'OCR / Text Block', locator: 'Section 01' },
  audio: { ext: '.mp3', method: 'ASR + Audio', locator: '00:00–00:24', durationSec: 24 },
  video: { ext: '.mp4', method: 'Video Keyframe', locator: '00:00–00:16', durationSec: 16 },
  image: { ext: '.jpg', method: 'Vision Crop', locator: 'Box #1' },
};

export function addCustomNoteSource(
  state: StudioState, title: string, modality: SourceModality, rawContent: string,
  agent: FieldnotesAgentService = simulatedAgentService,
): { state: StudioState; error: string | null } {
  const cleanTitle = title.trim();
  const cleanBody = rawContent.trim();
  if (!cleanTitle || !cleanBody) return { state, error: '请填写素材标题与正文摘录内容。' };

  const nextSeq = state.seq + 1;
  const newId = `SRC-0${state.sources.length + 1}`;
  const segId = `${newId}-S1`;
  const m = MODALITY_NOTE_META[modality];
  const anchorId = modality === 'image' ? `${newId}-R1` : segId;
  const isTimed = modality === 'audio' || modality === 'video';

  const newSource: ProjectSource = {
    id: newId, title: cleanTitle, modality, included: true,
    filename: `${cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_')}${m.ext}`,
    meta: `${modality.toUpperCase()} · Field Note`, dateRecorded: 'Just added', summary: cleanBody.slice(0, 140), durationSec: m.durationSec,
    waveform: modality === 'audio' ? [30, 55, 72, 48, 64, 86, 51, 39, 68, 78, 44, 35, 62, 74, 52, 40] : undefined,
    imageUrl: modality === 'image' || modality === 'video' ? '/src/assets/images/junction_box_inspection_1795848857373.jpg' : undefined,
    regions: modality === 'image' ? [{ id: `${newId}-R1`, label: 'Box #1 · Annotated Evidence', x: 34, y: 28, w: 28, h: 34, caption: cleanBody }] : undefined,
    keyframes: modality === 'video' ? [{ id: `${newId}-KF1`, timestampSec: 4, locator: m.locator, caption: cleanBody, scene: 'alley-approach' }] : undefined,
    segments: modality !== 'image' ? [{
      id: segId, locator: m.locator, startTimeSec: isTimed ? 0 : undefined, endTimeSec: m.durationSec,
      speaker: modality === 'document' ? 'Field Researcher' : undefined, text: cleanBody,
    }] : undefined,
  };

  const extracted = agent.extractSliceSignals(cleanTitle, cleanBody);
  const newSlice: DataSlice = {
    id: `SLC-${state.slices.length + 1}`, sourceId: newId, anchorId, method: m.method, locator: m.locator,
    headline: cleanTitle, summary: cleanBody.length > 150 ? `${cleanBody.slice(0, 147)}…` : cleanBody,
    fields: [{ label: 'Source', value: newId }, { label: 'Signals', value: extracted.signals.slice(0, 2).join(', ') }], signals: extracted.signals, themes: extracted.themes,
    rawQuote: modality !== 'image' ? cleanBody : undefined,
    audioRangeSec: modality === 'audio' ? [0, 24] : undefined,
    videoRangeSec: modality === 'video' ? [0, 16] : undefined,
    regionId: modality === 'image' ? anchorId : undefined,
    keyframeId: modality === 'video' ? `${newId}-KF1` : undefined, boundary: extracted.boundary, focused: true,
  };

  const autoMentions: EntityMention[] = [];
  if (state.entityTypes.length > 0) {
    const isLamp = /lamp|07|light/i.test(cleanBody);
    const et = isLamp ? (state.entityTypes.find((t) => t.id === 'ET-ASSET') ?? state.entityTypes[0]!) : state.entityTypes[0]!;
    autoMentions.push({
      id: `M-${nextSeq}`,
      canonicalNodeId: isLamp ? 'node-lamp-07' : `node-custom-${nextSeq}`,
      canonicalName: isLamp ? 'Lamp #07' : cleanTitle.slice(0, 28), entityTypeId: et.id, sourceId: newId, locator: newSlice.locator,
      segmentId: modality !== 'image' ? segId : undefined,
      regionId: modality === 'image' ? anchorId : undefined, excerpt: cleanBody.slice(0, 96),
      confidence: isLamp ? 0.92 : 0.85, rationale: isLamp ? 'Routine asset reference anchored from newly added field note.' : 'New field note node staged for graph integration.',
      status: 'verified',
    });
  }

  return {
    error: null,
    state: withSyncedArtifact({
      ...state, ...CLEARED_CURATE_FILTERS, seq: nextSeq + 1,
      sources: [...state.sources, newSource], slices: [...state.slices, newSlice], mentions: [...state.mentions, ...autoMentions],
      sourcesSubPage: modality, highlightedSliceId: newSlice.id, stage: 'sources', addSourceModalOpen: false,
      notice: `已将“${cleanTitle}”整理为切片 ${newSlice.id}。`,
    }, agent),
  };
}

export const resetToColdStart = (state: StudioState): StudioState =>
  withSyncedArtifact({
    ...state, ontologyColdStart: true, activeLensId: null, entityTypes: [], relationTypes: [],
    notice: '已重置为空白本体框架，可选择预设透镜或让 Sidekick 从聚焦切片重新归纳。',
  });

export function applyOntologyLens(state: StudioState, lensId: OntologyLensId | string): StudioState {
  const dynamicLens = state.lenses?.find((l) => l.id === lensId || l.slug === lensId);
  const lens = dynamicLens ?? (isPresetOntologyLensId(lensId) ? ONTOLOGY_LENSES[lensId] : undefined);
  if (!lens) return state;
  const resolvedSlug = dynamicLens?.slug ?? dynamicLens?.id ?? lensId;
  return withSyncedArtifact({
    ...state,
    ontologyColdStart: false, activeLens: isPresetOntologyLensId(resolvedSlug) ? resolvedSlug : 'custom', activeLensId: resolvedSlug, schemaVersion: state.schemaVersion + 1,
    entityTypes: [...lens.entityTypes], relationTypes: [...lens.relationTypes],
    notice: `已应用“${lens.name}”（版本 v${state.schemaVersion + 1}），已核验决策已保留。`,
  });
}

export function addEntityType(state: StudioState, name: string, color: EntityColorKey, description: string): { state: StudioState; error: string | null } {
  const trimmed = name.trim();
  if (!trimmed) return { state, error: '请输入实体类型名称。' };
  if (state.entityTypes.some((t) => t.name.toLowerCase() === trimmed.toLowerCase())) return { state, error: '已存在同名的实体类型。' };
  const nextSeq = state.seq + 1;
  const newType: OntologyEntityType = {
    id: `ET-USER-${nextSeq}`, name: trimmed, color,
    description: description.trim() || '研究者自定义实体维度。', examples: '待从聚焦切片归纳', origin: 'user',
  };
  return {
    error: null,
    state: withSyncedArtifact({
      ...state, seq: nextSeq, ontologyColdStart: false, activeLens: 'custom', activeLensId: 'custom',
      schemaVersion: state.schemaVersion + 1, entityTypes: [...state.entityTypes, newType],
      notice: `已向本体 v${state.schemaVersion + 1} 添加实体类型“${trimmed}”。`,
    }),
  };
}

export const removeEntityType = (state: StudioState, entityTypeId: string): StudioState =>
  withSyncedArtifact({
    ...state, activeLens: 'custom', activeLensId: 'custom', schemaVersion: state.schemaVersion + 1,
    entityTypes: state.entityTypes.filter((t) => t.id !== entityTypeId),
    relationTypes: state.relationTypes.filter((r) => r.fromTypeId !== entityTypeId && r.toTypeId !== entityTypeId),
    notice: '已移除该实体类型及其关联规则。',
  });

export function addRelationType(
  state: StudioState, name: string, fromTypeId: string, toTypeId: string, description: string,
): { state: StudioState; error: string | null } {
  const cleanRaw = name.trim();
  if (!cleanRaw) return { state, error: '请输入关系名称。' };
  if (!fromTypeId || !toTypeId) return { state, error: '请选择关系的起点与终点实体类型。' };
  const formattedName = cleanRaw.toUpperCase().replace(/\s+/g, '_');
  const nextSeq = state.seq + 1;
  const newRel: OntologyRelationType = {
    id: `RT-USER-${nextSeq}`, name: formattedName, label: cleanRaw.toLowerCase().replace(/_/g, ' '),
    fromTypeId, toTypeId, description: description.trim() || '研究者自定义关系规则。', origin: 'user',
  };
  return {
    error: null,
    state: withSyncedArtifact({
      ...state, seq: nextSeq, ontologyColdStart: false, activeLens: 'custom', activeLensId: 'custom',
      schemaVersion: state.schemaVersion + 1, relationTypes: [...state.relationTypes, newRel],
      notice: `已向本体 v${state.schemaVersion + 1} 添加关系“${formattedName}”。`,
    }),
  };
}

export function approveGraphLead(state: StudioState, relationId: string): StudioState {
  const target = state.relations.find((r) => r.id === relationId);
  if (!target) return state;
  const includedSourceIds = new Set(state.sources.filter((s) => s.included).map((s) => s.id));
  const sliceFocusByAnchor = new Map(state.slices.map((sl) => [sl.anchorId, sl.focused]));
  const sliceFocusById = new Map(state.slices.map((sl) => [sl.id, sl.focused]));
  const endpoints = new Set([target.fromNodeId, target.toNodeId]);
  let verifiedCount = 0;
  const mentions = state.mentions.map((m) => {
    if (m.status === 'suggested' && endpoints.has(m.canonicalNodeId) && isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor, sliceFocusById)) {
      verifiedCount += 1;
      return { ...m, status: 'verified' as const };
    }
    return m;
  });
  const relations = state.relations.map((r) =>
    r.id === relationId ? { ...r, status: 'verified' as const, ...(r.edgeNature === 'hypothesis' ? { edgeNature: 'observed' as const } : {}) } : r,
  );
  return withSyncedArtifact({
    ...state, mentions, relations,
    notice: verifiedCount > 0
      ? `Approved ${relationId} and confirmed ${verifiedCount} backing endpoint mention(s) into the KG.`
      : `Approved ${relationId} into the verified Knowledge Graph.`,
  });
}

export function approveAllHighStakesLeads(state: StudioState): StudioState {
  const pendingEdges = deriveKnowledgeGraph(state, true).edges.filter((e) => e.status === 'suggested');
  if (pendingEdges.length === 0) return { ...state, notice: 'No pending high-stakes leads to approve.' };
  let next = state;
  for (const edge of pendingEdges) next = approveGraphLead(next, edge.id);
  return { ...next, notice: `Approved all ${pendingEdges.length} pending high-stakes lead(s) and backing endpoints into the KG.` };
}

export function reviewRelation(state: StudioState, relationId: string, status: VerificationStatus): StudioState {
  if (status === 'verified') return approveGraphLead(state, relationId);
  return withSyncedArtifact({
    ...state,
    relations: state.relations.map((r) => (r.id === relationId ? { ...r, status } : r)),
    notice: status === 'rejected' ? `Dismissed lead ${relationId} from Knowledge Graph.` : `Moved ${relationId} back to Needs Your Call.`,
  });
}

export function updateOrMergeNode(
  state: StudioState, nodeId: string,
  params: { newName?: string; newEntityTypeId?: string; mergeIntoNodeId?: string },
): { state: StudioState; error: string | null } {
  const sourceMentions = state.mentions.filter((m) => m.canonicalNodeId === nodeId && m.status !== 'rejected');
  if (sourceMentions.length === 0) return { state, error: 'Target entity node could not be found.' };

  if (params.mergeIntoNodeId && params.mergeIntoNodeId !== nodeId) {
    const target = state.mentions.find((m) => m.canonicalNodeId === params.mergeIntoNodeId && m.status !== 'rejected');
    if (!target) return { state, error: 'Select a valid destination entity to merge into.' };
    const mentions = state.mentions.map((m) =>
      m.canonicalNodeId === nodeId ? { ...m, canonicalNodeId: target.canonicalNodeId, canonicalName: target.canonicalName, entityTypeId: target.entityTypeId } : m,
    );
    const seen = new Set<string>();
    const relations: RelationTriple[] = [];
    for (const r of state.relations) {
      const fromNodeId = r.fromNodeId === nodeId ? target.canonicalNodeId : r.fromNodeId;
      const toNodeId = r.toNodeId === nodeId ? target.canonicalNodeId : r.toNodeId;
      const key = `${fromNodeId}|${r.relationTypeId}|${toNodeId}`;
      if (fromNodeId === toNodeId || seen.has(key)) continue;
      seen.add(key);
      relations.push({ ...r, fromNodeId, toNodeId });
    }
    const sourceMeta = state.canonicalNodes?.find((n) => n.id === nodeId);
    const canonicalNodes = state.canonicalNodes?.filter((n) => n.id !== nodeId).map((n) => {
      if (n.id !== target.canonicalNodeId) return n;
      const aliases = Array.from(new Set([...(n.aliases ?? []), sourceMentions[0]!.canonicalName, ...(sourceMeta?.aliases ?? [])].filter((a) => a && a !== n.canonicalName)));
      return { ...n, aliases: aliases.length > 0 ? aliases : n.aliases };
    });
    return {
      error: null,
      state: withSyncedArtifact({
        ...state, ...(canonicalNodes ? { canonicalNodes } : {}), mentions, relations,
        selectedGraphItemId: target.canonicalNodeId,
        notice: `Merged "${sourceMentions[0]!.canonicalName}" into "${target.canonicalName}".`,
      }),
    };
  }

  const trimmedName = params.newName?.trim();
  if (params.newName !== undefined && !trimmedName) return { state, error: 'Entity name cannot be empty.' };
  if (params.newEntityTypeId && !state.entityTypes.some((et) => et.id === params.newEntityTypeId)) {
    return { state, error: 'Selected ontology entity type does not exist.' };
  }
  return {
    error: null,
    state: withSyncedArtifact({
      ...state,
      ...(state.canonicalNodes ? {
        canonicalNodes: state.canonicalNodes.map((n) =>
          n.id === nodeId ? { ...n, canonicalName: trimmedName ?? n.canonicalName, primaryTypeId: params.newEntityTypeId ?? n.primaryTypeId } : n,
        ),
      } : {}),
      mentions: state.mentions.map((m) =>
        m.canonicalNodeId === nodeId ? { ...m, canonicalName: trimmedName ?? m.canonicalName, entityTypeId: params.newEntityTypeId ?? m.entityTypeId } : m,
      ),
      notice: `Updated entity "${trimmedName ?? sourceMentions[0]!.canonicalName}".`,
    }),
  };
}

export function addManualRelation(
  state: StudioState,
  params: { fromNodeId: string; relationTypeId: string; toNodeId: string; evidenceNote: string; sliceId?: string },
): { state: StudioState; error: string | null } {
  if (!params.fromNodeId || !params.relationTypeId || !params.toNodeId) return { state, error: 'Choose source entity, relation type, and target entity.' };
  if (params.fromNodeId === params.toNodeId) return { state, error: 'Select two distinct entities to connect.' };

  const graph = deriveKnowledgeGraph(state, true);
  const fromNode = graph.nodes.find((n) => n.id === params.fromNodeId);
  const toNode = graph.nodes.find((n) => n.id === params.toNodeId);
  const chosenSlice = params.sliceId ? state.slices.find((sl) => sl.id === params.sliceId) : undefined;
  const inferredSources = chosenSlice ? [chosenSlice.sourceId] : Array.from(new Set([...(fromNode?.sourceIds ?? []), ...(toNode?.sourceIds ?? [])]));
  const fallbackSource = inferredSources[0] ?? state.sources.find((s) => s.included)?.id ?? state.sources[0]?.id;
  const nextSeq = state.seq + 1;
  const newTriple: RelationTriple = {
    id: `REL-${nextSeq}`, relationTypeId: params.relationTypeId, fromNodeId: params.fromNodeId, toNodeId: params.toNodeId,
    sourceIds: inferredSources.length > 0 ? inferredSources : fallbackSource ? [fallbackSource] : [],
    sliceIds: chosenSlice ? [chosenSlice.id] : Array.from(new Set([...(fromNode?.sliceIds ?? []), ...(toNode?.sliceIds ?? [])])).slice(0, 2),
    evidenceNote: params.evidenceNote.trim() || 'Connected directly by investigator in Graph Studio.', confidence: 1.0, status: 'verified', trustTier: 'routine',
  };
  return { error: null, state: approveGraphLead({ ...state, seq: nextSeq, relations: [newTriple, ...state.relations], selectedGraphItemId: newTriple.id }, newTriple.id) };
}

export function isMentionInFocusedSlice(
  mention: EntityMention, includedSourceIds: Set<string>,
  sliceFocusByAnchor: Map<string, boolean>, sliceFocusById?: Map<string, boolean>,
): boolean {
  if (!includedSourceIds.has(mention.sourceId)) return false;
  if (mention.sliceId && sliceFocusById?.has(mention.sliceId)) return sliceFocusById.get(mention.sliceId) === true;
  const anchor = mention.anchorId ?? mention.segmentId ?? mention.regionId;
  return anchor && sliceFocusByAnchor.has(anchor) ? sliceFocusByAnchor.get(anchor) === true : true;
}

function inferDefaultEdgeNature(triple: RelationTriple, relationName: string): EdgeNature {
  if (triple.edgeNature) return triple.edgeNature;
  if (case04TemplateId(triple.relationTypeId) === 'RT-CONTRADICTS' || /CONTRADICT|INVALIDATE|矛盾|证伪/.test(relationName)) return 'tension';
  if (triple.status === 'suggested' || triple.trustTier === 'high_stakes') return 'hypothesis';
  return 'observed';
}

export function deriveKnowledgeGraph(state: StudioState, includeSuggested = state.includeSuggestedInGraph): DerivedKnowledgeGraph {
  const activeSources = state.sources.filter((s) => !s.deletedAt);
  const activeSourceIds = new Set(activeSources.map((s) => s.id));
  const includedSources = new Map(activeSources.filter((s) => s.included).map((s) => [s.id, s]));
  const includedIds = new Set(includedSources.keys());
  const activeSlices = state.slices.filter((sl) => activeSourceIds.has(sl.sourceId));
  const focusByAnchor = new Map(activeSlices.map((sl) => [sl.anchorId, sl.focused]));
  const focusById = new Map(activeSlices.map((sl) => [sl.id, sl.focused]));
  const sliceIdByAnchor = new Map(activeSlices.map((sl) => [sl.anchorId, sl.id]));
  const allSliceIds = new Set(activeSlices.map((sl) => sl.id));
  const focusedSliceIds = new Set(activeSlices.filter((sl) => sl.focused).map((sl) => sl.id));
  const entityTypeMap = new Map(state.entityTypes.map((t) => [t.id, t]));
  const relationTypeMap = new Map(state.relationTypes.map((r) => [r.id, r]));
  const metaMap = new Map<string, CanonicalNodeMeta>((state.canonicalNodes ?? (state.isCase04Seed !== false ? CASE_04_INITIAL_NODES : [])).map((n) => [n.id, n]));
  const nodeMap = new Map<string, CanonicalGraphNode>();

  for (const m of state.mentions) {
    if (m.status === 'rejected' || (!includeSuggested && m.status !== 'verified')) continue;
    if (!isMentionInFocusedSlice(m, includedIds, focusByAnchor, focusById)) continue;
    const et = entityTypeMap.get(m.entityTypeId);
    if (!et) continue;
    const source = includedSources.get(m.sourceId)!;
    const anchor = m.anchorId ?? m.segmentId ?? m.regionId;
    const sliceId = m.sliceId && allSliceIds.has(m.sliceId) ? m.sliceId : anchor ? sliceIdByAnchor.get(anchor) : undefined;
    const existing = nodeMap.get(m.canonicalNodeId);
    if (existing) {
      existing.mentions.push(m);
      if (!existing.sourceIds.includes(m.sourceId)) existing.sourceIds.push(m.sourceId);
      if (sliceId && !existing.sliceIds.includes(sliceId)) existing.sliceIds.push(sliceId);
      if (!existing.modalities.includes(source.modality)) existing.modalities.push(source.modality);
      if (m.status === 'verified') existing.verifiedCount += 1;
      if (m.status === 'suggested') existing.suggestedCount += 1;
    } else {
      const meta = metaMap.get(m.canonicalNodeId);
      nodeMap.set(m.canonicalNodeId, {
        id: m.canonicalNodeId, name: m.canonicalName, entityTypeId: et.id, entityTypeName: et.name, color: et.color,
        modalities: [source.modality], sourceIds: [m.sourceId], sliceIds: sliceId ? [sliceId] : [],
        verifiedCount: m.status === 'verified' ? 1 : 0, suggestedCount: m.status === 'suggested' ? 1 : 0, mentions: [m],
        ...(meta ? {
          layoutX: meta.layoutX,
          layoutY: meta.layoutY,
          ...(meta.userLayoutX !== undefined ? { userLayoutX: meta.userLayoutX } : {}),
          ...(meta.userLayoutY !== undefined ? { userLayoutY: meta.userLayoutY } : {}),
          ...(meta.layoutPinned !== undefined ? { layoutPinned: meta.layoutPinned } : {}),
        } : {}),
        ...(meta?.aliases ? { aliases: [...meta.aliases] } : {}),
      });
    }
  }

  const edges: DerivedGraphEdge[] = [];
  for (const r of state.relations) {
    if (r.status === 'rejected' || (!includeSuggested && r.status !== 'verified')) continue;
    const rt = relationTypeMap.get(r.relationTypeId);
    const fromNode = nodeMap.get(r.fromNodeId);
    const toNode = nodeMap.get(r.toNodeId);
    if (!rt || !fromNode || !toNode) continue;
    const activeSliceIds = r.sliceIds.filter((sid) => focusedSliceIds.has(sid));
    const activeSourceIds = r.sourceIds.filter((sid) => includedSources.has(sid));
    if (r.sliceIds.length > 0 ? activeSliceIds.length === 0 : activeSourceIds.length === 0) continue;
    edges.push({
      id: r.id, relationTypeId: rt.id, relationName: rt.name, relationLabel: rt.label, fromNodeId: fromNode.id, toNodeId: toNode.id, fromName: fromNode.name, toName: toNode.name,
      sourceIds: activeSourceIds, sliceIds: activeSliceIds, evidenceNote: r.evidenceNote, confidence: r.confidence, status: r.status, trustTier: r.trustTier,
      edgeNature: inferDefaultEdgeNature(r, rt.name), judgmentReason: r.judgmentReason,
    });
  }
  return { nodes: Array.from(nodeMap.values()), edges };
}

export function getActiveStageNudge(state: StudioState, agent: FieldnotesAgentService = simulatedAgentService): StageNudge | null {
  const key = state.activeLensId ?? state.activeLens;
  const activeLensName =
    state.lenses?.find((l) => l.id === key || l.slug === key)?.name ??
    (state.activeLens === 'custom' ? '自定义本体' : ONTOLOGY_LENSES[state.activeLens]?.name ?? '自定义本体');
  const nudge = agent.computeStageNudge({
    stage: state.stage, ontologyColdStart: state.ontologyColdStart, activeLensName, slices: state.slices, sources: state.sources,
    verifiedGraph: deriveKnowledgeGraph(state, false), fullGraph: deriveKnowledgeGraph(state, true),
  });
  return nudge && !state.dismissedNudgeIds.includes(nudge.id) ? nudge : null;
}

export const dismissStageNudge = (state: StudioState, nudgeId: string): StudioState =>
  state.dismissedNudgeIds.includes(nudgeId) ? state : { ...state, dismissedNudgeIds: [...state.dismissedNudgeIds, nudgeId] };

export function generateArtifactFromKG(
  state: StudioState, kind: DeliverableKind, customPrompt?: string,
  agent: FieldnotesAgentService = simulatedAgentService, options?: { includeAllDiscovered?: boolean },
): GeneratedArtifact {
  const fullGraph = deriveKnowledgeGraph(state, true);
  return agent.synthesizeDeliverable({
    kind, customPrompt: customPrompt ?? state.customSynthesisPrompt,
    schemaVersion: state.schemaVersion, entityTypes: state.entityTypes, sources: state.sources, verifiedGraph: options?.includeAllDiscovered ? fullGraph : deriveKnowledgeGraph(state, false),
    pendingLeads: options?.includeAllDiscovered ? [] : fullGraph.edges.filter((e) => e.status === 'suggested'),
  });
}

export function formatArtifactAsMarkdown(state: StudioState, artifact: GeneratedArtifact, options?: { includeAllDiscovered?: boolean }): string {
  const activeGraph = deriveKnowledgeGraph(state, Boolean(options?.includeAllDiscovered));
  const edgeMap = new Map(activeGraph.edges.map((e) => [e.id, e]));
  const nodeMap = new Map(activeGraph.nodes.map((n) => [n.id, n]));
  const sliceMap = new Map(state.slices.map((sl) => [sl.id, sl]));
  const lines: string[] = [`# ${artifact.title}`, '', `> ${artifact.subtitle}`, ''];
  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '', sec.body, '');
    const traceParts: string[] = [];
    for (const eid of sec.citedEdgeIds) {
      const edge = edgeMap.get(eid);
      if (!edge) continue;
      const refs = edge.sliceIds
        .map((sid) => {
          const sl = sliceMap.get(sid);
          return sl ? `${sl.id} (${sl.locator})` : sid;
        })
        .join(', ');
      traceParts.push(`- **${edge.id}**: ${edge.fromName} \`${edge.relationName}\` ${edge.toName}${refs ? ` — *${refs}*` : ''}`);
    }
    if (traceParts.length === 0 && sec.citedNodeIds.length > 0) {
      traceParts.push(`- **引用实体**：${sec.citedNodeIds.map((nid) => nodeMap.get(nid)?.name ?? nid).join(', ')}`);
    }
    if (traceParts.length > 0) lines.push('**图谱证据溯源：**', ...traceParts, '');
  }
  return `${lines.join('\n').trim()}\n`;
}

const DELIVERABLE_RE = new RegExp(
  '\\b(draft|summarize|summary|write|synthesize|framework|design brief|timeline|memo|report)\\b'
  + '|\\b(generate|create)\\s+(a\\s+)?(brief|framework|timeline|memo|report|summary)\\b'
  + '|简报|总结|框架|备忘录|时间线|报告|草稿|摘要',
  'i',
);

export function planSidekickThinkingSteps(state: StudioState, rawPrompt: string, locale: AppLocale = 'zh'): string[] {
  const text = rawPrompt.trim();
  const isEn = locale === 'en';
  const fullGraph = deriveKnowledgeGraph(state, true);
  if (state.isCase04Seed && /r-04.*(photo|image|pic|cabinet)|巡检照片|加入.*r-04|footfall|sensor|counter|客流/i.test(text)) {
    return isEn ? ['Finding sample sources…', 'Importing excerpts and refreshing the view…'] : ['正在定位预置多模态田野素材…', '正在导入证据切片并刷新当前视图…'];
  }
  if (DELIVERABLE_RE.test(text)) {
    return isEn ? ['Reviewing the knowledge graph…', 'Drafting a brief with citations…'] : [`正在遍历图谱中的 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条证据关联…`, '正在起草带证据溯源的结构化简报…'];
  }
  if (state.stage === 'sources') {
    return isEn ? ['Searching sources and excerpts…', 'Updating excerpt filters…'] : [`正在检索 ${state.sources.length} 份素材中的 ${state.slices.length} 条切片…`, '正在更新线索整理筛选范围…'];
  }
  if (state.stage === 'ontology') {
    return isEn ? ['Reviewing the excerpts in scope…', 'Updating lenses and schema types…'] : [`正在基于当前本体评估 ${state.slices.filter((sl) => sl.focused).length} 条聚焦切片…`, '正在更新本体透镜与结构类型…'];
  }
  if (state.stage === 'synthesis') {
    return isEn
      ? ['Checking entity and relation provenance…', 'Organizing the report and its citations…']
      : [`正在校验 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条关系溯源…`, '正在整理可溯源综合成果章节与交付物…'];
  }
  return isEn ? ['Searching the knowledge graph…', 'Updating the graph and its evidence…'] : [`正在检索图谱中的 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条关联…`, '正在更新知识图谱焦点与证据档案…'];
}

const CUSTOM_DIM_RULES: ReadonlyArray<{ re: RegExp; entityName: string; entityDesc: string; relationName: string; relationDesc: string; color: EntityColorKey }> = [
  { re: /trust|信任|居民信心|口碑/i, entityName: '社区信任', entityDesc: '居民对市政报修响应速度与夜间出行安全保障的信赖程度。', relationName: '削弱信任', relationDesc: '久拖未决的熄灯故障与行政验收缺口持续削弱居民信任。', color: 'plum' },
  { re: /govern|accountab|policy|治理|责任|流程|制度/i, entityName: '治理流程盲区', entityDesc: '日间台架验收结单与夜间实测缺位之间的制度缝隙。', relationName: '延误整改', relationDesc: '流程盲区延误了针对上游继电故障的有效根治。', color: 'amber' },
  { re: /acoustic|sound|noise|audio|声学|声音|异响/i, entityName: '声学故障线索', entityDesc: '现场录音捕捉到的继电器空跳、电流声等机械异常信号。', relationName: '提示故障', relationDesc: '规律声学异响直接指向配电或光控硬件异常。', color: 'lapis' },
  { re: /spatial|corridor|zone|空间|动线|区域/i, entityName: '微空间阈值', entityDesc: '照明明暗骤变从而改变行人夜间路线选择的关键街角边界。', relationName: '引导人流', relationDesc: '微空间光环境反差直接引导夜间步行流向。', color: 'forest' },
];

function buildCustomDimensionFromPrompt(text: string) {
  const hit = CUSTOM_DIM_RULES.find((r) => r.re.test(text));
  if (hit) return hit;
  const cleaned = text
    .replace(/^(add|create|propose|explore|new|try|focus on|looking at.*?on|加一个|新增|探索|添加一个|围绕|关于)\s*/i, '')
    .replace(/^(a|an|the|another|lens|angle|dimension|perspective|视角|维度)\s*/i, '')
    .trim();
  const label = cleaned.length >= 2 && cleaned.length <= 28 ? cleaned.replace(/[.?!。？！]+$/, '') : '情境因素';
  return { entityName: label, entityDesc: `由 Sidekick 根据“${text.slice(0, 48)}”提出的自定义分析维度。`, relationName: '影响', relationDesc: `将“${label}”关联至夜间出行与照明故障模式。`, color: 'plum' as EntityColorKey };
}

const MODALITY_MATCHERS: ReadonlyArray<readonly [RegExp, SourceModality, string]> = [
  [/\b(videos?|clips?|footage)\b|视频/i, 'video', '视频'],
  [/\b(audio|recordings?|sounds?|voice|patrol)\b|音频|录音/i, 'audio', '音频'],
  [/\b(photos?|images?|pictures?)\b|照片|图片/i, 'image', '照片'],
  [/\b(docs?|documents?|pdfs?|logs?|notes?|transcripts?)\b|文档|记录|笔记/i, 'document', '文档'],
];

const GRAPH_NODE_TARGETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/r-04|relay|cabinet|继电/i, 'node-relay-r04'],
  [/lamp\s*#?07|lamp 07|路灯|7\s*号灯|#07/i, 'node-lamp-07'],
  [/wo-612|work order|ticket|工单/i, 'node-wo-612'],
  [/resident lin|lin|居民|林/i, 'node-lin'],
  [/south street|south st|南街/i, 'node-south-street'],
  [/east alley|东巷/i, 'node-east-alley'],
  [/blackout|darkness|dark|漆黑|停电|未亮|熄灯/i, 'node-blackout'],
];

export function sendAgentMessage(
  state: StudioState, rawPrompt: string, agent: FieldnotesAgentService = simulatedAgentService, locale: AppLocale = 'zh',
): StudioState {
  const text = rawPrompt.trim();
  if (!text) return state;
  const nextSeq = state.seq + 1;
  const now = new Date();
  const timestamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const userMsg: AgentMessage = { id: `MSG-${nextSeq}`, role: 'user', timestamp, text };
  const attach = (
    nextState: StudioState, replyText: string,
    opts?: { pageUpdate?: PageUpdateNotice; actions?: AgentActionChip[]; artifact?: GeneratedArtifact; artifactMarkdown?: string },
  ): StudioState => ({
    ...nextState,
    seq: Math.max(nextState.seq, nextSeq + 2),
    agentMessages: [...nextState.agentMessages, userMsg, { id: `MSG-${nextSeq + 1}`, role: 'agent', timestamp, text: replyText, ...opts }],
  });

  if (state.isCase04Seed === false && agent === simulatedAgentService) {
    return attach(state, locale === 'en'
      ? 'Sidekick needs the local service for this project. You can still paste notes and export a snapshot offline.'
      : '此项目的 Sidekick 分析需要本地服务。离线时仍可粘贴笔记和导出快照。');
  }

  const lower = text.toLowerCase();
  const presetRules: ReadonlyArray<{
    re: RegExp; srcId: string; presetId: string; selId: string;
    exists: string; added: string; sumExists: string; sumAdded: string;
  }> = [
    {
      re: /(?:add|ingest|import|include|load|bring|加|导入|补充).*(?:r-04|relay|cabinet|photo|inspection|巡检|照片)|r-04\s*(?:inspection\s*)?photo/i,
      srcId: 'SRC-06', presetId: 'PRESET-IMG-RELAY', selId: 'REL-07',
      exists: 'R-04 继电箱巡检照片已在当前工作台中，已在当前视图高亮其关联。',
      added: '已导入 R-04 继电箱巡检照片（SRC-06），生成 2 条视觉证据切片，并将 R-04 触点氧化直接关联至 #07 号路灯。',
      sumExists: 'R-04 继电箱巡检照片已在工作台中', sumAdded: '已导入 R-04 巡检照片（+2 切片，+1 关联）',
    },
    {
      re: /(?:add|ingest|import|include|load|bring|加|导入|补充).*(?:footfall|sensor|counter|pdf|corridor|客流|人流)|footfall\s*counter/i,
      srcId: 'SRC-07', presetId: 'PRESET-PDF-SENSOR', selId: 'REL-08',
      exists: '夜间红外客流统计 PDF 已在工作台中，已为你高亮外溢关联。',
      added: '已导入夜间红外客流统计 PDF（SRC-07）：东巷客流下降 62% 与南街客流上升 48% 已实时同步至当前视图。',
      sumExists: '夜间客流统计 PDF 已在工作台中', sumAdded: '已导入夜间客流 PDF（+1 切片，+1 关联）',
    },
  ];
  for (const pr of presetRules) {
    if (pr.re.test(text)) {
      const exists = state.sources.some((s) => s.id === pr.srcId);
      const updated = addPresetSource(state, pr.presetId, { stayOnStage: true });
      const withSel = updated.stage === 'studio' ? { ...updated, selectedGraphItemId: pr.selId, graphCanvasFilter: null } : updated;
      return attach(withSel, exists ? pr.exists : pr.added, {
        pageUpdate: { stage: withSel.stage, summary: exists ? pr.sumExists : pr.sumAdded },
        actions: withSel.stage !== 'studio' ? [{ id: `ACT-${nextSeq}-g`, label: '查看知识图谱 →', actionType: 'goto_stage', payload: 'studio' }] : undefined,
      });
    }
  }

  if (DELIVERABLE_RE.test(text)) {
    const kind: ArtifactKind = /framework|框架/i.test(text) ? 'framework'
      : /design|设计/i.test(text) ? 'design'
        : (/(tension|blindspot|contradict|矛盾|张力|盲区)/i.test(text) && !/(timeline|memo|时间线|备忘录)/i.test(text)) ? 'contradictions'
          : 'custom';
    const artifact = generateArtifactFromKG(state, kind, kind === 'custom' ? text : undefined, agent, { includeAllDiscovered: true });
    const nextState: StudioState = {
      ...state, activeArtifactKind: kind, customSynthesisPrompt: kind === 'custom' ? text : state.customSynthesisPrompt, generatedArtifact: artifact,
      graphCanvasFilter: state.stage === 'studio' && kind === 'contradictions' ? { kind: 'edgeNature', nature: 'hypothesis' } : state.graphCanvasFilter,
    };
    return attach(nextState, `已基于当前图谱的 ${artifact.groundedNodeCount} 个实体与 ${artifact.groundedEdgeCount} 条关联起草《${artifact.title}》。`, {
      pageUpdate: state.stage === 'studio' && kind === 'contradictions' ? { stage: 'studio', summary: '已高亮图谱张力并起草审计简报' } : undefined,
      artifact, artifactMarkdown: formatArtifactAsMarkdown(state, artifact, { includeAllDiscovered: true }),
    });
  }

  if (state.stage === 'sources') {
    if (/\b(reset|clear filter|show all|all slices|restore)\b|恢复全部|清空筛选|全部切片/i.test(text)) {
      const updated = resetCurateFilters(state);
      return attach(updated, `已恢复全部 ${updated.sources.length} 份多模态素材下的 ${updated.slices.length} 条证据切片。`, {
        pageUpdate: { stage: 'sources', summary: `已恢复全部 ${updated.slices.length} 条切片` },
        actions: [{ id: `ACT-${nextSeq}-o`, label: '进入本体框架 →', actionType: 'goto_stage', payload: 'ontology' }],
      });
    }
    const themeRules: ReadonlyArray<readonly [RegExp, SliceFocusThemeId, string, string]> = [
      [/\b(tensions?|contradict\w*|conflicts?|wo-612|repair)\b|矛盾|冲突|工单/i, 'contradiction', '聚焦“报修与熄灯矛盾”的切片，跨 4 种模态对比工单 #WO-612 与 6 月 16–18 日夜间实测。', '已聚焦 {n} 条报修与熄灯矛盾切片'],
      [/\b(detours?|mobility|pedestrians?|south street|walk\w*|resident lin)\b|绕行|行人|动线/i, 'mobility', '记录夜间避开东巷、人流向南街外溢的切片。', '已聚焦 {n} 条夜间绕行轨迹切片'],
      [/\b(hardware|relays?|r-04|lamps?|grid|outages?|faults?)\b|硬件|继电器|故障|路灯/i, 'hardware', '覆盖 #07 号路灯与 R-04 壁挂继电箱的硬件诊断切片。', '已聚焦 {n} 条继电器与硬件切片'],
    ];
    for (const [re, themeFilter, desc, summary] of themeRules) {
      if (re.test(text)) {
        const updated = applyCurateFilters(state, { sourceFilterId: null, modalityFilter: null, signalFilterId: null, themeFilter });
        const count = updated.slices.filter((sl) => sl.focused).length;
        return attach(updated, `已筛选出 ${count} 条${desc}`, {
          pageUpdate: { stage: 'sources', summary: summary.replace('{n}', String(count)) }, actions: [
            { id: `ACT-${nextSeq}-r`, label: '恢复全部', actionType: 'focus_theme', payload: 'all' },
            ...(themeFilter === 'contradiction' ? [{ id: `ACT-${nextSeq}-o`, label: '进入本体框架 →', actionType: 'goto_stage' as const, payload: 'ontology' }] : []),
          ],
        });
      }
    }
    const mod = MODALITY_MATCHERS.find(([re]) => re.test(text));
    if (mod) {
      const updated = applyCurateFilters(state, { sourceFilterId: null, modalityFilter: mod[1], signalFilterId: null, themeFilter: 'all' });
      const count = updated.slices.filter((sl) => sl.focused).length;
      return attach(updated, `已筛选出 ${count} 条${mod[2]}切片，本体框架与知识图谱也将同步限定在此范围。`, {
        pageUpdate: { stage: 'sources', summary: `已筛选为${mod[2]}切片（${count} 条）` },
        actions: [{ id: `ACT-${nextSeq}-r`, label: '恢复全部', actionType: 'focus_theme', payload: 'all' }],
      });
    }
  }

  if (state.stage === 'ontology') {
    const lensRules: ReadonlyArray<readonly [RegExp, OntologyLensId, string, string]> = [
      [/\b(safety|perception|behavior|detour)\b|安全|感知|行为/i, 'safety', '已切换至安全与感知视角', '重点突出行人心理安全感、照度反差与南街绕行。'],
      [/\b(maintenance|hardware|root cause|ticket|relay|grid)\b|维修|运维|硬件|根因|工单/i, 'audit', '已切换至运维故障链视角', '聚焦 #07 号路灯、工单 #WO-612 验收漏洞与 R-04 壁挂继电箱。'],
      [/\b(socio|balanced|default|reset|original)\b|综合|社会技术|默认|恢复|重置/i, 'balanced', '已切换至社会技术综合视角', '同步覆盖照明设备、市政工单、现场故障与夜间出行轨迹。'],
    ];
    for (const [re, lensId, summary, detail] of lensRules) {
      if (re.test(text) && (lensId === 'balanced' || !/compare|对比/i.test(text))) {
        const updated = applyOntologyLens(state, lensId);
        return attach(updated, `${summary}（${updated.entityTypes.length} 类实体、${updated.relationTypes.length} 类关系），${detail}`, {
          pageUpdate: { stage: 'ontology', summary },
          actions: lensId === 'balanced' ? undefined : [{ id: `ACT-${nextSeq}-g`, label: '查看知识图谱 →', actionType: 'goto_stage', payload: 'studio' }],
        });
      }
    }
    if (/\b(angle|new lens|custom|dimension|add|create|propose|trust|govern|policy|acoustic|spatial|reframe)\b|新视角|维度|加一个|新增|信任|治理|另一个角度|重构/i.test(text)) {
      const dim = buildCustomDimensionFromPrompt(text);
      const addedEt = addEntityType(state, dim.entityName, dim.color, dim.entityDesc);
      let updated = addedEt.state;
      const newEtId = updated.entityTypes.at(-1)?.id;
      const anchorEtId = updated.entityTypes[0]?.id;
      if (!addedEt.error && newEtId && anchorEtId && newEtId !== anchorEtId) {
        const addedRel = addRelationType(updated, dim.relationName, anchorEtId, newEtId, dim.relationDesc);
        if (!addedRel.error) updated = addedRel.state;
      }
      return attach(
        updated,
        addedEt.error
          ? `“${dim.entityName}”已在当前的自定义本体框架中。`
          : `已向本体框架（v${updated.schemaVersion}）新增实体类型“${dim.entityName}”与关系“${dim.relationName}”，可用于分析当前 ${updated.slices.filter((s) => s.focused).length} 条聚焦切片。`,
        {
          pageUpdate: { stage: 'ontology', summary: addedEt.error ? `本体已包含“${dim.entityName}”` : `已新增“${dim.entityName}”与“${dim.relationName}”（v${updated.schemaVersion}）` },
          actions: [{ id: `ACT-${nextSeq}-b`, label: '恢复社会技术视角', actionType: 'apply_lens', payload: 'balanced' }, { id: `ACT-${nextSeq}-g`, label: '打开知识图谱 →', actionType: 'goto_stage', payload: 'studio' }],
        },
      );
    }
  }

  const fullGraph = deriveKnowledgeGraph(state, true);
  if (state.stage === 'studio') {
    if (/\b(clear|reset|show all|unfilter|all links)\b|取消高亮|显示全部|全部关系|恢复/i.test(text)) {
      return attach({ ...state, graphCanvasFilter: null }, `已取消子图高亮，当前完整展示全部 ${fullGraph.nodes.length} 个实体与 ${fullGraph.edges.length} 条关联。`, { pageUpdate: { stage: 'studio', summary: '已取消子图高亮' } });
    }
    if (/\b(tensions?|hypothes(?:is|es)|dashed|contradict\w*|conflicts?)\b|冲突|假设|虚线|矛盾|张力/i.test(text)) {
      const target = fullGraph.edges.find((e) => case04TemplateId(e.id) === 'REL-05') ?? fullGraph.edges.find((e) => e.trustTier === 'high_stakes' || e.status === 'suggested');
      const count = fullGraph.edges.filter((e) => e.trustTier === 'high_stakes' || e.status === 'suggested' || case04TemplateId(e.relationTypeId) === 'RT-CONTRADICTS' || /CONTRADICT|矛盾/.test(e.relationName)).length;
      return attach(
        { ...state, graphCanvasFilter: { kind: 'edgeNature', nature: 'hypothesis' }, selectedGraphItemId: target?.id ?? state.selectedGraphItemId },
        `已在图谱上高亮 ${count} 条张力/假设关联（琥珀色虚线），并在右侧证据档案中打开`
          + `${target ? `“${target.fromName} ${target.relationLabel} ${target.toName}”` : '核心矛盾关联'}。`,
        { pageUpdate: { stage: 'studio', summary: '已高亮图谱张力与假设子图' } },
      );
    }
    if (/\b(observed|solid|factual|baseline)\b|已观察|已观测|实线|事实/i.test(text)) {
      return attach({ ...state, graphCanvasFilter: { kind: 'edgeNature', nature: 'observed' } }, '已在图谱上高亮直接观测到的实线关联，并淡化未决假设连线。', { pageUpdate: { stage: 'studio', summary: '已高亮直接观测关联' } });
    }
    const gMod = MODALITY_MATCHERS.find(([re]) => re.test(text));
    if (gMod) {
      return attach({ ...state, graphCanvasFilter: { kind: 'modality', modality: gMod[1] } }, `已在图谱上高亮全部由${gMod[2]}证据支撑的实体与关联。`, { pageUpdate: { stage: 'studio', summary: `已高亮${gMod[2]}证据子图` } });
    }
    if (/\b(maintenance lens|maintenance chain)\b|维修链路|运维故障链/i.test(text)) {
      const updated = { ...applyOntologyLens(state, 'audit'), stage: 'studio' as StageId, graphCanvasFilter: null };
      const g = deriveKnowledgeGraph(updated, true);
      return attach(updated, `已通过“运维故障链视角”重构实时图谱（共 ${g.nodes.length} 个实体、${g.edges.length} 条关联）。`, { pageUpdate: { stage: 'studio', summary: '已按运维故障链视角重构图谱' } });
    }
    if (/\b(safety lens|safety & perception|perception lens)\b|安全感知|安全与感知/i.test(text)) {
      const updated = { ...applyOntologyLens(state, 'safety'), stage: 'studio' as StageId, graphCanvasFilter: null };
      const g = deriveKnowledgeGraph(updated, true);
      return attach(updated, `已通过“安全与感知视角”重构实时图谱（共 ${g.nodes.length} 个实体、${g.edges.length} 条关联）。`, { pageUpdate: { stage: 'studio', summary: '已按安全与感知视角重构图谱' } });
    }
    const hitNode = GRAPH_NODE_TARGETS.find(([re]) => re.test(text));
    const matchedNode = hitNode ? fullGraph.nodes.find((n) => n.id === hitNode[1]) : undefined;
    if (matchedNode) {
      const relCount = fullGraph.edges.filter((e) => e.fromNodeId === matchedNode.id || e.toNodeId === matchedNode.id).length;
      return attach(
        { ...state, selectedGraphItemId: matchedNode.id, graphCanvasFilter: null },
        `已在图谱中定位“${matchedNode.name}”（${matchedNode.entityTypeName}），并在右侧证据档案展开其 ${matchedNode.sliceIds.length} 条支撑切片与 ${relCount} 条关联。`,
        { pageUpdate: { stage: 'studio', summary: `已在图谱聚焦“${matchedNode.name}”` } },
      );
    }
    if (/\b(explain|why|selected|this|current|refine|trust|confidence)\b|解释|为什么|这个|当前|可信/i.test(text)) {
      const selEdge = fullGraph.edges.find((e) => e.id === state.selectedGraphItemId);
      const selNode = fullGraph.nodes.find((n) => n.id === state.selectedGraphItemId);
      if (selEdge) {
        return attach(
          state,
          `“${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}”由来自 ${selEdge.sourceIds.length} 份素材的 `
            + `${selEdge.sliceIds.length} 条切片共同支撑（模型置信度 ${Math.round(selEdge.confidence * 100)}%）。${selEdge.evidenceNote}`,
        );
      }
      if (selNode) {
        const rels = fullGraph.edges.filter((e) => e.fromNodeId === selNode.id || e.toNodeId === selNode.id);
        return attach(state, `“${selNode.name}”（${selNode.entityTypeName}）出现于 ${selNode.sourceIds.length} 份素材中，在当前图谱中连接 ${rels.length} 条关系。`);
      }
    }
  }

  const { replyText, actions } = agent.replyToInvestigator({
    stage: state.stage, prompt: text, schemaVersion: state.schemaVersion, entityTypes: state.entityTypes, relationTypes: state.relationTypes,
    slices: state.slices, sources: state.sources, verifiedGraph: deriveKnowledgeGraph(state, false),
    pendingLeads: fullGraph.edges.filter((e) => e.status === 'suggested'), seq: nextSeq,
  });
  return attach(state, replyText, { actions });
}

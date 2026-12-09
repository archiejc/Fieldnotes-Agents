/**
 * Standalone Opaque-Box Wire DTOs, SSE Event Contracts & Case #04 Ground-Truth Constants.
 * Derived strictly from PROJECT.md, ORIGINAL_REQUEST.md, and agent_backend_architecture.md
 * with zero repository code imports.
 */

export type SourceModality = 'document' | 'audio' | 'image' | 'video';
export type SourcesSubPageId = 'curation' | SourceModality;
export type StageId = 'sources' | 'ontology' | 'studio' | 'synthesis';
export type VerificationStatus = 'verified' | 'suggested' | 'rejected';
export type TrustTier = 'routine' | 'high_stakes';
export type EdgeNature = 'observed' | 'tension' | 'hypothesis';
export type LegacyArtifactKind = 'framework' | 'design' | 'contradictions' | 'custom';
export type DeliverableKind = 'framework' | 'design' | 'contradictions' | 'timeline' | 'custom';
export type ArtifactKind = DeliverableKind;
export type PresetOntologyLensId = 'balanced' | 'safety' | 'audit';
export type PresetSliceFocusThemeId = 'all' | 'contradiction' | 'mobility' | 'hardware';
export type EntityColorKey = 'teal' | 'lapis' | 'amber' | 'crimson' | 'plum' | 'forest';

export type SourceAnchorKind =
  | 'paragraph'
  | 'speaker_turn'
  | 'table'
  | 'formula'
  | 'figure'
  | 'footnote'
  | 'audio_segment'
  | 'audio_event'
  | 'image_region'
  | 'video_keyframe';

export type TaskModelSlot =
  | 'multimodal_ingest'
  | 'fast_extract'
  | 'deep_reasoning'
  | 'embedding';

export type ProviderKind =
  | 'gemini_api'
  | 'vertex_adc'
  | 'openai_compatible'
  | 'codex_cli';

export type UserGraphOverrideKind =
  | 'merge_node'
  | 'rename_node'
  | 'retype_node'
  | 'delete_node'
  | 'delete_edge'
  | 'set_edge_nature'
  | 'add_edge';

export const ALL_TASK_MODEL_SLOTS: readonly TaskModelSlot[] = [
  'multimodal_ingest',
  'fast_extract',
  'deep_reasoning',
  'embedding',
] as const;

export const CODEX_CLI_ELIGIBLE_SLOTS: readonly TaskModelSlot[] = [
  'fast_extract',
  'deep_reasoning',
] as const;

export const ALL_PROVIDER_KINDS: readonly ProviderKind[] = [
  'gemini_api',
  'vertex_adc',
  'openai_compatible',
  'codex_cli',
] as const;

export const ALL_SOURCE_MODALITIES: readonly SourceModality[] = [
  'document',
  'audio',
  'image',
  'video',
] as const;

export const ALL_SOURCE_ANCHOR_KINDS: readonly SourceAnchorKind[] = [
  'paragraph',
  'speaker_turn',
  'table',
  'formula',
  'figure',
  'footnote',
  'audio_segment',
  'audio_event',
  'image_region',
  'video_keyframe',
] as const;

export const ALL_STAGE_IDS: readonly StageId[] = ['sources', 'ontology', 'studio', 'synthesis'] as const;

export const ALL_DELIVERABLE_KINDS: readonly DeliverableKind[] = [
  'framework',
  'design',
  'contradictions',
  'timeline',
  'custom',
] as const;

export const ALL_ENTITY_COLOR_KEYS: readonly EntityColorKey[] = [
  'teal',
  'lapis',
  'amber',
  'crimson',
  'plum',
  'forest',
] as const;

export const ALL_USER_GRAPH_OVERRIDE_KINDS: readonly UserGraphOverrideKind[] = [
  'merge_node',
  'rename_node',
  'retype_node',
  'delete_node',
  'delete_edge',
  'set_edge_nature',
  'add_edge',
] as const;

// --- Core Workspace Entities ---

export interface ProjectThemeItem {
  id: string;
  slug: string;
  label: string;
  takeaway: string;
  description: string;
  origin: 'seed' | 'agent' | 'user';
}

export interface OntologyEntityType {
  id: string;
  name: string;
  color: EntityColorKey;
  description: string;
  examples: string;
  origin: 'agent' | 'user';
}

export interface OntologyRelationType {
  id: string;
  name: string;
  label: string;
  fromTypeId: string;
  toTypeId: string;
  description: string;
  isSymmetric?: boolean;
  origin: 'agent' | 'user';
}

export interface OntologyLensConfig {
  id: string;
  slug?: string;
  name: string;
  shortLabel: string;
  tagline: string;
  description: string;
  origin?: 'seed' | 'agent' | 'user';
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
}

export interface CanonicalNodeMeta {
  id: string;
  canonicalName: string;
  primaryTypeId: string;
  layoutX: number;
  layoutY: number;
  aliases?: string[];
  description?: string;
}

export interface TextSegment {
  id: string;
  locator: string;
  speaker?: string;
  startTimeSec?: number;
  endTimeSec?: number;
  text: string;
}

export interface ImageRegion {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  caption: string;
}

export interface VideoKeyframe {
  id: string;
  timestampSec: number;
  locator: string;
  caption: string;
  scene: string;
}

export interface ProjectSource {
  id: string;
  title: string;
  filename: string;
  modality: SourceModality;
  included: boolean;
  meta: string;
  summary: string;
  dateRecorded: string;
  segments?: TextSegment[];
  imageUrl?: string;
  durationSec?: number;
  waveform?: number[];
  regions?: ImageRegion[];
  keyframes?: VideoKeyframe[];
  mimeType?: string | null;
  mediaUrl?: string | null;
  hasBlob?: boolean;
  blobKey?: string | null;
  ingestStatus?: 'ready' | 'processing' | 'failed';
  isStagedPreset?: boolean;
  presetId?: string | null;
}

export interface DataSlice {
  id: string;
  sourceId: string;
  anchorId: string;
  anchorKind?: SourceAnchorKind;
  pageNo?: number | null;
  structuredPayload?: Record<string, unknown> | null;
  method: string;
  locator: string;
  headline: string;
  summary: string;
  fields: ReadonlyArray<{ label: string; value: string }>;
  signals: ReadonlyArray<string>;
  themes: ReadonlyArray<string>;
  boundary: string;
  rawQuote?: string;
  highlightSpan?: string;
  audioRangeSec?: [number, number];
  videoRangeSec?: [number, number];
  regionId?: string;
  keyframeId?: string;
  focused: boolean;
}

export interface EntityMention {
  id: string;
  canonicalNodeId: string;
  canonicalName: string;
  entityTypeId: string;
  sourceId: string;
  sliceId?: string;
  anchorId?: string;
  locator: string;
  segmentId?: string;
  regionId?: string;
  excerpt: string;
  confidence: number;
  rationale: string;
  status: VerificationStatus;
}

export interface RelationTriple {
  id: string;
  relationTypeId: string;
  fromNodeId: string;
  toNodeId: string;
  sourceIds: string[];
  sliceIds: string[];
  evidenceNote: string;
  confidence: number;
  status: VerificationStatus;
  trustTier: TrustTier;
  edgeNature?: EdgeNature;
  judgmentReason?: string;
}

export type AgentActionType =
  | 'focus_theme'
  | 'apply_lens'
  | 'goto_stage'
  | 'inspect_slice'
  | 'inspect_source'
  | 'approve_lead'
  | 'generate_artifact'
  | 'open_add_source'
  | 'open_model_setup'
  | 'induce_lenses';

export interface AgentActionChip {
  id: string;
  label: string;
  actionType: AgentActionType;
  payload: string;
}

export interface ArtifactSection {
  heading: string;
  takeaway: string;
  body: string;
  citedEdgeIds: string[];
  citedNodeIds: string[];
}

export interface EvidenceGapAction {
  id: string;
  label: string;
  detail: string;
  actionType: 'ingest_preset' | 'open_add_source' | 'review_lead';
  payload: string;
}

export interface GeneratedArtifact {
  id?: string;
  kind: DeliverableKind;
  versionNo?: number;
  parentArtifactId?: string | null;
  customPrompt?: string;
  title: string;
  subtitle: string;
  generatedAtVersion: number;
  groundedNodeCount: number;
  groundedEdgeCount: number;
  sections: ArtifactSection[];
  evidenceGaps: EvidenceGapAction[];
  markdownContent?: string;
  createdAt?: string;
}

export type GraphCanvasFilter =
  | { kind: 'modality'; modality: SourceModality }
  | { kind: 'edgeNature'; nature: 'observed' | 'hypothesis' };

export interface PageUpdateNotice {
  stage: StageId;
  summary: string;
}

export interface AgentMessage {
  id: string;
  role: 'agent' | 'user';
  timestamp: string;
  stage?: StageId;
  text: string;
  actions?: AgentActionChip[];
  pageUpdate?: PageUpdateNotice;
  artifact?: GeneratedArtifact;
  artifactId?: string | null;
  artifactMarkdown?: string;
  modelSetupCard?: boolean;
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
  activeSliceTheme: PresetSliceFocusThemeId;
  activeThemeSlug?: string;
  projectThemes?: ProjectThemeItem[];
  sourcesSidebarCollapsed: boolean;
  ontologyColdStart: boolean;
  activeLens: PresetOntologyLensId | 'custom';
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
  activeArtifactKind: LegacyArtifactKind;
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

// --- Model Onboarding, Governance & Export Bundle DTOs ---

export interface ProviderProfileDTO {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string | null;
  hasApiKey: boolean;
  maskedApiKey: string | null;
  defaultModel: string | null;
  extraConfig: {
    project?: string;
    location?: string;
    hasCredentialsJson?: boolean;
  };
  enabled: boolean;
  eligibleSlots: TaskModelSlot[];
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
}

export interface TaskModelBindingDTO {
  slot: TaskModelSlot;
  providerId: string | null;
  providerKind: ProviderKind | null;
  providerLabel: string | null;
  modelId: string | null;
  configured: boolean;
}

export interface CodexCliStatus {
  installed: boolean;
  loggedIn: boolean;
  authMode: 'chatgpt' | 'api_key' | 'agent_identity' | 'none' | 'unknown';
  statusText: string;
  eligibleSlots: ReadonlyArray<TaskModelSlot>;
  loginHint: string;
}

export interface GoogleComplianceNotice {
  headline: string;
  summary: string;
  prohibitedChannelWarning: string;
  recommendedChannels: string[];
}

export interface ModelOnboardingStatus {
  configured: boolean;
  allSlotsConfigured: boolean;
  slots: Record<TaskModelSlot, TaskModelBindingDTO>;
  providers: ProviderProfileDTO[];
  codexCli: CodexCliStatus;
  envDetected: {
    geminiApiKey: boolean;
    openaiApiKey: boolean;
    vertexAdc: boolean;
  };
  complianceNotice: GoogleComplianceNotice;
}

export interface AnchorBBoxJson {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AnchorStructuredPayloadJson {
  markdownTable?: string;
  latex?: string;
  cropUri?: string;
  scene?: string;
  acousticEvent?: string;
  [key: string]: unknown;
}

export interface UserGraphOverridePayloadJson {
  newName?: string;
  aliases?: string[];
  newEntityTypeId?: string;
  edgeNature?: EdgeNature;
  status?: VerificationStatus;
  evidenceNote?: string;
  judgmentReason?: string;
  sliceIds?: string[];
  sourceIds?: string[];
  confidence?: number;
}

export interface UserGraphOverrideRecord {
  id: string;
  projectId?: string;
  overrideKind: UserGraphOverrideKind;
  targetNodeId: string | null;
  mergedIntoNodeId: string | null;
  targetEdgeId: string | null;
  fromNodeId: string | null;
  relationTypeId: string | null;
  toNodeId: string | null;
  payload: UserGraphOverridePayloadJson;
  reason: string;
  active: boolean;
  createdAt: string;
}

export interface ProjectSummary {
  id: string;
  title: string;
  description: string;
  caseDossierTitle: string;
  isCase04Seed: boolean;
  isActive: boolean;
  activeStage: StageId;
  sourceCount: number;
  sliceCount: number;
  nodeCount: number;
  edgeCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SourceAnchorExportRecord {
  id: string;
  sourceId: string;
  anchorKind: SourceAnchorKind;
  pageNo: number | null;
  locator: string;
  startSec: number | null;
  endSec: number | null;
  bbox: AnchorBBoxJson | null;
  speaker: string | null;
  rawText: string;
  structuredPayload: AnchorStructuredPayloadJson | null;
  sortOrder: number;
}

export interface LensMembershipExportRecord {
  id: string;
  lensId: string;
  memberKind: 'entity' | 'relation';
  entityTypeId: string | null;
  relationTypeId: string | null;
  overrideName: string | null;
  overrideLabel: string | null;
  overrideDescription: string | null;
  overrideExamples: string | null;
  sortOrder: number;
}

export interface CanonicalNodeExportRecord {
  id: string;
  canonicalName: string;
  aliases: string[];
  primaryTypeId: string;
  description: string;
  layoutX: number;
  layoutY: number;
  mergedIntoId: string | null;
}

export interface TripleSliceExportRecord {
  id: string;
  tripleId: string;
  sliceId: string;
  sourceId: string;
  sortOrder: number;
}

export interface ProjectExportBundle {
  formatVersion: 'fieldnotes-project-export-v1';
  version: '1.0';
  exportedAt: string;
  project: {
    id: string;
    title: string;
    description: string;
    caseDossierTitle: string;
    isCase04Seed: boolean;
    activeStage: StageId;
    activeLensId: string | null;
    ontologyColdStart: boolean;
    schemaVersion: number;
    embeddingModelId: string | null;
    uiState: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  };
  themes: ProjectThemeItem[];
  sources: Array<ProjectSource & { blobKey?: string | null }>;
  sourceAnchors: SourceAnchorExportRecord[];
  slices: DataSlice[];
  ontologyPool: {
    entityTypes: OntologyEntityType[];
    relationTypes: OntologyRelationType[];
    lenses: OntologyLensConfig[];
    memberships: LensMembershipExportRecord[];
  };
  knowledgeGraph: {
    canonicalNodes: CanonicalNodeExportRecord[];
    mentions: EntityMention[];
    relations: RelationTriple[];
    tripleSlices: TripleSliceExportRecord[];
    overrides: UserGraphOverrideRecord[];
  };
  artifacts: Array<GeneratedArtifact & { markdownContent: string; createdAt: string }>;
  agentMessages: AgentMessage[];
  workspaceSnapshot: StudioState;
  workspace: StudioState;
}

// --- REST Endpoint Request & Response Contracts ---

export interface HealthResponse {
  ok: boolean;
  storageMode: 'pglite' | 'postgres';
  blobMode: 'local' | 's3';
  activeProjectId: string;
  modelConfigured: boolean;
}

export interface BootstrapResponse {
  projects: ProjectSummary[];
  activeProjectId: string;
  workspace: StudioState;
  modelStatus: ModelOnboardingStatus;
}

export interface ListProjectsResponse {
  projects: ProjectSummary[];
  activeProjectId: string;
}

export interface CreateProjectRequest {
  title: string;
  description?: string;
}

export interface CreateProjectResponse {
  project: ProjectSummary;
  workspace: StudioState;
}

export interface ActivateProjectResponse {
  activeProjectId: string;
  workspace: StudioState;
}

export interface DeleteProjectResponse {
  ok: boolean;
  activeProjectId: string;
  workspace: StudioState;
}

export interface WorkspaceResponse {
  workspace: StudioState;
}

export interface UploadSourceResponse {
  source: ProjectSource;
  slices: DataSlice[];
  workspace: StudioState;
}

export interface ModelNotConfiguredHttpError {
  errorCode: 'MODEL_NOT_CONFIGURED';
  requiredSlot: TaskModelSlot;
  message: string;
  modelStatus: ModelOnboardingStatus;
}

export interface AddNoteSourceRequest {
  title: string;
  modality?: SourceModality;
  content: string;
}

export interface AddPresetSourceRequest {
  presetId: string;
}

export interface CurationPatchRequest {
  sourceFilterId?: string | null;
  modalityFilter?: SourceModality | null;
  signalFilterId?: string | null;
  themeFilter?: string | null;
  resetFilters?: boolean;
  toggleSourceId?: string;
  setSourceIncluded?: { sourceId: string; included: boolean };
  toggleSliceId?: string;
  focusOnlySliceIds?: string[];
  includeSliceIds?: string[];
  focusAll?: boolean;
  sourcesSubPage?: SourcesSubPageId;
  highlightedSliceId?: string | null;
}

export interface SwitchLensRequest {
  lensId: string;
}

export interface SwitchLensResponse {
  workspace: StudioState;
  elapsedMs: number;
}

export interface UpsertProviderRequest {
  id?: string;
  kind: ProviderKind;
  label: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  defaultModel?: string | null;
  extraConfig?: {
    project?: string;
    location?: string;
    credentialsJson?: string;
    headers?: Record<string, string>;
  };
  enabled?: boolean;
  bindSlots?: Partial<Record<TaskModelSlot, string>>;
}

export interface UpdateBindingsRequest {
  bindings: Array<{
    slot: TaskModelSlot;
    providerId: string | null;
    modelId: string | null;
  }>;
}

export interface TestProviderRequest {
  providerId?: string;
  kind: ProviderKind;
  baseUrl?: string | null;
  apiKey?: string | null;
  modelId?: string | null;
  slot?: TaskModelSlot;
  extraConfig?: {
    project?: string;
    location?: string;
    credentialsJson?: string;
    headers?: Record<string, string>;
  };
}

export interface TestProviderResponse {
  ok: boolean;
  latencyMs: number;
  message: string;
  detectedModels?: string[];
}

export interface ListArtifactsResponse {
  artifacts: GeneratedArtifact[];
}

export interface ApiErrorBody {
  error?: string;
  message?: string;
  code?: string;
  errorCode?: string;
  requiredSlot?: TaskModelSlot;
  modelStatus?: ModelOnboardingStatus;
  [key: string]: unknown;
}

export interface RangeFetchResult {
  status: number;
  headers: Record<string, string>;
  acceptRanges: string | null;
  contentRange: string | null;
  contentType: string | null;
  contentLength: number | null;
  location: string | null;
  body: Buffer;
}

// --- Sidekick SSE Streaming Protocol ---

export type SidekickExplicitAction =
  | { kind: 'open_model_setup' }
  | { kind: 'induce_lenses' }
  | {
      kind: 'evolve_ontology';
      entityName?: string;
      color?: EntityColorKey;
      description?: string;
      relationName?: string;
      fromTypeId?: string;
      toTypeId?: string;
    }
  | { kind: 'run_epistemic_audit' }
  | { kind: 'curate_graph'; operation?: UserGraphOverrideKind; targetId?: string }
  | {
      kind: 'synthesize_artifact';
      artifactKind: DeliverableKind;
      parentArtifactId?: string | null;
      targetSectionIndex?: number | null;
    }
  | { kind: 'ingest_preset'; presetId: string };

export interface SidekickStreamRequest {
  prompt: string;
  stage: StageId;
  selectedGraphItemId?: string | null;
  explicitAction?: SidekickExplicitAction;
}

export type SidekickSseEventName =
  | 'step_plan'
  | 'step_progress'
  | 'token_delta'
  | 'state_patch'
  | 'page_update'
  | 'message_final'
  | 'error';

export interface SidekickStepPlanPayload {
  steps: string[];
  skillChain: string[];
}

export interface SidekickStepProgressPayload {
  activeStepIdx: number;
  stepLabel: string;
  skill: string;
}

export interface SidekickTokenDeltaPayload {
  delta: string;
}

export interface SidekickStatePatchPayload {
  workspace: StudioState;
}

export interface SidekickPageUpdatePayload {
  stage: StageId;
  summary: string;
}

export interface SidekickMessageFinalPayload {
  message: AgentMessage;
  workspace: StudioState;
  modelStatus?: ModelOnboardingStatus;
}

export interface SidekickErrorPayload {
  code: string;
  message: string;
  onboardingRequired?: boolean;
  modelStatus?: ModelOnboardingStatus;
}

export type SidekickSseEvent =
  | { event: 'step_plan'; data: SidekickStepPlanPayload }
  | { event: 'step_progress'; data: SidekickStepProgressPayload }
  | { event: 'token_delta'; data: SidekickTokenDeltaPayload }
  | { event: 'state_patch'; data: SidekickStatePatchPayload }
  | { event: 'page_update'; data: SidekickPageUpdatePayload }
  | { event: 'message_final'; data: SidekickMessageFinalPayload }
  | { event: 'error'; data: SidekickErrorPayload };

// --- Case #04 Seed Ground-Truth Constants ---

export const CASE_04_EXPECTED = {
  projectId: 'case-04-east-alley',
  title: 'Case #04 · East Alley Nighttime Mobility and Grid Audit',
  caseDossierTitle: 'Case #04 · East Alley Nighttime Mobility and Grid Audit',
  description:
    'FieldNotes · 东巷夜间照明 — Nighttime pedestrian detours, Lamp #07 outage, and Wall Relay Cabinet R-04 audit.',
  isCase04Seed: true,
  initialStage: 'sources' as StageId,
  initialSourcesSubPage: 'curation' as SourcesSubPageId,
  ontologyColdStart: false,
  activeLens: 'balanced' as PresetOntologyLensId,
  schemaVersion: 1,
  selectedGraphItemId: 'REL-05',
  initialMessageId: 'MSG-01',

  counts: {
    sources: 5,
    stagedPresets: 2,
    slices: 11,
    themes: 3,
    lenses: 3,
    nodes: 7,
    verifiedNodes: 6,
    mentions: 14,
    verifiedMentions: 12,
    suggestedMentions: 2,
    edges: 6,
    verifiedEdges: 4,
    artifacts: 1,
    messages: 1,
  },

  themeSliceCounts: {
    contradiction: 7,
    hardware: 6,
    mobility: 4,
  },

  sourceIds: ['SRC-01', 'SRC-02', 'SRC-03', 'SRC-04', 'SRC-05'] as const,

  sourcesById: {
    'SRC-01': {
      id: 'SRC-01',
      title: 'Municipal Maintenance Log',
      filename: 'Municipal_Lighting_Audit_Jun.pdf',
      modality: 'document' as SourceModality,
    },
    'SRC-02': {
      id: 'SRC-02',
      title: 'Resident Lin Interview Notes',
      filename: 'Interview_Resident_Lin.txt',
      modality: 'document' as SourceModality,
    },
    'SRC-03': {
      id: 'SRC-03',
      title: 'Night Patrol Voice Memo',
      filename: 'Patrol_Walkthrough_Jun18.mp3',
      modality: 'audio' as SourceModality,
      durationSec: 29,
    },
    'SRC-04': {
      id: 'SRC-04',
      title: 'East Alley Night Photo',
      filename: 'East_Alley_Corner_Night_07.jpg',
      modality: 'image' as SourceModality,
      imageUrl: '/src/assets/images/east_alley_night_lamp_1795848856948.jpg',
    },
    'SRC-05': {
      id: 'SRC-05',
      title: 'East Alley Walk-Through Clip',
      filename: 'East_Alley_Walkthrough_Jun18.mp4',
      modality: 'video' as SourceModality,
      durationSec: 18,
      imageUrl: '/src/assets/images/east_alley_night_lamp_1795848856948.jpg',
    },
  },

  presets: {
    'PRESET-IMG-RELAY': {
      presetId: 'PRESET-IMG-RELAY',
      sourceId: 'SRC-06',
      title: 'R-04 Cabinet Inspection Photo',
      filename: 'Relay_Cabinet_R04_Inspection.jpg',
      modality: 'image' as SourceModality,
      imageUrl: '/src/assets/images/junction_box_inspection_1795848857373.jpg',
      addedSliceIds: ['SLC-12', 'SLC-13'] as const,
      addedMentionIds: ['M-10', 'M-11'] as const,
      addedEdgeId: 'REL-07',
    },
    'PRESET-PDF-SENSOR': {
      presetId: 'PRESET-PDF-SENSOR',
      sourceId: 'SRC-07',
      title: 'Pedestrian Footfall Counter PDF',
      filename: 'Footfall_Counter_Log_W24.pdf',
      modality: 'document' as SourceModality,
      addedSliceIds: ['SLC-14'] as const,
      addedMentionIds: ['M-12'] as const,
      addedEdgeId: 'REL-08',
    },
  },

  sliceIds: [
    'SLC-01',
    'SLC-02',
    'SLC-03',
    'SLC-04',
    'SLC-05',
    'SLC-06',
    'SLC-07',
    'SLC-08',
    'SLC-09',
    'SLC-10',
    'SLC-11',
  ] as const,

  themes: [
    {
      id: 'case04-theme-contradiction',
      slug: 'contradiction',
      label: 'Repair vs. Darkness',
      takeaway: 'June 12 fix claim vs. June 16–18 night outage',
    },
    {
      id: 'case04-theme-mobility',
      slug: 'mobility',
      label: 'Nighttime Detours',
      takeaway: 'Pedestrian avoidance & South Street detours',
    },
    {
      id: 'case04-theme-hardware',
      slug: 'hardware',
      label: 'Relay & Hardware',
      takeaway: 'Lamp #07 & Wall Relay R-04 physical state',
    },
  ] as const,

  lenses: {
    balanced: {
      id: 'balanced',
      dbId: 'case04-lens-balanced',
      name: 'Socio-Technical Detective Schema',
      shortLabel: 'Socio-Technical',
      entityCount: 5,
      relationCount: 6,
      projectedNodeCount: 7,
      projectedEdgeCount: 6,
    },
    safety: {
      id: 'safety',
      dbId: 'case04-lens-safety',
      name: 'Environmental Safety & Perception Lens',
      shortLabel: 'Safety & Perception',
      entityCount: 4,
      relationCount: 3,
      projectedNodeCount: 6,
      projectedEdgeCount: 3,
      omittedNodeId: 'node-wo-612',
    },
    audit: {
      id: 'audit',
      dbId: 'case04-lens-audit',
      name: 'Municipal Maintenance & Failure Chain Lens',
      shortLabel: 'Maintenance Chain',
      entityCount: 4,
      relationCount: 3,
      projectedNodeCount: 6,
      projectedEdgeCount: 3,
      omittedNodeId: 'node-lin',
    },
  },

  nodes: [
    {
      id: 'node-lin',
      canonicalName: 'Resident Lin',
      primaryTypeId: 'ET-ACTOR',
      layoutX: 150,
      layoutY: 100,
      aliases: ['Lin', 'Commuter Lin'],
    },
    {
      id: 'node-east-alley',
      canonicalName: 'East Alley Junction',
      primaryTypeId: 'ET-PLACE',
      layoutX: 470,
      layoutY: 100,
      aliases: ['East Alley', 'East Alley Corner'],
    },
    {
      id: 'node-south-street',
      canonicalName: 'South Street',
      primaryTypeId: 'ET-PLACE',
      layoutX: 150,
      layoutY: 315,
      aliases: ['South St', 'South Street Storefronts'],
    },
    {
      id: 'node-lamp-07',
      canonicalName: 'Lamp #07',
      primaryTypeId: 'ET-ASSET',
      layoutX: 470,
      layoutY: 265,
      aliases: ['Pole #07', 'Luminaire #07'],
    },
    {
      id: 'node-wo-612',
      canonicalName: 'Work Order #WO-612',
      primaryTypeId: 'ET-RECORD',
      layoutX: 790,
      layoutY: 105,
      aliases: ['Ticket #WO-612', '#WO-612'],
    },
    {
      id: 'node-blackout',
      canonicalName: 'Post-Repair Darkness',
      primaryTypeId: 'ET-INCIDENT',
      layoutX: 790,
      layoutY: 320,
      aliases: ['Nocturnal Outage', 'Night Blackout'],
    },
    {
      id: 'node-relay-r04',
      canonicalName: 'Wall Relay Cabinet R-04',
      primaryTypeId: 'ET-ASSET',
      layoutX: 470,
      layoutY: 430,
      aliases: ['Relay Cabinet R-04', 'R-04'],
    },
  ] as const,

  fixedCoords: {
    'node-lin': { x: 150, y: 100 },
    'node-east-alley': { x: 470, y: 100 },
    'node-south-street': { x: 150, y: 315 },
    'node-lamp-07': { x: 470, y: 265 },
    'node-wo-612': { x: 790, y: 105 },
    'node-blackout': { x: 790, y: 320 },
    'node-relay-r04': { x: 470, y: 430 },
  } as Record<string, { x: number; y: number }>,

  edges: [
    {
      id: 'REL-01',
      relationTypeId: 'RT-LOCATED',
      fromNodeId: 'node-lamp-07',
      toNodeId: 'node-east-alley',
      edgeNature: 'observed' as EdgeNature,
      status: 'verified' as VerificationStatus,
      trustTier: 'routine' as TrustTier,
    },
    {
      id: 'REL-02',
      relationTypeId: 'RT-CLAIMS-FIX',
      fromNodeId: 'node-wo-612',
      toNodeId: 'node-lamp-07',
      edgeNature: 'observed' as EdgeNature,
      status: 'verified' as VerificationStatus,
      trustTier: 'routine' as TrustTier,
    },
    {
      id: 'REL-03',
      relationTypeId: 'RT-AVOIDS',
      fromNodeId: 'node-lin',
      toNodeId: 'node-east-alley',
      edgeNature: 'observed' as EdgeNature,
      status: 'verified' as VerificationStatus,
      trustTier: 'routine' as TrustTier,
    },
    {
      id: 'REL-04',
      relationTypeId: 'RT-DETOURS',
      fromNodeId: 'node-lin',
      toNodeId: 'node-south-street',
      edgeNature: 'observed' as EdgeNature,
      status: 'verified' as VerificationStatus,
      trustTier: 'routine' as TrustTier,
    },
    {
      id: 'REL-05',
      relationTypeId: 'RT-CONTRADICTS',
      fromNodeId: 'node-blackout',
      toNodeId: 'node-wo-612',
      edgeNature: 'tension' as EdgeNature,
      status: 'suggested' as VerificationStatus,
      trustTier: 'high_stakes' as TrustTier,
    },
    {
      id: 'REL-06',
      relationTypeId: 'RT-CAUSES',
      fromNodeId: 'node-relay-r04',
      toNodeId: 'node-blackout',
      edgeNature: 'hypothesis' as EdgeNature,
      status: 'suggested' as VerificationStatus,
      trustTier: 'high_stakes' as TrustTier,
    },
  ] as const,

  initialArtifact: {
    id: 'ART-CASE04-V1',
    kind: 'framework' as DeliverableKind,
    versionNo: 1,
    parentArtifactId: null,
    title: 'Nighttime Mobility Research Framework',
    subtitle: '6 verified entities · 4 verified links · v1',
    groundedNodeCount: 6,
    groundedEdgeCount: 4,
    sectionCount: 3,
    evidenceGapCount: 4,
  },

  staticAssets: [
    '/src/assets/images/east_alley_night_lamp_1795848856948.jpg',
    '/src/assets/images/junction_box_inspection_1795848857373.jpg',
  ] as const,
} as const;

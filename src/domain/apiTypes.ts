import type {
  AgentActionChip,
  AgentMessage,
  ArtifactKind as LegacyArtifactKind,
  ArtifactSection,
  CanonicalNodeMeta,
  DataSlice,
  DeliverableArtifactKind,
  DeliverableKind,
  EdgeNature,
  EpistemicEdgeNature,
  EntityColorKey,
  EntityMention,
  EvidenceGapAction,
  ExtendedArtifactKind,
  GeneratedArtifact,
  GraphCanvasFilter,
  ImageRegion,
  OntologyEntityType,
  OntologyLensConfig,
  OntologyRelationType,
  PageUpdateNotice,
  ProjectSource,
  ProjectThemeItem,
  RelationTriple,
  SliceContentCategory,
  SourceAnchorKind,
  SourceModality,
  SourcesSubPageId,
  StageId,
  TextSegment,
  TrustTier,
  VerificationStatus,
  VideoKeyframe,
} from './data';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
  StudioState,
} from './workspace';

export type ArtifactKind = DeliverableKind;
export type ServerArtifactKind = DeliverableKind;
export type {
  AgentActionChip, AgentMessage, ArtifactSection, CanonicalGraphNode, CanonicalNodeMeta,
  DataSlice, DeliverableArtifactKind, DeliverableKind, DerivedGraphEdge, DerivedKnowledgeGraph,
  EdgeNature, EntityColorKey, EntityMention, EpistemicEdgeNature, EvidenceGapAction,
  ExtendedArtifactKind, GeneratedArtifact, GraphCanvasFilter, ImageRegion, LegacyArtifactKind,
  OntologyEntityType, OntologyLensConfig, OntologyRelationType, PageUpdateNotice, ProjectSource,
  ProjectThemeItem, RelationTriple, SliceContentCategory, SourceAnchorKind, SourceModality,
  SourcesSubPageId, StageId, StudioState, TextSegment, TrustTier, VerificationStatus, VideoKeyframe,
};

// --- Model Routing & Onboarding DTOs ---
export type TaskModelSlot = 'multimodal_ingest' | 'fast_extract' | 'deep_reasoning' | 'embedding';
export const ALL_TASK_MODEL_SLOTS: ReadonlyArray<TaskModelSlot> = [
  'multimodal_ingest', 'fast_extract', 'deep_reasoning', 'embedding',
];

export type CliHarnessId = 'codex' | 'agy' | 'pi' | 'claude' | 'dsh';
export type CliHarnessProviderKind = 'codex_cli' | 'antigravity_acp' | 'pi_cli' | 'claude_cli' | 'dsh_cli';
export type ProviderKind = 'gemini_api' | 'vertex_adc' | 'openai_compatible' | CliHarnessProviderKind | 'local_deterministic';
export type ProviderAuthMode = 'saved' | 'anonymous' | 'replace';
export type SlotBindingMode = 'auto' | 'explicit' | 'disabled';
export type ModelResetMode = 'routing_only' | 'full_local_reset';
export type ParserAcceleratorMode =
  | 'auto' | 'pp_structure_gpu' | 'pp_structure_remote' | 'local_vlm'
  | 'host_cli_vision' | 'pp_structure_cpu' | 'builtin';

export interface ActiveConversationEngineDTO {
  configured: boolean; sourceSlot: 'deep_reasoning' | 'fast_extract' | null;
  providerId: string | null; providerKind: ProviderKind | null;
  serviceLabel: string; modelId: string | null;
  lastVerifiedAt: string | null; lastTestOk: boolean | null;
  requestedModel?: string | null; effectiveModel?: string | null; downgradeReason?: string | null;
}

export interface EmbeddingStatusDTO {
  mode: 'external' | 'builtin_keyword_hash';
  providerId: string | null; providerLabel: string; modelId: string;
  spaceId: string; dimensions: number; fallbackReason?: string | null;
}

export interface ModelProbeDiagnosticsDTO {
  checkedAt: string; stale: boolean;
  localDeployError?: string | null; cliProbeErrors?: Record<string, string>; parserProbeError?: string | null;
}

export interface LocalDeployStatusDTO {
  serviceName: string | null; baseUrl: string | null; autoDetectedBaseUrl: string | null;
  isCustomBaseUrl: boolean; defaultModel: string | null; autoDetectedModel: string | null;
  availableModels: string[]; timeoutSec: number; hasApiKey: boolean; maskedApiKey: string | null;
  reachable: boolean; healthy: boolean;
  probeKind: 'openai_models' | 'health_endpoint' | 'cli_only' | 'none';
  configSource: 'override' | 'pi_config' | 'kapitsa_default' | 'none';
  statusText: string; checkedAt?: string | null; stale?: boolean;
  probeState?: 'online' | 'timeout' | 'offline' | 'unchecked';
  latencyMs?: number | null; error?: string | null;
}

export interface CliHarnessStatus {
  id: CliHarnessId; providerKind: CliHarnessProviderKind; displayName: string;
  binaryName: string; binaryPath: string | null;
  installed: boolean; loggedIn: boolean; ready: boolean;
  authMode: string; versionText?: string; statusText: string; loginHint: string;
  eligibleSlots: ReadonlyArray<TaskModelSlot>;
  baseUrl?: string | null; availableModels?: string[]; hasApiKey?: boolean;
  requestedModel?: string | null; effectiveModel?: string | null; downgradeReason?: string | null;
  probeError?: string | null; checkedAt?: string | null;
}

export interface ParserServiceChannels {
  ppStructure?: {
    configured: boolean; healthy: boolean; reachable: boolean; endpoint: string | null;
    isRemote: boolean; device: 'gpu' | 'cpu'; gpuAvailable: boolean; gpuName: string | null;
    recommendedBatchSize: number; maxConcurrency: number; authRequired: boolean; statusText: string;
  };
  localVlm?: {
    configured: boolean; healthy: boolean; reachable: boolean; endpoint: string | null;
    model: string | null; availableModels?: string[]; statusText: string;
  };
  hostCliVision?: {
    ready: boolean; preferredHarness?: CliHarnessId | null; selectedHarness: CliHarnessId | null;
    protocol: string | null; rasterizerBackend: string; availableHarnesses: CliHarnessId[];
    defaultBatchPages?: number; defaultConcurrency?: number; statusText: string;
  };
  builtin?: { ready: true; statusText: string };
}

export interface ParserServiceStatus {
  mode:
    | 'pp_structure_v3_docker' | 'pp_structure_v3_gpu' | 'pp_structure_v3_remote'
    | 'local_vlm_openai' | 'host_cli_vision' | 'builtin_local';
  endpoint: string | null; healthy: boolean; reachable: boolean; serviceVersion?: string;
  capabilities: {
    layout: boolean; tableMarkdown: boolean; formulaLatex: boolean;
    figureCrop: boolean; page1CoverFilter: boolean;
  };
  statusText: string;
  requestedAccelerator?: ParserAcceleratorMode;
  activeAccelerator?: Exclude<ParserAcceleratorMode, 'auto'>;
  device?: 'gpu' | 'cpu' | 'vlm' | 'cli_vision' | 'builtin';
  gpuAvailable?: boolean; gpuName?: string | null;
  recommendedBatchSize?: number; maxConcurrency?: number; authRequired?: boolean;
  channels?: ParserServiceChannels;
  availableAccelerators?: Array<Exclude<ParserAcceleratorMode, 'auto'>>;
  plannedRoute?: {
    mode: ParserServiceStatus['mode']; isGuaranteedOffline: boolean; label: string;
    mayUseRemoteModel: boolean; reason?: string | null;
  };
  probeError?: string | null;
}

interface ProviderDraftBase {
  kind: ProviderKind; label: string; baseUrl: string | null; defaultModel: string | null;
  timeoutSec?: number; project?: string; location?: string; lastTestError?: string | null; savedAt: string;
}

export interface ProviderUnverifiedDraftStored extends ProviderDraftBase {
  apiKeyEncrypted?: string | null; apiKeyHint?: string | null;
  credentialsJsonEncrypted?: string | null; headers?: Record<string, string>;
}

export interface ProviderUnverifiedDraftSummary extends ProviderDraftBase {
  hasApiKey: boolean; maskedApiKey: string | null; hasCredentialsJson: boolean;
}

export interface ProviderExtraConfigJson {
  project?: string; location?: string; credentialsJsonEncrypted?: string;
  headers?: Record<string, string>; timeoutSec?: number;
  credentialOrigin?: string | null; credentialKind?: ProviderKind | null;
  configVersion?: number; credentialVersion?: number;
  authHeadersOrigin?: string | null; authHeadersKind?: ProviderKind | null;
  authHeadersCredentialVersion?: number;
  verifiedOrigin?: string | null; verifiedKind?: ProviderKind | null;
  verifiedCredentialVersion?: number; verifiedModel?: string | null;
  verifiedCapabilities?: Array<'chat' | 'embedding' | 'multimodal' | 'cli_text'>;
  lastTestError?: string | null; lastTestDetail?: string | null;
  lastTestErrorKind?: TestProviderErrorKind | null;
  lastTestOrigin?: string | null; lastTestCredentialVersion?: number;
  verifiedModels?: string[]; unverifiedDraft?: ProviderUnverifiedDraftStored | null;
}

export interface ProviderProfileDTO {
  id: string; kind: ProviderKind; label: string; baseUrl: string | null;
  hasApiKey: boolean; maskedApiKey: string | null; defaultModel: string | null; timeoutSec?: number;
  extraConfig: { project?: string; location?: string; hasCredentialsJson?: boolean; timeoutSec?: number };
  enabled: boolean; eligibleSlots: TaskModelSlot[];
  lastTestedAt: string | null; lastTestOk: boolean | null;
  credentialOrigin?: string | null; configVersion?: number; credentialVersion?: number;
  instanceToken?: string;
  verifiedOrigin?: string | null; verifiedCredentialVersion?: number; verifiedModel?: string | null;
  verifiedCapabilities?: Array<'chat' | 'embedding' | 'multimodal' | 'cli_text'>;
  lastTestError?: string | null; verifiedModels?: string[];
  hasUnverifiedDraft?: boolean; unverifiedDraft?: ProviderUnverifiedDraftSummary | null;
}

export type ProviderProfileSummary = ProviderProfileDTO;

export interface TaskModelBindingDTO {
  slot: TaskModelSlot; providerId: string | null; providerKind: ProviderKind | null;
  providerLabel: string | null; modelId: string | null; configured: boolean;
  bindingMode?: SlotBindingMode; isVirtualFallback?: boolean;
}

export interface CodexCliStatus {
  installed: boolean; loggedIn: boolean;
  authMode: 'chatgpt' | 'api_key' | 'agent_identity' | 'none' | 'unknown';
  statusText: string; eligibleSlots: ReadonlyArray<TaskModelSlot>; loginHint: string;
  binaryPath?: string | null; versionText?: string;
}

export interface AntigravityAcpStatus {
  installed: boolean; loggedIn: boolean;
  authMode: 'acp_oauth' | 'antigravity_cli' | 'none' | 'unknown';
  acpSupported: boolean; statusText: string; eligibleSlots: ReadonlyArray<TaskModelSlot>;
  loginHint: string; versionText?: string; binaryPath?: string | null;
}

export interface GoogleComplianceNotice {
  headline: string; summary: string;
  prohibitedChannelWarning: string; recommendedChannels: string[];
}

export interface ModelOnboardingStatus {
  configured: boolean; allSlotsConfigured: boolean;
  slots: Record<TaskModelSlot, TaskModelBindingDTO>;
  providers: ProviderProfileDTO[];
  codexCli: CodexCliStatus; antigravityAcp?: AntigravityAcpStatus;
  cliHarnesses?: CliHarnessStatus[]; activeCliHarnessId?: CliHarnessId | null;
  localDeploy?: LocalDeployStatusDTO; parserService?: ParserServiceStatus;
  localEmbeddingFallback?: { enabled: boolean; modelId: string; dimensions: number; spaceId: string };
  envDetected: { geminiApiKey: boolean; openaiApiKey: boolean; vertexAdc: boolean };
  complianceNotice: GoogleComplianceNotice;
  activeConversationEngine?: ActiveConversationEngineDTO;
  embeddingStatus?: EmbeddingStatusDTO;
  probeDiagnostics?: ModelProbeDiagnosticsDTO;
}

export interface DeleteProviderResponse extends ModelOnboardingStatus {
  deletedProviderId: string; affectedSlots: TaskModelSlot[];
}
export interface ResetModelsRequest { mode: ModelResetMode }
export interface ResetModelsResponse extends ModelOnboardingStatus {
  resetMode: ModelResetMode; clearedSlots: TaskModelSlot[]; clearedProviderIds: string[];
}

// --- Granular Anchors, Themes, Lenses & Governance DTOs ---
export interface AnchorBBoxJson { x: number; y: number; w: number; h: number }

export interface AnchorStructuredPayloadJson {
  markdownTable?: string; latex?: string; displayMode?: boolean;
  figureCaption?: string; footnoteMarker?: string; cropUri?: string;
  scene?: 'alley-approach' | 'pedestrian-detour' | string; acousticEvent?: string;
  parserProvenance?:
    | 'pp_structure_v3_docker' | 'pp_structure_v3_gpu' | 'pp_structure_v3_remote'
    | 'local_vlm_openai' | 'host_cli_vision' | 'builtin_local' | 'hybrid_vlm' | string;
  parserMode?: string; accelerator?: string; elapsedMs?: number;
  fallbackUsed?: boolean; fallbackOccurred?: boolean; fallbackReason?: string | null;
  attemptedChain?: string[]; actualParserSource?: string;
  [key: string]: unknown;
}

export type UserGraphOverrideKind =
  | 'merge_node' | 'rename_node' | 'retype_node' | 'delete_node'
  | 'delete_edge' | 'set_edge_nature' | 'add_edge';

export interface UserGraphOverridePayloadJson {
  newName?: string; aliases?: string[]; newEntityTypeId?: string;
  edgeNature?: EdgeNature; status?: VerificationStatus;
  evidenceNote?: string; judgmentReason?: string;
  sliceIds?: string[]; sourceIds?: string[]; confidence?: number;
}

export interface UserGraphOverrideRecord {
  id: string; projectId?: string; overrideKind: UserGraphOverrideKind;
  targetNodeId: string | null; mergedIntoNodeId: string | null; targetEdgeId: string | null;
  fromNodeId: string | null; relationTypeId: string | null; toNodeId: string | null;
  payload: UserGraphOverridePayloadJson; reason: string; active: boolean; createdAt: string;
}

export type ProjectVisibility = 'private' | 'team';

export type ProjectWorkspaceDirHealthState = 'unbound' | 'connected' | 'missing' | 'unwritable';

export interface ProjectWorkspaceDirStatus {
  state: ProjectWorkspaceDirHealthState;
  path: string | null;
  accessible: boolean;
  writable: boolean;
  lastSyncedAt: string | null;
  error?: string | null;
}

export interface ProjectSummary {
  id: string; title: string; description: string; caseDossierTitle: string;
  isCase04Seed: boolean; isActive: boolean; activeStage: StageId;
  sourceCount: number; sliceCount: number; nodeCount: number; edgeCount: number;
  ownerUid?: string | null; ownerEmail?: string | null; visibility?: ProjectVisibility;
  workspaceDir?: string | null;
  workspaceDirStatus?: ProjectWorkspaceDirStatus;
  createdAt: string; updatedAt: string;
}

export interface FirebaseWebConfigDTO { apiKey: string; authDomain: string; projectId: string; appId: string }
export interface GuestSessionInfoDTO { expiresAt: string; idleTimeoutSec: number }
export interface CloudAuthUserDTO {
  uid: string; email: string | null; displayName: string | null; photoURL: string | null;
  isGuest?: boolean;
}
export interface CloudAuthConfigResponse {
  mode: 'local' | 'firebase'; firebaseConfig: FirebaseWebConfigDTO | null; user: CloudAuthUserDTO | null;
  guestEntryEnabled?: boolean;
  guest?: GuestSessionInfoDTO | null;
}
export interface StartGuestSessionResponse {
  token: string;
  user: CloudAuthUserDTO;
  guest: GuestSessionInfoDTO;
}
export interface EndGuestSessionResponse {
  ok: true;
  status: 'cleared' | 'finishing';
}
export interface UserMcpTokenDTO {
  id: string; label: string; tokenPrefix: string; createdAt: string; lastUsedAt: string | null;
}
export interface ListUserMcpTokensResponse { tokens: UserMcpTokenDTO[]; mcpEndpointUrl: string; skillUrl: string }
export interface CreateUserMcpTokenResponse {
  tokenRecord: UserMcpTokenDTO; token: string; mcpEndpointUrl: string; skillUrl: string;
}
export interface UpdateProjectVisibilityResponse { project: ProjectSummary }

export const MAX_PROJECT_BACKUP_BYTES = 50 * 1024 * 1024;
export const PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES = 64 * 1024;
export const MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES =
  MAX_PROJECT_BACKUP_BYTES + PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES;

export interface MissingBlobSourceInfo {
  sourceId: string; title: string; modality?: SourceModality; fileName?: string; mimeType?: string;
}

export interface ProjectExportBundle {
  formatVersion: 'fieldnotes-project-export-v1';
  version: '1.0';
  exportedAt: string;
  project: {
    id: string; title: string; description: string; caseDossierTitle: string;
    isCase04Seed: boolean; activeStage: StageId; activeLensId: string | null;
    ontologyColdStart: boolean; schemaVersion: number; embeddingModelId: string | null;
    uiState: Record<string, unknown>; createdAt: string; updatedAt: string;
  };
  themes: ProjectThemeItem[];
  sources: Array<ProjectSource & { blobKey?: string | null }>;
  sourceAnchors: Array<{
    id: string; sourceId: string; anchorKind: SourceAnchorKind;
    pageNo: number | null; locator: string; startSec: number | null; endSec: number | null;
    bbox: AnchorBBoxJson | null; speaker: string | null; rawText: string;
    structuredPayload: AnchorStructuredPayloadJson | null; sortOrder: number;
  }>;
  slices: DataSlice[];
  ontologyPool: {
    entityTypes: OntologyEntityType[];
    relationTypes: OntologyRelationType[];
    lenses: OntologyLensConfig[];
    memberships: Array<{
      id: string; lensId: string; memberKind: 'entity' | 'relation';
      entityTypeId: string | null; relationTypeId: string | null;
      overrideName: string | null; overrideLabel: string | null;
      overrideDescription: string | null; overrideExamples: string | null; sortOrder: number;
    }>;
  };
  knowledgeGraph: {
    canonicalNodes: Array<{
      id: string; canonicalName: string; aliases: string[]; primaryTypeId: string;
      description: string; layoutX: number; layoutY: number; mergedIntoId: string | null;
      userLayoutX?: number | null; userLayoutY?: number | null; layoutPinned?: boolean | null;
    }>;
    mentions: EntityMention[];
    relations: RelationTriple[];
    tripleSlices: Array<{ id: string; tripleId: string; sliceId: string; sourceId: string; sortOrder: number }>;
    overrides: UserGraphOverrideRecord[];
  };
  artifacts: Array<GeneratedArtifact & { markdownContent: string; createdAt: string }>;
  agentMessages: AgentMessage[];
  workspaceSnapshot?: StudioState;
  workspace?: StudioState;
}

// --- REST Endpoint Request & Response Contracts ---
export interface HealthResponse {
  ok: true; storageMode: 'pglite' | 'postgres'; blobMode: 'local' | 's3';
  activeProjectId: string | null; modelConfigured: boolean;
  workspaceDirSupported?: boolean;
  app?: 'fieldnotes'; instanceId?: string; pid?: number; dataDirHash?: string; frontendEnabled?: boolean;
  parserAccelerator?: {
    requestedMode: ParserAcceleratorMode; ppStructureConfigured: boolean;
    ppStructureEndpoint: string | null; localVlmConfigured: boolean; visionCliHint: string | null;
  };
}
export interface BootstrapResponse {
  projects: ProjectSummary[]; activeProjectId: string | null;
  workspace: StudioState | null; modelStatus: ModelOnboardingStatus;
}
export interface ListProjectsResponse { projects: ProjectSummary[]; activeProjectId: string | null }
export interface CreateProjectRequest { title: string; description?: string; workspaceDir?: string | null }
export interface CreateProjectResponse { project: ProjectSummary; workspace: StudioState }

export interface WorkspaceDirSyncSummary {
  syncedSourcesCount: number;
  syncedArtifactsCount: number;
  removedStaleCount: number;
  skippedProtectedCount: number;
  lastSyncedAt: string;
}

export interface UpdateProjectWorkspaceDirRequest {
  workspaceDir: string | null;
}

export interface UpdateProjectWorkspaceDirResponse {
  project: ProjectSummary;
  workspace: StudioState;
  workspaceDir: string | null;
  workspaceDirStatus: ProjectWorkspaceDirStatus;
  sync?: WorkspaceDirSyncSummary;
}

export interface SyncProjectWorkspaceDirResponse extends WorkspaceDirSyncSummary {
  ok: true;
  projectId: string;
  workspaceDir: string;
  workspaceDirStatus: ProjectWorkspaceDirStatus;
  project: ProjectSummary;
  workspace: StudioState;
}

export type WorkspaceDirScanCandidateStatus = 'new' | 'duplicate' | 'unsupported' | 'too_large' | 'empty';

export interface WorkspaceDirScanCandidate {
  relativePath: string;
  filename: string;
  sizeBytes: number;
  modality: SourceModality | null;
  status: WorkspaceDirScanCandidateStatus;
  sha256?: string;
  existingSource?: DuplicateSourceInfo;
  reason?: string;
}

export interface WorkspaceDirScanImportRequest {
  mode?: 'preview' | 'import';
  relativePaths?: string[];
}

export interface WorkspaceDirScanImportCounts {
  newCount: number;
  duplicateCount: number;
  skippedCount: number;
  excludedSelfMirrorCount: number;
}

export interface WorkspaceDirScanImportResponse {
  mode: 'preview' | 'import';
  projectId: string;
  workspaceDir: string;
  workspaceDirStatus: ProjectWorkspaceDirStatus;
  candidates: WorkspaceDirScanCandidate[];
  counts: WorkspaceDirScanImportCounts;
  imported?: Array<{ relativePath: string; sourceId: string; title: string; sliceCount: number }>;
  skippedDuplicates?: Array<{ relativePath: string; existingSourceId: string; existingTitle: string }>;
  failed?: Array<{ relativePath: string; error: string }>;
  project?: ProjectSummary;
  workspace?: StudioState;
}
export type ImportProjectMode = 'create_new' | 'overwrite_existing';
export interface ImportProjectRequest {
  bundle: ProjectExportBundle; mode?: ImportProjectMode;
  targetProjectId?: string; title?: string; activate?: boolean;
}
export interface ImportProjectSummary {
  mode: ImportProjectMode; projectId: string;
  sourceCount: number; sliceCount: number; nodeCount: number; edgeCount: number;
  artifactCount: number; messageCount: number; missingBlobSourceCount: number;
  missingBlobSources?: MissingBlobSourceInfo[];
}
export interface ImportProjectResponse {
  project: ProjectSummary; workspace: StudioState;
  summary: ImportProjectSummary; missingBlobSources?: MissingBlobSourceInfo[];
}
export interface SeedCase04Response {
  seeded: boolean; project: ProjectSummary; activeProjectId: string; workspace: StudioState;
}
export interface ActivateProjectResponse { activeProjectId: string; workspace: StudioState }
export interface DeleteProjectResponse { ok: true; activeProjectId: string | null; workspace: StudioState | null }
export interface WorkspaceResponse { workspace: StudioState }
export interface UploadSourceResponse { source: ProjectSource; slices: DataSlice[]; workspace: StudioState }
export type DuplicateUploadPolicy = 'reject' | 'replace' | 'keep_both';
export interface DuplicateSourceInfo {
  id: string; title: string; filename: string; modality: SourceModality; sliceCount: number;
}
export interface CheckDuplicateSourceRequest { contentSha256: string }
export interface CheckDuplicateSourceResponse {
  duplicate: boolean;
  contentSha256: string;
  existingSource: DuplicateSourceInfo | null;
}
export interface DuplicateSourceHttpError {
  errorCode: 'DUPLICATE_SOURCE'; code: 'DUPLICATE_SOURCE';
  message: string; error: string; contentSha256: string;
  existingSource: DuplicateSourceInfo;
  existingSourceId: string; existingTitle: string; existingSliceCount: number;
}
export interface TrashedSourceItem {
  id: string; title: string; filename: string; modality: SourceModality;
  deletedAt: string; sliceCount: number; sizeBytes: number | null; meta: string; summary: string;
}
export interface ListTrashedSourcesResponse { sources: TrashedSourceItem[] }
export interface DeleteSourceResponse {
  ok: true; mode: 'soft' | 'permanent'; sourceId: string; title: string;
  sliceCount: number; orphanNodeCount: number; orphanEdgeCount: number;
  deletedAt?: string; blobReclaimed?: boolean; workspace: StudioState;
}
export interface RestoreSourceResponse {
  ok: true; sourceId: string; title: string; sliceCount: number;
  restoredNodeCount: number; restoredEdgeCount: number; workspace: StudioState;
}
export interface EmptyTrashResponse {
  ok: true; deletedCount: number; deletedSourceIds: string[]; blobsReclaimed: number; workspace: StudioState;
}
export interface DuplicateSourceGroup {
  matchKind: 'content_sha256' | 'title_filename';
  sha256?: string;
  suspected?: boolean;
  count: number;
  sources: Array<{ id: string; title: string; filename: string; modality: SourceModality; sliceCount: number; createdAt: string }>;
}
export interface RebindSourceBlobResponse {
  ok: true; projectId: string; sourceId: string; source: ProjectSource; workspace: StudioState;
  missingBlobSources: MissingBlobSourceInfo[]; missingBlobSourceCount: number;
}
export interface ModelNotConfiguredHttpError {
  errorCode: 'MODEL_NOT_CONFIGURED'; requiredSlot: TaskModelSlot;
  message: string; modelStatus: ModelOnboardingStatus;
}
export interface AddNoteSourceRequest { title: string; modality?: SourceModality; content: string }
export interface AddPresetSourceRequest { presetId: string }
export interface CurationPatchRequest {
  sourceFilterId?: string | null; modalityFilter?: SourceModality | null;
  contentCategoryFilter?: SliceContentCategory | null; signalFilterId?: string | null;
  themeFilter?: string | null; resetFilters?: boolean;
  toggleSourceId?: string; setSourceIncluded?: { sourceId: string; included: boolean };
  toggleSliceId?: string; focusOnlySliceIds?: string[]; includeSliceIds?: string[];
  focusAll?: boolean; sourcesSubPage?: SourcesSubPageId; highlightedSliceId?: string | null;
}
export interface SwitchLensRequest { lensId: string }
export interface SwitchLensResponse { workspace: StudioState; elapsedMs: number }
export interface GraphNodeLayoutEntry {
  nodeId: string;
  userLayoutX: number | null;
  userLayoutY: number | null;
  layoutPinned?: boolean | null;
}
export interface PatchGraphLayoutRequest {
  resetAll?: boolean;
  onlyIfUnset?: boolean;
  nodes?: GraphNodeLayoutEntry[];
  clientSessionId?: string;
  clientSeq?: number;
}
export interface PatchGraphLayoutResponse {
  ok: true;
  updatedCount: number;
  staleIgnored?: boolean;
}
export interface BuildKnowledgeGraphRequest {
  mode?: 'full' | 'incremental'; resume?: boolean; runEpistemicAudit?: boolean;
}
export interface BuildKnowledgeGraphResponse {
  mode: 'full' | 'incremental';
  canonicalNodesCreated: number; canonicalNodesMerged: number;
  mentionsInserted: number; observedTriplesInserted: number;
  tensionsInferred?: number; hypothesesInferred?: number;
  batchesTotal?: number; batchesSucceeded?: number; batchesFailed?: number;
  partialSuccess?: boolean; warnings?: string[]; workspace: StudioState;
}

interface ProviderExtraConfigInput {
  project?: string; location?: string; credentialsJson?: string;
  headers?: Record<string, string>; timeoutSec?: number;
}

export interface UpsertProviderRequest {
  id?: string; kind: ProviderKind; label: string; baseUrl?: string | null;
  apiKey?: string | null; authMode?: ProviderAuthMode; clearApiKeyOnly?: boolean;
  saveAsDraft?: boolean; createNew?: boolean; defaultModel?: string | null; timeoutSec?: number;
  extraConfig?: ProviderExtraConfigInput; enabled?: boolean;
  bindSlots?: Partial<Record<TaskModelSlot, string>>;
  slotModes?: Partial<Record<TaskModelSlot, SlotBindingMode>>;
}
export interface UpdateBindingsRequest {
  bindings: Array<{
    slot: TaskModelSlot; providerId?: string | null; modelId?: string | null; mode?: SlotBindingMode;
  }>;
}
export interface TestProviderRequest {
  providerId?: string; kind: ProviderKind; baseUrl?: string | null; apiKey?: string | null;
  authMode?: ProviderAuthMode; exactModelRequired?: boolean; modelId?: string | null;
  slot?: TaskModelSlot; timeoutSec?: number; extraConfig?: ProviderExtraConfigInput;
}

export type TestProviderErrorKind =
  | 'network_unreachable' | 'timeout' | 'auth_failed' | 'invalid_url' | 'endpoint_not_found'
  | 'server_error' | 'invalid_credentials_json' | 'model_not_found' | 'model_mismatch'
  | 'cli_not_logged_in' | 'inference_failed' | 'origin_mismatch' | 'unknown';

export interface TestProviderResponse {
  ok: boolean; latencyMs: number; message: string;
  detectedModels?: string[]; catalogModels?: string[];
  serviceReachable?: boolean; modelInCatalog?: boolean | null;
  inferenceVerified?: boolean; embeddingVerified?: boolean; modelMismatch?: boolean;
  capability?: 'chat' | 'embedding' | 'multimodal' | 'cli_text';
  checkedAt?: string; requestedModel?: string | null; effectiveModel?: string | null;
  downgradeReason?: string | null; error?: string | null;
  errorKind?: TestProviderErrorKind; httpStatus?: number; timeoutSec?: number;
}
export interface ListArtifactsResponse { artifacts: GeneratedArtifact[] }

// --- Sidekick SSE Streaming Protocol (7 Event Types) ---
export type SidekickExplicitAction =
  | { kind: 'open_model_setup' }
  | { kind: 'induce_lenses' }
  | {
      kind: 'evolve_ontology'; entityName?: string; color?: EntityColorKey;
      description?: string; relationName?: string; fromTypeId?: string; toTypeId?: string;
    }
  | { kind: 'run_epistemic_audit' }
  | { kind: 'curate_graph'; operation?: UserGraphOverrideKind; targetId?: string }
  | {
      kind: 'synthesize_artifact'; artifactKind: DeliverableKind;
      parentArtifactId?: string | null; targetSectionIndex?: number | null;
    }
  | { kind: 'ingest_preset'; presetId: string };

export interface SidekickStreamRequest {
  prompt: string; stage: StageId;
  selectedGraphItemId?: string | null; explicitAction?: SidekickExplicitAction;
}
export interface SidekickStepPlanPayload { steps: string[]; skillChain: string[] }
export interface SidekickStepProgressPayload { activeStepIdx: number; stepLabel: string; skill: string }
export interface SidekickTokenDeltaPayload { delta: string }
export interface SidekickStatePatchPayload { workspace: StudioState }
export interface SidekickPageUpdatePayload { stage: StageId; summary: string }
export interface SidekickMessageFinalPayload {
  message: AgentMessage; workspace: StudioState; modelStatus?: ModelOnboardingStatus;
}
export interface SidekickErrorPayload {
  code: string; message: string; onboardingRequired?: boolean; modelStatus?: ModelOnboardingStatus;
}

export interface SidekickSseEventMap {
  step_plan: SidekickStepPlanPayload;
  step_progress: SidekickStepProgressPayload;
  token_delta: SidekickTokenDeltaPayload;
  state_patch: SidekickStatePatchPayload;
  page_update: SidekickPageUpdatePayload;
  message_final: SidekickMessageFinalPayload;
  error: SidekickErrorPayload;
}
export type SidekickSseEventName = keyof SidekickSseEventMap;
export type SidekickSseEvent = {
  [K in SidekickSseEventName]: { event: K; data: SidekickSseEventMap[K] };
}[SidekickSseEventName];

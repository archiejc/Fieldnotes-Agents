import { z } from 'zod';
import type { AgentMessage } from '../../../src/domain/data';
import type {
  CodexCliStatus,
  ModelOnboardingStatus,
  TestProviderResponse,
} from '../../../src/domain/apiTypes';
import type { StudioState } from '../../../src/domain/workspace';
import {
  AgentActionChipSchema,
  DeliverableKindSchema,
  EdgeNatureSchema,
  EntityColorKeySchema,
  EvidenceGapActionSchema,
  PageUpdateNoticeSchema,
  SourceModalitySchema,
  StageIdSchema,
  TrustTierSchema,
  VerificationStatusSchema,
} from '../shared';

export {
  AgentActionChipSchema,
  DeliverableKindSchema,
  EdgeNatureSchema,
  EntityColorKeySchema,
  EvidenceGapActionSchema,
  PageUpdateNoticeSchema,
  SourceModalitySchema,
  StageIdSchema,
  TrustTierSchema,
  VerificationStatusSchema,
};

export const SourcesSubPageIdSchema = z.enum(['curation', 'document', 'audio', 'image', 'video']);

export const SourceAnchorKindSchema = z.enum([
  'paragraph', 'speaker_turn', 'table', 'formula', 'figure',
  'footnote', 'audio_segment', 'audio_event', 'image_region', 'video_keyframe',
]);

export const LegacyArtifactKindSchema = z.enum(['framework', 'design', 'contradictions', 'custom']);
export const TaskModelSlotSchema = z.enum(['multimodal_ingest', 'fast_extract', 'deep_reasoning', 'embedding']);
export const CliHarnessIdSchema = z.enum(['codex', 'agy', 'pi', 'claude', 'dsh']);
export const CliHarnessProviderKindSchema = z.enum(['codex_cli', 'antigravity_acp', 'pi_cli', 'claude_cli', 'dsh_cli']);

export const ProviderKindSchema = z.enum([
  'gemini_api', 'vertex_adc', 'openai_compatible',
  'codex_cli', 'antigravity_acp', 'pi_cli', 'claude_cli', 'dsh_cli',
  'local_deterministic',
]);

export const ProviderAuthModeSchema = z.enum(['saved', 'anonymous', 'replace']);
export const SlotBindingModeSchema = z.enum(['auto', 'explicit', 'disabled']);
export const ModelResetModeSchema = z.enum(['routing_only', 'full_local_reset']);

export const ModelOnboardingActionSchema = z.enum([
  'status', 'upsert_provider', 'update_bindings', 'delete_provider', 'test_provider', 'codex_status',
]);

export const ProviderHeaderEntrySchema = z.object({ name: z.string(), value: z.string() });

export const ProviderExtraConfigInputSchema = z.object({
  project: z.string().nullish(),
  location: z.string().nullish(),
  credentialsJson: z.string().nullish(),
  headers: z.array(ProviderHeaderEntrySchema).nullish(),
  timeoutSec: z.number().nullish(),
});

export const BindSlotsInputSchema = z.object({
  multimodal_ingest: z.string().nullish(),
  fast_extract: z.string().nullish(),
  deep_reasoning: z.string().nullish(),
  embedding: z.string().nullish(),
});

const ProviderConnectionFields = {
  kind: ProviderKindSchema,
  baseUrl: z.string().nullish(),
  apiKey: z.string().nullish(),
  authMode: ProviderAuthModeSchema.nullish(),
  timeoutSec: z.number().nullish(),
  project: z.string().nullish(),
  location: z.string().nullish(),
  credentialsJson: z.string().nullish(),
  extraConfig: ProviderExtraConfigInputSchema.nullish(),
};

export const UpsertProviderOnboardingInputSchema = z.object({
  id: z.string().nullish(),
  ...ProviderConnectionFields,
  label: z.string(),
  clearApiKeyOnly: z.boolean().nullish(),
  saveAsDraft: z.boolean().nullish(),
  createNew: z.boolean().nullish(),
  defaultModel: z.string().nullish(),
  enabled: z.boolean().nullish(),
  bindSlots: BindSlotsInputSchema.nullish(),
});

export const SlotBindingUpdateEntrySchema = z.object({
  slot: TaskModelSlotSchema,
  providerId: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  mode: SlotBindingModeSchema.optional(),
});

export const TestProviderOnboardingInputSchema = z.object({
  providerId: z.string().nullish(),
  ...ProviderConnectionFields,
  exactModelRequired: z.boolean().nullish(),
  modelId: z.string().nullish(),
  slot: TaskModelSlotSchema.nullish(),
});

export const ModelOnboardingInputSchema = z.object({
  action: ModelOnboardingActionSchema.nullish(),
  prompt: z.string().nullish(),
  stage: StageIdSchema.nullish(),
  missingSlot: TaskModelSlotSchema.nullish(),
  upsertProvider: UpsertProviderOnboardingInputSchema.nullish(),
  updateBindings: z.array(SlotBindingUpdateEntrySchema).nullish(),
  deleteProviderId: z.string().nullish(),
  testProvider: TestProviderOnboardingInputSchema.nullish(),
  persistMessage: z.boolean().nullish(),
});

export type ModelOnboardingInput = z.infer<typeof ModelOnboardingInputSchema>;

const CapabilityKindSchema = z.enum(['chat', 'embedding', 'multimodal', 'cli_text']);

const strOpt = () => z.string().optional();
const strNull = () => z.string().nullable();
const strNullOpt = () => z.string().nullable().optional();
const numOpt = () => z.number().optional();
const boolOpt = () => z.boolean().optional();
const strArrOpt = () => z.array(z.string()).optional();

export const ProviderUnverifiedDraftSummarySchema = z.object({
  kind: ProviderKindSchema, label: z.string(), baseUrl: strNull(), defaultModel: strNull(),
  timeoutSec: numOpt(), project: strOpt(), location: strOpt(), hasApiKey: z.boolean(),
  maskedApiKey: strNull(), hasCredentialsJson: z.boolean(), lastTestError: strNullOpt(), savedAt: z.string(),
});

export const ProviderProfileDTOSchema = z.object({
  id: z.string(), kind: ProviderKindSchema, label: z.string(), baseUrl: strNull(),
  hasApiKey: z.boolean(), maskedApiKey: strNull(), defaultModel: strNull(), timeoutSec: numOpt(),
  extraConfig: z.object({
    project: strOpt(), location: strOpt(), hasCredentialsJson: boolOpt(), timeoutSec: numOpt(),
  }),
  enabled: z.boolean(), eligibleSlots: z.array(TaskModelSlotSchema),
  lastTestedAt: strNull(), lastTestOk: z.boolean().nullable(), credentialOrigin: strNullOpt(),
  configVersion: z.number().int().optional(), credentialVersion: z.number().int().optional(),
  instanceToken: strOpt(), verifiedOrigin: strNullOpt(), verifiedCredentialVersion: z.number().int().optional(),
  verifiedModel: strNullOpt(), verifiedCapabilities: z.array(CapabilityKindSchema).optional(),
  lastTestError: strNullOpt(), verifiedModels: strArrOpt(), hasUnverifiedDraft: boolOpt(),
  unverifiedDraft: ProviderUnverifiedDraftSummarySchema.nullable().optional(),
});

export const TaskModelBindingDTOSchema = z.object({
  slot: TaskModelSlotSchema, providerId: strNull(), providerKind: ProviderKindSchema.nullable(),
  providerLabel: strNull(), modelId: strNull(), configured: z.boolean(),
  bindingMode: SlotBindingModeSchema.optional(), isVirtualFallback: boolOpt(),
});

export const CodexCliStatusSchema = z.object({
  installed: z.boolean(), loggedIn: z.boolean(),
  authMode: z.enum(['chatgpt', 'api_key', 'agent_identity', 'none', 'unknown']),
  statusText: z.string(), eligibleSlots: z.array(TaskModelSlotSchema),
  loginHint: z.string(), binaryPath: strNullOpt(), versionText: strOpt(),
});

export const AntigravityAcpStatusSchema = z.object({
  installed: z.boolean(), acpSupported: z.boolean(), loggedIn: z.boolean(),
  authMode: z.enum(['acp_oauth', 'antigravity_cli', 'antigravity_acp', 'none', 'unknown']).optional(),
  versionText: strOpt(), statusText: z.string(), eligibleSlots: z.array(TaskModelSlotSchema),
  loginHint: strOpt(), binaryPath: strNullOpt(),
});

export const LocalDeployStatusSchema = z.object({
  serviceName: strNull(), baseUrl: strNull(), autoDetectedBaseUrl: strNull(),
  isCustomBaseUrl: z.boolean(), defaultModel: strNull(), autoDetectedModel: strNull(),
  availableModels: z.array(z.string()), timeoutSec: z.number(), hasApiKey: z.boolean(),
  maskedApiKey: strNull(), reachable: z.boolean(), healthy: z.boolean(),
  probeKind: z.enum(['openai_models', 'health_endpoint', 'cli_only', 'none']),
  configSource: z.enum(['override', 'pi_config', 'kapitsa_default', 'none']),
  statusText: z.string(), checkedAt: strNullOpt(), stale: boolOpt(),
  probeState: z.enum(['online', 'timeout', 'offline', 'unchecked']).optional(),
  latencyMs: z.number().nullable().optional(), error: strNullOpt(),
});

export const CliHarnessStatusSchema = z.object({
  id: CliHarnessIdSchema, providerKind: CliHarnessProviderKindSchema,
  displayName: z.string(), binaryName: z.string(), binaryPath: strNull(),
  installed: z.boolean(), loggedIn: z.boolean(), ready: z.boolean(),
  authMode: z.string(), versionText: strOpt(), statusText: z.string(),
  loginHint: z.string(), eligibleSlots: z.array(TaskModelSlotSchema),
  baseUrl: strNullOpt(), availableModels: strArrOpt(), hasApiKey: boolOpt(),
  requestedModel: strNullOpt(), effectiveModel: strNullOpt(), downgradeReason: strNullOpt(),
  probeError: strNullOpt(), checkedAt: strNullOpt(),
});

export const ConcreteParserAcceleratorSchema = z.enum([
  'pp_structure_gpu', 'pp_structure_remote', 'local_vlm', 'host_cli_vision', 'pp_structure_cpu', 'builtin',
]);

export const ParserAcceleratorModeSchema = z.enum([
  'auto', 'pp_structure_gpu', 'pp_structure_remote', 'local_vlm', 'host_cli_vision', 'pp_structure_cpu', 'builtin',
]);

export const ParserServiceModeSchema = z.enum([
  'pp_structure_v3_docker', 'pp_structure_v3_gpu', 'pp_structure_v3_remote',
  'local_vlm_openai', 'host_cli_vision', 'builtin_local',
]);

export const ParserPlannedRouteSchema = z.object({
  mode: ParserServiceModeSchema,
  isGuaranteedOffline: z.boolean(),
  label: z.string(),
  mayUseRemoteModel: z.boolean(),
  reason: z.string().nullable().optional(),
});

export const ParserServiceChannelsSchema = z.object({
  ppStructure: z.object({
    configured: z.boolean(), healthy: z.boolean(), reachable: z.boolean(),
    endpoint: z.string().nullable(), isRemote: z.boolean(), device: z.enum(['gpu', 'cpu']),
    gpuAvailable: z.boolean(), gpuName: z.string().nullable(),
    recommendedBatchSize: z.number().int(), maxConcurrency: z.number().int(),
    authRequired: z.boolean(), statusText: z.string(),
  }).optional(),
  localVlm: z.object({
    configured: z.boolean(), healthy: z.boolean(), reachable: z.boolean(),
    endpoint: z.string().nullable(), model: z.string().nullable(),
    availableModels: z.array(z.string()).optional(), statusText: z.string(),
  }).optional(),
  hostCliVision: z.object({
    ready: z.boolean(),
    preferredHarness: CliHarnessIdSchema.nullable().optional(),
    selectedHarness: CliHarnessIdSchema.nullable(),
    protocol: z.string().nullable(),
    rasterizerBackend: z.string(),
    availableHarnesses: z.array(CliHarnessIdSchema),
    defaultBatchPages: z.number().int().optional(),
    defaultConcurrency: z.number().int().optional(),
    statusText: z.string(),
  }).optional(),
  builtin: z.object({ ready: z.boolean(), statusText: z.string() }).optional(),
});

export const ParserServiceStatusSchema = z.object({
  mode: ParserServiceModeSchema,
  endpoint: z.string().nullable(),
  healthy: z.boolean(),
  reachable: z.boolean(),
  serviceVersion: z.string().optional(),
  capabilities: z.object({
    layout: z.boolean(), tableMarkdown: z.boolean(), formulaLatex: z.boolean(),
    figureCrop: z.boolean(), page1CoverFilter: z.boolean(),
  }),
  statusText: z.string(),
  requestedAccelerator: ParserAcceleratorModeSchema.optional(),
  activeAccelerator: ConcreteParserAcceleratorSchema.optional(),
  device: z.enum(['gpu', 'cpu', 'vlm', 'cli_vision', 'builtin']).optional(),
  gpuAvailable: z.boolean().optional(),
  gpuName: z.string().nullable().optional(),
  recommendedBatchSize: z.number().int().optional(),
  maxConcurrency: z.number().int().optional(),
  authRequired: z.boolean().optional(),
  channels: ParserServiceChannelsSchema.optional(),
  availableAccelerators: z.array(ConcreteParserAcceleratorSchema).optional(),
  plannedRoute: ParserPlannedRouteSchema.optional(),
  probeError: z.string().nullable().optional(),
});

export const LocalEmbeddingFallbackSchema = z.object({
  enabled: z.boolean(),
  modelId: z.string(),
  dimensions: z.number().int(),
  spaceId: z.string(),
});

export const GoogleComplianceNoticeSchema = z.object({
  headline: z.string(),
  summary: z.string(),
  prohibitedChannelWarning: z.string(),
  recommendedChannels: z.array(z.string()),
});

export const ActiveConversationEngineDTOSchema = z.object({
  configured: z.boolean(),
  sourceSlot: z.enum(['deep_reasoning', 'fast_extract']).nullable(),
  providerId: z.string().nullable(),
  providerKind: ProviderKindSchema.nullable(),
  serviceLabel: z.string(),
  modelId: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  lastTestOk: z.boolean().nullable(),
  requestedModel: z.string().nullable().optional(),
  effectiveModel: z.string().nullable().optional(),
  downgradeReason: z.string().nullable().optional(),
});

export const EmbeddingStatusDTOSchema = z.object({
  mode: z.enum(['external', 'builtin_keyword_hash']),
  providerId: z.string().nullable(),
  providerLabel: z.string(),
  modelId: z.string(),
  spaceId: z.string(),
  dimensions: z.number().int(),
  fallbackReason: z.string().nullable().optional(),
});

export const ModelProbeDiagnosticsDTOSchema = z.object({
  checkedAt: z.string(),
  stale: z.boolean(),
  localDeployError: z.string().nullable().optional(),
  cliProbeErrors: z.object({
    codex: z.string().optional(), agy: z.string().optional(), pi: z.string().optional(),
    claude: z.string().optional(), dsh: z.string().optional(),
  }).optional(),
  parserProbeError: z.string().nullable().optional(),
});

export const ModelOnboardingStatusSchema = z.object({
  configured: z.boolean(),
  allSlotsConfigured: z.boolean(),
  slots: z.object({
    multimodal_ingest: TaskModelBindingDTOSchema,
    fast_extract: TaskModelBindingDTOSchema,
    deep_reasoning: TaskModelBindingDTOSchema,
    embedding: TaskModelBindingDTOSchema,
  }),
  providers: z.array(ProviderProfileDTOSchema),
  codexCli: CodexCliStatusSchema,
  antigravityAcp: AntigravityAcpStatusSchema.optional(),
  cliHarnesses: z.array(CliHarnessStatusSchema).optional(),
  activeCliHarnessId: CliHarnessIdSchema.nullable().optional(),
  localDeploy: LocalDeployStatusSchema.optional(),
  parserService: ParserServiceStatusSchema.optional(),
  localEmbeddingFallback: LocalEmbeddingFallbackSchema.optional(),
  envDetected: z.object({ geminiApiKey: z.boolean(), openaiApiKey: z.boolean(), vertexAdc: z.boolean() }),
  complianceNotice: GoogleComplianceNoticeSchema,
  activeConversationEngine: ActiveConversationEngineDTOSchema.optional(),
  embeddingStatus: EmbeddingStatusDTOSchema.optional(),
  probeDiagnostics: ModelProbeDiagnosticsDTOSchema.optional(),
});

export const TestProviderErrorKindSchema = z.enum([
  'network_unreachable', 'timeout', 'auth_failed', 'invalid_url', 'endpoint_not_found',
  'server_error', 'invalid_credentials_json', 'model_not_found', 'model_mismatch',
  'cli_not_logged_in', 'inference_failed', 'origin_mismatch', 'unknown',
]);

export const TestProviderResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  message: z.string(),
  detectedModels: z.array(z.string()).optional(),
  catalogModels: z.array(z.string()).optional(),
  serviceReachable: z.boolean().optional(),
  modelInCatalog: z.boolean().nullable().optional(),
  inferenceVerified: z.boolean().optional(),
  embeddingVerified: z.boolean().optional(),
  modelMismatch: z.boolean().optional(),
  capability: CapabilityKindSchema.optional(),
  checkedAt: z.string().optional(),
  requestedModel: z.string().nullable().optional(),
  effectiveModel: z.string().nullable().optional(),
  downgradeReason: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  errorKind: TestProviderErrorKindSchema.optional(),
  httpStatus: z.number().int().optional(),
  timeoutSec: z.number().optional(),
});

// --- Strict Workspace & Hydrated Domain DTO Schemas (Zero looseObject / Zero record) ---

export const TextSegmentSchema = z.object({
  id: z.string(), locator: z.string(), speaker: z.string().optional(),
  startTimeSec: z.number().optional(), endTimeSec: z.number().optional(), text: z.string(),
});

export const ImageRegionSchema = z.object({
  id: z.string(), label: z.string(), x: z.number(), y: z.number(), w: z.number(), h: z.number(), caption: z.string(),
});

export const VideoKeyframeSchema = z.object({
  id: z.string(), timestampSec: z.number(), locator: z.string(), caption: z.string(), scene: z.string(),
});

export const ProjectSourceSchema = z.object({
  id: z.string(), title: z.string(), filename: z.string(), modality: SourceModalitySchema,
  included: z.boolean(), meta: z.string(), summary: z.string(), dateRecorded: z.string(),
  segments: z.array(TextSegmentSchema).optional(), imageUrl: z.string().optional(),
  durationSec: z.number().optional(), waveform: z.array(z.number()).optional(),
  regions: z.array(ImageRegionSchema).optional(), keyframes: z.array(VideoKeyframeSchema).optional(),
  mimeType: z.string().nullable().optional(), mediaUrl: z.string().nullable().optional(),
  hasBlob: z.boolean().optional(), missingOriginalBlob: z.boolean().optional(),
  blobKey: z.string().nullable().optional(),
  contentSha256: z.string().nullable().optional(), deletedAt: z.string().nullable().optional(),
  ingestStatus: z.enum(['ready', 'processing', 'failed']).optional(),
  isStagedPreset: z.boolean().optional(), presetId: z.string().nullable().optional(),
});

export const AnchorStructuredPayloadSchema = z.object({
  markdownTable: z.string().optional(), latex: z.string().optional(), displayMode: z.boolean().optional(),
  figureCaption: z.string().optional(), footnoteMarker: z.string().optional(), cropUri: z.string().optional(),
  scene: z.string().optional(), acousticEvent: z.string().optional(), waveformBars: z.array(z.number()).optional(),
  parserProvenance: z.string().optional(), parserMode: z.string().optional(), accelerator: z.string().optional(),
  elapsedMs: z.number().optional(), fallbackUsed: z.boolean().optional(), fallbackOccurred: z.boolean().optional(),
  fallbackReason: z.string().nullable().optional(), attemptedChain: z.array(z.string()).optional(),
  actualParserSource: z.string().optional(),
});

export const DataSliceSchema = z.object({
  id: z.string(), sourceId: z.string(), anchorId: z.string(),
  anchorKind: SourceAnchorKindSchema.optional(), pageNo: z.number().int().nullable().optional(),
  structuredPayload: AnchorStructuredPayloadSchema.nullable().optional(),
  method: z.string(), locator: z.string(), headline: z.string(), summary: z.string(),
  fields: z.array(z.object({ label: z.string(), value: z.string() })),
  signals: z.array(z.string()), themes: z.array(z.string()), boundary: z.string(),
  rawQuote: z.string().optional(), highlightSpan: z.string().optional(),
  audioRangeSec: z.array(z.number()).optional(), videoRangeSec: z.array(z.number()).optional(),
  regionId: z.string().optional(), keyframeId: z.string().optional(), focused: z.boolean(),
});

export const ProjectThemeItemSchema = z.object({
  id: z.string(), slug: z.string(), label: z.string(), takeaway: z.string(),
  description: z.string(), origin: z.enum(['seed', 'agent', 'user']),
});

export const OntologyEntityTypeSchema = z.object({
  id: z.string(), name: z.string(), color: EntityColorKeySchema, description: z.string(),
  examples: z.string(), origin: z.enum(['agent', 'user']),
});

export const OntologyRelationTypeSchema = z.object({
  id: z.string(), name: z.string(), label: z.string(), fromTypeId: z.string(), toTypeId: z.string(),
  description: z.string(), isSymmetric: z.boolean().optional(), origin: z.enum(['agent', 'user']),
});

export const OntologyLensConfigSchema = z.object({
  id: z.string(), slug: z.string().optional(), name: z.string(), shortLabel: z.string(),
  tagline: z.string(), description: z.string(), origin: z.enum(['seed', 'agent', 'user']).optional(),
  entityTypes: z.array(OntologyEntityTypeSchema), relationTypes: z.array(OntologyRelationTypeSchema),
});

export const CanonicalNodeMetaSchema = z.object({
  id: z.string(), canonicalName: z.string(), primaryTypeId: z.string(),
  layoutX: z.number(), layoutY: z.number(),
  userLayoutX: z.number().nullable().optional(),
  userLayoutY: z.number().nullable().optional(),
  layoutPinned: z.boolean().nullable().optional(),
  aliases: z.array(z.string()).optional(), description: z.string().optional(),
});

export const EntityMentionSchema = z.object({
  id: z.string(), canonicalNodeId: z.string(), canonicalName: z.string(), entityTypeId: z.string(),
  sourceId: z.string(), sliceId: z.string().optional(), anchorId: z.string().optional(),
  locator: z.string(), segmentId: z.string().optional(), regionId: z.string().optional(),
  excerpt: z.string(), confidence: z.number(), rationale: z.string(), status: VerificationStatusSchema,
});

export const RelationTripleSchema = z.object({
  id: z.string(), relationTypeId: z.string(), fromNodeId: z.string(), toNodeId: z.string(),
  sourceIds: z.array(z.string()), sliceIds: z.array(z.string()), evidenceNote: z.string(),
  confidence: z.number(), status: VerificationStatusSchema, trustTier: TrustTierSchema,
  edgeNature: EdgeNatureSchema.optional(), judgmentReason: z.string().optional(),
});

export const GraphCanvasFilterSchema = z.union([
  z.object({ kind: z.literal('modality'), modality: SourceModalitySchema }),
  z.object({ kind: z.literal('edgeNature'), nature: z.enum(['observed', 'hypothesis']) }),
]);

export const ArtifactSectionSchema = z.object({
  heading: z.string(), takeaway: z.string(), body: z.string(),
  citedEdgeIds: z.array(z.string()), citedNodeIds: z.array(z.string()),
});

export const GeneratedArtifactSchema = z.object({
  id: z.string().optional(), kind: DeliverableKindSchema, versionNo: z.number().int().optional(),
  parentArtifactId: z.string().nullable().optional(), customPrompt: z.string().optional(),
  title: z.string(), subtitle: z.string(), generatedAtVersion: z.number(),
  groundedNodeCount: z.number(), groundedEdgeCount: z.number(),
  sections: z.array(ArtifactSectionSchema), evidenceGaps: z.array(EvidenceGapActionSchema),
  markdownContent: z.string().optional(), createdAt: z.string().optional(),
});

export const AgentMessageSchema = z.object({
  id: z.string(), role: z.enum(['agent', 'user']), timestamp: z.string(),
  stage: StageIdSchema.optional(), text: z.string(), actions: z.array(AgentActionChipSchema).optional(),
  pageUpdate: PageUpdateNoticeSchema.optional(), artifact: GeneratedArtifactSchema.optional(),
  artifactId: z.string().nullable().optional(), artifactMarkdown: z.string().optional(),
  modelSetupCard: z.boolean().optional(),
});

export const OnboardingAgentMessageSchema = AgentMessageSchema;

export const StudioStateSchema = z.object({
  projectId: z.string().optional(), projectTitle: z.string().optional(), caseDossierTitle: z.string().optional(),
  isCase04Seed: z.boolean().optional(), stage: StageIdSchema, sourcesSubPage: SourcesSubPageIdSchema,
  highlightedSliceId: z.string().nullable(), sources: z.array(ProjectSourceSchema), slices: z.array(DataSliceSchema),
  sourceFilterId: z.string().nullable(), curateModalityFilter: SourceModalitySchema.nullable(),
  curateContentCategoryFilter: z.enum(['text', 'image', 'table', 'formula', 'audio', 'video']).nullable().optional(),
  curateSignalFilterId: z.string().nullable(),
  activeSliceTheme: z.enum(['all', 'contradiction', 'mobility', 'hardware']),
  activeThemeSlug: z.string().optional(), projectThemes: z.array(ProjectThemeItemSchema).optional(),
  sourcesSidebarCollapsed: z.boolean(), ontologyColdStart: z.boolean(),
  activeLens: z.enum(['balanced', 'safety', 'audit', 'custom']),
  activeLensId: z.string().nullable().optional(), lenses: z.array(OntologyLensConfigSchema).optional(),
  schemaVersion: z.number(), entityTypes: z.array(OntologyEntityTypeSchema),
  relationTypes: z.array(OntologyRelationTypeSchema), canonicalNodes: z.array(CanonicalNodeMetaSchema).optional(),
  mentions: z.array(EntityMentionSchema), relations: z.array(RelationTripleSchema),
  selectedGraphItemId: z.string().nullable(), graphCanvasFilter: GraphCanvasFilterSchema.nullable(),
  includeSuggestedInGraph: z.boolean(), activeArtifactKind: LegacyArtifactKindSchema,
  customSynthesisPrompt: z.string(), generatedArtifact: GeneratedArtifactSchema.nullable(),
  latestArtifact: GeneratedArtifactSchema.nullable().optional(),
  artifactHistory: z.array(GeneratedArtifactSchema).optional(),
  dismissedNudgeIds: z.array(z.string()), agentMessages: z.array(AgentMessageSchema),
  agentDrawerOpen: z.boolean(), addSourceModalOpen: z.boolean(), notice: z.string(), seq: z.number(),
});

export const WorkspaceSnapshotPassThroughSchema = StudioStateSchema.nullable();

export interface ModelOnboardingOutput {
  ok: boolean;
  action: z.infer<typeof ModelOnboardingActionSchema>;
  status: ModelOnboardingStatus;
  codexStatus: CodexCliStatus;
  testResult: TestProviderResponse | null;
  validationError: string | null;
  assistantMessage: AgentMessage;
  workspace: StudioState | null;
}

export const ModelOnboardingOutputSchema: z.ZodType<ModelOnboardingOutput> = z.object({
  ok: z.boolean(),
  action: ModelOnboardingActionSchema,
  status: ModelOnboardingStatusSchema,
  codexStatus: CodexCliStatusSchema,
  testResult: TestProviderResponseSchema.nullable(),
  validationError: z.string().nullable(),
  assistantMessage: AgentMessageSchema,
  workspace: WorkspaceSnapshotPassThroughSchema,
}) as unknown as z.ZodType<ModelOnboardingOutput>;

const MODEL_ONBOARDING_TRIGGER_PATTERNS: ReadonlyArray<RegExp> = [
  /配置模型/, /模型配置/, /模型设置/, /设置模型/, /切换接口/, /切换模型/,
  /绑定模型/, /接入模型/, /更换模型/, /配置\s*api/i, /填写\s*key/i,
  /\bmodel\s+setup\b/i, /\bsetup\s+models?\b/i, /\bconfigure\s+models?\b/i,
  /\bmodel\s+config(?:uration)?\b/i, /\bswitch\s+(?:model|provider|endpoint)s?\b/i,
  /\bbind\s+(?:model|slot)s?\b/i, /\bcodex\s+login\b/i, /\bgoogle\s+one\b/i,
  /\bai\s+ultra\b/i, /\bapi\s*key\s+(?:setup|config)/i, /\bbase\s*url\b/i,
];

/** Detects whether a Sidekick prompt requests model setup, provider switching, or subscription guidance. */
export function isModelOnboardingIntent(prompt: string | null | undefined): boolean {
  const cleaned = (prompt ?? '').trim();
  return cleaned.length > 0 && MODEL_ONBOARDING_TRIGGER_PATTERNS.some((re) => re.test(cleaned));
}

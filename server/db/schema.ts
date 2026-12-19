import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  vector,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  AgentActionChip,
  ArtifactKind,
  ArtifactSection,
  DeliverableKind,
  EdgeNature,
  EntityColorKey,
  EvidenceGapAction,
  GeneratedArtifact,
  GraphCanvasFilter,
  PageUpdateNotice,
  SliceContentCategory,
  SliceFocusThemeId,
  SourceAnchorKind,
  SourceModality,
  SourcesSubPageId,
  StageId,
  TrustTier,
  VerificationStatus,
} from '../../src/domain/data';
import type {
  AnchorBBoxJson,
  AnchorStructuredPayloadJson,
  ProviderExtraConfigJson,
  ProviderKind,
  TaskModelSlot,
  UserGraphOverrideKind,
  UserGraphOverridePayloadJson,
} from '../../src/domain/apiTypes';

export interface ProjectUiStateJson {
  sourcesSubPage?: SourcesSubPageId;
  highlightedSliceId?: string | null;
  sourceFilterId?: string | null;
  curateModalityFilter?: SourceModality | null;
  curateContentCategoryFilter?: SliceContentCategory | null;
  curateSignalFilterId?: string | null;
  activeSliceTheme?: SliceFocusThemeId;
  activeThemeSlug?: string;
  sourcesSidebarCollapsed?: boolean;
  selectedGraphItemId?: string | null;
  graphCanvasFilter?: GraphCanvasFilter | null;
  includeSuggestedInGraph?: boolean;
  activeArtifactKind?: ArtifactKind;
  customSynthesisPrompt?: string;
  dismissedNudgeIds?: string[];
  agentDrawerOpen?: boolean;
  addSourceModalOpen?: boolean;
  missingBlobSourceIds?: string[];
  notice?: string;
  seq?: number;
}

// 1. provider_profiles
export const providerProfiles = pgTable('provider_profiles', {
  id: text('id').primaryKey(),
  kind: text('kind').$type<ProviderKind>().notNull(),
  label: text('label').notNull(),
  baseUrl: text('base_url'),
  apiKeyEncrypted: text('api_key_encrypted'),
  apiKeyHint: text('api_key_hint'),
  defaultModel: text('default_model'),
  extraConfigJson: jsonb('extra_config_json')
    .$type<ProviderExtraConfigJson>()
    .default(sql`'{}'::jsonb`)
    .notNull(),
  enabled: boolean('enabled').default(true).notNull(),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
  lastTestOk: boolean('last_test_ok'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// 2. task_model_bindings
export const taskModelBindings = pgTable(
  'task_model_bindings',
  {
    slot: text('slot').$type<TaskModelSlot>().primaryKey(),
    providerId: text('provider_id')
      .notNull()
      .references(() => providerProfiles.id, { onDelete: 'cascade' }),
    modelId: text('model_id').notNull(),
    temperature: doublePrecision('temperature'),
    extraOptionsJson: jsonb('extra_options_json')
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_task_model_bindings_provider').on(t.providerId)],
);

// 3. projects
export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').default('').notNull(),
    caseDossierTitle: text('case_dossier_title').notNull(),
    isCase04Seed: boolean('is_case04_seed').default(false).notNull(),
    isActive: boolean('is_active').default(false).notNull(),
    activeStage: text('active_stage').$type<StageId>().default('sources').notNull(),
    activeLensId: text('active_lens_id'),
    ontologyColdStart: boolean('ontology_cold_start').default(true).notNull(),
    schemaVersion: integer('schema_version').default(1).notNull(),
    embeddingModelId: text('embedding_model_id'),
    uiStateJson: jsonb('ui_state_json')
      .$type<ProjectUiStateJson>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    ownerUid: text('owner_uid'),
    ownerEmail: text('owner_email'),
    visibility: text('visibility').$type<'private' | 'team'>().default('private').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_projects_is_active').on(t.isActive),
    index('idx_projects_owner_visibility').on(t.ownerUid, t.visibility),
  ],
);

// 4. sources
export const sources = pgTable(
  'sources',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    filename: text('filename').notNull(),
    modality: text('modality').$type<SourceModality>().notNull(),
    mimeType: text('mime_type'),
    blobKey: text('blob_key'),
    hasBlob: boolean('has_blob').default(false).notNull(),
    sizeBytes: integer('size_bytes'),
    mediaUrl: text('media_url'),
    imageUrl: text('image_url'),
    included: boolean('included').default(true).notNull(),
    isStagedPreset: boolean('is_staged_preset').default(false).notNull(),
    presetId: text('preset_id'),
    meta: text('meta').default('').notNull(),
    summary: text('summary').default('').notNull(),
    dateRecorded: text('date_recorded').default('').notNull(),
    durationSec: doublePrecision('duration_sec'),
    waveformJson: jsonb('waveform_json').$type<number[] | null>(),
    ingestStatus: text('ingest_status')
      .$type<'ready' | 'processing' | 'failed'>()
      .default('ready')
      .notNull(),
    ingestError: text('ingest_error'),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_sources_project_sort').on(t.projectId, t.sortOrder)],
);

// 5. source_anchors (10 PP-Structure-compatible granular kinds)
export const sourceAnchors = pgTable(
  'source_anchors',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    anchorKind: text('anchor_kind').$type<SourceAnchorKind>().notNull(),
    pageNo: integer('page_no'),
    locator: text('locator').notNull(),
    startSec: doublePrecision('start_sec'),
    endSec: doublePrecision('end_sec'),
    bboxJson: jsonb('bbox_json').$type<AnchorBBoxJson | null>(),
    speaker: text('speaker'),
    rawText: text('raw_text').default('').notNull(),
    structuredPayloadJson: jsonb('structured_payload_json').$type<AnchorStructuredPayloadJson | null>(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_source_anchors_source_sort').on(t.sourceId, t.sortOrder),
    index('idx_source_anchors_project').on(t.projectId),
  ],
);

// 6. project_themes
export const projectThemes = pgTable(
  'project_themes',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    label: text('label').notNull(),
    takeaway: text('takeaway').default('').notNull(),
    description: text('description').default('').notNull(),
    origin: text('origin').$type<'seed' | 'agent' | 'user'>().default('agent').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_project_themes_project_slug').on(t.projectId, t.slug),
    index('idx_project_themes_project_sort').on(t.projectId, t.sortOrder),
  ],
);

// 7. data_slices
export const dataSlices = pgTable(
  'data_slices',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    anchorId: text('anchor_id')
      .notNull()
      .references(() => sourceAnchors.id, { onDelete: 'cascade' }),
    method: text('method').notNull(),
    locator: text('locator').notNull(),
    headline: text('headline').notNull(),
    summary: text('summary').notNull(),
    fieldsJson: jsonb('fields_json')
      .$type<Array<{ label: string; value: string }>>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    signals: text('signals').array().default(sql`'{}'::text[]`).notNull(),
    themeIds: text('theme_ids').array().default(sql`'{}'::text[]`).notNull(),
    epistemicBoundary: text('epistemic_boundary').default('').notNull(),
    rawQuote: text('raw_quote'),
    highlightSpan: text('highlight_span'),
    audioRangeJson: jsonb('audio_range_json').$type<[number, number] | null>(),
    videoRangeJson: jsonb('video_range_json').$type<[number, number] | null>(),
    regionId: text('region_id'),
    keyframeId: text('keyframe_id'),
    focused: boolean('focused').default(true).notNull(),
    isStagedPreset: boolean('is_staged_preset').default(false).notNull(),
    presetId: text('preset_id'),
    embedding: vector('embedding', { dimensions: 768 }),
    embeddingSpaceId: text('embedding_space_id'),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_data_slices_project_focused').on(t.projectId, t.focused),
    index('idx_data_slices_source_sort').on(t.sourceId, t.sortOrder),
    index('idx_data_slices_embedding_hnsw').using('hnsw', t.embedding.op('vector_cosine_ops')),
  ],
);

// 8. ontology_entity_types
export const ontologyEntityTypes = pgTable(
  'ontology_entity_types',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').$type<EntityColorKey>().notNull(),
    description: text('description').default('').notNull(),
    examples: text('examples').default('').notNull(),
    origin: text('origin').$type<'agent' | 'user'>().default('agent').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_ontology_entity_types_project_sort').on(t.projectId, t.sortOrder)],
);

// 9. ontology_relation_types
export const ontologyRelationTypes = pgTable(
  'ontology_relation_types',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    label: text('label').notNull(),
    fromTypeId: text('from_type_id')
      .notNull()
      .references(() => ontologyEntityTypes.id, { onDelete: 'cascade' }),
    toTypeId: text('to_type_id')
      .notNull()
      .references(() => ontologyEntityTypes.id, { onDelete: 'cascade' }),
    description: text('description').default('').notNull(),
    isSymmetric: boolean('is_symmetric').default(false).notNull(),
    origin: text('origin').$type<'agent' | 'user'>().default('agent').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_ontology_relation_types_project_sort').on(t.projectId, t.sortOrder)],
);

// 10. ontology_lenses
export const ontologyLenses = pgTable(
  'ontology_lenses',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    shortLabel: text('short_label').notNull(),
    tagline: text('tagline').default('').notNull(),
    description: text('description').default('').notNull(),
    origin: text('origin').$type<'seed' | 'agent' | 'user'>().default('agent').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_ontology_lenses_project_slug').on(t.projectId, t.slug),
    index('idx_ontology_lenses_project_sort').on(t.projectId, t.sortOrder),
  ],
);

// 11. lens_type_memberships
export const lensTypeMemberships = pgTable(
  'lens_type_memberships',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    lensId: text('lens_id')
      .notNull()
      .references(() => ontologyLenses.id, { onDelete: 'cascade' }),
    memberKind: text('member_kind').$type<'entity' | 'relation'>().notNull(),
    entityTypeId: text('entity_type_id').references(() => ontologyEntityTypes.id, {
      onDelete: 'cascade',
    }),
    relationTypeId: text('relation_type_id').references(() => ontologyRelationTypes.id, {
      onDelete: 'cascade',
    }),
    overrideName: text('override_name'),
    overrideLabel: text('override_label'),
    overrideDescription: text('override_description'),
    overrideExamples: text('override_examples'),
    sortOrder: integer('sort_order').default(0).notNull(),
  },
  (t) => [index('idx_lens_memberships_lens_sort').on(t.lensId, t.memberKind, t.sortOrder)],
);

// 12. canonical_nodes (self-FK merged_into_id uses (): AnyPgColumn => canonicalNodes.id)
export const canonicalNodes = pgTable(
  'canonical_nodes',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    canonicalName: text('canonical_name').notNull(),
    aliases: text('aliases').array().default(sql`'{}'::text[]`).notNull(),
    primaryTypeId: text('primary_type_id')
      .notNull()
      .references(() => ontologyEntityTypes.id, { onDelete: 'cascade' }),
    description: text('description').default('').notNull(),
    layoutX: doublePrecision('layout_x').notNull(),
    layoutY: doublePrecision('layout_y').notNull(),
    mergedIntoId: text('merged_into_id').references((): AnyPgColumn => canonicalNodes.id, {
      onDelete: 'set null',
    }),
    embedding: vector('embedding', { dimensions: 768 }),
    embeddingSpaceId: text('embedding_space_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_canonical_nodes_project').on(t.projectId),
    index('idx_canonical_nodes_embedding_hnsw').using('hnsw', t.embedding.op('vector_cosine_ops')),
  ],
);

// 13. entity_mentions
export const entityMentions = pgTable(
  'entity_mentions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    canonicalNodeId: text('canonical_node_id')
      .notNull()
      .references(() => canonicalNodes.id, { onDelete: 'cascade' }),
    canonicalName: text('canonical_name').notNull(),
    entityTypeId: text('entity_type_id')
      .notNull()
      .references(() => ontologyEntityTypes.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    sliceId: text('slice_id').references(() => dataSlices.id, { onDelete: 'cascade' }),
    anchorId: text('anchor_id').references(() => sourceAnchors.id, { onDelete: 'set null' }),
    segmentId: text('segment_id'),
    regionId: text('region_id'),
    locator: text('locator').notNull(),
    excerpt: text('excerpt').notNull(),
    confidence: doublePrecision('confidence').default(0.9).notNull(),
    rationale: text('rationale').default('').notNull(),
    status: text('status').$type<VerificationStatus>().default('verified').notNull(),
    isStagedPreset: boolean('is_staged_preset').default(false).notNull(),
    presetId: text('preset_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_entity_mentions_project_node').on(t.projectId, t.canonicalNodeId),
    index('idx_entity_mentions_source').on(t.sourceId),
    index('idx_entity_mentions_slice').on(t.sliceId),
  ],
);

// 14. relation_triples
export const relationTriples = pgTable(
  'relation_triples',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    relationTypeId: text('relation_type_id')
      .notNull()
      .references(() => ontologyRelationTypes.id, { onDelete: 'cascade' }),
    fromNodeId: text('from_node_id')
      .notNull()
      .references(() => canonicalNodes.id, { onDelete: 'cascade' }),
    toNodeId: text('to_node_id')
      .notNull()
      .references(() => canonicalNodes.id, { onDelete: 'cascade' }),
    edgeNature: text('edge_nature').$type<EdgeNature>().default('observed').notNull(),
    status: text('status').$type<VerificationStatus>().default('verified').notNull(),
    trustTier: text('trust_tier').$type<TrustTier>().default('routine').notNull(),
    evidenceNote: text('evidence_note').default('').notNull(),
    judgmentReason: text('judgment_reason'),
    confidence: doublePrecision('confidence').default(0.9).notNull(),
    sourceIds: text('source_ids').array().default(sql`'{}'::text[]`).notNull(),
    active: boolean('active').default(true).notNull(),
    origin: text('origin').$type<'seed' | 'agent' | 'user'>().default('agent').notNull(),
    isStagedPreset: boolean('is_staged_preset').default(false).notNull(),
    presetId: text('preset_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_relation_triples_project_active').on(t.projectId, t.active),
    index('idx_relation_triples_endpoints').on(t.fromNodeId, t.toNodeId),
  ],
);

// 15. triple_slices
export const tripleSlices = pgTable(
  'triple_slices',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    tripleId: text('triple_id')
      .notNull()
      .references(() => relationTriples.id, { onDelete: 'cascade' }),
    sliceId: text('slice_id')
      .notNull()
      .references(() => dataSlices.id, { onDelete: 'cascade' }),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').default(0).notNull(),
  },
  (t) => [
    uniqueIndex('uq_triple_slices_triple_slice').on(t.tripleId, t.sliceId),
    index('idx_triple_slices_triple_sort').on(t.tripleId, t.sortOrder),
    index('idx_triple_slices_slice').on(t.sliceId),
  ],
);

// 16. user_graph_overrides (immutable human governance ledger; target IDs are plain TEXT)
export const userGraphOverrides = pgTable(
  'user_graph_overrides',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    overrideKind: text('override_kind').$type<UserGraphOverrideKind>().notNull(),
    targetNodeId: text('target_node_id'),
    mergedIntoNodeId: text('merged_into_node_id'),
    targetEdgeId: text('target_edge_id'),
    fromNodeId: text('from_node_id'),
    relationTypeId: text('relation_type_id'),
    toNodeId: text('to_node_id'),
    payloadJson: jsonb('payload_json')
      .$type<UserGraphOverridePayloadJson>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    reason: text('reason').default('').notNull(),
    active: boolean('active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_user_graph_overrides_project_active').on(t.projectId, t.active, t.createdAt)],
);

// 17. artifacts (self-FK parent_artifact_id uses (): AnyPgColumn => artifacts.id)
export const artifacts = pgTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DeliverableKind>().notNull(),
    versionNo: integer('version_no').default(1).notNull(),
    parentArtifactId: text('parent_artifact_id').references((): AnyPgColumn => artifacts.id, {
      onDelete: 'set null',
    }),
    customPrompt: text('custom_prompt'),
    title: text('title').notNull(),
    subtitle: text('subtitle').default('').notNull(),
    generatedAtVersion: integer('generated_at_version').default(1).notNull(),
    groundedNodeCount: integer('grounded_node_count').default(0).notNull(),
    groundedEdgeCount: integer('grounded_edge_count').default(0).notNull(),
    sectionsJson: jsonb('sections_json')
      .$type<ArtifactSection[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    evidenceGapsJson: jsonb('evidence_gaps_json')
      .$type<EvidenceGapAction[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    markdownContent: text('markdown_content').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_artifacts_project_created').on(t.projectId, t.createdAt),
    uniqueIndex('uq_artifacts_project_kind_ver').on(
      t.projectId,
      t.kind,
      t.versionNo,
    ),
  ],
);

// 18. agent_messages
export const agentMessages = pgTable(
  'agent_messages',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    role: text('role').$type<'agent' | 'user'>().notNull(),
    timestamp: text('timestamp').notNull(),
    stage: text('stage').$type<StageId>(),
    text: text('text').notNull(),
    actionsJson: jsonb('actions_json').$type<AgentActionChip[] | null>(),
    pageUpdateJson: jsonb('page_update_json').$type<PageUpdateNotice | null>(),
    artifactId: text('artifact_id').references(() => artifacts.id, { onDelete: 'set null' }),
    artifactSnapshotJson: jsonb('artifact_snapshot_json').$type<GeneratedArtifact | null>(),
    artifactMarkdown: text('artifact_markdown'),
    modelSetupCard: boolean('model_setup_card').default(false).notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_agent_messages_project_sort').on(t.projectId, t.sortOrder, t.createdAt)],
);

// 19. agent_skill_runs
export const agentSkillRuns = pgTable(
  'agent_skill_runs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    messageId: text('message_id').references(() => agentMessages.id, { onDelete: 'set null' }),
    skillName: text('skill_name').notNull(),
    slot: text('slot').$type<TaskModelSlot | 'none'>().default('none').notNull(),
    providerId: text('provider_id').references(() => providerProfiles.id, { onDelete: 'set null' }),
    modelId: text('model_id'),
    stage: text('stage').$type<StageId>(),
    status: text('status').$type<'running' | 'succeeded' | 'failed'>().notNull(),
    inputSummaryJson: jsonb('input_summary_json')
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    outputSummaryJson: jsonb('output_summary_json')
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    errorMessage: text('error_message'),
    latencyMs: integer('latency_ms'),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    index('idx_agent_skill_runs_project_started').on(t.projectId, t.startedAt),
    index('idx_agent_skill_runs_skill_status').on(t.skillName, t.status),
  ],
);

// 20. user_mcp_tokens (optional cloud multi-tenant personal MCP tokens)
export const userMcpTokens = pgTable(
  'user_mcp_tokens',
  {
    id: text('id').primaryKey(),
    userUid: text('user_uid').notNull(),
    userEmail: text('user_email'),
    label: text('label').default('Personal Agent Token').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('uq_user_mcp_tokens_hash').on(t.tokenHash),
    index('idx_user_mcp_tokens_uid').on(t.userUid),
  ],
);

export const ALL_TABLE_NAMES = [
  'provider_profiles',
  'task_model_bindings',
  'projects',
  'user_mcp_tokens',
  'sources',
  'source_anchors',
  'project_themes',
  'data_slices',
  'ontology_entity_types',
  'ontology_relation_types',
  'ontology_lenses',
  'lens_type_memberships',
  'canonical_nodes',
  'entity_mentions',
  'relation_triples',
  'triple_slices',
  'user_graph_overrides',
  'artifacts',
  'agent_messages',
  'agent_skill_runs',
] as const;

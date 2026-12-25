export const SCHEMA_DDL_VERSION = 6;

/** Idempotent PostgreSQL / PGlite bootstrap DDL matching all 23 tables in `server/db/schema.ts`, with pgvector + HNSW cosine indexes. */
export const BOOTSTRAP_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE SEQUENCE IF NOT EXISTS fieldnotes_source_id_seq START WITH 1;

CREATE TABLE IF NOT EXISTS provider_profiles (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  base_url TEXT,
  api_key_encrypted TEXT,
  api_key_hint TEXT,
  default_model TEXT,
  extra_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_tested_at TIMESTAMPTZ,
  last_test_ok BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_model_bindings (
  slot TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES provider_profiles(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  temperature DOUBLE PRECISION,
  extra_options_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_task_model_bindings_provider ON task_model_bindings(provider_id);

CREATE TABLE IF NOT EXISTS guest_sessions (
  id TEXT PRIMARY KEY CHECK (left(id, 6) = 'guest_'),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  model_calls INTEGER NOT NULL DEFAULT 0,
  upload_bytes BIGINT NOT NULL DEFAULT 0,
  deleted_project_ids TEXT[] NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS guest_purge_jobs (
  id TEXT PRIMARY KEY,
  project_ids TEXT[] NOT NULL,
  pass INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS guest_usage_counters (
  bucket TEXT PRIMARY KEY,
  count BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  case_dossier_title TEXT NOT NULL,
  is_case04_seed BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  active_stage TEXT NOT NULL DEFAULT 'sources',
  active_lens_id TEXT,
  ontology_cold_start BOOLEAN NOT NULL DEFAULT TRUE,
  schema_version INTEGER NOT NULL DEFAULT 1,
  embedding_model_id TEXT,
  ui_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  owner_uid TEXT,
  owner_email TEXT,
  visibility TEXT NOT NULL DEFAULT 'private',
  workspace_dir TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_uid TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_email TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS workspace_dir TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS guest_session_id TEXT
  GENERATED ALWAYS AS (CASE WHEN left(owner_uid, 6) = 'guest_' THEN owner_uid END) STORED
  REFERENCES guest_sessions(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_projects_is_active ON projects(is_active);
CREATE INDEX IF NOT EXISTS idx_projects_owner_visibility ON projects(owner_uid, visibility);
CREATE INDEX IF NOT EXISTS idx_projects_guest_session
  ON projects(guest_session_id) WHERE guest_session_id IS NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_projects_guest_private' AND conrelid = 'projects'::regclass
  ) THEN
    ALTER TABLE projects ADD CONSTRAINT chk_projects_guest_private
      CHECK (owner_uid IS NULL OR left(owner_uid, 6) <> 'guest_' OR visibility = 'private');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS user_mcp_tokens (
  id TEXT PRIMARY KEY,
  user_uid TEXT NOT NULL,
  user_email TEXT,
  label TEXT NOT NULL DEFAULT 'Personal Agent Token',
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_mcp_tokens_uid ON user_mcp_tokens(user_uid);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  modality TEXT NOT NULL,
  mime_type TEXT,
  blob_key TEXT,
  has_blob BOOLEAN NOT NULL DEFAULT FALSE,
  size_bytes INTEGER,
  media_url TEXT,
  image_url TEXT,
  included BOOLEAN NOT NULL DEFAULT TRUE,
  is_staged_preset BOOLEAN NOT NULL DEFAULT FALSE,
  preset_id TEXT,
  meta TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  date_recorded TEXT NOT NULL DEFAULT '',
  duration_sec DOUBLE PRECISION,
  waveform_json JSONB,
  ingest_status TEXT NOT NULL DEFAULT 'ready',
  ingest_error TEXT,
  content_sha256 TEXT,
  deleted_at TIMESTAMPTZ,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS content_sha256 TEXT;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_sources_project_sort ON sources(project_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sources_project_deleted ON sources(project_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_sources_project_sha256 ON sources(project_id, content_sha256);

CREATE TABLE IF NOT EXISTS source_anchors (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  anchor_kind TEXT NOT NULL,
  page_no INTEGER,
  locator TEXT NOT NULL,
  start_sec DOUBLE PRECISION,
  end_sec DOUBLE PRECISION,
  bbox_json JSONB,
  speaker TEXT,
  raw_text TEXT NOT NULL DEFAULT '',
  structured_payload_json JSONB,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_source_anchors_source_sort ON source_anchors(source_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_source_anchors_project ON source_anchors(project_id);

CREATE TABLE IF NOT EXISTS project_themes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  label TEXT NOT NULL,
  takeaway TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'agent',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_themes_project_slug ON project_themes(project_id, slug);
CREATE INDEX IF NOT EXISTS idx_project_themes_project_sort ON project_themes(project_id, sort_order);

CREATE TABLE IF NOT EXISTS data_slices (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  anchor_id TEXT NOT NULL REFERENCES source_anchors(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  locator TEXT NOT NULL,
  headline TEXT NOT NULL,
  summary TEXT NOT NULL,
  fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  signals TEXT[] NOT NULL DEFAULT '{}'::text[],
  theme_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
  epistemic_boundary TEXT NOT NULL DEFAULT '',
  raw_quote TEXT,
  highlight_span TEXT,
  audio_range_json JSONB,
  video_range_json JSONB,
  region_id TEXT,
  keyframe_id TEXT,
  focused BOOLEAN NOT NULL DEFAULT TRUE,
  is_staged_preset BOOLEAN NOT NULL DEFAULT FALSE,
  preset_id TEXT,
  embedding vector(768),
  embedding_space_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE data_slices ADD COLUMN IF NOT EXISTS embedding_space_id TEXT;
UPDATE data_slices
SET embedding_space_id = 'deterministic-hash-768'
WHERE embedding_space_id IS NULL AND embedding IS NOT NULL
  AND project_id IN (SELECT id FROM projects WHERE is_case04_seed = TRUE)
  AND id IN ('SLC-01','SLC-02','SLC-03','SLC-04','SLC-05','SLC-06','SLC-07','SLC-08','SLC-09','SLC-10','SLC-11','SLC-12','SLC-13','SLC-14');
CREATE INDEX IF NOT EXISTS idx_data_slices_project_focused ON data_slices(project_id, focused);
CREATE INDEX IF NOT EXISTS idx_data_slices_source_sort ON data_slices(source_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_data_slices_embedding_hnsw ON data_slices USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS ontology_entity_types (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  examples TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'agent',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ontology_entity_types_project_sort ON ontology_entity_types(project_id, sort_order);

CREATE TABLE IF NOT EXISTS ontology_relation_types (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  from_type_id TEXT NOT NULL REFERENCES ontology_entity_types(id) ON DELETE CASCADE,
  to_type_id TEXT NOT NULL REFERENCES ontology_entity_types(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  is_symmetric BOOLEAN NOT NULL DEFAULT FALSE,
  origin TEXT NOT NULL DEFAULT 'agent',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ontology_relation_types_project_sort ON ontology_relation_types(project_id, sort_order);

CREATE TABLE IF NOT EXISTS ontology_lenses (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  short_label TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'agent',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ontology_lenses_project_slug ON ontology_lenses(project_id, slug);
CREATE INDEX IF NOT EXISTS idx_ontology_lenses_project_sort ON ontology_lenses(project_id, sort_order);

CREATE TABLE IF NOT EXISTS lens_type_memberships (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  lens_id TEXT NOT NULL REFERENCES ontology_lenses(id) ON DELETE CASCADE,
  member_kind TEXT NOT NULL,
  entity_type_id TEXT REFERENCES ontology_entity_types(id) ON DELETE CASCADE,
  relation_type_id TEXT REFERENCES ontology_relation_types(id) ON DELETE CASCADE,
  override_name TEXT,
  override_label TEXT,
  override_description TEXT,
  override_examples TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT chk_lens_membership_kind CHECK (
    (member_kind = 'entity' AND entity_type_id IS NOT NULL AND relation_type_id IS NULL) OR
    (member_kind = 'relation' AND relation_type_id IS NOT NULL AND entity_type_id IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_lens_memberships_lens_sort ON lens_type_memberships(lens_id, member_kind, sort_order);

CREATE TABLE IF NOT EXISTS canonical_nodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  canonical_name TEXT NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}'::text[],
  primary_type_id TEXT NOT NULL REFERENCES ontology_entity_types(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  layout_x DOUBLE PRECISION NOT NULL,
  layout_y DOUBLE PRECISION NOT NULL,
  user_layout_x DOUBLE PRECISION,
  user_layout_y DOUBLE PRECISION,
  layout_pinned BOOLEAN,
  merged_into_id TEXT REFERENCES canonical_nodes(id) ON DELETE SET NULL,
  embedding vector(768),
  embedding_space_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE canonical_nodes ADD COLUMN IF NOT EXISTS embedding_space_id TEXT;
ALTER TABLE canonical_nodes ADD COLUMN IF NOT EXISTS user_layout_x DOUBLE PRECISION;
ALTER TABLE canonical_nodes ADD COLUMN IF NOT EXISTS user_layout_y DOUBLE PRECISION;
ALTER TABLE canonical_nodes ADD COLUMN IF NOT EXISTS layout_pinned BOOLEAN;
UPDATE canonical_nodes
SET embedding_space_id = 'deterministic-hash-768'
WHERE embedding_space_id IS NULL AND embedding IS NOT NULL
  AND project_id IN (SELECT id FROM projects WHERE is_case04_seed = TRUE)
  AND id IN ('node-lin','node-east-alley','node-south-street','node-lamp-07','node-wo-612','node-blackout','node-relay-r04');
CREATE INDEX IF NOT EXISTS idx_canonical_nodes_project ON canonical_nodes(project_id);
CREATE INDEX IF NOT EXISTS idx_canonical_nodes_embedding_hnsw ON canonical_nodes USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS entity_mentions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  canonical_node_id TEXT NOT NULL REFERENCES canonical_nodes(id) ON DELETE CASCADE,
  canonical_name TEXT NOT NULL,
  entity_type_id TEXT NOT NULL REFERENCES ontology_entity_types(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  slice_id TEXT REFERENCES data_slices(id) ON DELETE CASCADE,
  anchor_id TEXT REFERENCES source_anchors(id) ON DELETE SET NULL,
  segment_id TEXT,
  region_id TEXT,
  locator TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.9,
  rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'verified',
  is_staged_preset BOOLEAN NOT NULL DEFAULT FALSE,
  preset_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_project_node ON entity_mentions(project_id, canonical_node_id);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_source ON entity_mentions(source_id);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_slice ON entity_mentions(slice_id);

CREATE TABLE IF NOT EXISTS relation_triples (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  relation_type_id TEXT NOT NULL REFERENCES ontology_relation_types(id) ON DELETE CASCADE,
  from_node_id TEXT NOT NULL REFERENCES canonical_nodes(id) ON DELETE CASCADE,
  to_node_id TEXT NOT NULL REFERENCES canonical_nodes(id) ON DELETE CASCADE,
  edge_nature TEXT NOT NULL DEFAULT 'observed',
  status TEXT NOT NULL DEFAULT 'verified',
  trust_tier TEXT NOT NULL DEFAULT 'routine',
  evidence_note TEXT NOT NULL DEFAULT '',
  judgment_reason TEXT,
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.9,
  source_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
  active BOOLEAN NOT NULL DEFAULT TRUE,
  origin TEXT NOT NULL DEFAULT 'agent',
  is_staged_preset BOOLEAN NOT NULL DEFAULT FALSE,
  preset_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_relation_triples_project_active ON relation_triples(project_id, active);
CREATE INDEX IF NOT EXISTS idx_relation_triples_endpoints ON relation_triples(from_node_id, to_node_id);

CREATE TABLE IF NOT EXISTS triple_slices (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  triple_id TEXT NOT NULL REFERENCES relation_triples(id) ON DELETE CASCADE,
  slice_id TEXT NOT NULL REFERENCES data_slices(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_triple_slices_triple_slice ON triple_slices(triple_id, slice_id);
CREATE INDEX IF NOT EXISTS idx_triple_slices_triple_sort ON triple_slices(triple_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_triple_slices_slice ON triple_slices(slice_id);

CREATE TABLE IF NOT EXISTS user_graph_overrides (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  override_kind TEXT NOT NULL,
  target_node_id TEXT,
  merged_into_node_id TEXT,
  target_edge_id TEXT,
  from_node_id TEXT,
  relation_type_id TEXT,
  to_node_id TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_graph_overrides_project_active ON user_graph_overrides(project_id, active, created_at);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  version_no INTEGER NOT NULL DEFAULT 1,
  parent_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  custom_prompt TEXT,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  generated_at_version INTEGER NOT NULL DEFAULT 1,
  grounded_node_count INTEGER NOT NULL DEFAULT 0,
  grounded_edge_count INTEGER NOT NULL DEFAULT 0,
  sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence_gaps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  markdown_content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_artifacts_project_created ON artifacts(project_id, created_at);
WITH ranked_artifacts AS (
  SELECT id, project_id, kind, version_no, created_at,
    ROW_NUMBER() OVER (PARTITION BY project_id, kind, version_no ORDER BY created_at ASC, id ASC) AS dup_rank,
    MAX(version_no) OVER (PARTITION BY project_id, kind) AS max_ver
  FROM artifacts
),
duplicate_artifacts AS (
  SELECT id,
    GREATEST(max_ver, 0) + ROW_NUMBER() OVER (PARTITION BY project_id, kind ORDER BY created_at ASC, version_no ASC, id ASC) AS next_version_no
  FROM ranked_artifacts WHERE dup_rank > 1
)
UPDATE artifacts AS a SET version_no = d.next_version_no FROM duplicate_artifacts AS d WHERE a.id = d.id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_artifacts_project_kind_ver ON artifacts(project_id, kind, version_no);

CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  stage TEXT,
  text TEXT NOT NULL,
  actions_json JSONB,
  page_update_json JSONB,
  artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  artifact_snapshot_json JSONB,
  artifact_markdown TEXT,
  model_setup_card BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_project_sort ON agent_messages(project_id, sort_order, created_at);

CREATE TABLE IF NOT EXISTS agent_skill_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES agent_messages(id) ON DELETE SET NULL,
  skill_name TEXT NOT NULL,
  slot TEXT NOT NULL DEFAULT 'none',
  provider_id TEXT REFERENCES provider_profiles(id) ON DELETE SET NULL,
  model_id TEXT,
  stage TEXT,
  status TEXT NOT NULL,
  input_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  latency_ms INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_agent_skill_runs_project_started ON agent_skill_runs(project_id, started_at);
CREATE INDEX IF NOT EXISTS idx_agent_skill_runs_skill_status ON agent_skill_runs(skill_name, status);

CREATE OR REPLACE FUNCTION fn_hydrate_project_snapshot(p_project_id TEXT)
RETURNS JSON LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
DECLARE v_result JSON;
BEGIN
  SELECT json_build_object(
    'project', p,
    'sources', COALESCE((SELECT json_agg(s) FROM (SELECT id, title, filename, modality, mime_type, blob_key, has_blob, media_url, image_url, included, meta, summary, date_recorded, duration_sec, waveform_json, ingest_status, content_sha256 FROM sources WHERE project_id = p.id AND is_staged_preset = FALSE AND deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC, id ASC) s), '[]'::json),
    'deletedSourceIds', COALESCE((SELECT json_agg(ds_id) FROM (SELECT id AS ds_id FROM sources WHERE project_id = p.id AND is_staged_preset = FALSE AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, id ASC) d), '[]'::json),
    'deletedMentionNodeIds', COALESCE((SELECT json_agg(DISTINCT em.canonical_node_id) FROM entity_mentions em JOIN sources s ON s.id = em.source_id WHERE em.project_id = p.id AND em.is_staged_preset = FALSE AND s.deleted_at IS NOT NULL), '[]'::json),
    'deletedTripleSliceIds', COALESCE((SELECT json_agg(DISTINCT ts.triple_id) FROM triple_slices ts JOIN sources s ON s.id = ts.source_id WHERE ts.project_id = p.id AND s.deleted_at IS NOT NULL), '[]'::json),
    'anchors', COALESCE((SELECT json_agg(sa) FROM (SELECT sa.id, sa.source_id, sa.anchor_kind, sa.page_no, sa.locator, sa.start_sec, sa.end_sec, sa.bbox_json, sa.speaker, sa.raw_text, sa.structured_payload_json, sa.sort_order FROM source_anchors sa JOIN sources s ON s.id = sa.source_id WHERE sa.project_id = p.id AND s.is_staged_preset = FALSE AND s.deleted_at IS NULL ORDER BY sa.sort_order ASC, sa.id ASC) sa), '[]'::json),
    'themes', COALESCE((SELECT json_agg(pt) FROM (SELECT id, slug, label, takeaway, description, origin FROM project_themes WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) pt), '[]'::json),
    'slices', COALESCE((SELECT json_agg(ds) FROM (SELECT ds.id, ds.source_id, ds.anchor_id, ds.method, ds.locator, ds.headline, ds.summary, ds.fields_json, ds.signals, ds.theme_ids, ds.epistemic_boundary, ds.raw_quote, ds.highlight_span, ds.audio_range_json, ds.video_range_json, ds.region_id, ds.keyframe_id, ds.focused FROM data_slices ds JOIN sources s ON s.id = ds.source_id WHERE ds.project_id = p.id AND ds.is_staged_preset = FALSE AND s.is_staged_preset = FALSE AND s.deleted_at IS NULL ORDER BY ds.sort_order ASC, ds.created_at ASC, ds.id ASC) ds), '[]'::json),
    'entityTypes', COALESCE((SELECT json_agg(et) FROM (SELECT id, name, color, description, examples, origin FROM ontology_entity_types WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) et), '[]'::json),
    'relationTypes', COALESCE((SELECT json_agg(rt) FROM (SELECT id, name, label, from_type_id, to_type_id, description, is_symmetric, origin FROM ontology_relation_types WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) rt), '[]'::json),
    'lenses', COALESCE((SELECT json_agg(ol) FROM (SELECT id, slug, name, short_label, tagline, description, origin FROM ontology_lenses WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ol), '[]'::json),
    'memberships', COALESCE((SELECT json_agg(ltm) FROM (SELECT id, lens_id, member_kind, entity_type_id, relation_type_id, override_name, override_label, override_description, override_examples, sort_order FROM lens_type_memberships WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ltm), '[]'::json),
    'nodes', COALESCE((SELECT json_agg(cn) FROM (SELECT id, canonical_name, aliases, primary_type_id, description, layout_x, layout_y, user_layout_x, user_layout_y, layout_pinned, merged_into_id FROM canonical_nodes WHERE project_id = p.id ORDER BY created_at ASC, id ASC) cn), '[]'::json),
    'mentions', COALESCE((SELECT json_agg(em) FROM (SELECT em.id, em.canonical_node_id, em.canonical_name, em.entity_type_id, em.source_id, em.slice_id, em.anchor_id, em.segment_id, em.region_id, em.locator, em.excerpt, em.confidence, em.rationale, em.status FROM entity_mentions em JOIN sources s ON s.id = em.source_id WHERE em.project_id = p.id AND em.is_staged_preset = FALSE AND s.is_staged_preset = FALSE AND s.deleted_at IS NULL ORDER BY em.created_at ASC, em.id ASC) em), '[]'::json),
    'triples', COALESCE((SELECT json_agg(rel) FROM (SELECT id, relation_type_id, from_node_id, to_node_id, edge_nature, status, trust_tier, evidence_note, judgment_reason, confidence, source_ids FROM relation_triples WHERE project_id = p.id AND is_staged_preset = FALSE AND active = TRUE ORDER BY created_at ASC, id ASC) rel), '[]'::json),
    'tripleSlices', COALESCE((SELECT json_agg(ts) FROM (SELECT ts.id, ts.triple_id, ts.slice_id, ts.source_id, ts.sort_order FROM triple_slices ts JOIN sources s ON s.id = ts.source_id WHERE ts.project_id = p.id AND s.is_staged_preset = FALSE AND s.deleted_at IS NULL ORDER BY ts.sort_order ASC, ts.id ASC) ts), '[]'::json),
    'overrides', COALESCE((SELECT json_agg(ugo) FROM (SELECT id, override_kind, target_node_id, merged_into_node_id, target_edge_id, from_node_id, relation_type_id, to_node_id, payload_json, reason, active FROM user_graph_overrides WHERE project_id = p.id AND active = TRUE ORDER BY created_at ASC, id ASC) ugo), '[]'::json),
    'artifacts', COALESCE((SELECT json_agg(a) FROM (SELECT id, kind, version_no, parent_artifact_id, custom_prompt, title, subtitle, generated_at_version, grounded_node_count, grounded_edge_count, sections_json, evidence_gaps_json, markdown_content, created_at FROM artifacts WHERE project_id = p.id ORDER BY created_at DESC, version_no DESC, id DESC) a), '[]'::json),
    'messages', COALESCE((SELECT json_agg(am) FROM (SELECT id, role, timestamp, stage, text, actions_json, page_update_json, artifact_id, artifact_snapshot_json, artifact_markdown, model_setup_card FROM agent_messages WHERE project_id = p.id ORDER BY sort_order ASC, created_at ASC, id ASC) am), '[]'::json)
  ) INTO v_result FROM projects p WHERE p.id = p_project_id;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION fn_switch_project_lens(p_project_id TEXT, p_lens_id TEXT, p_target_stage TEXT)
RETURNS JSON LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
BEGIN
  WITH target_lens AS (
    SELECT l.slug, l.name FROM ontology_lenses l
    WHERE l.project_id = p_project_id AND (l.slug = p_lens_id OR l.id = p_lens_id)
    ORDER BY (l.slug = p_lens_id) DESC, l.sort_order ASC, l.id ASC LIMIT 1
  )
  UPDATE projects p SET
    active_lens_id = l.slug,
    active_stage = COALESCE(p_target_stage, p.active_stage),
    ontology_cold_start = FALSE,
    schema_version = p.schema_version + 1,
    ui_state_json = jsonb_set(
      CASE WHEN p.ui_state_json IS NOT NULL AND jsonb_typeof(p.ui_state_json) = 'object' THEN p.ui_state_json ELSE '{}'::jsonb END,
      '{notice}',
      to_jsonb(('Applied "' || l.name || '" (Schema v' || (p.schema_version + 1)::text || '). Verified decisions preserved.')::text),
      true
    ),
    updated_at = NOW()
  FROM target_lens l WHERE p.id = p_project_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN fn_hydrate_project_snapshot(p_project_id);
END;
$$;

CREATE OR REPLACE FUNCTION fn_switch_project_lens(p_project_id TEXT, p_lens_id TEXT)
RETURNS JSON LANGUAGE SQL AS $$
  SELECT fn_switch_project_lens(p_project_id, p_lens_id, NULL::text);
$$;
`;

export const SCHEMA_DDL_VERSION = 1;

/**
 * Idempotent PostgreSQL / PGlite bootstrap DDL matching all 19 tables in `server/db/schema.ts`,
 * enabling pgvector and creating HNSW cosine indexes on 768-d embeddings.
 */
export const BOOTSTRAP_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

-- 1. provider_profiles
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

-- 2. task_model_bindings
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

-- 3. projects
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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_projects_is_active ON projects(is_active);

-- 4. sources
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
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sources_project_sort ON sources(project_id, sort_order);

-- 5. source_anchors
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

-- 6. project_themes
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

-- 7. data_slices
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
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_data_slices_project_focused ON data_slices(project_id, focused);
CREATE INDEX IF NOT EXISTS idx_data_slices_source_sort ON data_slices(source_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_data_slices_embedding_hnsw ON data_slices USING hnsw (embedding vector_cosine_ops);

-- 8. ontology_entity_types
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

-- 9. ontology_relation_types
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

-- 10. ontology_lenses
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

-- 11. lens_type_memberships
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

-- 12. canonical_nodes
CREATE TABLE IF NOT EXISTS canonical_nodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  canonical_name TEXT NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}'::text[],
  primary_type_id TEXT NOT NULL REFERENCES ontology_entity_types(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  layout_x DOUBLE PRECISION NOT NULL,
  layout_y DOUBLE PRECISION NOT NULL,
  merged_into_id TEXT REFERENCES canonical_nodes(id) ON DELETE SET NULL,
  embedding vector(768),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_canonical_nodes_project ON canonical_nodes(project_id);
CREATE INDEX IF NOT EXISTS idx_canonical_nodes_embedding_hnsw ON canonical_nodes USING hnsw (embedding vector_cosine_ops);

-- 13. entity_mentions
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

-- 14. relation_triples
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

-- 15. triple_slices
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

-- 16. user_graph_overrides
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

-- 17. artifacts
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
CREATE INDEX IF NOT EXISTS idx_artifacts_project_kind_ver ON artifacts(project_id, kind, version_no);

-- 18. agent_messages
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

-- 19. agent_skill_runs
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

-- Cached-plan PL/pgSQL snapshot & sub-5ms lens projection functions (zero extra tables in public)
CREATE OR REPLACE FUNCTION fn_hydrate_project_snapshot(p_project_id TEXT)
RETURNS JSON
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_result JSON;
BEGIN
  SELECT json_build_object(
    'project', row_to_json(p),
    'sources', COALESCE((SELECT json_agg(row_to_json(s)) FROM (SELECT id, title, filename, modality, mime_type, blob_key, has_blob, media_url, image_url, included, meta, summary, date_recorded, duration_sec, waveform_json, ingest_status FROM sources WHERE project_id = p.id AND is_staged_preset = FALSE ORDER BY sort_order ASC, created_at ASC, id ASC) s), '[]'::json),
    'anchors', COALESCE((SELECT json_agg(row_to_json(sa)) FROM (SELECT id, source_id, anchor_kind, page_no, locator, start_sec, end_sec, bbox_json, speaker, raw_text, structured_payload_json, sort_order FROM source_anchors WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) sa), '[]'::json),
    'themes', COALESCE((SELECT json_agg(row_to_json(pt)) FROM (SELECT id, slug, label, takeaway, description, origin FROM project_themes WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) pt), '[]'::json),
    'slices', COALESCE((SELECT json_agg(row_to_json(ds)) FROM (SELECT id, source_id, anchor_id, method, locator, headline, summary, fields_json, signals, theme_ids, epistemic_boundary, raw_quote, highlight_span, audio_range_json, video_range_json, region_id, keyframe_id, focused FROM data_slices WHERE project_id = p.id AND is_staged_preset = FALSE ORDER BY sort_order ASC, created_at ASC, id ASC) ds), '[]'::json),
    'entityTypes', COALESCE((SELECT json_agg(row_to_json(et)) FROM (SELECT id, name, color, description, examples, origin FROM ontology_entity_types WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) et), '[]'::json),
    'relationTypes', COALESCE((SELECT json_agg(row_to_json(rt)) FROM (SELECT id, name, label, from_type_id, to_type_id, description, is_symmetric, origin FROM ontology_relation_types WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) rt), '[]'::json),
    'lenses', COALESCE((SELECT json_agg(row_to_json(ol)) FROM (SELECT id, slug, name, short_label, tagline, description, origin FROM ontology_lenses WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ol), '[]'::json),
    'memberships', COALESCE((SELECT json_agg(row_to_json(ltm)) FROM (SELECT id, lens_id, member_kind, entity_type_id, relation_type_id, override_name, override_label, override_description, override_examples, sort_order FROM lens_type_memberships WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ltm), '[]'::json),
    'nodes', COALESCE((SELECT json_agg(row_to_json(cn)) FROM (SELECT id, canonical_name, aliases, primary_type_id, description, layout_x, layout_y, merged_into_id FROM canonical_nodes WHERE project_id = p.id ORDER BY created_at ASC, id ASC) cn), '[]'::json),
    'mentions', COALESCE((SELECT json_agg(row_to_json(em)) FROM (SELECT id, canonical_node_id, canonical_name, entity_type_id, source_id, slice_id, anchor_id, segment_id, region_id, locator, excerpt, confidence, rationale, status FROM entity_mentions WHERE project_id = p.id AND is_staged_preset = FALSE ORDER BY created_at ASC, id ASC) em), '[]'::json),
    'triples', COALESCE((SELECT json_agg(row_to_json(rel)) FROM (SELECT id, relation_type_id, from_node_id, to_node_id, edge_nature, status, trust_tier, evidence_note, judgment_reason, confidence, source_ids FROM relation_triples WHERE project_id = p.id AND is_staged_preset = FALSE AND active = TRUE ORDER BY created_at ASC, id ASC) rel), '[]'::json),
    'tripleSlices', COALESCE((SELECT json_agg(row_to_json(ts)) FROM (SELECT id, triple_id, slice_id, source_id, sort_order FROM triple_slices WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ts), '[]'::json),
    'overrides', COALESCE((SELECT json_agg(row_to_json(ugo)) FROM (SELECT id, override_kind, target_node_id, merged_into_node_id, target_edge_id, from_node_id, relation_type_id, to_node_id, payload_json, reason, active FROM user_graph_overrides WHERE project_id = p.id AND active = TRUE ORDER BY created_at ASC, id ASC) ugo), '[]'::json),
    'artifacts', COALESCE((SELECT json_agg(row_to_json(a)) FROM (SELECT id, kind, version_no, parent_artifact_id, custom_prompt, title, subtitle, generated_at_version, grounded_node_count, grounded_edge_count, sections_json, evidence_gaps_json, markdown_content, created_at FROM artifacts WHERE project_id = p.id ORDER BY created_at DESC, version_no DESC, id DESC) a), '[]'::json),
    'messages', COALESCE((SELECT json_agg(row_to_json(am)) FROM (SELECT id, role, timestamp, stage, text, actions_json, page_update_json, artifact_id, artifact_snapshot_json, artifact_markdown, model_setup_card FROM agent_messages WHERE project_id = p.id ORDER BY sort_order ASC, created_at ASC, id ASC) am), '[]'::json)
  ) INTO v_result
  FROM projects p
  WHERE p.id = p_project_id;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION fn_switch_project_lens(p_project_id TEXT, p_lens_id TEXT)
RETURNS JSON
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_result JSON;
BEGIN
  WITH target_lens AS (
    SELECT l.id, l.slug, l.name
    FROM ontology_lenses l
    WHERE l.project_id = p_project_id
      AND (l.slug = p_lens_id OR l.id = p_lens_id)
    ORDER BY (l.slug = p_lens_id) DESC, l.sort_order ASC, l.id ASC
    LIMIT 1
  ),
  updated_project AS (
    UPDATE projects p
    SET
      active_lens_id = l.slug,
      ontology_cold_start = FALSE,
      schema_version = p.schema_version + 1,
      ui_state_json = jsonb_set(
        CASE
          WHEN p.ui_state_json IS NOT NULL AND jsonb_typeof(p.ui_state_json) = 'object'
          THEN p.ui_state_json
          ELSE '{}'::jsonb
        END,
        '{notice}',
        to_jsonb(
          ('Applied "' || l.name || '" (Schema v' || (p.schema_version + 1)::text || '). Verified decisions preserved.')::text
        ),
        true
      ),
      updated_at = NOW()
    FROM target_lens l
    WHERE p.id = p_project_id
    RETURNING p.*
  )
  SELECT json_build_object(
    'project', row_to_json(p),
    'sources', COALESCE((SELECT json_agg(row_to_json(s)) FROM (SELECT id, title, filename, modality, mime_type, blob_key, has_blob, media_url, image_url, included, meta, summary, date_recorded, duration_sec, waveform_json, ingest_status FROM sources WHERE project_id = p.id AND is_staged_preset = FALSE ORDER BY sort_order ASC, created_at ASC, id ASC) s), '[]'::json),
    'anchors', COALESCE((SELECT json_agg(row_to_json(sa)) FROM (SELECT id, source_id, anchor_kind, page_no, locator, start_sec, end_sec, bbox_json, speaker, raw_text, structured_payload_json, sort_order FROM source_anchors WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) sa), '[]'::json),
    'themes', COALESCE((SELECT json_agg(row_to_json(pt)) FROM (SELECT id, slug, label, takeaway, description, origin FROM project_themes WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) pt), '[]'::json),
    'slices', COALESCE((SELECT json_agg(row_to_json(ds)) FROM (SELECT id, source_id, anchor_id, method, locator, headline, summary, fields_json, signals, theme_ids, epistemic_boundary, raw_quote, highlight_span, audio_range_json, video_range_json, region_id, keyframe_id, focused FROM data_slices WHERE project_id = p.id AND is_staged_preset = FALSE ORDER BY sort_order ASC, created_at ASC, id ASC) ds), '[]'::json),
    'entityTypes', COALESCE((SELECT json_agg(row_to_json(et)) FROM (SELECT id, name, color, description, examples, origin FROM ontology_entity_types WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) et), '[]'::json),
    'relationTypes', COALESCE((SELECT json_agg(row_to_json(rt)) FROM (SELECT id, name, label, from_type_id, to_type_id, description, is_symmetric, origin FROM ontology_relation_types WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) rt), '[]'::json),
    'lenses', COALESCE((SELECT json_agg(row_to_json(ol)) FROM (SELECT id, slug, name, short_label, tagline, description, origin FROM ontology_lenses WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ol), '[]'::json),
    'memberships', COALESCE((SELECT json_agg(row_to_json(ltm)) FROM (SELECT id, lens_id, member_kind, entity_type_id, relation_type_id, override_name, override_label, override_description, override_examples, sort_order FROM lens_type_memberships WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ltm), '[]'::json),
    'nodes', COALESCE((SELECT json_agg(row_to_json(cn)) FROM (SELECT id, canonical_name, aliases, primary_type_id, description, layout_x, layout_y, merged_into_id FROM canonical_nodes WHERE project_id = p.id ORDER BY created_at ASC, id ASC) cn), '[]'::json),
    'mentions', COALESCE((SELECT json_agg(row_to_json(em)) FROM (SELECT id, canonical_node_id, canonical_name, entity_type_id, source_id, slice_id, anchor_id, segment_id, region_id, locator, excerpt, confidence, rationale, status FROM entity_mentions WHERE project_id = p.id AND is_staged_preset = FALSE ORDER BY created_at ASC, id ASC) em), '[]'::json),
    'triples', COALESCE((SELECT json_agg(row_to_json(rel)) FROM (SELECT id, relation_type_id, from_node_id, to_node_id, edge_nature, status, trust_tier, evidence_note, judgment_reason, confidence, source_ids FROM relation_triples WHERE project_id = p.id AND is_staged_preset = FALSE AND active = TRUE ORDER BY created_at ASC, id ASC) rel), '[]'::json),
    'tripleSlices', COALESCE((SELECT json_agg(row_to_json(ts)) FROM (SELECT id, triple_id, slice_id, source_id, sort_order FROM triple_slices WHERE project_id = p.id ORDER BY sort_order ASC, id ASC) ts), '[]'::json),
    'overrides', COALESCE((SELECT json_agg(row_to_json(ugo)) FROM (SELECT id, override_kind, target_node_id, merged_into_node_id, target_edge_id, from_node_id, relation_type_id, to_node_id, payload_json, reason, active FROM user_graph_overrides WHERE project_id = p.id AND active = TRUE ORDER BY created_at ASC, id ASC) ugo), '[]'::json),
    'artifacts', COALESCE((SELECT json_agg(row_to_json(a)) FROM (SELECT id, kind, version_no, parent_artifact_id, custom_prompt, title, subtitle, generated_at_version, grounded_node_count, grounded_edge_count, sections_json, evidence_gaps_json, markdown_content, created_at FROM artifacts WHERE project_id = p.id ORDER BY created_at DESC, version_no DESC, id DESC) a), '[]'::json),
    'messages', COALESCE((SELECT json_agg(row_to_json(am)) FROM (SELECT id, role, timestamp, stage, text, actions_json, page_update_json, artifact_id, artifact_snapshot_json, artifact_markdown, model_setup_card FROM agent_messages WHERE project_id = p.id ORDER BY sort_order ASC, created_at ASC, id ASC) am), '[]'::json)
  ) INTO v_result
  FROM updated_project p;

  RETURN v_result;
END;
$$;
`;

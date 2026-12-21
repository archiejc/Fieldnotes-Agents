import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentActionChip, DeliverableKind, GeneratedArtifact, GraphCanvasFilter, PageUpdateNotice, StageId, StudioState } from '../../src/domain/apiTypes';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import { ingestCase04Preset, SourceNotFoundError, switchProjectLens } from '../db/workspaceHydrator';
import {
  findDuplicateSourceGroupsInProject,
  listTrashedSourcesInDb,
  matchSourcesByTargetCandidates,
  restoreSourceInDb,
  softDeleteSourceInDb,
  SourceNotTrashedError,
  SourceRestoreAmbiguousError,
  SourceRestoreBatchMismatchError,
  TrashEmptyError,
} from '../db/sourceLifecycle';
import { enrichWorkspaceNonSeedSlices, hydrateEnrichedWorkspace } from '../routes/projects';
import type { SkillRegistry } from '../skills/registry';
import { zodToStrictJsonSchema, type ModelRouterInterface, type SkillExecutionContext } from '../skills/types';
import { sanitizeResearcherSurfaceText, sanitizeWorkspaceSurface } from '../harness/surfaceSanitizer';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import type { ProjectMirrorService } from '../storage/projectMirror';
import { updateProjectStageAndUi } from '../orchestrator/orchShared';

export interface FieldNotesToolAnnotations {
  readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean;
}
export interface FieldNotesToolDefinition {
  name: string; description: string; skillName: string; mutatesWorkspace: boolean;
  annotations: FieldNotesToolAnnotations; inputZodSchema: z.ZodType<Record<string, unknown>>; jsonSchema: Record<string, unknown>;
}
export interface ExecutedToolRecord {
  toolName: string; skillName: string; mutatesWorkspace: boolean; ok: boolean; summary: string; error?: string;
}
export interface CommittedWriteRecord {
  toolName: string; skillName: string; dedupeKey: string; outcome: { ok: boolean; result: Record<string, unknown> };
}
export interface SkillToolDispatcherCallbacks {
  onStepProgress?: (stepLabel: string, skill: string) => void; onStatePatch?: (workspace: StudioState) => void;
  onPageUpdate?: (pageUpdate: PageUpdateNotice) => void; onTokenDelta?: (delta: string) => void;
}
export interface CreateToolDispatcherParams {
  db: AppDatabase; blobStorage: BlobStorageAdapter; modelRouter: ModelRouterInterface; skillRegistry: SkillRegistry;
  projectMirror?: ProjectMirrorService;
  projectId: string; stage?: StageId; userMsgId?: string | null; readOnlyTurn?: boolean; readOnlyReason?: string | null;
  allowSourceDelete?: boolean;
  // Harness calls (including the CLI bridge) may only act on the user's selected target.
  sourceWrite?: {
    tool: 'delete_source' | 'restore_source';
    targetMode: 'id' | 'title' | null;
    sourceId: string | null;
    query: string | null;
    targetCandidates?: ReadonlyArray<{ targetMode: 'id' | 'title'; targetValue: string }> | null;
    resolvedSourceId?: string | null;
  } | null;
  signal?: AbortSignal; callbacks?: SkillToolDispatcherCallbacks;
}
export interface ToolDispatcherState {
  executedTools: ExecutedToolRecord[]; executedSkills: string[]; latestWorkspace: StudioState | null;
  latestPageUpdate: PageUpdateNotice | null;
  latestArtifact: { artifactId: string; artifact: GeneratedArtifact; artifactMarkdown: string } | null;
  collectedActions: AgentActionChip[];
}

const optStr = () => z.string().nullable().optional();
const optBool = () => z.boolean().nullable().optional();
const optStrArr = () => z.array(z.string()).nullable().optional();
const EmptyObjSchema = z.object({});
const ListCuratedSlicesArgsSchema = z.object({
  modality: z.enum(['document', 'audio', 'video', 'image', 'text']).nullable().optional(),
  onlyFocused: optBool(), keyword: optStr(), limit: z.number().int().min(1).max(30).nullable().optional(),
});
const RunCurationScoperArgsSchema = z.object({ mode: z.enum(['nl_query', 'reset_all']), instruction: optStr() });
const SwitchResearchLensArgsSchema = z.object({ lensIdOrSlug: z.string(), targetStage: z.enum(['ontology', 'studio']).nullable().optional() });
const RunOntologyArchitectArgsSchema = z.object({
  mode: z.enum(['induce_lenses', 'evolve_dimension']), instruction: optStr(), entityName: optStr(),
  color: z.enum(['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest']).nullable().optional(),
  description: optStr(), relationName: optStr(), fromTypeId: optStr(), toTypeId: optStr(),
});
const RunKgExtractorArgsSchema = z.object({
  mode: z.enum(['full', 'incremental']).nullable().optional(), entityTypeIds: optStrArr(), relationTypeIds: optStrArr(),
});
const RunEpistemicAuditorArgsSchema = z.object({ instruction: optStr(), focusItemId: optStr(), readOnly: optBool() });
const RunGraphCuratorArgsSchema = z.object({ instruction: z.string(), selectedGraphItemId: optStr() });
const RunGroundedSynthesizerArgsSchema = z.object({
  artifactKind: z.enum(['framework', 'design', 'contradictions', 'timeline', 'custom']),
  instruction: z.string(), targetSectionIndex: z.number().int().min(0).nullable().optional(),
});
const IngestPresetSourceArgsSchema = z.object({ presetId: z.enum(['PRESET-IMG-RELAY', 'PRESET-PDF-SENSOR']), stayOnStage: optBool() });
const DeleteSourceArgsSchema = z.object({ targetMode: z.enum(['id', 'title']).nullable().optional(), sourceId: optStr(), query: optStr() });
const RestoreSourceArgsSchema = z.object({ targetMode: z.enum(['id', 'title']).nullable().optional(), sourceId: optStr(), query: optStr(), expectedDeletedAt: optStr() });
const NavigateStageArgsSchema = z.object({
  stage: z.enum(['sources', 'ontology', 'studio', 'synthesis']),
  graphFilter: z.enum(['all', 'tension_hypothesis', 'confirmed']).nullable().optional(),
});

function toToolJsonSchema(schemaDef: z.ZodType): Record<string, unknown> {
  const strict = zodToStrictJsonSchema(schemaDef);
  return {
    type: 'object',
    properties: (strict.properties as Record<string, unknown>) ?? {},
    required: Array.isArray(strict.required) ? strict.required : [],
    additionalProperties: false,
  };
}

const READ_ONLY_ANNOTATIONS: FieldNotesToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

type ToolSpec = [name: string, skillName: string, mutates: boolean, destructive: boolean, idempotent: boolean, schema: z.ZodType, description: string];

const TOOL_SPECS: ReadonlyArray<ToolSpec> = [
  ['inspect_workspace', 'workspace-inspector', false, false, true, EmptyObjSchema,
    'Read-only inspection of current project stage, sources, focused/total slice counts, ontology lenses, '
    + 'knowledge graph totals, latest artifact, and registered FieldNotes SKILL.md capabilities. '
    + 'Call this first during planning/discussion or before chaining skills.'],
  ['list_curated_slices', 'multimodal-slicer', false, false, true, ListCuratedSlicesArgsSchema,
    'Read-only search over Stage 01 curated evidence slices. Filter by modality (document/audio/video/image/text), onlyFocused, or keyword.'],
  ['inspect_ontology_and_graph', 'ontology-architect', false, false, true, EmptyObjSchema,
    'Read-only inspection of the active ontology lens, entity types, relation types, canonical KG nodes, edges (observed/tension/hypothesis), and evidence gaps.'],
  ['run_curation_scoper', 'curation-scoper', true, false, false, RunCurationScoperArgsSchema,
    'Stage 01 Skill (curation-scoper): Scope/filter focused field slices by modality, theme, source, keywords, '
    + 'or semantic meaning, or restore all slices ("reset_all"). Mutates workspace focused slice set.'],
  ['switch_research_lens', 'ontology-architect', true, false, true, SwitchResearchLensArgsSchema,
    'Deterministically switch the active 02 Ontology / 03 Graph research lens projection by ID or slug without re-running extraction.'],
  ['run_ontology_architect', 'ontology-architect', true, true, false, RunOntologyArchitectArgsSchema,
    'Stage 02 Skill (ontology-architect): Either induce 3 complementary research lenses ("induce_lenses") over focused Stage 01 slices, '
    + 'or evolve the schema ("evolve_dimension") with a custom entity/relation dimension. Requires focused slices (Curate-First gate). '
    + 'Pair with run_kg_extractor_resolver and run_epistemic_auditor after inducing/evolving.'],
  ['run_kg_extractor_resolver', 'kg-extractor-resolver', true, true, false, RunKgExtractorArgsSchema,
    'Stage 02->03 Skill (kg-extractor-resolver): Extract grounded canonical nodes, mentions, and observed triples from focused slices under the shared ontology pool ("full" or "incremental").'],
  ['run_epistemic_auditor', 'epistemic-auditor', true, false, false, RunEpistemicAuditorArgsSchema,
    'Stage 03 Skill (epistemic-auditor): Audit cross-source contradictions, causal hypotheses, isolated claims, and missing field evidence gaps. '
    + 'Defaults to readOnly=true; pass readOnly=false only when persisting newly inferred tensions/hypotheses after graph builds.'],
  ['run_graph_curator', 'graph-curator', true, true, false, RunGraphCuratorArgsSchema,
    'Stage 03 Skill (graph-curator): Govern the Knowledge Graph by recording user_graph_overrides (merge nodes, rename, retype, confirm hypothesis, delete node/edge, add edge).'],
  ['run_grounded_synthesizer', 'grounded-synthesizer', true, false, false, RunGroundedSynthesizerArgsSchema,
    'Stage 03 / Stage 04 Skill (grounded-synthesizer): Draft or rewrite a citation-verified Markdown deliverable '
    + '(executive report, status survey, bid assessment, framework, design brief, contradictions, timeline, or custom synthesis) '
    + 'grounded strictly in workspace nodes/edges.'],
  ['ingest_preset_source', 'multimodal-slicer', true, false, true, IngestPresetSourceArgsSchema,
    'Stage 01 Skill (multimodal-slicer preset): Ingest a staged Case #04 field preset (PRESET-IMG-RELAY or PRESET-PDF-SENSOR) into the workspace.'],
  ['find_duplicate_sources', 'multimodal-slicer', false, false, true, EmptyObjSchema,
    'Stage 01 read-only check for duplicate active sources in the project.'],
  ['delete_source', 'multimodal-slicer', true, true, false, DeleteSourceArgsSchema,
    'Soft-delete one active source by exact sourceId ("id") or exact title ("title").'],
  ['restore_source', 'multimodal-slicer', true, false, true, RestoreSourceArgsSchema,
    'Restore a soft-deleted source by exact sourceId ("id"), exact title ("title"), or latest.'],
  ['navigate_stage', 'workspace-projector', true, false, true, NavigateStageArgsSchema,
    'Navigate frontend display stage ("sources", "ontology", "studio", or "synthesis") and optionally filter the Stage 03 Graph canvas ("all", "tension_hypothesis", "confirmed").'],
];

export const FIELDNOTES_AGENT_TOOLS: ReadonlyArray<FieldNotesToolDefinition> = TOOL_SPECS.map(
  ([name, skillName, mutatesWorkspace, destructiveHint, idempotentHint, schemaDef, description]) => ({
    name, description, skillName, mutatesWorkspace,
    annotations: { readOnlyHint: !mutatesWorkspace, destructiveHint, idempotentHint, openWorldHint: false },
    inputZodSchema: schemaDef as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(schemaDef),
  }),
);

export const READ_ONLY_TOOL_WHITELIST = new Set(['inspect_workspace', 'list_curated_slices', 'inspect_ontology_and_graph', 'run_epistemic_auditor', 'find_duplicate_sources']);

type ToolOutcome = { ok: boolean; result: Record<string, unknown>; error?: string };

function stableSerializeArgs(value: unknown): string {
  if (value == null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerializeArgs).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableSerializeArgs(obj[k])}`).join(',')}}`;
}

export function createSkillToolDispatcher(params: CreateToolDispatcherParams) {
  const { db, blobStorage, modelRouter, skillRegistry, projectId, stage, userMsgId, readOnlyTurn = false, readOnlyReason = null, allowSourceDelete = true, signal, callbacks } = params;
  const state: ToolDispatcherState = { executedTools: [], executedSkills: [], latestWorkspace: null, latestPageUpdate: null, latestArtifact: null, collectedActions: [] };

  let lastEntityTypeIds: string[] = [];
  let lastRelationTypeIds: string[] = [];
  const committedWrites = new Map<string, CommittedWriteRecord>();
  const committedByTool = new Map<string, CommittedWriteRecord>();
  const inFlightWrites = new Map<string, Promise<ToolOutcome>>();
  const skillCategoryChains = new Map<string, Promise<unknown>>();

  const exposedTools: ReadonlyArray<FieldNotesToolDefinition> = (readOnlyTurn
    ? FIELDNOTES_AGENT_TOOLS.filter((t) => READ_ONLY_TOOL_WHITELIST.has(t.name)).map((t) =>
        t.name === 'run_epistemic_auditor' ? { ...t, mutatesWorkspace: false, annotations: READ_ONLY_ANNOTATIONS } : t,
      )
    : FIELDNOTES_AGENT_TOOLS
  ).filter((t) => (t.name === 'delete_source' ? !readOnlyTurn && allowSourceDelete : true));

  const dedupeKeyOf = (toolName: string, rawArgs: Record<string, unknown>): string => {
    const scope = userMsgId ?? projectId;
    if (toolName === 'run_grounded_synthesizer') {
      return `${scope}::run_grounded_synthesizer::${String(rawArgs.artifactKind ?? 'custom')}::${String(rawArgs.targetSectionIndex ?? 'full')}`;
    }
    if (toolName === 'restore_source' || toolName === 'delete_source') {
      if (params.sourceWrite?.tool === toolName) {
        return `${scope}::${toolName}::bound`;
      }
      const normStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
      let normSourceId = normStr(rawArgs.sourceId);
      const normQuery = normStr(rawArgs.query);
      let normExpectedDeletedAt = normStr(rawArgs.expectedDeletedAt);
      if (toolName === 'restore_source' && normSourceId.includes('::')) {
        const sepIdx = normSourceId.indexOf('::');
        const chipTs = normSourceId.slice(sepIdx + 2).trim();
        normSourceId = normSourceId.slice(0, sepIdx).trim();
        if (!normExpectedDeletedAt && chipTs) normExpectedDeletedAt = chipTs;
      }
      const normMode = normStr(rawArgs.targetMode) || (normSourceId ? 'id' : normQuery ? 'title' : 'latest');
      if (toolName === 'restore_source') {
        if (!normSourceId && !normQuery) {
          return `${scope}::restore_source::latest`;
        }
        return `${scope}::restore_source::${normMode}::${(normSourceId || normQuery).toLowerCase()}::${normExpectedDeletedAt}`;
      }
      return `${scope}::delete_source::${normMode}::${(normSourceId || normQuery).toLowerCase()}`;
    }
    return `${scope}::${toolName}::${stableSerializeArgs(rawArgs)}`;
  };

  const makeCtx = (skillName: string): SkillExecutionContext => ({
    db, blobStorage, modelRouter, ...(params.projectMirror ? { projectMirror: params.projectMirror } : {}), projectId, stage,
    emitStep: (label) => callbacks?.onStepProgress?.(label, skillName),
    emitTokenDelta: (delta) => callbacks?.onTokenDelta?.(delta),
  });

  const recordOutcome = (def: FieldNotesToolDefinition, dedupeKey: string, summary: string, mutated: boolean, result: Record<string, unknown>): ToolOutcome => {
    state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: mutated, ok: true, summary });
    const outcome: ToolOutcome = { ok: true, result };
    if (mutated) {
      const rec: CommittedWriteRecord = { toolName: def.name, skillName: def.skillName, dedupeKey, outcome };
      committedWrites.set(dedupeKey, rec);
      committedByTool.set(def.name, rec);
    }
    return outcome;
  };

  async function publishWorkspace(rawWs: StudioState, pageUpdate?: PageUpdateNotice | null, overrideStage?: StageId): Promise<StudioState> {
    let target = rawWs;
    if (overrideStage && target.stage !== overrideStage) {
      await db.update(schema.projects).set({ activeStage: overrideStage, updatedAt: new Date() }).where(eq(schema.projects.id, projectId));
      target = { ...target, stage: overrideStage };
    }
    const enriched = sanitizeWorkspaceSurface(await enrichWorkspaceNonSeedSlices(db, target));
    state.latestWorkspace = enriched;
    callbacks?.onStatePatch?.(enriched);
    if (pageUpdate) {
      const clean = { ...pageUpdate, summary: sanitizeResearcherSurfaceText(pageUpdate.summary) };
      state.latestPageUpdate = clean;
      callbacks?.onPageUpdate?.(clean);
    }
    return enriched;
  }

  function executeTool(toolName: string, rawArgs: Record<string, unknown> = {}): Promise<ToolOutcome> {
    if (signal?.aborted) return Promise.reject(new Error('Agent tool execution aborted.'));
    const def = FIELDNOTES_AGENT_TOOLS.find((t) => t.name === toolName);
    if (!def) {
      const error = `Unknown tool "${toolName}".`;
      return Promise.resolve({ ok: false, result: { error }, error });
    }
    if (toolName === 'delete_source' && (readOnlyTurn || !allowSourceDelete)) {
      const reason = 'delete_source requires an explicit user request to delete a whole source and is blocked in read-only or non-delete turns.';
      state.executedTools.push({ toolName, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: 'Blocked delete_source call.', error: reason });
      return Promise.resolve({
        ok: false,
        result: { ok: false, blocked: true, ...(readOnlyTurn ? { blockedReadOnlyTurn: true } : {}), toolName, reason, error: reason },
        error: reason,
      });
    }
    if ((toolName === 'delete_source' || toolName === 'restore_source') && params.sourceWrite !== undefined) {
      const target = params.sourceWrite;
      const value = (arg: unknown) => typeof arg === 'string' ? arg.trim() || null : null;
      const rawMode = rawArgs?.targetMode;
      const matchesSingle = (tMode: 'id' | 'title' | null, tId: string | null, tQuery: string | null): boolean => {
        if (tMode === 'id') {
          return value(rawArgs?.sourceId) === tId && !value(rawArgs?.query) && (rawMode == null || rawMode === 'id');
        }
        if (tMode === 'title') {
          return value(rawArgs?.query) === tQuery && !value(rawArgs?.sourceId) && (rawMode == null || rawMode === 'title');
        }
        return !value(rawArgs?.sourceId) && !value(rawArgs?.query) && rawMode == null;
      };
      const targetMatches = (() => {
        if (!target || target.tool !== toolName) return false;
        if (target.targetCandidates && target.targetCandidates.length > 0) {
          return target.targetCandidates.some((c) =>
            matchesSingle(
              c.targetMode,
              c.targetMode === 'id' ? c.targetValue : null,
              c.targetMode === 'title' ? c.targetValue : null,
            ),
          );
        }
        return matchesSingle(target.targetMode, target.sourceId, target.query);
      })();
      if (!targetMatches) {
        const error = 'This source action does not match the requested operation or target.';
        state.executedTools.push({ toolName, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
        return Promise.resolve({ ok: false, result: { blocked: true, error }, error });
      }
    }
    if (readOnlyTurn) {
      const asksWrite = toolName === 'run_epistemic_auditor' && rawArgs !== null && typeof rawArgs === 'object' && (rawArgs as { readOnly?: unknown }).readOnly === false;
      if (!READ_ONLY_TOOL_WHITELIST.has(toolName) || asksWrite) {
        const reason = readOnlyReason ?? 'Write operations are blocked during read-only, diagnostic, or negated turns.';
        const error = `Read-only turn blocked "${toolName}": ${reason}`;
        state.executedTools.push({ toolName, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: `Blocked write tool "${toolName}" in read-only turn.`, error });
        return Promise.resolve({ ok: false, result: { blockedReadOnlyTurn: true, toolName, reason, error }, error });
      }
    }
    const dedupeKey = dedupeKeyOf(toolName, rawArgs);
    if (!def.mutatesWorkspace) return runToolBody(def, rawArgs, dedupeKey);

    if ((toolName === 'restore_source' || toolName === 'delete_source') && params.sourceWrite?.tool === toolName) {
      const priorTool = committedByTool.get(toolName);
      if (priorTool) {
        return Promise.resolve({ ok: priorTool.outcome.ok, result: { ...priorTool.outcome.result, deduplicated: true } });
      }
    }
    const prior = committedWrites.get(dedupeKey);
    if (prior) return Promise.resolve({ ok: prior.outcome.ok, result: { ...prior.outcome.result, deduplicated: true } });
    const inFlight = inFlightWrites.get(dedupeKey);
    if (inFlight) return inFlight.then((s) => ({ ok: s.ok, result: { ...s.result, deduplicated: true }, ...(s.error ? { error: s.error } : {}) }));

    const prev = skillCategoryChains.get(def.skillName) ?? Promise.resolve();
    const exec = prev.catch(() => undefined).then(() => runToolBody(def, rawArgs, dedupeKey)).finally(() => {
      if (inFlightWrites.get(dedupeKey) === exec) inFlightWrites.delete(dedupeKey);
    });
    inFlightWrites.set(dedupeKey, exec);
    skillCategoryChains.set(def.skillName, exec.then(() => undefined, () => undefined));
    return exec;
  }

  type ToolHandler = (def: FieldNotesToolDefinition, rawArgs: Record<string, unknown>, dedupeKey: string, ctx: SkillExecutionContext) => Promise<ToolOutcome>;
  const handlers: Record<string, ToolHandler> = {
    async inspect_workspace(def, _raw, key) {
      callbacks?.onStepProgress?.('Inspecting live workspace & SKILL.md catalog…', def.skillName);
      const ws = await hydrateEnrichedWorkspace(db, projectId);
      const focused = ws.slices.filter((sl) => sl.focused);
      const graph = deriveKnowledgeGraph(ws, true);
      return recordOutcome(def, key, `Inspected workspace (${ws.sources.length} sources, ${focused.length}/${ws.slices.length} focused slices).`, false, {
        projectId, projectTitle: ws.projectTitle ?? ws.caseDossierTitle, activeStage: ws.stage, ontologyColdStart: Boolean(ws.ontologyColdStart),
        schemaVersion: ws.schemaVersion, activeLens: ws.activeLens,
        sources: ws.sources.map((s) => ({ id: s.id, title: s.title, modality: s.modality, included: s.included, meta: s.meta, summary: s.summary.slice(0, 200) })),
        sliceStats: { total: ws.slices.length, focused: focused.length },
        lenses: (ws.lenses ?? []).map((l) => ({ id: l.id, slug: l.slug ?? l.id, name: l.name, entityTypeCount: l.entityTypes.length, relationTypeCount: l.relationTypes.length })),
        graphStats: {
          nodeCount: graph.nodes.length, edgeCount: graph.edges.length,
          selectedGraphItemId: ws.selectedGraphItemId ?? null, evidenceGapCount: ws.latestArtifact?.evidenceGaps?.length ?? 0,
        },
        latestArtifactId: ws.latestArtifact?.id ?? null,
        skills: skillRegistry.listSkillMetadata().map((s) => ({ name: s.name, slot: s.slot, stage: s.stage, description: s.description })),
      });
    },
    async list_curated_slices(def, raw, key) {
      const args = ListCuratedSlicesArgsSchema.parse(raw);
      callbacks?.onStepProgress?.('Reading Stage 01 curated slices…', def.skillName);
      const ws = await hydrateEnrichedWorkspace(db, projectId);
      const titleMap = new Map(ws.sources.map((s) => [s.id, s.title]));
      const modMap = new Map(ws.sources.map((s) => [s.id, s.modality]));
      const kw = args.keyword?.trim().toLowerCase();
      const filtered = ws.slices.filter((sl) =>
        (!args.onlyFocused || sl.focused) &&
        (!args.modality || (modMap.get(sl.sourceId) ?? 'document') === args.modality) &&
        (!kw || `${sl.headline} ${sl.summary} ${sl.rawQuote ?? ''} ${sl.locator}`.toLowerCase().includes(kw)),
      );
      const slices = filtered.slice(0, args.limit ?? 15).map((sl) => ({
        id: sl.id, sourceId: sl.sourceId, sourceTitle: titleMap.get(sl.sourceId) ?? sl.sourceId,
        modality: modMap.get(sl.sourceId) ?? 'document', anchorKind: sl.anchorKind ?? 'paragraph',
        focused: sl.focused, locator: sl.locator, headline: sl.headline, summary: sl.summary.slice(0, 260), signals: sl.signals,
      }));
      return recordOutcome(def, key, `Listed ${slices.length} of ${filtered.length} matching slices.`, false, { totalMatched: filtered.length, slices });
    },
    async inspect_ontology_and_graph(def, _raw, key) {
      callbacks?.onStepProgress?.('Inspecting ontology schema & knowledge graph…', def.skillName);
      const ws = await hydrateEnrichedWorkspace(db, projectId);
      const graph = deriveKnowledgeGraph(ws, true);
      return recordOutcome(def, key, `Inspected ${ws.entityTypes.length} entity types, ${graph.nodes.length} nodes, ${graph.edges.length} edges.`, false, {
        activeLens: ws.activeLens, ontologyColdStart: Boolean(ws.ontologyColdStart),
        entityTypes: ws.entityTypes.map((et) => ({ id: et.id, name: et.name, color: et.color, description: et.description })),
        relationTypes: ws.relationTypes.map((rt) => ({ id: rt.id, name: rt.name, label: rt.label, fromTypeId: rt.fromTypeId, toTypeId: rt.toTypeId })),
        nodes: graph.nodes.slice(0, 30).map((n) => ({ id: n.id, name: n.name, entityTypeId: n.entityTypeId, mentionCount: n.mentions?.length ?? 0 })),
        edges: graph.edges.slice(0, 35).map((e) => ({
          id: e.id, fromNodeId: e.fromNodeId, toNodeId: e.toNodeId,
          relationTypeId: e.relationTypeId, edgeNature: e.edgeNature ?? 'observed', evidenceNote: e.evidenceNote.slice(0, 160),
        })),
        evidenceGaps: ws.latestArtifact?.evidenceGaps ?? [],
      });
    },
    async run_curation_scoper(def, raw, key, ctx) {
      const args = RunCurationScoperArgsSchema.parse(raw);
      const input = args.mode === 'reset_all'
        ? { prompt: null, explicitFilters: { mode: 'reset_all' as const }, persistMessage: false }
        : { prompt: args.instruction?.trim() || 'Focus relevant slices', persistMessage: false };
      const out = await skillRegistry.getSkill('curation-scoper').run(input, ctx);
      await publishWorkspace(out.workspace, out.pageUpdate, 'sources');
      if (out.assistantMessage.actions) state.collectedActions.push(...out.assistantMessage.actions);
      return recordOutcome(def, key, `Scoped Stage 01 slices (${out.focusedSliceCount}/${out.totalSliceCount} focused).`, true, {
        mode: out.mode, focusedSliceCount: out.focusedSliceCount, totalSliceCount: out.totalSliceCount,
        matchedSliceIds: out.matchedSliceIds.slice(0, 20), summary: out.pageUpdate.summary, replyText: out.assistantMessage.text,
      });
    },
    async switch_research_lens(def, raw, key) {
      const args = SwitchResearchLensArgsSchema.parse(raw);
      callbacks?.onStepProgress?.(`Switching active lens to "${args.lensIdOrSlug}"…`, def.skillName);
      const switched = await switchProjectLens(db, projectId, args.lensIdOrSlug);
      const targetStage: StageId = args.targetStage ?? 'ontology';
      const pageUpdate: PageUpdateNotice = { stage: targetStage, summary: `Switched active lens (${switched.elapsedMs.toFixed(1)} ms).` };
      await publishWorkspace(switched.workspace, pageUpdate, targetStage);
      return recordOutcome(def, key, `Switched active lens to "${args.lensIdOrSlug}".`, true, {
        activeLens: switched.workspace.activeLens, elapsedMs: switched.elapsedMs, summary: pageUpdate.summary,
      });
    },
    async run_ontology_architect(def, raw, key, ctx) {
      const args = RunOntologyArchitectArgsSchema.parse(raw);
      const out = await skillRegistry.getSkill('ontology-architect').run({
        mode: args.mode, prompt: args.instruction?.trim() || null, messageId: userMsgId ?? null,
        explicitEvolution: args.mode === 'evolve_dimension' && (args.entityName || args.relationName)
          ? {
              entityName: args.entityName ?? null, color: args.color ?? null, description: args.description ?? null,
              relationName: args.relationName ?? null, fromTypeId: args.fromTypeId ?? null, toTypeId: args.toTypeId ?? null,
            }
          : null,
      }, ctx);
      lastEntityTypeIds = args.mode === 'evolve_dimension' ? out.addedEntityTypeIds : out.unionEntityTypeIds;
      lastRelationTypeIds = args.mode === 'evolve_dimension' ? out.addedRelationTypeIds : out.unionRelationTypeIds;
      await publishWorkspace(out.workspace, out.pageUpdate, 'ontology');
      state.collectedActions.push(...out.actions);
      return recordOutcome(def, key, `Ontology v${out.schemaVersion} updated (${out.lenses.length} lenses).`, true, {
        mode: out.mode, schemaVersion: out.schemaVersion, activeLensId: out.activeLensId, lensNames: out.lenses.map((l) => l.name),
        addedEntityTypeIds: out.addedEntityTypeIds, addedRelationTypeIds: out.addedRelationTypeIds,
        unionEntityTypeIds: out.unionEntityTypeIds, unionRelationTypeIds: out.unionRelationTypeIds, replyText: out.replyText,
      });
    },
    async run_kg_extractor_resolver(def, raw, key, ctx) {
      const args = RunKgExtractorArgsSchema.parse(raw);
      const out = await skillRegistry.getSkill('kg-extractor-resolver').run({
        mode: args.mode ?? 'full', messageId: userMsgId ?? null,
        entityTypeIds: args.entityTypeIds?.length ? args.entityTypeIds : lastEntityTypeIds.length ? lastEntityTypeIds : null,
        relationTypeIds: args.relationTypeIds?.length ? args.relationTypeIds : lastRelationTypeIds.length ? lastRelationTypeIds : null,
      }, ctx);
      const meta = out as { retainedBaseline?: boolean; mutated?: boolean; outcomeStatus?: string };
      const didMutate = typeof meta.mutated === 'boolean' ? meta.mutated : !meta.retainedBaseline;
      const outcomeStatus = meta.outcomeStatus ?? (didMutate ? 'created_or_updated' : meta.retainedBaseline ? 'retained_base' : 'no_output');
      const retained = outcomeStatus === 'retained_base';
      await publishWorkspace(out.workspace, didMutate ? out.pageUpdate : undefined, didMutate ? 'studio' : undefined);
      state.collectedActions.push(...out.actions);
      const summary = didMutate
        ? `Extracted ${out.canonicalNodesCreated} nodes, ${out.observedTriplesInserted} triples.`
        : retained
          ? 'Retained existing knowledge graph baseline (no valid candidate batches).'
          : 'No valid extraction output produced on empty graph (no_output).';
      return recordOutcome(def, key, summary, didMutate, {
        mode: out.mode, mutated: didMutate, retainedBaseline: retained, outcomeStatus,
        canonicalNodesCreated: out.canonicalNodesCreated, mentionsInserted: out.mentionsInserted, observedTriplesInserted: out.observedTriplesInserted, replyText: out.replyText,
      });
    },
    async run_epistemic_auditor(def, raw, key, ctx) {
      const args = RunEpistemicAuditorArgsSchema.parse(raw);
      const ro = readOnlyTurn ? true : (args.readOnly ?? true);
      const out = await skillRegistry.getSkill('epistemic-auditor').run({
        prompt: args.instruction?.trim() || 'Audit epistemic tensions, hypotheses, and evidence gaps',
        focusItemId: args.focusItemId ?? null, messageId: userMsgId ?? null, readOnly: ro,
      }, ctx);
      await publishWorkspace(out.workspace, ro ? undefined : out.pageUpdate, ro ? undefined : 'studio');
      state.collectedActions.push(...out.actions);
      return recordOutcome(def, key, `Audited ${out.tensionsInferred} tensions, ${out.hypothesesInferred} hypotheses, ${out.evidenceGaps.length} gaps.`, !ro, {
        readOnly: ro, mutated: !ro, tensionsInferred: out.tensionsInferred, hypothesesInferred: out.hypothesesInferred,
        isolatedClaimNodeIds: out.isolatedClaimNodeIds, brokenChainNotes: out.brokenChainNotes, evidenceGaps: out.evidenceGaps, replyText: out.replyText,
      });
    },
    async run_graph_curator(def, raw, key, ctx) {
      const args = RunGraphCuratorArgsSchema.parse(raw);
      const out = await skillRegistry.getSkill('graph-curator').run({ prompt: args.instruction, selectedGraphItemId: args.selectedGraphItemId ?? null, messageId: userMsgId ?? null }, ctx);
      const applied = out.status === 'applied';
      await publishWorkspace(out.workspace, applied ? (out.pageUpdate ?? undefined) : undefined, applied ? 'studio' : undefined);
      state.collectedActions.push(...out.actions);
      return recordOutcome(def, key, applied ? `Applied ${out.appliedOverrides.length} graph override(s).` : 'Clarification needed for graph edit.', applied, {
        status: out.status, mutated: applied, appliedCount: out.appliedOverrides.length, clarificationQuestion: out.clarificationQuestion, replyText: out.replyText,
      });
    },
    async run_grounded_synthesizer(def, raw, key, ctx) {
      const args = RunGroundedSynthesizerArgsSchema.parse(raw);
      const out = await skillRegistry.getSkill('grounded-synthesizer').run({
        artifactKind: args.artifactKind as DeliverableKind, prompt: args.instruction,
        targetSectionIndex: args.targetSectionIndex ?? null, messageId: userMsgId ?? null,
      }, ctx);
      const meta = out as { mutated?: boolean; preservedBaseline?: boolean; synthesisOutcome?: string };
      const didMutate = typeof meta.mutated === 'boolean' ? meta.mutated : Boolean(out.artifactId && out.versionNo > 0 && !meta.preservedBaseline);
      const synthesisOutcome = meta.synthesisOutcome ?? (didMutate ? 'created_or_updated' : out.artifactId ? 'retained_base' : 'no_output');
      if (didMutate && out.artifactId && out.versionNo > 0) state.latestArtifact = { artifactId: out.artifactId, artifact: out.artifact, artifactMarkdown: out.artifactMarkdown };
      await publishWorkspace(out.workspace, didMutate ? out.pageUpdate : undefined, didMutate ? (stage === 'synthesis' ? 'synthesis' : 'studio') : undefined);
      state.collectedActions.push(...out.actions);
      const summary = didMutate
        ? `Synthesized ${args.artifactKind} deliverable (v${out.versionNo}).`
        : synthesisOutcome === 'retained_base'
          ? `Retained existing baseline for ${args.artifactKind} deliverable.`
          : `No deliverable saved for ${args.artifactKind} request.`;
      return recordOutcome(def, key, summary, didMutate, {
        artifactId: out.artifactId, title: out.artifact.title, versionNo: out.versionNo, sectionCount: out.artifact.sections.length, mutated: didMutate, synthesisOutcome, replyText: out.replyText,
      });
    },
    async ingest_preset_source(def, raw, key) {
      const args = IngestPresetSourceArgsSchema.parse(raw);
      callbacks?.onStepProgress?.(`Ingesting preset ${args.presetId}…`, def.skillName);
      const res = await ingestCase04Preset(db, projectId, args.presetId, { stayOnStage: Boolean(args.stayOnStage) });
      const pageUpdate: PageUpdateNotice = {
        stage: args.stayOnStage ? 'studio' : 'sources',
        summary: res.alreadyIngested ? `Preset ${args.presetId} already active.` : `Ingested preset ${args.presetId}.`,
      };
      await publishWorkspace(res.workspace, res.alreadyIngested ? undefined : pageUpdate);
      return recordOutcome(def, key, pageUpdate.summary, !res.alreadyIngested, {
        presetId: args.presetId, alreadyIngested: res.alreadyIngested,
        sourceCount: res.workspace.sources.length, sliceCount: res.workspace.slices.length,
      });
    },
    async find_duplicate_sources(def, _raw, key) {
      callbacks?.onStepProgress?.('Scanning active Stage 01 sources for duplicates…', def.skillName);
      const scan = await findDuplicateSourceGroupsInProject(db, blobStorage, projectId);
      const groups = scan.duplicateGroups.map((g) => ({
        ...g,
        suspected: Boolean(g.suspected ?? g.matchKind === 'title_filename'),
      }));
      const confirmedCount = groups.filter((g) => !g.suspected).length;
      const suspectedCount = groups.filter((g) => g.suspected).length;
      const summary = groups.length === 0
        ? `Scanned ${scan.totalActiveSources} active source(s): no duplicates found.`
        : `Found ${groups.length} duplicate group(s) (${confirmedCount} confirmed content match, ${suspectedCount} suspected title/filename without verified original hash) across ${scan.totalActiveSources} active source(s). Suspected groups must not be auto-deleted in batch.`;
      return recordOutcome(def, key, summary, false, {
        totalActiveSources: scan.totalActiveSources,
        duplicateSourceCount: scan.duplicateSourceCount,
        confirmedCount,
        suspectedCount,
        duplicateGroups: groups,
        note: suspectedCount > 0
          ? 'Groups with suspected=true (title_filename) have no verified original file SHA-256 hash and must NOT be batch-deleted automatically.'
          : undefined,
        summary,
      });
    },
    async delete_source(def, raw, key) {
      const args = DeleteSourceArgsSchema.parse(raw);
      const reqId = args.sourceId?.trim() || '';
      const reqQuery = args.query?.trim() || '';
      const mode = args.targetMode ?? (reqId ? 'id' : reqQuery ? 'title' : null);
      if (!mode || (mode === 'id' && !reqId) || (mode === 'title' && !reqQuery)) {
        const error = 'Specify sourceId or exact title.';
        state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
        return { ok: false, result: { ok: false, ambiguous: true, error }, error };
      }
      const ws = await hydrateEnrichedWorkspace(db, projectId);
      const active = ws.sources;
      let target: (typeof active)[number] | null = null;
      const boundCandidates =
        params.sourceWrite?.tool === 'delete_source' &&
        params.sourceWrite.targetCandidates &&
        params.sourceWrite.targetCandidates.length > 0
          ? params.sourceWrite.targetCandidates
          : null;
      if (boundCandidates) {
        const matches = matchSourcesByTargetCandidates(active, boundCandidates);
        if (matches.length === 0) {
          const label = reqId || reqQuery || boundCandidates[0]!.targetValue;
          const error = `Active source "${label}" was not found.`;
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, notFound: true, error }, error };
        }
        if (matches.length > 1) {
          const candidates = matches.map((m) => ({ id: m.id, title: m.title, filename: m.filename }));
          const error = 'Ambiguous source target; wrap the exact title in quotes or specify the exact source ID.';
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, ambiguous: true, candidates, error }, error };
        }
        if (params.sourceWrite?.resolvedSourceId && matches[0]!.id !== params.sourceWrite.resolvedSourceId) {
          const error = 'Resolved target changed concurrently.';
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, blocked: true, error }, error };
        }
        target = matches[0]!;
      } else if (mode === 'id') {
        target = active.find((s) => s.id === reqId) ?? active.find((s) => s.id.toLowerCase() === reqId.toLowerCase()) ?? null;
        if (!target) {
          const error = `Active source "${reqId}" was not found.`;
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, notFound: true, error }, error };
        }
        if (params.sourceWrite?.tool === 'delete_source' && params.sourceWrite.resolvedSourceId && target.id !== params.sourceWrite.resolvedSourceId) {
          const error = 'Resolved target changed concurrently.';
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, blocked: true, error }, error };
        }
      } else {
        const ql = reqQuery.toLowerCase();
        const matches = active.filter((s) => s.title.trim().toLowerCase() === ql);
        if (matches.length === 0) {
          const error = `No active source had exact title "${reqQuery}".`;
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, notFound: true, error }, error };
        }
        if (matches.length > 1) {
          const candidates = matches.map((m) => ({ id: m.id, title: m.title, filename: m.filename }));
          const error = `Title "${reqQuery}" matched ${matches.length} active sources. Specify an exact sourceId.`;
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, ambiguous: true, candidates, error }, error };
        }
        if (params.sourceWrite?.tool === 'delete_source' && params.sourceWrite.resolvedSourceId && matches[0]!.id !== params.sourceWrite.resolvedSourceId) {
          const error = 'Resolved target changed concurrently.';
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, blocked: true, error }, error };
        }
        target = matches[0]!;
      }
      callbacks?.onStepProgress?.(`Moving source "${target.title}" to trash…`, def.skillName);
      const res = await softDeleteSourceInDb(db, projectId, target.id);
      await params.projectMirror?.removeSourceBestEffort(projectId, res.sourceId);
      const isZh = /[\u4e00-\u9fff]/.test(res.title);
      const summary = isZh
        ? `已将「${res.title}」（${res.sourceId}）移至回收站：隐藏 ${res.sliceCount} 条摘录，${res.orphanNodeCount} 个关联实体节点和 ${res.orphanEdgeCount} 条关系已同步隐藏。`
        : `Moved "${res.title}" (${res.sourceId}) to trash: hid ${res.sliceCount} excerpt(s), ${res.orphanNodeCount} orphan node(s), and ${res.orphanEdgeCount} orphan edge(s).`;
      const pageUpdate: PageUpdateNotice = { stage: 'sources', summary };
      await publishWorkspace(res.workspace, pageUpdate, 'sources');
      state.collectedActions.push({
        id: `act-restore-source-${res.sourceId}`,
        label: isZh ? `撤销删除「${res.title}」` : `Undo delete "${res.title}"`,
        actionType: 'restore_source',
        payload: `${res.sourceId}::${res.deletedAt}`,
      });
      return recordOutcome(def, key, summary, true, {
        sourceId: res.sourceId, title: res.title, sliceCount: res.sliceCount,
        orphanNodeCount: res.orphanNodeCount, orphanEdgeCount: res.orphanEdgeCount,
        deletedAt: res.deletedAt, summary, replyText: summary,
      });
    },
    async restore_source(def, raw, key) {
      const args = RestoreSourceArgsSchema.parse(raw);
      const rawId = args.sourceId?.trim() || '';
      const sepIdx = rawId.indexOf('::');
      const actualSourceId = (sepIdx >= 0 ? rawId.slice(0, sepIdx) : rawId).trim() || null;
      const chipDeletedAt = sepIdx >= 0 ? rawId.slice(sepIdx + 2).trim() || null : null;
      const expectedDeletedAt = args.expectedDeletedAt?.trim() || chipDeletedAt || null;
      const reqQuery = args.query?.trim() || null;
      const mode = args.targetMode ?? (actualSourceId ? 'id' : reqQuery ? 'title' : null);
      callbacks?.onStepProgress?.(
        mode === 'id' && actualSourceId
          ? `Restoring source "${actualSourceId}" from trash…`
          : mode === 'title' && reqQuery
            ? `Restoring source titled "${reqQuery}" from trash…`
            : 'Restoring most recently deleted source from trash…',
        def.skillName,
      );
      const boundRestoreCandidates =
        params.sourceWrite?.tool === 'restore_source' &&
        params.sourceWrite.targetCandidates &&
        params.sourceWrite.targetCandidates.length > 0
          ? params.sourceWrite.targetCandidates
          : null;
      if (params.sourceWrite?.tool === 'restore_source' && params.sourceWrite.resolvedSourceId) {
        const trashed = await listTrashedSourcesInDb(db, projectId);
        const expectedId = params.sourceWrite.resolvedSourceId;
        const singleCandidates = boundRestoreCandidates ?? (
          mode === 'id' && actualSourceId
            ? [{ targetMode: 'id' as const, targetValue: actualSourceId }]
            : mode === 'title' && reqQuery
              ? [{ targetMode: 'title' as const, targetValue: reqQuery }]
              : null
        );
        if (singleCandidates) {
          const matches = matchSourcesByTargetCandidates(trashed, singleCandidates);
          if (matches.length === 0) {
            const error = `Trashed source "${reqQuery ?? actualSourceId ?? singleCandidates[0]!.targetValue}" was not found.`;
            state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
            return { ok: false, result: { ok: false, notFound: true, error }, error };
          }
          if (matches.length > 1) {
            const candidates = matches.map((r) => ({ id: r.id, title: r.title, filename: r.filename, deletedAt: r.deletedAt }));
            const error = 'Ambiguous source target; wrap the exact title in quotes or specify the exact source ID.';
            state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
            return { ok: false, result: { ok: false, ambiguous: true, candidates, error }, error };
          }
          if (matches[0]!.id !== expectedId) {
            const error = 'Resolved target changed concurrently.';
            state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
            return { ok: false, result: { ok: false, blocked: true, error }, error };
          }
        } else if (trashed.length > 0 && trashed[0]!.id !== expectedId) {
          const error = 'Resolved target changed concurrently.';
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: error, error });
          return { ok: false, result: { ok: false, blocked: true, error }, error };
        }
      }
      let res;
      try {
        res = await restoreSourceInDb(db, projectId, mode === 'id' ? actualSourceId : null, {
          query: mode === 'title' ? reqQuery : null,
          targetMode: mode,
          targetCandidates: boundRestoreCandidates,
          expectedDeletedAt,
        });
      } catch (err) {
        if (err instanceof SourceNotFoundError) {
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: err.message, error: err.message });
          return { ok: false, result: { ok: false, notFound: true, error: err.message }, error: err.message };
        }
        if (err instanceof SourceNotTrashedError) {
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: err.message, error: err.message });
          return { ok: false, result: { ok: false, alreadyActive: true, sourceId: err.sourceId, error: err.message }, error: err.message };
        }
        if (err instanceof SourceRestoreAmbiguousError) {
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: err.message, error: err.message });
          return { ok: false, result: { ok: false, ambiguous: true, candidates: err.candidates, error: err.message }, error: err.message };
        }
        if (err instanceof SourceRestoreBatchMismatchError) {
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: err.message, error: err.message });
          return { ok: false, result: { ok: false, staleUndoToken: true, sourceId: err.sourceId, error: err.message }, error: err.message };
        }
        if (err instanceof TrashEmptyError) {
          state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: err.message, error: err.message });
          return { ok: false, result: { ok: false, trashEmpty: true, error: err.message }, error: err.message };
        }
        throw err;
      }
      await params.projectMirror?.syncSourceBestEffort(projectId, res.sourceId);
      const isZh = /[\u4e00-\u9fff]/.test(res.title);
      const summary = isZh
        ? `已恢复「${res.title}」（${res.sourceId}）：恢复 ${res.sliceCount} 条摘录、${res.restoredNodeCount} 个关联实体节点和 ${res.restoredEdgeCount} 条关系。`
        : `Restored "${res.title}" (${res.sourceId}): restored ${res.sliceCount} excerpt(s), ${res.restoredNodeCount} node(s), and ${res.restoredEdgeCount} edge(s).`;
      const pageUpdate: PageUpdateNotice = { stage: 'sources', summary };
      await publishWorkspace(res.workspace, pageUpdate, 'sources');
      return recordOutcome(def, key, summary, true, {
        sourceId: res.sourceId, title: res.title, sliceCount: res.sliceCount,
        restoredNodeCount: res.restoredNodeCount, restoredEdgeCount: res.restoredEdgeCount,
        summary, replyText: summary,
      });
    },
    async navigate_stage(def, raw, key) {
      const args = NavigateStageArgsSchema.parse(raw);
      callbacks?.onStepProgress?.(`Projecting workspace view -> ${args.stage}…`, def.skillName);
      const filter: GraphCanvasFilter | null | undefined =
        args.graphFilter === 'all' ? null
          : args.graphFilter === 'tension_hypothesis' ? { kind: 'edgeNature', nature: 'hypothesis' }
            : args.graphFilter === 'confirmed' ? { kind: 'edgeNature', nature: 'observed' } : undefined;
      await updateProjectStageAndUi(db, projectId, args.stage, filter !== undefined ? { graphCanvasFilter: filter } : {});
      const pageUpdate: PageUpdateNotice = { stage: args.stage, summary: `Switched view to ${args.stage}.` };
      await publishWorkspace(await hydrateEnrichedWorkspace(db, projectId), pageUpdate);
      return recordOutcome(def, key, pageUpdate.summary, true, { stage: args.stage, summary: pageUpdate.summary });
    },
  };

  async function runToolBody(def: FieldNotesToolDefinition, rawArgs: Record<string, unknown>, dedupeKey: string): Promise<ToolOutcome> {
    if (!state.executedSkills.includes(def.skillName)) state.executedSkills.push(def.skillName);
    try {
      const handler = handlers[def.name];
      if (!handler) {
        const error = `Unhandled tool "${def.name}".`;
        return { ok: false, result: { error }, error };
      }
      return await handler(def, rawArgs, dedupeKey, makeCtx(def.skillName));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.executedTools.push({ toolName: def.name, skillName: def.skillName, mutatesWorkspace: false, ok: false, summary: `Tool ${def.name} failed`, error: msg });
      return { ok: false, result: { error: msg }, error: msg };
    }
  }

  return {
    tools: exposedTools, state, executeTool, readOnlyTurn, readOnlyReason,
    hasCommittedWrite: (toolName?: string) => (toolName ? committedByTool.has(toolName) : committedWrites.size > 0),
    getCommittedWrite: (toolName: string) => committedByTool.get(toolName) ?? null,
    hasExecutedTool: (toolName: string) => state.executedTools.some((t) => t.toolName === toolName && t.ok),
  };
}

export type SkillToolDispatcher = ReturnType<typeof createSkillToolDispatcher>;

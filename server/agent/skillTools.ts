import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentActionChip, DeliverableKind, GeneratedArtifact, GraphCanvasFilter, PageUpdateNotice, StageId, StudioState } from '../../src/domain/apiTypes';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import { ingestCase04Preset, switchProjectLens } from '../db/workspaceHydrator';
import { enrichWorkspaceNonSeedSlices, hydrateEnrichedWorkspace } from '../routes/projects';
import type { SkillRegistry } from '../skills/registry';
import { zodToStrictJsonSchema, type ModelRouterInterface, type SkillExecutionContext } from '../skills/types';
import { sanitizeResearcherSurfaceText, sanitizeWorkspaceSurface } from '../harness/surfaceSanitizer';
import type { BlobStorageAdapter } from '../storage/blobStorage';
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
  projectId: string; stage?: StageId; userMsgId?: string | null; readOnlyTurn?: boolean; readOnlyReason?: string | null;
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

export const READ_ONLY_TOOL_WHITELIST = new Set(['inspect_workspace', 'list_curated_slices', 'inspect_ontology_and_graph', 'run_epistemic_auditor']);

type ToolOutcome = { ok: boolean; result: Record<string, unknown>; error?: string };

function stableSerializeArgs(value: unknown): string {
  if (value == null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerializeArgs).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableSerializeArgs(obj[k])}`).join(',')}}`;
}

export function createSkillToolDispatcher(params: CreateToolDispatcherParams) {
  const { db, blobStorage, modelRouter, skillRegistry, projectId, stage, userMsgId, readOnlyTurn = false, readOnlyReason = null, signal, callbacks } = params;
  const state: ToolDispatcherState = { executedTools: [], executedSkills: [], latestWorkspace: null, latestPageUpdate: null, latestArtifact: null, collectedActions: [] };

  let lastEntityTypeIds: string[] = [];
  let lastRelationTypeIds: string[] = [];
  const committedWrites = new Map<string, CommittedWriteRecord>();
  const committedByTool = new Map<string, CommittedWriteRecord>();
  const inFlightWrites = new Map<string, Promise<ToolOutcome>>();
  const skillCategoryChains = new Map<string, Promise<unknown>>();

  const exposedTools: ReadonlyArray<FieldNotesToolDefinition> = readOnlyTurn
    ? FIELDNOTES_AGENT_TOOLS.filter((t) => READ_ONLY_TOOL_WHITELIST.has(t.name)).map((t) =>
        t.name === 'run_epistemic_auditor' ? { ...t, mutatesWorkspace: false, annotations: READ_ONLY_ANNOTATIONS } : t,
      )
    : FIELDNOTES_AGENT_TOOLS;

  const dedupeKeyOf = (toolName: string, rawArgs: Record<string, unknown>): string => {
    const scope = userMsgId ?? projectId;
    return toolName === 'run_grounded_synthesizer'
      ? `${scope}::run_grounded_synthesizer::${String(rawArgs.artifactKind ?? 'custom')}::${String(rawArgs.targetSectionIndex ?? 'full')}`
      : `${scope}::${toolName}::${stableSerializeArgs(rawArgs)}`;
  };

  const makeCtx = (skillName: string): SkillExecutionContext => ({
    db, blobStorage, modelRouter, projectId, stage,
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

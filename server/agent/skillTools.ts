import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type {
  AgentActionChip,
  DeliverableKind,
  GeneratedArtifact,
  GraphCanvasFilter,
  PageUpdateNotice,
  StageId,
  StudioState,
} from '../../src/domain/apiTypes';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import type { ProjectUiStateJson } from '../db/schema';
import { ingestCase04Preset, switchProjectLens } from '../db/workspaceHydrator';
import { enrichWorkspaceNonSeedSlices, hydrateEnrichedWorkspace } from '../routes/projects';
import type { SkillRegistry } from '../skills/registry';
import {
  zodToStrictJsonSchema,
  type ModelRouterInterface,
  type SkillExecutionContext,
} from '../skills/types';
import {
  sanitizeResearcherSurfaceText,
  sanitizeWorkspaceSurface,
} from '../harness/surfaceSanitizer';
import type { BlobStorageAdapter } from '../storage/blobStorage';

export interface FieldNotesToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface FieldNotesToolDefinition {
  name: string;
  description: string;
  skillName: string;
  mutatesWorkspace: boolean;
  annotations: FieldNotesToolAnnotations;
  inputZodSchema: z.ZodType<Record<string, unknown>>;
  jsonSchema: Record<string, unknown>;
}

export interface ExecutedToolRecord {
  toolName: string;
  skillName: string;
  mutatesWorkspace: boolean;
  ok: boolean;
  summary: string;
  error?: string;
}

export interface CommittedWriteRecord {
  toolName: string;
  skillName: string;
  dedupeKey: string;
  outcome: { ok: boolean; result: Record<string, unknown> };
}

export interface SkillToolDispatcherCallbacks {
  onStepProgress?: (stepLabel: string, skill: string) => void;
  onStatePatch?: (workspace: StudioState) => void;
  onPageUpdate?: (pageUpdate: PageUpdateNotice) => void;
  onTokenDelta?: (delta: string) => void;
}

export interface CreateToolDispatcherParams {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ModelRouterInterface;
  skillRegistry: SkillRegistry;
  projectId: string;
  stage?: StageId;
  userMsgId?: string | null;
  readOnlyTurn?: boolean;
  readOnlyReason?: string | null;
  signal?: AbortSignal;
  callbacks?: SkillToolDispatcherCallbacks;
}

const EmptyObjSchema = z.object({});

const ListCuratedSlicesArgsSchema = z.object({
  modality: z.enum(['document', 'audio', 'video', 'image', 'text']).nullable().optional(),
  onlyFocused: z.boolean().nullable().optional(),
  keyword: z.string().nullable().optional(),
  limit: z.number().int().min(1).max(30).nullable().optional(),
});

const RunCurationScoperArgsSchema = z.object({
  mode: z.enum(['nl_query', 'reset_all']),
  instruction: z.string().nullable().optional(),
});

const SwitchResearchLensArgsSchema = z.object({
  lensIdOrSlug: z.string(),
  targetStage: z.enum(['ontology', 'studio']).nullable().optional(),
});

const RunOntologyArchitectArgsSchema = z.object({
  mode: z.enum(['induce_lenses', 'evolve_dimension']),
  instruction: z.string().nullable().optional(),
  entityName: z.string().nullable().optional(),
  color: z.enum(['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest']).nullable().optional(),
  description: z.string().nullable().optional(),
  relationName: z.string().nullable().optional(),
  fromTypeId: z.string().nullable().optional(),
  toTypeId: z.string().nullable().optional(),
});

const RunKgExtractorArgsSchema = z.object({
  mode: z.enum(['full', 'incremental']).nullable().optional(),
  entityTypeIds: z.array(z.string()).nullable().optional(),
  relationTypeIds: z.array(z.string()).nullable().optional(),
});

const RunEpistemicAuditorArgsSchema = z.object({
  instruction: z.string().nullable().optional(),
  focusItemId: z.string().nullable().optional(),
  readOnly: z.boolean().nullable().optional(),
});

const RunGraphCuratorArgsSchema = z.object({
  instruction: z.string(),
  selectedGraphItemId: z.string().nullable().optional(),
});

const RunGroundedSynthesizerArgsSchema = z.object({
  artifactKind: z.enum(['framework', 'design', 'contradictions', 'timeline', 'custom']),
  instruction: z.string(),
  targetSectionIndex: z.number().int().min(0).nullable().optional(),
});

const IngestPresetSourceArgsSchema = z.object({
  presetId: z.enum(['PRESET-IMG-RELAY', 'PRESET-PDF-SENSOR']),
  stayOnStage: z.boolean().nullable().optional(),
});

const NavigateStageArgsSchema = z.object({
  stage: z.enum(['sources', 'ontology', 'studio', 'synthesis']),
  graphFilter: z.enum(['all', 'tension_hypothesis', 'confirmed']).nullable().optional(),
});

function toToolJsonSchema(schemaDef: z.ZodType): Record<string, unknown> {
  // Build standard draft-2020-12 JSON schema cleanly compatible with MCP, Gemini FunctionDeclaration, and OpenAI tools
  const strict = zodToStrictJsonSchema(schemaDef);
  return {
    type: 'object',
    properties: (strict.properties as Record<string, unknown>) ?? {},
    required: Array.isArray(strict.required) ? strict.required : [],
    additionalProperties: false,
  };
}

export const FIELDNOTES_AGENT_TOOLS: ReadonlyArray<FieldNotesToolDefinition> = [
  {
    name: 'inspect_workspace',
    description:
      'Read-only inspection of current project stage, sources, focused/total slice counts, ontology lenses, knowledge graph totals, latest artifact, and registered FieldNotes SKILL.md capabilities. Call this first during planning/discussion or before chaining skills.',
    skillName: 'workspace-inspector',
    mutatesWorkspace: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputZodSchema: EmptyObjSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(EmptyObjSchema),
  },
  {
    name: 'list_curated_slices',
    description:
      'Read-only search over Stage 01 curated evidence slices. Filter by modality (document/audio/video/image/text), onlyFocused, or keyword.',
    skillName: 'multimodal-slicer',
    mutatesWorkspace: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputZodSchema: ListCuratedSlicesArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(ListCuratedSlicesArgsSchema),
  },
  {
    name: 'inspect_ontology_and_graph',
    description:
      'Read-only inspection of the active ontology lens, entity types, relation types, canonical KG nodes, edges (observed/tension/hypothesis), and evidence gaps.',
    skillName: 'ontology-architect',
    mutatesWorkspace: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputZodSchema: EmptyObjSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(EmptyObjSchema),
  },
  {
    name: 'run_curation_scoper',
    description:
      'Stage 01 Skill (curation-scoper): Scope/filter focused field slices by modality, theme, source, keywords, or semantic meaning, or restore all slices ("reset_all"). Mutates workspace focused slice set.',
    skillName: 'curation-scoper',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputZodSchema: RunCurationScoperArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(RunCurationScoperArgsSchema),
  },
  {
    name: 'switch_research_lens',
    description:
      'Deterministically switch the active 02 Ontology / 03 Graph research lens projection by ID or slug without re-running extraction.',
    skillName: 'ontology-architect',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputZodSchema: SwitchResearchLensArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(SwitchResearchLensArgsSchema),
  },
  {
    name: 'run_ontology_architect',
    description:
      'Stage 02 Skill (ontology-architect): Either induce 3 complementary research lenses ("induce_lenses") over focused Stage 01 slices, or evolve the schema ("evolve_dimension") with a custom entity/relation dimension. Requires focused slices (Curate-First gate). Pair with run_kg_extractor_resolver and run_epistemic_auditor after inducing/evolving.',
    skillName: 'ontology-architect',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputZodSchema: RunOntologyArchitectArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(RunOntologyArchitectArgsSchema),
  },
  {
    name: 'run_kg_extractor_resolver',
    description:
      'Stage 02->03 Skill (kg-extractor-resolver): Extract grounded canonical nodes, mentions, and observed triples from focused slices under the shared ontology pool ("full" or "incremental").',
    skillName: 'kg-extractor-resolver',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputZodSchema: RunKgExtractorArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(RunKgExtractorArgsSchema),
  },
  {
    name: 'run_epistemic_auditor',
    description:
      'Stage 03 Skill (epistemic-auditor): Audit cross-source contradictions, causal hypotheses, isolated claims, and missing field evidence gaps. Defaults to readOnly=true; pass readOnly=false only when persisting newly inferred tensions/hypotheses after graph builds.',
    skillName: 'epistemic-auditor',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputZodSchema: RunEpistemicAuditorArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(RunEpistemicAuditorArgsSchema),
  },
  {
    name: 'run_graph_curator',
    description:
      'Stage 03 Skill (graph-curator): Govern the Knowledge Graph by recording user_graph_overrides (merge nodes, rename, retype, confirm hypothesis, delete node/edge, add edge).',
    skillName: 'graph-curator',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputZodSchema: RunGraphCuratorArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(RunGraphCuratorArgsSchema),
  },
  {
    name: 'run_grounded_synthesizer',
    description:
      'Stage 03 / Stage 04 Skill (grounded-synthesizer): Draft or rewrite a citation-verified Markdown deliverable (executive report, status survey, bid assessment, framework, design brief, contradictions, timeline, or custom synthesis) grounded strictly in workspace nodes/edges.',
    skillName: 'grounded-synthesizer',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputZodSchema: RunGroundedSynthesizerArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(RunGroundedSynthesizerArgsSchema),
  },
  {
    name: 'ingest_preset_source',
    description:
      'Stage 01 Skill (multimodal-slicer preset): Ingest a staged Case #04 field preset (PRESET-IMG-RELAY or PRESET-PDF-SENSOR) into the workspace.',
    skillName: 'multimodal-slicer',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputZodSchema: IngestPresetSourceArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(IngestPresetSourceArgsSchema),
  },
  {
    name: 'navigate_stage',
    description:
      'Navigate frontend display stage ("sources", "ontology", "studio", or "synthesis") and optionally filter the Stage 03 Graph canvas ("all", "tension_hypothesis", "confirmed").',
    skillName: 'workspace-projector',
    mutatesWorkspace: true,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputZodSchema: NavigateStageArgsSchema as unknown as z.ZodType<Record<string, unknown>>,
    jsonSchema: toToolJsonSchema(NavigateStageArgsSchema),
  },
];

export const READ_ONLY_TOOL_WHITELIST = new Set([
  'inspect_workspace',
  'list_curated_slices',
  'inspect_ontology_and_graph',
  'run_epistemic_auditor',
]);

export interface ToolDispatcherState {
  executedTools: ExecutedToolRecord[];
  executedSkills: string[];
  latestWorkspace: StudioState | null;
  latestPageUpdate: PageUpdateNotice | null;
  latestArtifact: {
    artifactId: string;
    artifact: GeneratedArtifact;
    artifactMarkdown: string;
  } | null;
  collectedActions: AgentActionChip[];
}

export function createSkillToolDispatcher(params: CreateToolDispatcherParams) {
  const {
    db,
    blobStorage,
    modelRouter,
    skillRegistry,
    projectId,
    stage,
    userMsgId,
    readOnlyTurn = false,
    readOnlyReason = null,
    signal,
    callbacks,
  } = params;

  const state: ToolDispatcherState = {
    executedTools: [],
    executedSkills: [],
    latestWorkspace: null,
    latestPageUpdate: null,
    latestArtifact: null,
    collectedActions: [],
  };

  let lastEntityTypeIds: string[] = [];
  let lastRelationTypeIds: string[] = [];
  const committedWrites = new Map<string, CommittedWriteRecord>();
  const committedByTool = new Map<string, CommittedWriteRecord>();
  const inFlightWrites = new Map<
    string,
    Promise<{ ok: boolean; result: Record<string, unknown>; error?: string }>
  >();
  const skillCategoryChains = new Map<string, Promise<unknown>>();

  const exposedTools: ReadonlyArray<FieldNotesToolDefinition> = readOnlyTurn
    ? FIELDNOTES_AGENT_TOOLS.filter((t) => READ_ONLY_TOOL_WHITELIST.has(t.name)).map((t) =>
        t.name === 'run_epistemic_auditor'
          ? {
              ...t,
              mutatesWorkspace: false,
              annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            }
          : t,
      )
    : FIELDNOTES_AGENT_TOOLS;

  const stableSerializeArgs = (value: unknown): string => {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((v) => stableSerializeArgs(v)).join(',')}]`;
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerializeArgs(obj[k])}`).join(',')}}`;
  };

  const buildWriteDedupeKey = (toolName: string, rawArgs: Record<string, unknown>): string => {
    const turnScope = userMsgId ?? projectId;
    if (toolName === 'run_grounded_synthesizer') {
      const kind = String(rawArgs.artifactKind ?? 'custom');
      const secIdx = rawArgs.targetSectionIndex ?? 'full';
      return `${turnScope}::run_grounded_synthesizer::${kind}::${String(secIdx)}`;
    }
    return `${turnScope}::${toolName}::${stableSerializeArgs(rawArgs)}`;
  };

  const recordCommittedWrite = (
    toolName: string,
    skillName: string,
    dedupeKey: string,
    outcome: { ok: boolean; result: Record<string, unknown> },
  ) => {
    const rec: CommittedWriteRecord = { toolName, skillName, dedupeKey, outcome };
    committedWrites.set(dedupeKey, rec);
    committedByTool.set(toolName, rec);
  };

  const recordSkill = (skillName: string) => {
    if (!state.executedSkills.includes(skillName)) {
      state.executedSkills.push(skillName);
    }
  };

  const makeSkillCtx = (skillName: string): SkillExecutionContext => ({
    db,
    blobStorage,
    modelRouter,
    projectId,
    stage,
    emitStep: (stepLabel: string) => callbacks?.onStepProgress?.(stepLabel, skillName),
    emitTokenDelta: (delta: string) => callbacks?.onTokenDelta?.(delta),
  });

  async function publishWorkspace(
    rawWs: StudioState,
    pageUpdate?: PageUpdateNotice | null,
    overrideStage?: StageId,
  ): Promise<StudioState> {
    let targetWs = rawWs;
    if (overrideStage && targetWs.stage !== overrideStage) {
      await db
        .update(schema.projects)
        .set({ activeStage: overrideStage, updatedAt: new Date() })
        .where(eq(schema.projects.id, projectId));
      targetWs = { ...targetWs, stage: overrideStage };
    }
    const enriched = sanitizeWorkspaceSurface(
      await enrichWorkspaceNonSeedSlices(db, targetWs),
    );
    state.latestWorkspace = enriched;
    callbacks?.onStatePatch?.(enriched);
    if (pageUpdate) {
      const sanitizedPageUpdate: PageUpdateNotice = {
        ...pageUpdate,
        summary: sanitizeResearcherSurfaceText(pageUpdate.summary),
      };
      state.latestPageUpdate = sanitizedPageUpdate;
      callbacks?.onPageUpdate?.(sanitizedPageUpdate);
    }
    return enriched;
  }

  function executeTool(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
  ): Promise<{ ok: boolean; result: Record<string, unknown>; error?: string }> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Agent tool execution aborted.'));
    }

    const def = FIELDNOTES_AGENT_TOOLS.find((t) => t.name === toolName);
    if (!def) {
      return Promise.resolve({
        ok: false,
        result: { error: `Unknown tool "${toolName}".` },
        error: `Unknown tool "${toolName}".`,
      });
    }

    if (readOnlyTurn) {
      const isAllowedTool = READ_ONLY_TOOL_WHITELIST.has(toolName);
      const asksForWriteAudit =
        toolName === 'run_epistemic_auditor' &&
        rawArgs !== null &&
        typeof rawArgs === 'object' &&
        (rawArgs as { readOnly?: unknown }).readOnly === false;
      if (!isAllowedTool || asksForWriteAudit) {
        const blockReason =
          readOnlyReason ??
          'Write operations are blocked during read-only, diagnostic, or negated turns.';
        const blockError = `Read-only turn blocked "${toolName}": ${blockReason}`;
        state.executedTools.push({
          toolName,
          skillName: def.skillName,
          mutatesWorkspace: false,
          ok: false,
          summary: `Blocked write tool "${toolName}" in read-only turn.`,
          error: blockError,
        });
        return Promise.resolve({
          ok: false,
          result: {
            blockedReadOnlyTurn: true,
            toolName,
            reason: blockReason,
            error: blockError,
          },
          error: blockError,
        });
      }
    }

    const dedupeKey = buildWriteDedupeKey(toolName, rawArgs);
    if (def.mutatesWorkspace) {
      const priorWrite = committedWrites.get(dedupeKey);
      if (priorWrite) {
        return Promise.resolve({
          ok: priorWrite.outcome.ok,
          result: {
            ...priorWrite.outcome.result,
            deduplicated: true,
          },
        });
      }

      const activePromise = inFlightWrites.get(dedupeKey);
      if (activePromise) {
        return activePromise.then((shared) => ({
          ok: shared.ok,
          result: {
            ...shared.result,
            deduplicated: true,
          },
          ...(shared.error ? { error: shared.error } : {}),
        }));
      }

      const categoryKey = def.skillName;
      const prevChain = skillCategoryChains.get(categoryKey) ?? Promise.resolve();
      const execPromise = prevChain
        .catch(() => undefined)
        .then(() => runToolBody(toolName, rawArgs, def, dedupeKey))
        .finally(() => {
          if (inFlightWrites.get(dedupeKey) === execPromise) {
            inFlightWrites.delete(dedupeKey);
          }
        });

      inFlightWrites.set(dedupeKey, execPromise);
      skillCategoryChains.set(
        categoryKey,
        execPromise.then(
          () => undefined,
          () => undefined,
        ),
      );
      return execPromise;
    }

    return runToolBody(toolName, rawArgs, def, dedupeKey);
  }

  async function runToolBody(
    toolName: string,
    rawArgs: Record<string, unknown>,
    def: FieldNotesToolDefinition,
    dedupeKey: string,
  ): Promise<{ ok: boolean; result: Record<string, unknown>; error?: string }> {
    recordSkill(def.skillName);

    try {
      switch (toolName) {
        case 'inspect_workspace': {
          callbacks?.onStepProgress?.('Inspecting live workspace & SKILL.md catalog…', def.skillName);
          const ws = await hydrateEnrichedWorkspace(db, projectId);
          const focused = ws.slices.filter((sl) => sl.focused);
          const graph = deriveKnowledgeGraph(ws, true);
          const skillCatalog = skillRegistry.listSkillMetadata().map((s) => ({
            name: s.name,
            slot: s.slot,
            stage: s.stage,
            description: s.description,
          }));
          const payload = {
            projectId,
            projectTitle: ws.projectTitle ?? ws.caseDossierTitle,
            activeStage: ws.stage,
            ontologyColdStart: Boolean(ws.ontologyColdStart),
            schemaVersion: ws.schemaVersion,
            activeLens: ws.activeLens,
            sources: ws.sources.map((s) => ({
              id: s.id,
              title: s.title,
              modality: s.modality,
              included: s.included,
              meta: s.meta,
              summary: s.summary.slice(0, 200),
            })),
            sliceStats: {
              total: ws.slices.length,
              focused: focused.length,
            },
            lenses: (ws.lenses ?? []).map((l) => ({
              id: l.id,
              slug: l.slug ?? l.id,
              name: l.name,
              entityTypeCount: l.entityTypes.length,
              relationTypeCount: l.relationTypes.length,
            })),
            graphStats: {
              nodeCount: graph.nodes.length,
              edgeCount: graph.edges.length,
              selectedGraphItemId: ws.selectedGraphItemId ?? null,
              evidenceGapCount: ws.latestArtifact?.evidenceGaps?.length ?? 0,
            },
            latestArtifactId: ws.latestArtifact?.id ?? null,
            skills: skillCatalog,
          };
          state.executedTools.push({
            toolName,
            skillName: def.skillName,
            mutatesWorkspace: false,
            ok: true,
            summary: `Inspected workspace (${ws.sources.length} sources, ${focused.length}/${ws.slices.length} focused slices).`,
          });
          return { ok: true, result: payload };
        }

        case 'list_curated_slices': {
          const args = ListCuratedSlicesArgsSchema.parse(rawArgs);
          callbacks?.onStepProgress?.('Reading Stage 01 curated slices…', def.skillName);
          const ws = await hydrateEnrichedWorkspace(db, projectId);
          const sourceTitleMap = new Map(ws.sources.map((s) => [s.id, s.title]));
          const sourceModMap = new Map(ws.sources.map((s) => [s.id, s.modality]));
          let list = ws.slices;
          if (args.onlyFocused) {
            list = list.filter((sl) => sl.focused);
          }
          if (args.modality) {
            list = list.filter(
              (sl) => (sourceModMap.get(sl.sourceId) ?? 'document') === args.modality,
            );
          }
          if (args.keyword && args.keyword.trim()) {
            const kw = args.keyword.trim().toLowerCase();
            list = list.filter((sl) =>
              `${sl.headline} ${sl.summary} ${sl.rawQuote ?? ''} ${sl.locator}`
                .toLowerCase()
                .includes(kw),
            );
          }
          const capped = list.slice(0, args.limit ?? 15).map((sl) => ({
            id: sl.id,
            sourceId: sl.sourceId,
            sourceTitle: sourceTitleMap.get(sl.sourceId) ?? sl.sourceId,
            modality: sourceModMap.get(sl.sourceId) ?? 'document',
            anchorKind: sl.anchorKind ?? 'paragraph',
            focused: sl.focused,
            locator: sl.locator,
            headline: sl.headline,
            summary: sl.summary.slice(0, 260),
            signals: sl.signals,
          }));
          state.executedTools.push({
            toolName,
            skillName: def.skillName,
            mutatesWorkspace: false,
            ok: true,
            summary: `Listed ${capped.length} of ${list.length} matching slices.`,
          });
          return { ok: true, result: { totalMatched: list.length, slices: capped } };
        }

        case 'inspect_ontology_and_graph': {
          callbacks?.onStepProgress?.('Inspecting ontology schema & knowledge graph…', def.skillName);
          const ws = await hydrateEnrichedWorkspace(db, projectId);
          const graph = deriveKnowledgeGraph(ws, true);
          state.executedTools.push({
            toolName,
            skillName: def.skillName,
            mutatesWorkspace: false,
            ok: true,
            summary: `Inspected ${ws.entityTypes.length} entity types, ${graph.nodes.length} nodes, ${graph.edges.length} edges.`,
          });
          return {
            ok: true,
            result: {
              activeLens: ws.activeLens,
              ontologyColdStart: Boolean(ws.ontologyColdStart),
              entityTypes: ws.entityTypes.map((et) => ({
                id: et.id,
                name: et.name,
                color: et.color,
                description: et.description,
              })),
              relationTypes: ws.relationTypes.map((rt) => ({
                id: rt.id,
                name: rt.name,
                label: rt.label,
                fromTypeId: rt.fromTypeId,
                toTypeId: rt.toTypeId,
              })),
              nodes: graph.nodes.slice(0, 30).map((n) => ({
                id: n.id,
                name: n.name,
                entityTypeId: n.entityTypeId,
                mentionCount: n.mentions?.length ?? 0,
              })),
              edges: graph.edges.slice(0, 35).map((e) => ({
                id: e.id,
                fromNodeId: e.fromNodeId,
                toNodeId: e.toNodeId,
                relationTypeId: e.relationTypeId,
                edgeNature: e.edgeNature ?? 'observed',
                evidenceNote: e.evidenceNote.slice(0, 160),
              })),
              evidenceGaps: ws.latestArtifact?.evidenceGaps ?? [],
            },
          };
        }

        case 'run_curation_scoper': {
          const args = RunCurationScoperArgsSchema.parse(rawArgs);
          const scoper = skillRegistry.getSkill('curation-scoper');
          const out = await scoper.run(
            args.mode === 'reset_all'
              ? { prompt: null, explicitFilters: { mode: 'reset_all' }, persistMessage: false }
              : { prompt: args.instruction?.trim() || 'Focus relevant slices', persistMessage: false },
            makeSkillCtx('curation-scoper'),
          );
          await publishWorkspace(out.workspace, out.pageUpdate, 'sources');
          if (out.assistantMessage.actions) {
            state.collectedActions.push(...out.assistantMessage.actions);
          }
          state.executedTools.push({
            toolName,
            skillName: 'curation-scoper',
            mutatesWorkspace: true,
            ok: true,
            summary: `Scoped Stage 01 slices (${out.focusedSliceCount}/${out.totalSliceCount} focused).`,
          });
          const outcome = {
            ok: true,
            result: {
              mode: out.mode,
              focusedSliceCount: out.focusedSliceCount,
              totalSliceCount: out.totalSliceCount,
              matchedSliceIds: out.matchedSliceIds.slice(0, 20),
              summary: out.pageUpdate.summary,
              replyText: out.assistantMessage.text,
            },
          };
          recordCommittedWrite(toolName, 'curation-scoper', dedupeKey, outcome);
          return outcome;
        }

        case 'switch_research_lens': {
          const args = SwitchResearchLensArgsSchema.parse(rawArgs);
          callbacks?.onStepProgress?.(`Switching active lens to "${args.lensIdOrSlug}"…`, 'ontology-architect');
          const switched = await switchProjectLens(db, projectId, args.lensIdOrSlug);
          const targetStage: StageId = args.targetStage ?? 'ontology';
          const pageUpdate: PageUpdateNotice = {
            stage: targetStage,
            summary: `Switched active lens (${switched.elapsedMs.toFixed(1)} ms).`,
          };
          await publishWorkspace(switched.workspace, pageUpdate, targetStage);
          state.executedTools.push({
            toolName,
            skillName: 'ontology-architect',
            mutatesWorkspace: true,
            ok: true,
            summary: `Switched active lens to "${args.lensIdOrSlug}".`,
          });
          const outcome = {
            ok: true,
            result: {
              activeLens: switched.workspace.activeLens,
              elapsedMs: switched.elapsedMs,
              summary: pageUpdate.summary,
            },
          };
          recordCommittedWrite(toolName, 'ontology-architect', dedupeKey, outcome);
          return outcome;
        }

        case 'run_ontology_architect': {
          const args = RunOntologyArchitectArgsSchema.parse(rawArgs);
          const sk3 = skillRegistry.getSkill('ontology-architect');
          const out = await sk3.run(
            {
              mode: args.mode,
              prompt: args.instruction?.trim() || null,
              explicitEvolution:
                args.mode === 'evolve_dimension' && (args.entityName || args.relationName)
                  ? {
                      entityName: args.entityName ?? null,
                      color: args.color ?? null,
                      description: args.description ?? null,
                      relationName: args.relationName ?? null,
                      fromTypeId: args.fromTypeId ?? null,
                      toTypeId: args.toTypeId ?? null,
                    }
                  : null,
              messageId: userMsgId ?? null,
            },
            makeSkillCtx('ontology-architect'),
          );
          lastEntityTypeIds =
            args.mode === 'evolve_dimension' ? out.addedEntityTypeIds : out.unionEntityTypeIds;
          lastRelationTypeIds =
            args.mode === 'evolve_dimension' ? out.addedRelationTypeIds : out.unionRelationTypeIds;
          await publishWorkspace(out.workspace, out.pageUpdate, 'ontology');
          state.collectedActions.push(...out.actions);
          state.executedTools.push({
            toolName,
            skillName: 'ontology-architect',
            mutatesWorkspace: true,
            ok: true,
            summary: `Ontology v${out.schemaVersion} updated (${out.lenses.length} lenses).`,
          });
          const outcome = {
            ok: true,
            result: {
              mode: out.mode,
              schemaVersion: out.schemaVersion,
              activeLensId: out.activeLensId,
              lensNames: out.lenses.map((l) => l.name),
              addedEntityTypeIds: out.addedEntityTypeIds,
              addedRelationTypeIds: out.addedRelationTypeIds,
              unionEntityTypeIds: out.unionEntityTypeIds,
              unionRelationTypeIds: out.unionRelationTypeIds,
              replyText: out.replyText,
            },
          };
          recordCommittedWrite(toolName, 'ontology-architect', dedupeKey, outcome);
          return outcome;
        }

        case 'run_kg_extractor_resolver': {
          const args = RunKgExtractorArgsSchema.parse(rawArgs);
          const sk4 = skillRegistry.getSkill('kg-extractor-resolver');
          const out = await sk4.run(
            {
              mode: args.mode ?? 'full',
              entityTypeIds:
                args.entityTypeIds && args.entityTypeIds.length > 0
                  ? args.entityTypeIds
                  : lastEntityTypeIds.length > 0
                    ? lastEntityTypeIds
                    : null,
              relationTypeIds:
                args.relationTypeIds && args.relationTypeIds.length > 0
                  ? args.relationTypeIds
                  : lastRelationTypeIds.length > 0
                    ? lastRelationTypeIds
                    : null,
              messageId: userMsgId ?? null,
            },
            makeSkillCtx('kg-extractor-resolver'),
          );
          const retainedBaseline = Boolean(
            (out as { retainedBaseline?: boolean }).retainedBaseline,
          );
          const didMutate =
            typeof (out as { mutated?: boolean }).mutated === 'boolean'
              ? Boolean((out as { mutated?: boolean }).mutated)
              : !retainedBaseline;
          const outcomeStatus =
            (out as { outcomeStatus?: string }).outcomeStatus ??
            (didMutate ? 'created_or_updated' : retainedBaseline ? 'retained_base' : 'no_output');
          const effectiveRetainedBaseline = outcomeStatus === 'retained_base';
          await publishWorkspace(
            out.workspace,
            didMutate ? out.pageUpdate : undefined,
            didMutate ? 'studio' : undefined,
          );
          state.collectedActions.push(...out.actions);
          state.executedTools.push({
            toolName,
            skillName: 'kg-extractor-resolver',
            mutatesWorkspace: didMutate,
            ok: true,
            summary: didMutate
              ? `Extracted ${out.canonicalNodesCreated} nodes, ${out.observedTriplesInserted} triples.`
              : effectiveRetainedBaseline
                ? 'Retained existing knowledge graph baseline (no valid candidate batches).'
                : 'No valid extraction output produced on empty graph (no_output).',
          });
          const outcome = {
            ok: true,
            result: {
              mode: out.mode,
              mutated: didMutate,
              retainedBaseline: effectiveRetainedBaseline,
              outcomeStatus,
              canonicalNodesCreated: out.canonicalNodesCreated,
              mentionsInserted: out.mentionsInserted,
              observedTriplesInserted: out.observedTriplesInserted,
              replyText: out.replyText,
            },
          };
          if (didMutate) {
            recordCommittedWrite(toolName, 'kg-extractor-resolver', dedupeKey, outcome);
          }
          return outcome;
        }

        case 'run_epistemic_auditor': {
          const args = RunEpistemicAuditorArgsSchema.parse(rawArgs);
          const effectiveReadOnly = readOnlyTurn ? true : (args.readOnly ?? true);
          const sk5 = skillRegistry.getSkill('epistemic-auditor');
          const out = await sk5.run(
            {
              prompt: args.instruction?.trim() || 'Audit epistemic tensions, hypotheses, and evidence gaps',
              focusItemId: args.focusItemId ?? null,
              messageId: userMsgId ?? null,
              readOnly: effectiveReadOnly,
            },
            makeSkillCtx('epistemic-auditor'),
          );
          await publishWorkspace(
            out.workspace,
            effectiveReadOnly ? undefined : out.pageUpdate,
            effectiveReadOnly ? undefined : 'studio',
          );
          state.collectedActions.push(...out.actions);
          state.executedTools.push({
            toolName,
            skillName: 'epistemic-auditor',
            mutatesWorkspace: !effectiveReadOnly,
            ok: true,
            summary: `Audited ${out.tensionsInferred} tensions, ${out.hypothesesInferred} hypotheses, ${out.evidenceGaps.length} gaps.`,
          });
          const outcome = {
            ok: true,
            result: {
              readOnly: effectiveReadOnly,
              mutated: !effectiveReadOnly,
              tensionsInferred: out.tensionsInferred,
              hypothesesInferred: out.hypothesesInferred,
              isolatedClaimNodeIds: out.isolatedClaimNodeIds,
              brokenChainNotes: out.brokenChainNotes,
              evidenceGaps: out.evidenceGaps,
              replyText: out.replyText,
            },
          };
          if (!effectiveReadOnly) {
            recordCommittedWrite(toolName, 'epistemic-auditor', dedupeKey, outcome);
          }
          return outcome;
        }

        case 'run_graph_curator': {
          const args = RunGraphCuratorArgsSchema.parse(rawArgs);
          const sk6 = skillRegistry.getSkill('graph-curator');
          const out = await sk6.run(
            {
              prompt: args.instruction,
              selectedGraphItemId: args.selectedGraphItemId ?? null,
              messageId: userMsgId ?? null,
            },
            makeSkillCtx('graph-curator'),
          );
          const didApply = out.status === 'applied';
          await publishWorkspace(
            out.workspace,
            didApply ? (out.pageUpdate ?? undefined) : undefined,
            didApply ? 'studio' : undefined,
          );
          state.collectedActions.push(...out.actions);
          state.executedTools.push({
            toolName,
            skillName: 'graph-curator',
            mutatesWorkspace: didApply,
            ok: true,
            summary: didApply
              ? `Applied ${out.appliedOverrides.length} graph override(s).`
              : 'Clarification needed for graph edit.',
          });
          const outcome = {
            ok: true,
            result: {
              status: out.status,
              mutated: didApply,
              appliedCount: out.appliedOverrides.length,
              clarificationQuestion: out.clarificationQuestion,
              replyText: out.replyText,
            },
          };
          if (didApply) {
            recordCommittedWrite(toolName, 'graph-curator', dedupeKey, outcome);
          }
          return outcome;
        }

        case 'run_grounded_synthesizer': {
          const args = RunGroundedSynthesizerArgsSchema.parse(rawArgs);
          const sk7 = skillRegistry.getSkill('grounded-synthesizer');
          const out = await sk7.run(
            {
              artifactKind: args.artifactKind as DeliverableKind,
              prompt: args.instruction,
              targetSectionIndex: args.targetSectionIndex ?? null,
              messageId: userMsgId ?? null,
            },
            makeSkillCtx('grounded-synthesizer'),
          );
          const didMutate =
            typeof (out as { mutated?: boolean }).mutated === 'boolean'
              ? Boolean((out as { mutated?: boolean }).mutated)
              : Boolean(
                  out.artifactId &&
                    out.versionNo > 0 &&
                    !(out as { preservedBaseline?: boolean }).preservedBaseline,
                );
          const synthesisOutcome =
            (out as { synthesisOutcome?: string }).synthesisOutcome ??
            (didMutate
              ? 'created_or_updated'
              : out.artifactId
                ? 'retained_base'
                : 'no_output');
          if (didMutate && out.artifactId && out.versionNo > 0) {
            state.latestArtifact = {
              artifactId: out.artifactId,
              artifact: out.artifact,
              artifactMarkdown: out.artifactMarkdown,
            };
          }
          await publishWorkspace(
            out.workspace,
            didMutate ? out.pageUpdate : undefined,
            didMutate ? (stage === 'synthesis' ? 'synthesis' : 'studio') : undefined,
          );
          state.collectedActions.push(...out.actions);
          state.executedTools.push({
            toolName,
            skillName: 'grounded-synthesizer',
            mutatesWorkspace: didMutate,
            ok: true,
            summary: didMutate
              ? `Synthesized ${args.artifactKind} deliverable (v${out.versionNo}).`
              : synthesisOutcome === 'retained_base'
                ? `Retained existing baseline for ${args.artifactKind} deliverable.`
                : `No deliverable saved for ${args.artifactKind} request.`,
          });
          const outcome = {
            ok: true,
            result: {
              artifactId: out.artifactId,
              title: out.artifact.title,
              versionNo: out.versionNo,
              sectionCount: out.artifact.sections.length,
              mutated: didMutate,
              synthesisOutcome,
              replyText: out.replyText,
            },
          };
          if (didMutate) {
            recordCommittedWrite(toolName, 'grounded-synthesizer', dedupeKey, outcome);
          }
          return outcome;
        }

        case 'ingest_preset_source': {
          const args = IngestPresetSourceArgsSchema.parse(rawArgs);
          callbacks?.onStepProgress?.(`Ingesting preset ${args.presetId}…`, 'multimodal-slicer');
          const res = await ingestCase04Preset(db, projectId, args.presetId, {
            stayOnStage: Boolean(args.stayOnStage),
          });
          const pageUpdate: PageUpdateNotice = {
            stage: args.stayOnStage ? 'studio' : 'sources',
            summary: res.alreadyIngested
              ? `Preset ${args.presetId} already active.`
              : `Ingested preset ${args.presetId}.`,
          };
          await publishWorkspace(res.workspace, res.alreadyIngested ? undefined : pageUpdate);
          state.executedTools.push({
            toolName,
            skillName: 'multimodal-slicer',
            mutatesWorkspace: !res.alreadyIngested,
            ok: true,
            summary: pageUpdate.summary,
          });
          const outcome = {
            ok: true,
            result: {
              presetId: args.presetId,
              alreadyIngested: res.alreadyIngested,
              sourceCount: res.workspace.sources.length,
              sliceCount: res.workspace.slices.length,
            },
          };
          if (!res.alreadyIngested) {
            recordCommittedWrite(toolName, 'multimodal-slicer', dedupeKey, outcome);
          }
          return outcome;
        }

        case 'navigate_stage': {
          const args = NavigateStageArgsSchema.parse(rawArgs);
          callbacks?.onStepProgress?.(`Projecting workspace view -> ${args.stage}…`, 'workspace-projector');
          const projRows = await db
            .select({ uiStateJson: schema.projects.uiStateJson })
            .from(schema.projects)
            .where(eq(schema.projects.id, projectId))
            .limit(1);
          const prevUi: ProjectUiStateJson =
            projRows[0]?.uiStateJson && typeof projRows[0].uiStateJson === 'object'
              ? { ...projRows[0].uiStateJson }
              : {};
          const mappedGraphFilter: GraphCanvasFilter | null | undefined =
            args.graphFilter === 'all'
              ? null
              : args.graphFilter === 'tension_hypothesis'
                ? { kind: 'edgeNature', nature: 'hypothesis' }
                : args.graphFilter === 'confirmed'
                  ? { kind: 'edgeNature', nature: 'observed' }
                  : undefined;
          await db
            .update(schema.projects)
            .set({
              activeStage: args.stage,
              uiStateJson: {
                ...prevUi,
                ...(mappedGraphFilter !== undefined
                  ? { graphCanvasFilter: mappedGraphFilter }
                  : {}),
              },
              updatedAt: new Date(),
            })
            .where(eq(schema.projects.id, projectId));
          const patched = await hydrateEnrichedWorkspace(db, projectId);
          const pageUpdate: PageUpdateNotice = {
            stage: args.stage,
            summary: `Switched view to ${args.stage}.`,
          };
          await publishWorkspace(patched, pageUpdate);
          state.executedTools.push({
            toolName,
            skillName: 'workspace-projector',
            mutatesWorkspace: true,
            ok: true,
            summary: pageUpdate.summary,
          });
          const outcome = { ok: true, result: { stage: args.stage, summary: pageUpdate.summary } };
          recordCommittedWrite(toolName, 'workspace-projector', dedupeKey, outcome);
          return outcome;
        }

        default:
          return {
            ok: false,
            result: { error: `Unhandled tool "${toolName}".` },
            error: `Unhandled tool "${toolName}".`,
          };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.executedTools.push({
        toolName,
        skillName: def.skillName,
        mutatesWorkspace: false,
        ok: false,
        summary: `Tool ${toolName} failed`,
        error: msg,
      });
      return { ok: false, result: { error: msg }, error: msg };
    }
  }

  return {
    tools: exposedTools,
    state,
    executeTool,
    readOnlyTurn,
    readOnlyReason,
    hasCommittedWrite: (toolName?: string) =>
      toolName ? committedByTool.has(toolName) : committedWrites.size > 0,
    getCommittedWrite: (toolName: string) => committedByTool.get(toolName) ?? null,
    hasExecutedTool: (toolName: string) =>
      state.executedTools.some((t) => t.toolName === toolName && t.ok),
  };
}

export type SkillToolDispatcher = ReturnType<typeof createSkillToolDispatcher>;

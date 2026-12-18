import crypto from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type {
  ArtifactSection,
  DeliverableKind,
  EdgeNature,
  EntityColorKey,
  EvidenceGapAction,
  GraphCanvasFilter,
  PageUpdateNotice,
  SourceAnchorKind,
  SourceModality,
  StageId,
  StudioState,
  UserGraphOverrideKind,
} from '../../src/domain/apiTypes';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import type { ProjectUiStateJson } from '../db/schema';
import {
  activateProject,
  createBlankProject,
  getActiveProjectId,
  listProjects,
  recordUserGraphOverride,
  switchProjectLens,
} from '../db/workspaceHydrator';
import type { WorkspaceEventBus } from '../events/workspaceBus';
import { enrichWorkspaceNonSeedSlices, hydrateEnrichedWorkspace } from '../routes/projects';
import { zodToStrictJsonSchema } from '../skills/types';

export interface HostMcpToolDefinition {
  name: string;
  description: string;
  mutatesWorkspace: boolean;
  inputSchema: Record<string, unknown>;
}

import { canUserAccessProject } from '../auth/cloudAuth';

export interface HostMcpDispatcherParams {
  db: AppDatabase;
  eventBus?: WorkspaceEventBus;
  viewerOrigin: string;
  ppStructureUrl?: string | null;
  authUser?: { uid: string; email?: string | null } | null;
}

function toJsonSchema(def: z.ZodType): Record<string, unknown> {
  const strict = zodToStrictJsonSchema(def);
  return {
    type: 'object',
    properties: (strict.properties as Record<string, unknown>) ?? {},
    required: Array.isArray(strict.required) ? strict.required : [],
    additionalProperties: false,
  };
}

function mintId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || `item-${crypto.randomBytes(2).toString('hex')}`;
}

function computeLatticeCoords(index: number): { x: number; y: number } {
  const cols = 5;
  const col = index % cols;
  const row = Math.floor(index / cols);
  const x = Math.min(860, Math.max(80, 120 + col * 175 + (row % 2 === 1 ? 42 : 0)));
  const y = Math.min(440, Math.max(70, 95 + row * 120));
  return { x, y };
}

const EmptySchema = z.object({});

const ProjectScopedSchema = z.object({
  projectId: z.string().nullable().optional(),
});

const CreateProjectArgsSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(1000).nullable().optional(),
  activate: z.boolean().nullable().optional(),
});

const AddSourceAndSlicesArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  title: z.string().min(1).max(200),
  filename: z.string().max(240).nullable().optional(),
  modality: z.enum(['document', 'audio', 'image', 'video']).nullable().optional(),
  summary: z.string().max(2000).nullable().optional(),
  dateRecorded: z.string().max(80).nullable().optional(),
  themes: z
    .array(
      z.object({
        slug: z.string().min(1).max(80),
        label: z.string().min(1).max(120),
        takeaway: z.string().max(240).nullable().optional(),
        description: z.string().max(500).nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
  slices: z
    .array(
      z.object({
        locator: z.string().min(1).max(160),
        anchorKind: z
          .enum([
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
          ])
          .nullable()
          .optional(),
        pageNo: z.number().int().min(1).nullable().optional(),
        headline: z.string().min(1).max(240),
        summary: z.string().min(1).max(1500),
        rawQuote: z.string().max(3000).nullable().optional(),
        epistemicBoundary: z.string().max(500).nullable().optional(),
        signals: z.array(z.string().max(80)).nullable().optional(),
        themeSlugs: z.array(z.string().max(80)).nullable().optional(),
        focused: z.boolean().nullable().optional(),
        startSec: z.number().min(0).nullable().optional(),
        endSec: z.number().min(0).nullable().optional(),
        bbox: z
          .object({
            x: z.number().min(0).max(100),
            y: z.number().min(0).max(100),
            w: z.number().min(0).max(100),
            h: z.number().min(0).max(100),
          })
          .nullable()
          .optional(),
        markdownTable: z.string().max(8000).nullable().optional(),
        latex: z.string().max(2000).nullable().optional(),
      }),
    )
    .min(1)
    .max(60),
});

const ScopeSlicesArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  mode: z.enum(['focus_only', 'include', 'exclude', 'focus_all', 'keyword']),
  sliceIds: z.array(z.string()).nullable().optional(),
  keyword: z.string().nullable().optional(),
  modality: z.enum(['document', 'audio', 'image', 'video']).nullable().optional(),
});

const SaveOntologyLensesArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  replaceExisting: z.boolean().nullable().optional(),
  activeLensSlug: z.string().nullable().optional(),
  entityTypes: z
    .array(
      z.object({
        id: z.string().nullable().optional(),
        name: z.string().min(1).max(100),
        color: z.enum(['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest']),
        description: z.string().max(600).nullable().optional(),
        examples: z.string().max(400).nullable().optional(),
      }),
    )
    .min(1)
    .max(30),
  relationTypes: z
    .array(
      z.object({
        id: z.string().nullable().optional(),
        name: z.string().min(1).max(100),
        label: z.string().min(1).max(100),
        fromTypeNameOrId: z.string().min(1).max(100),
        toTypeNameOrId: z.string().min(1).max(100),
        description: z.string().max(600).nullable().optional(),
        isSymmetric: z.boolean().nullable().optional(),
      }),
    )
    .min(1)
    .max(40),
  lenses: z
    .array(
      z.object({
        slug: z.string().min(1).max(80),
        name: z.string().min(1).max(120),
        shortLabel: z.string().min(1).max(40),
        tagline: z.string().max(200).nullable().optional(),
        description: z.string().max(600).nullable().optional(),
        entityTypeNamesOrIds: z.array(z.string()).min(1),
        relationTypeNamesOrIds: z.array(z.string()).min(1),
      }),
    )
    .min(1)
    .max(6),
});

const SwitchLensArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  lensIdOrSlug: z.string().min(1),
  stage: z.enum(['ontology', 'studio']).nullable().optional(),
});

const UpsertKnowledgeGraphArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  nodes: z
    .array(
      z.object({
        id: z.string().nullable().optional(),
        canonicalName: z.string().min(1).max(160),
        entityTypeIdOrName: z.string().min(1).max(120),
        aliases: z.array(z.string().max(120)).nullable().optional(),
        description: z.string().max(800).nullable().optional(),
        layoutX: z.number().min(20).max(920).nullable().optional(),
        layoutY: z.number().min(20).max(480).nullable().optional(),
      }),
    )
    .max(100)
    .nullable()
    .optional(),
  mentions: z
    .array(
      z.object({
        nodeIdOrName: z.string().min(1).max(160),
        sliceId: z.string().min(1),
        excerpt: z.string().min(1).max(1200),
        rationale: z.string().max(600).nullable().optional(),
        confidence: z.number().min(0).max(1).nullable().optional(),
      }),
    )
    .max(200)
    .nullable()
    .optional(),
  triples: z
    .array(
      z.object({
        id: z.string().nullable().optional(),
        fromNodeIdOrName: z.string().min(1).max(160),
        relationTypeIdOrName: z.string().min(1).max(120),
        toNodeIdOrName: z.string().min(1).max(160),
        edgeNature: z.enum(['observed', 'tension', 'hypothesis']).nullable().optional(),
        evidenceNote: z.string().min(1).max(1500),
        judgmentReason: z.string().max(600).nullable().optional(),
        sliceIds: z.array(z.string()).min(1).max(20),
        confidence: z.number().min(0).max(1).nullable().optional(),
      }),
    )
    .max(150)
    .nullable()
    .optional(),
});

const ApplyGraphOverrideArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  overrideKind: z.enum([
    'merge_node',
    'rename_node',
    'retype_node',
    'delete_node',
    'delete_edge',
    'set_edge_nature',
    'add_edge',
  ]),
  targetNodeId: z.string().nullable().optional(),
  mergedIntoNodeId: z.string().nullable().optional(),
  targetEdgeId: z.string().nullable().optional(),
  fromNodeId: z.string().nullable().optional(),
  relationTypeId: z.string().nullable().optional(),
  toNodeId: z.string().nullable().optional(),
  newName: z.string().nullable().optional(),
  newEntityTypeId: z.string().nullable().optional(),
  edgeNature: z.enum(['observed', 'tension', 'hypothesis']).nullable().optional(),
  evidenceNote: z.string().nullable().optional(),
  sliceIds: z.array(z.string()).nullable().optional(),
  reason: z.string().max(600).nullable().optional(),
});

const SaveArtifactArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  kind: z.enum(['framework', 'design', 'contradictions', 'timeline', 'custom']),
  title: z.string().min(1).max(220),
  subtitle: z.string().max(400).nullable().optional(),
  sections: z
    .array(
      z.object({
        heading: z.string().min(1).max(180),
        takeaway: z.string().min(1).max(400),
        body: z.string().min(1).max(8000),
        citedNodeIds: z.array(z.string()).nullable().optional(),
        citedEdgeIds: z.array(z.string()).nullable().optional(),
      }),
    )
    .min(1)
    .max(20),
  evidenceGaps: z
    .array(
      z.object({
        label: z.string().min(1).max(180),
        detail: z.string().min(1).max(600),
        actionType: z.enum(['ingest_preset', 'open_add_source', 'review_lead']).nullable().optional(),
        payload: z.string().nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
});

const NavigateViewerArgsSchema = z.object({
  projectId: z.string().nullable().optional(),
  stage: z.enum(['sources', 'ontology', 'studio', 'synthesis']),
  selectedGraphItemId: z.string().nullable().optional(),
  highlightedSliceId: z.string().nullable().optional(),
  graphFilter: z.enum(['all', 'observed', 'hypothesis']).nullable().optional(),
  summary: z.string().max(240).nullable().optional(),
});

export const HOST_PLUGIN_MCP_TOOLS: ReadonlyArray<HostMcpToolDefinition> = [
  {
    name: 'fieldnotes_list_projects',
    description:
      'List all FieldNotes research projects with source/slice/node/edge counts and the active browser viewer URL. Zero-LLM deterministic call.',
    mutatesWorkspace: false,
    inputSchema: toJsonSchema(EmptySchema),
  },
  {
    name: 'fieldnotes_create_project',
    description:
      'Create a new blank FieldNotes research project and optionally activate it in the browser viewer. Zero-LLM deterministic call.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(CreateProjectArgsSchema),
  },
  {
    name: 'fieldnotes_get_workspace',
    description:
      'Inspect the active (or specified) project workspace: sources, curated slices (with focus flags), themes, ontology lenses, entity/relation types, canonical KG nodes, edges (observed/tension/hypothesis), latest deliverable, and local PP-Structure service URL.',
    mutatesWorkspace: false,
    inputSchema: toJsonSchema(ProjectScopedSchema),
  },
  {
    name: 'fieldnotes_add_source_and_slices',
    description:
      'Stage 01 (Curate): Persist a field source (document/audio/image/video metadata or local PP-Structure parsed output) together with granular evidence slices, recurring cues/signals, and dynamic project themes. Broadcasts live to the browser viewer.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(AddSourceAndSlicesArgsSchema),
  },
  {
    name: 'fieldnotes_scope_slices',
    description:
      'Stage 01 (Curate): Focus, include, exclude, keyword-filter, or restore all evidence slices deterministically without calling an external LLM.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(ScopeSlicesArgsSchema),
  },
  {
    name: 'fieldnotes_save_ontology_lenses',
    description:
      'Stage 02 (Ontology): Persist host-agent-induced or evolved entity types, relation types, and complementary research lenses. Respects the Curate-First gate (requires >=1 focused slice). Broadcasts live to 02 Ontology.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(SaveOntologyLensesArgsSchema),
  },
  {
    name: 'fieldnotes_switch_lens',
    description:
      'Switch the active Stage 02/03 research lens projection by ID or slug in <10ms and notify the live browser viewer.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(SwitchLensArgsSchema),
  },
  {
    name: 'fieldnotes_upsert_knowledge_graph',
    description:
      'Stage 03 (Graph): Upsert host-extracted canonical nodes (auto-assigned non-overlapping 940x500 canvas coordinates), grounded entity mentions, and typed triples (observed | tension | hypothesis) linked to Stage 01 slice IDs.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(UpsertKnowledgeGraphArgsSchema),
  },
  {
    name: 'fieldnotes_apply_graph_override',
    description:
      'Stage 03 (Governance): Record an immutable user_graph_override (merge_node, rename_node, retype_node, delete_node, delete_edge, set_edge_nature, add_edge) that persists across re-extraction.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(ApplyGraphOverrideArgsSchema),
  },
  {
    name: 'fieldnotes_save_artifact',
    description:
      'Stage 03 (Synthesis): Save a versioned citation-grounded research deliverable (framework, design, contradictions, timeline, custom) with verified node/edge citations and Markdown export.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(SaveArtifactArgsSchema),
  },
  {
    name: 'fieldnotes_navigate_viewer',
    description:
      'Switch any open browser viewer tab to stage "sources" (01 Curate), "ontology" (02 Ontology), or "studio" (03 Graph), optionally selecting a graph node/edge, highlighting a slice, or filtering observed vs hypothesis edges.',
    mutatesWorkspace: true,
    inputSchema: toJsonSchema(NavigateViewerArgsSchema),
  },
];

export function createHostPluginMcpDispatcher(params: HostMcpDispatcherParams) {
  const { db, eventBus } = params;
  const authUser = params.authUser ?? null;
  const cleanOrigin = params.viewerOrigin.replace(/\/+$/, '');
  const ppStructureUrl = params.ppStructureUrl?.trim() || null;

  async function resolveProjectId(requested?: string | null): Promise<string> {
    if (requested && requested.trim()) {
      const targetId = requested.trim();
      if (authUser) {
        const access = await canUserAccessProject(db, targetId, authUser, 'read_write');
        if (access.found && !access.allowed) {
          throw new Error(
            `Access denied: project "${targetId}" is private to another team member.`,
          );
        }
      }
      return targetId;
    }
    if (authUser) {
      const accessible = await listProjects(db, authUser);
      const activeMatch = accessible.find((p) => p.isActive) ?? accessible[0];
      if (activeMatch) return activeMatch.id;
      throw new Error('No FieldNotes project exists yet. Call fieldnotes_create_project first.');
    }
    const active = await getActiveProjectId(db);
    if (active) return active;
    const all = await listProjects(db);
    if (all.length > 0) return all[0]!.id;
    throw new Error('No FieldNotes project exists yet. Call fieldnotes_create_project first.');
  }

  async function broadcast(
    projectId: string,
    summary: string,
    stage: StageId,
    type: 'workspace_updated' | 'viewer_navigate' = 'workspace_updated',
  ): Promise<StudioState> {
    const raw = await hydrateEnrichedWorkspace(db, projectId);
    const enriched = await enrichWorkspaceNonSeedSlices(db, raw);
    const pageUpdate: PageUpdateNotice = { stage, summary };
    eventBus?.publish({
      type,
      projectId,
      stage,
      summary,
      source: 'mcp_host',
      timestamp: new Date().toISOString(),
      workspace: enriched,
      pageUpdate,
    });
    return enriched;
  }

  function viewerUrlFor(projectId: string, stage?: StageId): string {
    const url = new URL(cleanOrigin);
    url.searchParams.set('project', projectId);
    if (stage) url.searchParams.set('stage', stage);
    return url.toString();
  }

  async function executeTool(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
  ): Promise<{ ok: boolean; result: Record<string, unknown>; error?: string }> {
    try {
      switch (toolName) {
        case 'fieldnotes_list_projects': {
          const projects = await listProjects(db, authUser);
          const activeProjectId = authUser
            ? (projects.find((p) => p.isActive)?.id ?? projects[0]?.id ?? null)
            : await getActiveProjectId(db);
          return {
            ok: true,
            result: {
              activeProjectId,
              viewerUrl: activeProjectId ? viewerUrlFor(activeProjectId) : cleanOrigin,
              ppStructureLocalUrl: ppStructureUrl ?? 'http://127.0.0.1:8080',
              projects,
            },
          };
        }

        case 'fieldnotes_create_project': {
          const args = CreateProjectArgsSchema.parse(rawArgs);
          const created = await createBlankProject(db, {
            title: args.title.trim(),
            description: args.description?.trim() || '',
            ownerUid: authUser?.uid ?? null,
            ownerEmail: authUser?.email ?? null,
            visibility: 'private',
          });
          if (args.activate !== false) {
            await activateProject(db, created.project.id);
          }
          await broadcast(
            created.project.id,
            `Created project "${created.project.title}"`,
            'sources',
          );
          return {
            ok: true,
            result: {
              project: created.project,
              viewerUrl: viewerUrlFor(created.project.id, 'sources'),
            },
          };
        }

        case 'fieldnotes_get_workspace': {
          const args = ProjectScopedSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const ws = await hydrateEnrichedWorkspace(db, projectId);
          const graph = deriveKnowledgeGraph(ws, true);
          const sourceMap = new Map(ws.sources.map((s) => [s.id, s]));
          return {
            ok: true,
            result: {
              projectId,
              title: ws.projectTitle ?? ws.caseDossierTitle,
              activeStage: ws.stage,
              viewerUrl: viewerUrlFor(projectId, ws.stage),
              ppStructureLocalUrl: ppStructureUrl ?? 'http://127.0.0.1:8080',
              ontologyColdStart: Boolean(ws.ontologyColdStart),
              schemaVersion: ws.schemaVersion,
              activeLens: ws.activeLens,
              activeLensId: ws.activeLensId ?? null,
              themes: ws.projectThemes ?? [],
              sources: ws.sources.map((s) => ({
                id: s.id,
                title: s.title,
                filename: s.filename,
                modality: s.modality,
                included: s.included,
                summary: s.summary,
              })),
              slices: ws.slices.map((sl) => ({
                id: sl.id,
                sourceId: sl.sourceId,
                sourceTitle: sourceMap.get(sl.sourceId)?.title ?? sl.sourceId,
                modality: sourceMap.get(sl.sourceId)?.modality ?? 'document',
                anchorKind: sl.anchorKind ?? 'paragraph',
                focused: sl.focused,
                locator: sl.locator,
                headline: sl.headline,
                summary: sl.summary,
                rawQuote: sl.rawQuote ?? null,
                signals: sl.signals,
                themes: sl.themes,
                boundary: sl.boundary,
              })),
              lenses: (ws.lenses ?? []).map((l) => ({
                id: l.id,
                slug: l.slug ?? l.id,
                name: l.name,
                shortLabel: l.shortLabel,
                tagline: l.tagline,
                entityTypeIds: l.entityTypes.map((e) => e.id),
                relationTypeIds: l.relationTypes.map((r) => r.id),
              })),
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
              nodes: graph.nodes.map((n) => ({
                id: n.id,
                name: n.name,
                entityTypeId: n.entityTypeId,
                entityTypeName: n.entityTypeName,
                aliases: n.aliases ?? [],
                sliceIds: n.sliceIds,
              })),
              edges: graph.edges.map((e) => ({
                id: e.id,
                fromNodeId: e.fromNodeId,
                fromName: e.fromName,
                relationTypeId: e.relationTypeId,
                relationLabel: e.relationLabel,
                toNodeId: e.toNodeId,
                toName: e.toName,
                edgeNature: e.edgeNature ?? 'observed',
                evidenceNote: e.evidenceNote,
                sliceIds: e.sliceIds,
              })),
              latestArtifact: ws.latestArtifact
                ? {
                    id: ws.latestArtifact.id ?? null,
                    kind: ws.latestArtifact.kind,
                    versionNo: ws.latestArtifact.versionNo ?? 1,
                    title: ws.latestArtifact.title,
                    sectionCount: ws.latestArtifact.sections.length,
                  }
                : null,
            },
          };
        }

        case 'fieldnotes_add_source_and_slices': {
          const args = AddSourceAndSlicesArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const modality: SourceModality = args.modality ?? 'document';
          const sourceId = mintId('SRC');
          const filename =
            args.filename?.trim() || `${slugify(args.title)}.${modality === 'document' ? 'md' : 'bin'}`;

          const createdSliceIds: string[] = [];
          await db.transaction(async (tx) => {
            const existingSources = await tx
              .select({ id: schema.sources.id })
              .from(schema.sources)
              .where(eq(schema.sources.projectId, projectId));

            await tx.insert(schema.sources).values({
              id: sourceId,
              projectId,
              title: args.title.trim(),
              filename,
              modality,
              included: true,
              meta: `${args.slices.length} slices · Host MCP`,
              summary: args.summary?.trim() || `Ingested via host agent (${args.slices.length} slices).`,
              dateRecorded: args.dateRecorded?.trim() || new Date().toISOString().slice(0, 10),
              ingestStatus: 'ready',
              sortOrder: existingSources.length,
            });

            if (args.themes && args.themes.length > 0) {
              const existingThemes = await tx
                .select({ slug: schema.projectThemes.slug })
                .from(schema.projectThemes)
                .where(eq(schema.projectThemes.projectId, projectId));
              const seenSlugs = new Set(existingThemes.map((t) => t.slug));
              let order = existingThemes.length;
              for (const t of args.themes) {
                const slug = slugify(t.slug);
                if (seenSlugs.has(slug)) continue;
                seenSlugs.add(slug);
                await tx.insert(schema.projectThemes).values({
                  id: mintId('THM'),
                  projectId,
                  slug,
                  label: t.label.trim(),
                  takeaway: t.takeaway?.trim() || '',
                  description: t.description?.trim() || '',
                  origin: 'agent',
                  sortOrder: order++,
                });
              }
            }

            const existingSlices = await tx
              .select({ id: schema.dataSlices.id })
              .from(schema.dataSlices)
              .where(eq(schema.dataSlices.projectId, projectId));
            let sliceOrder = existingSlices.length;

            for (let i = 0; i < args.slices.length; i += 1) {
              const sl = args.slices[i]!;
              const anchorId = mintId('ANC');
              const sliceId = mintId('SLC');
              createdSliceIds.push(sliceId);
              const anchorKind: SourceAnchorKind = sl.anchorKind ?? 'paragraph';
              const structuredPayload =
                sl.markdownTable || sl.latex
                  ? {
                      ...(sl.markdownTable ? { markdownTable: sl.markdownTable } : {}),
                      ...(sl.latex ? { latex: sl.latex } : {}),
                    }
                  : null;

              await tx.insert(schema.sourceAnchors).values({
                id: anchorId,
                projectId,
                sourceId,
                anchorKind,
                pageNo: sl.pageNo ?? null,
                locator: sl.locator.trim(),
                startSec: sl.startSec ?? null,
                endSec: sl.endSec ?? null,
                bboxJson: sl.bbox ?? null,
                rawText: sl.rawQuote?.trim() || sl.summary.trim(),
                structuredPayloadJson: structuredPayload,
                sortOrder: i,
              });

              await tx.insert(schema.dataSlices).values({
                id: sliceId,
                projectId,
                sourceId,
                anchorId,
                method: 'Host Agent MCP',
                locator: sl.locator.trim(),
                headline: sl.headline.trim(),
                summary: sl.summary.trim(),
                fieldsJson: [],
                signals: (sl.signals ?? []).map((s) => s.trim()).filter(Boolean),
                themeIds: (sl.themeSlugs ?? []).map((s) => slugify(s)),
                epistemicBoundary: sl.epistemicBoundary?.trim() || '',
                rawQuote: sl.rawQuote?.trim() || null,
                audioRangeJson:
                  modality === 'audio' && sl.startSec != null && sl.endSec != null
                    ? [sl.startSec, sl.endSec]
                    : null,
                videoRangeJson:
                  modality === 'video' && sl.startSec != null && sl.endSec != null
                    ? [sl.startSec, sl.endSec]
                    : null,
                focused: sl.focused !== false,
                sortOrder: sliceOrder++,
              });
            }

            await tx
              .update(schema.projects)
              .set({ activeStage: 'sources', updatedAt: new Date() })
              .where(eq(schema.projects.id, projectId));
          });

          const ws = await broadcast(
            projectId,
            `Added "${args.title.trim()}" (${createdSliceIds.length} slices)`,
            'sources',
          );
          return {
            ok: true,
            result: {
              projectId,
              sourceId,
              sliceIds: createdSliceIds,
              totalSlices: ws.slices.length,
              focusedSlices: ws.slices.filter((s) => s.focused).length,
              viewerUrl: viewerUrlFor(projectId, 'sources'),
            },
          };
        }

        case 'fieldnotes_scope_slices': {
          const args = ScopeSlicesArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const wsBefore = await hydrateEnrichedWorkspace(db, projectId);
          const sourceModMap = new Map(wsBefore.sources.map((s) => [s.id, s.modality]));

          if (args.mode === 'focus_all') {
            await db
              .update(schema.dataSlices)
              .set({ focused: true, updatedAt: new Date() })
              .where(eq(schema.dataSlices.projectId, projectId));
          } else if (args.mode === 'focus_only') {
            const targetIds = new Set(args.sliceIds ?? []);
            const allIds = wsBefore.slices.map((s) => s.id);
            const focusIds = allIds.filter((id) => targetIds.has(id));
            const unfocusIds = allIds.filter((id) => !targetIds.has(id));
            if (focusIds.length > 0) {
              await db
                .update(schema.dataSlices)
                .set({ focused: true, updatedAt: new Date() })
                .where(and(eq(schema.dataSlices.projectId, projectId), inArray(schema.dataSlices.id, focusIds)));
            }
            if (unfocusIds.length > 0) {
              await db
                .update(schema.dataSlices)
                .set({ focused: false, updatedAt: new Date() })
                .where(and(eq(schema.dataSlices.projectId, projectId), inArray(schema.dataSlices.id, unfocusIds)));
            }
          } else if (args.mode === 'include' && args.sliceIds && args.sliceIds.length > 0) {
            await db
              .update(schema.dataSlices)
              .set({ focused: true, updatedAt: new Date() })
              .where(and(eq(schema.dataSlices.projectId, projectId), inArray(schema.dataSlices.id, args.sliceIds)));
          } else if (args.mode === 'exclude' && args.sliceIds && args.sliceIds.length > 0) {
            await db
              .update(schema.dataSlices)
              .set({ focused: false, updatedAt: new Date() })
              .where(and(eq(schema.dataSlices.projectId, projectId), inArray(schema.dataSlices.id, args.sliceIds)));
          } else if (args.mode === 'keyword') {
            const kw = (args.keyword ?? '').trim().toLowerCase();
            const matchedIds: string[] = [];
            const otherIds: string[] = [];
            for (const sl of wsBefore.slices) {
              const modOk = !args.modality || (sourceModMap.get(sl.sourceId) ?? 'document') === args.modality;
              const kwOk =
                !kw ||
                `${sl.headline} ${sl.summary} ${sl.rawQuote ?? ''} ${sl.signals.join(' ')}`
                  .toLowerCase()
                  .includes(kw);
              if (modOk && kwOk) matchedIds.push(sl.id);
              else otherIds.push(sl.id);
            }
            if (matchedIds.length === 0) {
              return {
                ok: true,
                result: {
                  projectId,
                  matchedCount: 0,
                  safeguardKeptPreviousScope: true,
                  focusedSlices: wsBefore.slices.filter((s) => s.focused).length,
                },
              };
            }
            await db
              .update(schema.dataSlices)
              .set({ focused: true, updatedAt: new Date() })
              .where(and(eq(schema.dataSlices.projectId, projectId), inArray(schema.dataSlices.id, matchedIds)));
            if (otherIds.length > 0) {
              await db
                .update(schema.dataSlices)
                .set({ focused: false, updatedAt: new Date() })
                .where(and(eq(schema.dataSlices.projectId, projectId), inArray(schema.dataSlices.id, otherIds)));
            }
          }

          const ws = await broadcast(projectId, 'Updated focused Stage 01 slices', 'sources');
          return {
            ok: true,
            result: {
              projectId,
              focusedSlices: ws.slices.filter((s) => s.focused).length,
              totalSlices: ws.slices.length,
              focusedSliceIds: ws.slices.filter((s) => s.focused).map((s) => s.id),
              viewerUrl: viewerUrlFor(projectId, 'sources'),
            },
          };
        }

        case 'fieldnotes_save_ontology_lenses': {
          const args = SaveOntologyLensesArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const wsBefore = await hydrateEnrichedWorkspace(db, projectId);
          const focusedCount = wsBefore.slices.filter((s) => s.focused).length;
          if (focusedCount === 0) {
            return {
              ok: false,
              error: 'CURATE_FIRST_GATE: At least 1 focused slice is required before saving ontology lenses.',
              result: {
                error: 'CURATE_FIRST_GATE: Focus or add at least 1 slice in Stage 01 first.',
              },
            };
          }

          const entityMap = new Map<string, string>();
          const relationMap = new Map<string, string>();
          const lensResults: Array<{ id: string; slug: string; name: string }> = [];
          let nextSchemaVersion = (wsBefore.schemaVersion ?? 1) + 1;

          await db.transaction(async (tx) => {
            const existingEntities = await tx
              .select()
              .from(schema.ontologyEntityTypes)
              .where(eq(schema.ontologyEntityTypes.projectId, projectId));
            for (const et of existingEntities) {
              entityMap.set(et.id, et.id);
              entityMap.set(et.name.toLowerCase(), et.id);
            }

            let entOrder = existingEntities.length;
            for (const et of args.entityTypes) {
              const key = et.id?.trim() || et.name.trim().toLowerCase();
              const existingId = entityMap.get(key) ?? entityMap.get(et.name.trim().toLowerCase());
              if (existingId) {
                await tx
                  .update(schema.ontologyEntityTypes)
                  .set({
                    name: et.name.trim(),
                    color: et.color as EntityColorKey,
                    description: et.description?.trim() ?? '',
                    examples: et.examples?.trim() ?? '',
                    updatedAt: new Date(),
                  })
                  .where(eq(schema.ontologyEntityTypes.id, existingId));
                entityMap.set(et.name.trim().toLowerCase(), existingId);
                if (et.id) entityMap.set(et.id.trim(), existingId);
              } else {
                const newId = et.id?.trim() || mintId('ENT');
                await tx.insert(schema.ontologyEntityTypes).values({
                  id: newId,
                  projectId,
                  name: et.name.trim(),
                  color: et.color as EntityColorKey,
                  description: et.description?.trim() ?? '',
                  examples: et.examples?.trim() ?? '',
                  origin: 'agent',
                  sortOrder: entOrder++,
                });
                entityMap.set(newId, newId);
                entityMap.set(et.name.trim().toLowerCase(), newId);
              }
            }

            const existingRels = await tx
              .select()
              .from(schema.ontologyRelationTypes)
              .where(eq(schema.ontologyRelationTypes.projectId, projectId));
            for (const rt of existingRels) {
              relationMap.set(rt.id, rt.id);
              relationMap.set(rt.name.toLowerCase(), rt.id);
            }

            let relOrder = existingRels.length;
            for (const rt of args.relationTypes) {
              const fromId =
                entityMap.get(rt.fromTypeNameOrId.trim()) ??
                entityMap.get(rt.fromTypeNameOrId.trim().toLowerCase());
              const toId =
                entityMap.get(rt.toTypeNameOrId.trim()) ??
                entityMap.get(rt.toTypeNameOrId.trim().toLowerCase());
              if (!fromId || !toId) {
                throw new Error(
                  `Relation "${rt.name}" references unknown entity type ("${rt.fromTypeNameOrId}" -> "${rt.toTypeNameOrId}").`,
                );
              }
              const existingId =
                (rt.id ? relationMap.get(rt.id.trim()) : undefined) ??
                relationMap.get(rt.name.trim().toLowerCase());
              if (existingId) {
                await tx
                  .update(schema.ontologyRelationTypes)
                  .set({
                    name: rt.name.trim(),
                    label: rt.label.trim(),
                    fromTypeId: fromId,
                    toTypeId: toId,
                    description: rt.description?.trim() ?? '',
                    isSymmetric: Boolean(rt.isSymmetric),
                    updatedAt: new Date(),
                  })
                  .where(eq(schema.ontologyRelationTypes.id, existingId));
                relationMap.set(rt.name.trim().toLowerCase(), existingId);
              } else {
                const newId = rt.id?.trim() || mintId('RELTYPE');
                await tx.insert(schema.ontologyRelationTypes).values({
                  id: newId,
                  projectId,
                  name: rt.name.trim(),
                  label: rt.label.trim(),
                  fromTypeId: fromId,
                  toTypeId: toId,
                  description: rt.description?.trim() ?? '',
                  isSymmetric: Boolean(rt.isSymmetric),
                  origin: 'agent',
                  sortOrder: relOrder++,
                });
                relationMap.set(newId, newId);
                relationMap.set(rt.name.trim().toLowerCase(), newId);
              }
            }

            const existingLenses = await tx
              .select()
              .from(schema.ontologyLenses)
              .where(eq(schema.ontologyLenses.projectId, projectId));
            const existingLensBySlug = new Map(existingLenses.map((l) => [l.slug, l]));

            if (args.replaceExisting) {
              await tx
                .delete(schema.lensTypeMemberships)
                .where(eq(schema.lensTypeMemberships.projectId, projectId));
              await tx
                .delete(schema.ontologyLenses)
                .where(eq(schema.ontologyLenses.projectId, projectId));
              existingLensBySlug.clear();
            }

            let lensOrder = existingLensBySlug.size;
            for (const lens of args.lenses) {
              const slug = slugify(lens.slug);
              const existing = existingLensBySlug.get(slug);
              const lensId = existing ? existing.id : mintId('LENS');
              if (existing) {
                await tx
                  .update(schema.ontologyLenses)
                  .set({
                    name: lens.name.trim(),
                    shortLabel: lens.shortLabel.trim(),
                    tagline: lens.tagline?.trim() ?? '',
                    description: lens.description?.trim() ?? '',
                    updatedAt: new Date(),
                  })
                  .where(eq(schema.ontologyLenses.id, lensId));
                await tx
                  .delete(schema.lensTypeMemberships)
                  .where(eq(schema.lensTypeMemberships.lensId, lensId));
              } else {
                await tx.insert(schema.ontologyLenses).values({
                  id: lensId,
                  projectId,
                  slug,
                  name: lens.name.trim(),
                  shortLabel: lens.shortLabel.trim(),
                  tagline: lens.tagline?.trim() ?? '',
                  description: lens.description?.trim() ?? '',
                  origin: 'agent',
                  sortOrder: lensOrder++,
                });
              }

              let memOrder = 0;
              for (const ref of lens.entityTypeNamesOrIds) {
                const etId = entityMap.get(ref.trim()) ?? entityMap.get(ref.trim().toLowerCase());
                if (!etId) continue;
                await tx.insert(schema.lensTypeMemberships).values({
                  id: mintId('LTM'),
                  projectId,
                  lensId,
                  memberKind: 'entity',
                  entityTypeId: etId,
                  sortOrder: memOrder++,
                });
              }
              for (const ref of lens.relationTypeNamesOrIds) {
                const rtId = relationMap.get(ref.trim()) ?? relationMap.get(ref.trim().toLowerCase());
                if (!rtId) continue;
                await tx.insert(schema.lensTypeMemberships).values({
                  id: mintId('LTM'),
                  projectId,
                  lensId,
                  memberKind: 'relation',
                  relationTypeId: rtId,
                  sortOrder: memOrder++,
                });
              }

              lensResults.push({ id: lensId, slug, name: lens.name.trim() });
            }

            const activeSlug = args.activeLensSlug ? slugify(args.activeLensSlug) : lensResults[0]?.slug;
            const chosenLens =
              lensResults.find((l) => l.slug === activeSlug) ?? lensResults[0] ?? null;

            await tx
              .update(schema.projects)
              .set({
                ontologyColdStart: false,
                schemaVersion: nextSchemaVersion,
                activeLensId: chosenLens?.id ?? wsBefore.activeLensId ?? null,
                activeStage: 'ontology',
                updatedAt: new Date(),
              })
              .where(eq(schema.projects.id, projectId));
          });

          await broadcast(
            projectId,
            `Saved ontology v${nextSchemaVersion} (${lensResults.length} lens${lensResults.length === 1 ? '' : 'es'})`,
            'ontology',
          );
          return {
            ok: true,
            result: {
              projectId,
              schemaVersion: nextSchemaVersion,
              lenses: lensResults,
              viewerUrl: viewerUrlFor(projectId, 'ontology'),
            },
          };
        }

        case 'fieldnotes_switch_lens': {
          const args = SwitchLensArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const switched = await switchProjectLens(db, projectId, args.lensIdOrSlug);
          const targetStage: StageId = args.stage ?? switched.workspace.stage;
          if (targetStage !== switched.workspace.stage) {
            await db
              .update(schema.projects)
              .set({ activeStage: targetStage, updatedAt: new Date() })
              .where(eq(schema.projects.id, projectId));
          }
          await broadcast(
            projectId,
            `Switched active lens to "${args.lensIdOrSlug}"`,
            targetStage,
          );
          return {
            ok: true,
            result: {
              projectId,
              activeLens: switched.workspace.activeLens,
              activeLensId: switched.workspace.activeLensId ?? null,
              elapsedMs: switched.elapsedMs,
              viewerUrl: viewerUrlFor(projectId, targetStage),
            },
          };
        }

        case 'fieldnotes_upsert_knowledge_graph': {
          const args = UpsertKnowledgeGraphArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);

          const nodeIds: string[] = [];
          const tripleIds: string[] = [];
          let mentionsInserted = 0;

          await db.transaction(async (tx) => {
            const entRows = await tx
              .select()
              .from(schema.ontologyEntityTypes)
              .where(eq(schema.ontologyEntityTypes.projectId, projectId));
            const entMap = new Map<string, string>();
            for (const e of entRows) {
              entMap.set(e.id, e.id);
              entMap.set(e.name.toLowerCase(), e.id);
            }

            const relRows = await tx
              .select()
              .from(schema.ontologyRelationTypes)
              .where(eq(schema.ontologyRelationTypes.projectId, projectId));
            const relMap = new Map<string, string>();
            for (const r of relRows) {
              relMap.set(r.id, r.id);
              relMap.set(r.name.toLowerCase(), r.id);
              relMap.set(r.label.toLowerCase(), r.id);
            }

            const existingNodes = await tx
              .select()
              .from(schema.canonicalNodes)
              .where(eq(schema.canonicalNodes.projectId, projectId));
            const nodeMap = new Map<string, { id: string; name: string; typeId: string }>();
            for (const n of existingNodes) {
              nodeMap.set(n.id, { id: n.id, name: n.canonicalName, typeId: n.primaryTypeId });
              nodeMap.set(n.canonicalName.toLowerCase(), {
                id: n.id,
                name: n.canonicalName,
                typeId: n.primaryTypeId,
              });
            }

            let nextNodeIdx = existingNodes.length;
            for (const n of args.nodes ?? []) {
              const typeId =
                entMap.get(n.entityTypeIdOrName.trim()) ??
                entMap.get(n.entityTypeIdOrName.trim().toLowerCase());
              if (!typeId) {
                throw new Error(`Unknown entity type "${n.entityTypeIdOrName}" for node "${n.canonicalName}".`);
              }
              const existing =
                (n.id ? nodeMap.get(n.id.trim()) : undefined) ??
                nodeMap.get(n.canonicalName.trim().toLowerCase());
              if (existing) {
                await tx
                  .update(schema.canonicalNodes)
                  .set({
                    canonicalName: n.canonicalName.trim(),
                    primaryTypeId: typeId,
                    aliases: n.aliases ?? [],
                    description: n.description?.trim() ?? '',
                    ...(n.layoutX != null ? { layoutX: n.layoutX } : {}),
                    ...(n.layoutY != null ? { layoutY: n.layoutY } : {}),
                    updatedAt: new Date(),
                  })
                  .where(eq(schema.canonicalNodes.id, existing.id));
                nodeIds.push(existing.id);
                nodeMap.set(n.canonicalName.trim().toLowerCase(), {
                  id: existing.id,
                  name: n.canonicalName.trim(),
                  typeId,
                });
              } else {
                const coords = computeLatticeCoords(nextNodeIdx++);
                const newId = n.id?.trim() || mintId('NODE');
                await tx.insert(schema.canonicalNodes).values({
                  id: newId,
                  projectId,
                  canonicalName: n.canonicalName.trim(),
                  aliases: n.aliases ?? [],
                  primaryTypeId: typeId,
                  description: n.description?.trim() ?? '',
                  layoutX: n.layoutX ?? coords.x,
                  layoutY: n.layoutY ?? coords.y,
                });
                nodeIds.push(newId);
                const meta = { id: newId, name: n.canonicalName.trim(), typeId };
                nodeMap.set(newId, meta);
                nodeMap.set(n.canonicalName.trim().toLowerCase(), meta);
              }
            }

            const sliceRows = await tx
              .select({
                id: schema.dataSlices.id,
                sourceId: schema.dataSlices.sourceId,
                anchorId: schema.dataSlices.anchorId,
                locator: schema.dataSlices.locator,
              })
              .from(schema.dataSlices)
              .where(eq(schema.dataSlices.projectId, projectId));
            const sliceMap = new Map(sliceRows.map((s) => [s.id, s]));

            for (const m of args.mentions ?? []) {
              const targetNode =
                nodeMap.get(m.nodeIdOrName.trim()) ??
                nodeMap.get(m.nodeIdOrName.trim().toLowerCase());
              const targetSlice = sliceMap.get(m.sliceId.trim());
              if (!targetNode || !targetSlice) continue;
              await tx.insert(schema.entityMentions).values({
                id: mintId('MNT'),
                projectId,
                canonicalNodeId: targetNode.id,
                canonicalName: targetNode.name,
                entityTypeId: targetNode.typeId,
                sourceId: targetSlice.sourceId,
                sliceId: targetSlice.id,
                anchorId: targetSlice.anchorId,
                locator: targetSlice.locator,
                excerpt: m.excerpt.trim(),
                rationale: m.rationale?.trim() ?? '',
                confidence: m.confidence ?? 0.9,
                status: 'verified',
              });
              mentionsInserted += 1;
            }

            for (const tr of args.triples ?? []) {
              const fromNode =
                nodeMap.get(tr.fromNodeIdOrName.trim()) ??
                nodeMap.get(tr.fromNodeIdOrName.trim().toLowerCase());
              const toNode =
                nodeMap.get(tr.toNodeIdOrName.trim()) ??
                nodeMap.get(tr.toNodeIdOrName.trim().toLowerCase());
              const relTypeId =
                relMap.get(tr.relationTypeIdOrName.trim()) ??
                relMap.get(tr.relationTypeIdOrName.trim().toLowerCase());
              if (!fromNode || !toNode || !relTypeId) {
                throw new Error(
                  `Triple (${tr.fromNodeIdOrName} -[${tr.relationTypeIdOrName}]-> ${tr.toNodeIdOrName}) references an unknown node or relation type.`,
                );
              }
              const validSlices = tr.sliceIds
                .map((sid) => sliceMap.get(sid.trim()))
                .filter((v): v is NonNullable<typeof v> => Boolean(v));
              if (validSlices.length === 0) {
                throw new Error(
                  `Triple (${tr.fromNodeIdOrName} -> ${tr.toNodeIdOrName}) must reference at least one valid sliceId.`,
                );
              }
              const sourceIds = [...new Set(validSlices.map((s) => s.sourceId))];
              const edgeNature: EdgeNature = tr.edgeNature ?? 'observed';
              const tripleId = tr.id?.trim() || mintId('REL');
              await tx
                .insert(schema.relationTriples)
                .values({
                  id: tripleId,
                  projectId,
                  relationTypeId: relTypeId,
                  fromNodeId: fromNode.id,
                  toNodeId: toNode.id,
                  edgeNature,
                  status: edgeNature === 'observed' ? 'verified' : 'suggested',
                  trustTier: edgeNature === 'observed' ? 'routine' : 'high_stakes',
                  evidenceNote: tr.evidenceNote.trim(),
                  judgmentReason: tr.judgmentReason?.trim() || null,
                  confidence: tr.confidence ?? 0.88,
                  sourceIds,
                  active: true,
                  origin: 'agent',
                })
                .onConflictDoUpdate({
                  target: schema.relationTriples.id,
                  set: {
                    edgeNature,
                    evidenceNote: tr.evidenceNote.trim(),
                    judgmentReason: tr.judgmentReason?.trim() || null,
                    confidence: tr.confidence ?? 0.88,
                    sourceIds,
                    active: true,
                    updatedAt: new Date(),
                  },
                });

              await tx
                .delete(schema.tripleSlices)
                .where(eq(schema.tripleSlices.tripleId, tripleId));
              for (let i = 0; i < validSlices.length; i += 1) {
                const sl = validSlices[i]!;
                await tx.insert(schema.tripleSlices).values({
                  id: mintId('TS'),
                  projectId,
                  tripleId,
                  sliceId: sl.id,
                  sourceId: sl.sourceId,
                  sortOrder: i,
                });
              }
              tripleIds.push(tripleId);
            }

            await tx
              .update(schema.projects)
              .set({ activeStage: 'studio', updatedAt: new Date() })
              .where(eq(schema.projects.id, projectId));
          });

          await broadcast(
            projectId,
            `Updated graph (${nodeIds.length} nodes, ${tripleIds.length} edges)`,
            'studio',
          );
          return {
            ok: true,
            result: {
              projectId,
              nodeIds,
              mentionsInserted,
              tripleIds,
              viewerUrl: viewerUrlFor(projectId, 'studio'),
            },
          };
        }

        case 'fieldnotes_apply_graph_override': {
          const args = ApplyGraphOverrideArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const override = await recordUserGraphOverride(db, {
            projectId,
            overrideKind: args.overrideKind as UserGraphOverrideKind,
            targetNodeId: args.targetNodeId ?? null,
            mergedIntoNodeId: args.mergedIntoNodeId ?? null,
            targetEdgeId: args.targetEdgeId ?? null,
            fromNodeId: args.fromNodeId ?? null,
            relationTypeId: args.relationTypeId ?? null,
            toNodeId: args.toNodeId ?? null,
            payload: {
              ...(args.newName ? { newName: args.newName } : {}),
              ...(args.newEntityTypeId ? { newEntityTypeId: args.newEntityTypeId } : {}),
              ...(args.edgeNature ? { edgeNature: args.edgeNature } : {}),
              ...(args.evidenceNote ? { evidenceNote: args.evidenceNote } : {}),
              ...(args.sliceIds ? { sliceIds: args.sliceIds } : {}),
            },
            reason: args.reason?.trim() || 'Recorded via host agent MCP.',
          });
          await broadcast(
            projectId,
            `Applied graph governance override (${args.overrideKind})`,
            'studio',
          );
          return {
            ok: true,
            result: {
              projectId,
              overrideId: override.id,
              overrideKind: override.overrideKind,
              viewerUrl: viewerUrlFor(projectId, 'studio'),
            },
          };
        }

        case 'fieldnotes_save_artifact': {
          const args = SaveArtifactArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const wsBefore = await hydrateEnrichedWorkspace(db, projectId);
          const graph = deriveKnowledgeGraph(wsBefore, true);
          const validNodeIds = new Set(graph.nodes.map((n) => n.id));
          const validEdgeIds = new Set(graph.edges.map((e) => e.id));

          const prevRows = await db
            .select({ id: schema.artifacts.id, versionNo: schema.artifacts.versionNo })
            .from(schema.artifacts)
            .where(
              and(
                eq(schema.artifacts.projectId, projectId),
                eq(schema.artifacts.kind, args.kind as DeliverableKind),
              ),
            )
            .orderBy(desc(schema.artifacts.versionNo))
            .limit(1);

          const nextVersion = (prevRows[0]?.versionNo ?? 0) + 1;
          const parentArtifactId = prevRows[0]?.id ?? null;

          const sections: ArtifactSection[] = args.sections.map((sec) => ({
            heading: sec.heading.trim(),
            takeaway: sec.takeaway.trim(),
            body: sec.body.trim(),
            citedNodeIds: (sec.citedNodeIds ?? []).filter((id) => validNodeIds.has(id)),
            citedEdgeIds: (sec.citedEdgeIds ?? []).filter((id) => validEdgeIds.has(id)),
          }));

          const evidenceGaps: EvidenceGapAction[] = (args.evidenceGaps ?? []).map((g, i) => ({
            id: `gap-${Date.now().toString(36)}-${i}`,
            label: g.label.trim(),
            detail: g.detail.trim(),
            actionType: g.actionType ?? 'open_add_source',
            payload: g.payload?.trim() || 'modal',
          }));

          const markdownContent = [
            `# ${args.title.trim()}`,
            ...(args.subtitle?.trim() ? [`*${args.subtitle.trim()}*`, ''] : ['']),
            ...sections.flatMap((s) => [
              `## ${s.heading}`,
              `> ${s.takeaway}`,
              '',
              s.body,
              ...(s.citedNodeIds.length > 0 || s.citedEdgeIds.length > 0
                ? [
                    '',
                    `*Grounded citations: ${[...s.citedNodeIds, ...s.citedEdgeIds].join(', ')}*`,
                  ]
                : []),
              '',
            ]),
          ].join('\n');

          const artifactId = mintId('ART');
          await db.insert(schema.artifacts).values({
            id: artifactId,
            projectId,
            kind: args.kind as DeliverableKind,
            versionNo: nextVersion,
            parentArtifactId,
            title: args.title.trim(),
            subtitle: args.subtitle?.trim() ?? '',
            generatedAtVersion: wsBefore.schemaVersion ?? 1,
            groundedNodeCount: graph.nodes.length,
            groundedEdgeCount: graph.edges.length,
            sectionsJson: sections,
            evidenceGapsJson: evidenceGaps,
            markdownContent,
          });

          await broadcast(
            projectId,
            `Saved ${args.kind} brief v${nextVersion}: "${args.title.trim()}"`,
            'studio',
          );
          return {
            ok: true,
            result: {
              projectId,
              artifactId,
              kind: args.kind,
              versionNo: nextVersion,
              sectionCount: sections.length,
              viewerUrl: viewerUrlFor(projectId, 'studio'),
            },
          };
        }

        case 'fieldnotes_navigate_viewer': {
          const args = NavigateViewerArgsSchema.parse(rawArgs);
          const projectId = await resolveProjectId(args.projectId);
          const projRows = await db
            .select({ uiStateJson: schema.projects.uiStateJson })
            .from(schema.projects)
            .where(eq(schema.projects.id, projectId))
            .limit(1);
          const prevUi: ProjectUiStateJson =
            projRows[0]?.uiStateJson && typeof projRows[0].uiStateJson === 'object'
              ? { ...projRows[0].uiStateJson }
              : {};

          const mappedFilter: GraphCanvasFilter | null | undefined =
            args.graphFilter === 'all'
              ? null
              : args.graphFilter === 'observed'
                ? { kind: 'edgeNature', nature: 'observed' }
                : args.graphFilter === 'hypothesis'
                  ? { kind: 'edgeNature', nature: 'hypothesis' }
                  : undefined;

          await db
            .update(schema.projects)
            .set({
              activeStage: args.stage,
              uiStateJson: {
                ...prevUi,
                ...(args.selectedGraphItemId !== undefined
                  ? { selectedGraphItemId: args.selectedGraphItemId }
                  : {}),
                ...(args.highlightedSliceId !== undefined
                  ? { highlightedSliceId: args.highlightedSliceId }
                  : {}),
                ...(mappedFilter !== undefined ? { graphCanvasFilter: mappedFilter } : {}),
              },
              updatedAt: new Date(),
            })
            .where(eq(schema.projects.id, projectId));

          const summary =
            args.summary?.trim() ||
            `Host agent navigated viewer to ${args.stage === 'sources' ? '01 Curate' : args.stage === 'ontology' ? '02 Ontology' : '03 Graph'}.`;
          await broadcast(projectId, summary, args.stage, 'viewer_navigate');
          return {
            ok: true,
            result: {
              projectId,
              stage: args.stage,
              summary,
              viewerUrl: viewerUrlFor(projectId, args.stage),
            },
          };
        }

        default:
          return {
            ok: false,
            error: `Unknown FieldNotes MCP tool "${toolName}".`,
            result: { error: `Unknown FieldNotes MCP tool "${toolName}".` },
          };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: msg,
        result: { error: msg },
      };
    }
  }

  return {
    tools: HOST_PLUGIN_MCP_TOOLS,
    executeTool,
  };
}

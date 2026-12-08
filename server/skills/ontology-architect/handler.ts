import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, eq, inArray } from 'drizzle-orm';
import type { AgentActionChip, EntityColorKey } from '../../../src/domain/data';
import type { AppDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState, ProjectNotFoundError } from '../../db/workspaceHydrator';
import {
  loadSkillMarkdown,
  ModelNotConfiguredError,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  buildSourceCoverageManifest,
  sampleSlicesBalancedAcrossSources,
} from '../balancedSampler';
import {
  OntologyArchitectInputSchema,
  OntologyArchitectOutputSchema,
  OntologyEvolutionLlmSchema,
  OntologyInductionLlmSchema,
  VALID_ENTITY_COLORS,
  type LlmInducedLens,
  type LlmPoolEntityType,
  type OntologyArchitectInput,
  type OntologyArchitectOutput,
} from './schema';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_MD_PATH = path.join(SKILL_DIR, 'SKILL.md');

let skillRunSeq = 0;

export class CurateFirstGateError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'CURATE_FIRST_GATE';

  constructor(message?: string) {
    super(
      message ??
        'Curate-First gate: 0 focused evidence slices exist in Stage 01. Focus at least one slice in an included source before inducing ontology lenses.',
    );
    this.name = 'CurateFirstGateError';
  }
}

export class OntologyValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'ONTOLOGY_VALIDATION_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'OntologyValidationError';
  }
}

function shortHash(value: string, len = 6): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, len);
}

function normalizeConceptKey(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function deterministicSlug(raw: string, fallbackPrefix: string): string {
  const trimmed = raw.normalize('NFKC').trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const hasNonAscii = /[^\x00-\x7f]/.test(trimmed);
  if (ascii.length >= 2 && !hasNonAscii) {
    return ascii;
  }
  const digest = shortHash(trimmed.toLowerCase() || fallbackPrefix, 6);
  return ascii ? `${ascii}-${digest}` : `${fallbackPrefix}-${digest}`;
}

function normalizeRelationName(rawName: string, rawLabel?: string): string {
  const source = (rawName || rawLabel || '').normalize('NFKC').trim();
  const asciiUpper = source
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  const hasNonAscii = /[^\x00-\x7f]/.test(source);
  if (asciiUpper.length >= 2 && !hasNonAscii) {
    return asciiUpper;
  }
  const digest = shortHash(source.toLowerCase(), 6).toUpperCase();
  return asciiUpper ? `${asciiUpper}_${digest}` : `REL_${digest}`;
}

function normalizeRelationLabel(rawLabel: string, fallbackName: string): string {
  const trimmed = (rawLabel || '').trim();
  if (trimmed.length > 0) {
    return trimmed.slice(0, 24);
  }
  const derived = fallbackName
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (derived || 'relates to').slice(0, 24);
}

function sanitizeEntityColor(raw: string | null | undefined, index: number): EntityColorKey {
  if (raw && (VALID_ENTITY_COLORS as readonly string[]).includes(raw)) {
    return raw as EntityColorKey;
  }
  return VALID_ENTITY_COLORS[index % VALID_ENTITY_COLORS.length]!;
}

function cleanOverride(candidate: string | null | undefined, baseValue: string): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed === baseValue.trim()) return null;
  return trimmed;
}

async function resolveSafeSkillRunFks(
  db: AppDatabase,
  opts: {
    projectExists: boolean;
    projectId: string;
    rawProviderId: string | null;
    rawMessageId: string | null;
  },
): Promise<{
  safeProjectId: string | null;
  safeProviderId: string | null;
  safeMessageId: string | null;
}> {
  let safeProviderId: string | null = null;
  if (opts.rawProviderId) {
    const rows = await db
      .select({ id: schema.providerProfiles.id })
      .from(schema.providerProfiles)
      .where(eq(schema.providerProfiles.id, opts.rawProviderId))
      .limit(1);
    if (rows.length > 0) {
      safeProviderId = rows[0]!.id;
    }
  }

  let safeMessageId: string | null = null;
  if (opts.rawMessageId) {
    const rows = await db
      .select({ id: schema.agentMessages.id })
      .from(schema.agentMessages)
      .where(eq(schema.agentMessages.id, opts.rawMessageId))
      .limit(1);
    if (rows.length > 0) {
      safeMessageId = rows[0]!.id;
    }
  }

  return {
    safeProjectId: opts.projectExists ? opts.projectId : null,
    safeProviderId,
    safeMessageId,
  };
}

async function recordSkillRun(
  db: AppDatabase,
  params: {
    skillRunId: string;
    projectExists: boolean;
    projectId: string;
    rawMessageId: string | null;
    rawProviderId: string | null;
    modelId: string | null;
    status: 'succeeded' | 'failed';
    inputSummary: Record<string, unknown>;
    outputSummary: Record<string, unknown>;
    errorMessage?: string | null;
    startedAt: Date;
  },
): Promise<void> {
  const completedAt = new Date();
  const latencyMs = Math.max(0, completedAt.getTime() - params.startedAt.getTime());
  const { safeProjectId, safeProviderId, safeMessageId } = await resolveSafeSkillRunFks(db, {
    projectExists: params.projectExists,
    projectId: params.projectId,
    rawProviderId: params.rawProviderId,
    rawMessageId: params.rawMessageId,
  });

  await db.insert(schema.agentSkillRuns).values({
    id: params.skillRunId,
    projectId: safeProjectId,
    messageId: safeMessageId,
    skillName: 'ontology-architect',
    slot: 'deep_reasoning',
    providerId: safeProviderId,
    modelId: params.modelId,
    stage: 'ontology',
    status: params.status,
    inputSummaryJson: {
      ...params.inputSummary,
      ...(params.rawMessageId ? { rawMessageId: params.rawMessageId } : {}),
      ...(!params.projectExists ? { rawProjectId: params.projectId } : {}),
    },
    outputSummaryJson: {
      ...params.outputSummary,
      ...(params.rawProviderId ? { rawProviderId: params.rawProviderId } : {}),
    },
    errorMessage: params.errorMessage ?? null,
    latencyMs,
    startedAt: params.startedAt,
    completedAt,
  });
}

interface ResolvedEntityPoolItem {
  id: string;
  key: string;
  name: string;
  color: EntityColorKey;
  description: string;
  examples: string;
  origin: 'agent' | 'user';
  sortOrder: number;
  isNew: boolean;
}

interface ResolvedRelationPoolItem {
  id: string;
  key: string;
  name: string;
  label: string;
  fromTypeId: string;
  toTypeId: string;
  description: string;
  isSymmetric: boolean;
  origin: 'agent' | 'user';
  sortOrder: number;
  isNew: boolean;
}

interface ResolvedLensProjection {
  id: string;
  slug: string;
  name: string;
  shortLabel: string;
  tagline: string;
  description: string;
  entityMemberships: Array<{
    entityTypeId: string;
    overrideName: string | null;
    overrideDescription: string | null;
    overrideExamples: string | null;
  }>;
  relationMemberships: Array<{
    relationTypeId: string;
    overrideName: string | null;
    overrideLabel: string | null;
    overrideDescription: string | null;
  }>;
}

function resolveEntityLookup(
  ref: string,
  entities: ReadonlyArray<ResolvedEntityPoolItem>,
  aliasMap?: ReadonlyMap<string, string>,
): ResolvedEntityPoolItem | null {
  const trimmed = (ref || '').trim();
  if (!trimmed) return null;
  const norm = normalizeConceptKey(trimmed);

  const byIdOrKey = entities.find(
    (e) =>
      e.id === trimmed ||
      normalizeConceptKey(e.id) === norm ||
      normalizeConceptKey(e.key) === norm ||
      normalizeConceptKey(e.name) === norm,
  );
  if (byIdOrKey) return byIdOrKey;

  if (aliasMap) {
    const mappedId = aliasMap.get(norm);
    if (mappedId) {
      return entities.find((e) => e.id === mappedId) ?? null;
    }
  }

  return null;
}

function buildComplementaryFallbackLens(
  variantIdx: number,
  entities: ReadonlyArray<ResolvedEntityPoolItem>,
  relations: ReadonlyArray<ResolvedRelationPoolItem>,
): LlmInducedLens {
  if (variantIdx === 0) {
    return {
      slug: 'integrative',
      name: 'Integrative Socio-Technical Lens',
      shortLabel: 'Integrative',
      tagline: 'Full cross-modal view linking actors, spaces, assets, and records.',
      description: 'Projects the complete shared entity and relation pool across focused field slices.',
      entityMemberships: entities.map((e) => ({
        entityKey: e.key,
        overrideName: null,
        overrideDescription: null,
        overrideExamples: null,
      })),
      relationMemberships: relations.map((r) => ({
        relationKey: r.key,
        overrideName: null,
        overrideLabel: null,
        overrideDescription: null,
      })),
    };
  }

  if (variantIdx === 1) {
    const actorSlice = entities.slice(0, Math.max(2, Math.ceil(entities.length * 0.7)));
    const allowedIds = new Set(actorSlice.map((e) => e.id));
    const filteredRels = relations.filter(
      (r) => allowedIds.has(r.fromTypeId) && allowedIds.has(r.toTypeId),
    );
    const chosenRels = filteredRels.length > 0 ? filteredRels : relations.slice(0, Math.max(1, Math.ceil(relations.length / 2)));
    return {
      slug: 'experiential',
      name: 'Lived Experience & Practice Lens',
      shortLabel: 'Experiential',
      tagline: 'Foregrounds situated human navigation, perception, and everyday adaptations.',
      description: 'Focuses on actor-centered and spatial interactions surfaced in interviews and observations.',
      entityMemberships: actorSlice.map((e) => ({
        entityKey: e.key,
        overrideName: null,
        overrideDescription: null,
        overrideExamples: null,
      })),
      relationMemberships: chosenRels.map((r) => ({
        relationKey: r.key,
        overrideName: null,
        overrideLabel: null,
        overrideDescription: null,
      })),
    };
  }

  const auditSlice = entities.slice(Math.max(0, entities.length - Math.max(2, Math.ceil(entities.length * 0.7))));
  const allowedIds = new Set(auditSlice.map((e) => e.id));
  const filteredRels = relations.filter(
    (r) => allowedIds.has(r.fromTypeId) && allowedIds.has(r.toTypeId),
  );
  const chosenRels = filteredRels.length > 0 ? filteredRels : relations.slice(Math.floor(relations.length / 3));
  return {
    slug: 'diagnostic-audit',
    name: 'Technical & Institutional Audit Lens',
    shortLabel: 'Audit',
    tagline: 'Isolates material infrastructure, official records, and failure mechanisms.',
    description: 'Highlights structural, institutional, and causal accountability chains.',
    entityMemberships: auditSlice.map((e) => ({
      entityKey: e.key,
      overrideName: null,
      overrideDescription: null,
      overrideExamples: null,
    })),
    relationMemberships: chosenRels.map((r) => ({
      relationKey: r.key,
      overrideName: null,
      overrideLabel: null,
      overrideDescription: null,
    })),
  };
}

export async function runOntologyArchitect(
  rawInput: OntologyArchitectInput,
  ctx: SkillExecutionContext,
): Promise<OntologyArchitectOutput> {
  const startedAt = new Date();
  const projHash = shortHash(ctx.projectId, 6);
  const skillRunId = `sr-ont-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = OntologyArchitectInputSchema.parse(rawInput);
  const rawMessageId = input.messageId ?? null;
  let projectExists = false;
  let rawProviderId: string | null = null;
  let usedModelId: string | null = null;

  try {
    ctx.emitStep?.('Loading Stage 01 curated slices & current ontology pool…');

    // 1. Read project & Stage 01 context OUTSIDE any DB transaction
    const projectRows = await ctx.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, ctx.projectId))
      .limit(1);

    const project = projectRows[0];
    if (!project) {
      throw new ProjectNotFoundError(ctx.projectId);
    }
    projectExists = true;

    const [
      includedSources,
      projectAnchors,
      rawFocusedSlices,
      themes,
      existingEntityTypes,
      existingRelationTypes,
      existingLenses,
      existingMemberships,
      existingNodes,
      existingMentions,
      existingTriples,
      existingOverrides,
    ] = await Promise.all([
      ctx.db
        .select()
        .from(schema.sources)
        .where(eq(schema.sources.projectId, ctx.projectId))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db
        .select({
          id: schema.sourceAnchors.id,
          anchorKind: schema.sourceAnchors.anchorKind,
          structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson,
        })
        .from(schema.sourceAnchors)
        .where(eq(schema.sourceAnchors.projectId, ctx.projectId)),
      ctx.db
        .select()
        .from(schema.dataSlices)
        .where(eq(schema.dataSlices.projectId, ctx.projectId))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
      ctx.db
        .select()
        .from(schema.projectThemes)
        .where(eq(schema.projectThemes.projectId, ctx.projectId))
        .orderBy(asc(schema.projectThemes.sortOrder), asc(schema.projectThemes.id)),
      ctx.db
        .select()
        .from(schema.ontologyEntityTypes)
        .where(eq(schema.ontologyEntityTypes.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db
        .select()
        .from(schema.ontologyRelationTypes)
        .where(eq(schema.ontologyRelationTypes.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db
        .select()
        .from(schema.ontologyLenses)
        .where(eq(schema.ontologyLenses.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
      ctx.db
        .select()
        .from(schema.lensTypeMemberships)
        .where(eq(schema.lensTypeMemberships.projectId, ctx.projectId))
        .orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
      ctx.db
        .select({
          id: schema.canonicalNodes.id,
          primaryTypeId: schema.canonicalNodes.primaryTypeId,
        })
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, ctx.projectId)),
      ctx.db
        .select({
          entityTypeId: schema.entityMentions.entityTypeId,
        })
        .from(schema.entityMentions)
        .where(eq(schema.entityMentions.projectId, ctx.projectId)),
      ctx.db
        .select({
          relationTypeId: schema.relationTriples.relationTypeId,
        })
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, ctx.projectId)),
      ctx.db
        .select({
          relationTypeId: schema.userGraphOverrides.relationTypeId,
          payloadJson: schema.userGraphOverrides.payloadJson,
          active: schema.userGraphOverrides.active,
        })
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, ctx.projectId)),
    ]);

    const activeSources = includedSources.filter((s) => !s.isStagedPreset && s.included);
    const activeSourceMap = new Map(activeSources.map((s) => [s.id, s]));
    const anchorsById = new Map(projectAnchors.map((a) => [a.id, a]));
    const focusedSlices = rawFocusedSlices.filter(
      (sl) => !sl.isStagedPreset && sl.focused && activeSourceMap.has(sl.sourceId),
    );

    // 2. Enforce Strict Curate-First Gate BEFORE any LLM call or ontology write
    if (
      input.mode === 'induce_lenses' &&
      focusedSlices.length === 0
    ) {
      throw new CurateFirstGateError();
    }
    if (
      input.mode === 'evolve_dimension' &&
      focusedSlices.length === 0 &&
      existingEntityTypes.length === 0
    ) {
      throw new CurateFirstGateError();
    }

    // 3. Early Domain -> Range pre-validation if explicitEvolution has invalid endpoints
    const existingEntityAliasMap = new Map<string, string>();
    for (const et of existingEntityTypes) {
      existingEntityAliasMap.set(normalizeConceptKey(et.id), et.id);
      existingEntityAliasMap.set(normalizeConceptKey(et.name), et.id);
    }
    for (const m of existingMemberships) {
      if (m.memberKind === 'entity' && m.entityTypeId && m.overrideName) {
        existingEntityAliasMap.set(normalizeConceptKey(m.overrideName), m.entityTypeId);
      }
    }

    if (input.mode === 'evolve_dimension' && input.explicitEvolution) {
      const hint = input.explicitEvolution;
      const hintNewEntityNorm = hint.entityName ? normalizeConceptKey(hint.entityName) : null;
      for (const endpoint of [hint.fromTypeId, hint.toTypeId]) {
        if (endpoint && endpoint.trim().length > 0) {
          const normEnd = normalizeConceptKey(endpoint);
          const inExisting = existingEntityAliasMap.has(normEnd);
          const matchesNewHint = Boolean(hintNewEntityNorm && normEnd === hintNewEntityNorm);
          if (!inExisting && !matchesNewHint) {
            throw new OntologyValidationError(
              `Invalid Domain -> Range endpoint "${endpoint}": entity type does not exist in shared ontology pool.`,
            );
          }
        }
      }
    }

    // 4. Verify slot configuration before LLM call
    if (!(await ctx.modelRouter.isSlotConfigured('deep_reasoning'))) {
      throw new ModelNotConfiguredError('deep_reasoning');
    }

    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);

    const formatFocusedSliceLine = (sl: typeof focusedSlices[number]): string => {
      const src = activeSourceMap.get(sl.sourceId);
      return [
        `- [${sl.id}] (${src?.modality ?? 'document'} · ${src?.title ?? sl.sourceId} · ${sl.locator})`,
        `  Headline: ${sl.headline}`,
        `  Summary: ${sl.summary}`,
        sl.rawQuote ? `  Quote: "${sl.rawQuote.slice(0, 220)}"` : null,
        sl.signals.length > 0 ? `  Signals: ${sl.signals.join(', ')}` : null,
        sl.epistemicBoundary ? `  Boundary: ${sl.epistemicBoundary}` : null,
      ]
        .filter(Boolean)
        .join('\n');
    };

    const sourceCoverageManifest = buildSourceCoverageManifest(
      activeSources,
      focusedSlices,
      { anchorsById },
    );

    const sampledInductionSlices = sampleSlicesBalancedAcrossSources({
      slices: focusedSlices,
      sources: activeSources,
      maxSlices: 48,
      anchorsById,
    });
    const sliceContextLines = sampledInductionSlices.map(formatFocusedSliceLine);

    const themeContextLines = themes.map(
      (th) => `- [${th.slug}] ${th.label}: ${th.takeaway}`,
    );

    if (input.mode === 'induce_lenses') {
      ctx.emitStep?.('Inducing 3 comparative research lenses from focused slices…');

      const userPrompt = [
        `Project: ${project.title} (${project.caseDossierTitle})`,
        input.prompt ? `Researcher Framing Request: ${input.prompt}` : null,
        `Curated Stage 01 Themes (${themes.length}):`,
        ...(themeContextLines.length > 0 ? themeContextLines : ['- (none)']),
        '',
        `Active Sources Coverage Manifest (${activeSources.length} active source(s), ${focusedSlices.length} total focused slice(s)):`,
        ...(sourceCoverageManifest ? [sourceCoverageManifest] : ['- (none)']),
        '',
        `Focused Empirical Slices (stratified sample ${sampledInductionSlices.length} of ${focusedSlices.length} across all active sources):`,
        ...sliceContextLines,
        '',
        'Induce a project-shared pool of entity types (colors restricted to teal|lapis|amber|crimson|plum|forest) and directed Domain -> Range relation types covering ALL active sources in the manifest, and project EXACTLY 3 complementary research lenses over that shared pool.',
      ]
        .filter((line): line is string => line !== null)
        .join('\n');

      const llmRes = await ctx.modelRouter.generateStructured({
        slot: 'deep_reasoning',
        schemaName: 'ontology_induction',
        outputSchema: OntologyInductionLlmSchema,
        systemInstruction: skillDoc.body,
        userPrompt,
      });

      rawProviderId = llmRes.providerId;
      usedModelId = llmRes.modelId;
      const data = llmRes.data;

      ctx.emitStep?.('Validating Domain -> Range closure & persisting shared lens pool…');

      // Pre-compute preserved entity & relation IDs ('user' origin or referenced by triples/nodes/mentions/overrides)
      // so newly induced types (!existingMatch) NEVER collide with or overwrite preserved rows in onConflictDoUpdate
      const preReferencedRelationTypeIds = new Set<string>();
      for (const tr of existingTriples) {
        if (tr.relationTypeId) preReferencedRelationTypeIds.add(tr.relationTypeId);
      }
      for (const ov of existingOverrides) {
        if (ov.active && ov.relationTypeId) {
          preReferencedRelationTypeIds.add(ov.relationTypeId);
        }
      }
      const preservedExistingRelationIds = new Set<string>(
        existingRelationTypes
          .filter((rt) => rt.origin === 'user' || preReferencedRelationTypeIds.has(rt.id))
          .map((rt) => rt.id),
      );

      const preReferencedEntityTypeIds = new Set<string>();
      for (const n of existingNodes) {
        if (n.primaryTypeId) preReferencedEntityTypeIds.add(n.primaryTypeId);
      }
      for (const m of existingMentions) {
        if (m.entityTypeId) preReferencedEntityTypeIds.add(m.entityTypeId);
      }
      for (const ov of existingOverrides) {
        if (ov.active && typeof ov.payloadJson?.newEntityTypeId === 'string') {
          const retyped = ov.payloadJson.newEntityTypeId.trim();
          if (retyped) preReferencedEntityTypeIds.add(retyped);
        }
      }
      for (const rt of existingRelationTypes) {
        if (preservedExistingRelationIds.has(rt.id)) {
          preReferencedEntityTypeIds.add(rt.fromTypeId);
          preReferencedEntityTypeIds.add(rt.toTypeId);
        }
      }
      const preservedExistingEntityIds = new Set<string>(
        existingEntityTypes
          .filter((et) => et.origin === 'user' || preReferencedEntityTypeIds.has(et.id))
          .map((et) => et.id),
      );

      // Normalize & deduplicate shared entity types
      const existingByNormName = new Map(
        existingEntityTypes.map((et) => [normalizeConceptKey(et.name), et]),
      );
      const usedEntityIds = new Set<string>(preservedExistingEntityIds);
      const claimedEntityIds = new Set<string>();
      const seenEntityNormNames = new Map<string, ResolvedEntityPoolItem>();
      const keyToEntity = new Map<string, ResolvedEntityPoolItem>();
      const resolvedEntities: ResolvedEntityPoolItem[] = [];

      for (let i = 0; i < data.sharedEntityTypes.length; i++) {
        const rawEt = data.sharedEntityTypes[i]!;
        const cleanName = rawEt.name.trim();
        if (!cleanName) continue;
        const normName = normalizeConceptKey(cleanName);

        const already = seenEntityNormNames.get(normName);
        if (already) {
          if (rawEt.key.trim()) {
            keyToEntity.set(normalizeConceptKey(rawEt.key), already);
          }
          continue;
        }

        const existingMatch = existingByNormName.get(normName);
        const reuseExisting = Boolean(existingMatch && !claimedEntityIds.has(existingMatch.id));
        const baseEntityId = `et-${projHash}-${deterministicSlug(cleanName, 'entity')}`;
        let entityId: string;
        if (reuseExisting && existingMatch) {
          entityId = existingMatch.id;
        } else {
          entityId = baseEntityId;
          let suffix = 2;
          while (usedEntityIds.has(entityId)) {
            entityId = `${baseEntityId}-${suffix++}`;
          }
        }
        usedEntityIds.add(entityId);
        claimedEntityIds.add(entityId);

        const preserveUserMeta = Boolean(reuseExisting && existingMatch?.origin === 'user');
        const item: ResolvedEntityPoolItem = {
          id: entityId,
          key: rawEt.key.trim() || cleanName,
          name: preserveUserMeta && existingMatch ? existingMatch.name : cleanName,
          color:
            preserveUserMeta && existingMatch
              ? existingMatch.color
              : sanitizeEntityColor(rawEt.color, resolvedEntities.length),
          description:
            preserveUserMeta && existingMatch
              ? existingMatch.description
              : rawEt.description.trim() || `${cleanName} entity grounded in field slices.`,
          examples:
            preserveUserMeta && existingMatch ? existingMatch.examples : rawEt.examples.trim(),
          origin: preserveUserMeta ? 'user' : 'agent',
          sortOrder: resolvedEntities.length,
          isNew: !reuseExisting,
        };
        resolvedEntities.push(item);
        seenEntityNormNames.set(normName, item);
        keyToEntity.set(normalizeConceptKey(item.key), item);
        keyToEntity.set(normName, item);
        keyToEntity.set(normalizeConceptKey(item.id), item);
      }

      if (resolvedEntities.length === 0) {
        throw new OntologyValidationError(
          'Ontology induction returned 0 valid entity types from focused slices.',
        );
      }

      // Normalize & validate shared relation types (strict Domain -> Range)
      const existingRelByTripleKey = new Map(
        existingRelationTypes.map((rt) => [
          `${normalizeConceptKey(rt.name)}|${rt.fromTypeId}|${rt.toTypeId}`,
          rt,
        ]),
      );
      const usedRelationIds = new Set<string>(preservedExistingRelationIds);
      const claimedRelationIds = new Set<string>();
      const seenRelTripleKeys = new Map<string, ResolvedRelationPoolItem>();
      const keyToRelation = new Map<string, ResolvedRelationPoolItem>();
      const resolvedRelations: ResolvedRelationPoolItem[] = [];

      for (const rawRt of data.sharedRelationTypes) {
        const fromEt =
          keyToEntity.get(normalizeConceptKey(rawRt.fromEntityKey)) ??
          resolveEntityLookup(rawRt.fromEntityKey, resolvedEntities);
        const toEt =
          keyToEntity.get(normalizeConceptKey(rawRt.toEntityKey)) ??
          resolveEntityLookup(rawRt.toEntityKey, resolvedEntities);
        if (!fromEt || !toEt) {
          continue;
        }

        const formattedName = normalizeRelationName(rawRt.name, rawRt.label);
        const formattedLabel = normalizeRelationLabel(rawRt.label, formattedName);
        const tripleKey = `${normalizeConceptKey(formattedName)}|${fromEt.id}|${toEt.id}`;

        const alreadyRel = seenRelTripleKeys.get(tripleKey);
        if (alreadyRel) {
          if (rawRt.key.trim()) {
            keyToRelation.set(normalizeConceptKey(rawRt.key), alreadyRel);
          }
          continue;
        }

        const existingMatch = existingRelByTripleKey.get(tripleKey);
        const reuseExisting = Boolean(existingMatch && !claimedRelationIds.has(existingMatch.id));
        const baseRelId = `rt-${projHash}-${deterministicSlug(formattedName, 'rel')}`;
        let relId: string;
        if (reuseExisting && existingMatch) {
          relId = existingMatch.id;
        } else {
          relId = baseRelId;
          let suffix = 2;
          while (usedRelationIds.has(relId)) {
            relId = `${baseRelId}-${suffix++}`;
          }
        }
        usedRelationIds.add(relId);
        claimedRelationIds.add(relId);

        const preserveUserMeta = Boolean(reuseExisting && existingMatch?.origin === 'user');
        const relItem: ResolvedRelationPoolItem = {
          id: relId,
          key: rawRt.key.trim() || formattedName,
          name: preserveUserMeta && existingMatch ? existingMatch.name : formattedName,
          label: preserveUserMeta && existingMatch ? existingMatch.label : formattedLabel,
          fromTypeId: fromEt.id,
          toTypeId: toEt.id,
          description:
            preserveUserMeta && existingMatch
              ? existingMatch.description
              : rawRt.description.trim() || `${fromEt.name} ${formattedLabel} ${toEt.name}.`,
          isSymmetric:
            preserveUserMeta && existingMatch
              ? Boolean(existingMatch.isSymmetric)
              : Boolean(rawRt.isSymmetric),
          origin: preserveUserMeta ? 'user' : 'agent',
          sortOrder: resolvedRelations.length,
          isNew: !reuseExisting,
        };
        resolvedRelations.push(relItem);
        seenRelTripleKeys.set(tripleKey, relItem);
        keyToRelation.set(normalizeConceptKey(relItem.key), relItem);
        keyToRelation.set(normalizeConceptKey(relItem.name), relItem);
        keyToRelation.set(normalizeConceptKey(relItem.id), relItem);
      }

      if (resolvedRelations.length === 0 && resolvedEntities.length >= 1) {
        const fromEt = resolvedEntities[0]!;
        const toEt = resolvedEntities[Math.min(1, resolvedEntities.length - 1)]!;
        const fbTripleKey = `associated_with|${fromEt.id}|${toEt.id}`;
        const existingFb = existingRelByTripleKey.get(fbTripleKey);
        const reuseExistingFb = Boolean(existingFb && !claimedRelationIds.has(existingFb.id));
        const baseFallbackId = `rt-${projHash}-associated-with`;
        let fallbackId = reuseExistingFb && existingFb ? existingFb.id : baseFallbackId;
        if (!reuseExistingFb) {
          let fbSuffix = 2;
          while (usedRelationIds.has(fallbackId)) {
            fallbackId = `${baseFallbackId}-${fbSuffix++}`;
          }
        }
        usedRelationIds.add(fallbackId);
        claimedRelationIds.add(fallbackId);
        const preserveFbUser = Boolean(reuseExistingFb && existingFb?.origin === 'user');
        const fallbackRel: ResolvedRelationPoolItem = {
          id: fallbackId,
          key: 'ASSOCIATED_WITH',
          name: preserveFbUser && existingFb ? existingFb.name : 'ASSOCIATED_WITH',
          label: preserveFbUser && existingFb ? existingFb.label : 'associated with',
          fromTypeId: fromEt.id,
          toTypeId: toEt.id,
          description:
            preserveFbUser && existingFb
              ? existingFb.description
              : `Empirical association between ${fromEt.name} and ${toEt.name}.`,
          isSymmetric:
            preserveFbUser && existingFb
              ? Boolean(existingFb.isSymmetric)
              : fromEt.id === toEt.id,
          origin: preserveFbUser ? 'user' : 'agent',
          sortOrder: 0,
          isNew: !reuseExistingFb,
        };
        resolvedRelations.push(fallbackRel);
        keyToRelation.set('associated_with', fallbackRel);
      }

      const resolvedEntityById = new Map(resolvedEntities.map((e) => [e.id, e]));
      const resolvedRelationById = new Map(resolvedRelations.map((r) => [r.id, r]));

      // Ensure exact 3 complementary lenses with unique slugs and Endpoint Membership Closure
      const rawLensCandidates: LlmInducedLens[] = [...data.lenses.slice(0, 3)];
      while (rawLensCandidates.length < 3) {
        rawLensCandidates.push(
          buildComplementaryFallbackLens(
            rawLensCandidates.length,
            resolvedEntities,
            resolvedRelations,
          ),
        );
      }

      const usedSlugs = new Set<string>();
      const usedLensIds = new Set<string>();
      const finalLenses: ResolvedLensProjection[] = [];
      const coveredEntityIds = new Set<string>();
      const coveredRelationIds = new Set<string>();

      for (let idx = 0; idx < 3; idx++) {
        const rawLens = rawLensCandidates[idx]!;
        let baseSlug = deterministicSlug(rawLens.slug || rawLens.shortLabel || rawLens.name, `lens-${idx + 1}`);
        if (baseSlug === 'custom') {
          baseSlug = 'custom-view';
        }
        let slug = baseSlug;
        let slugSeq = 2;
        while (usedSlugs.has(slug)) {
          slug = `${baseSlug}-${slugSeq++}`;
        }
        usedSlugs.add(slug);

        let lensDbId = `lens-${projHash}-${slug}`;
        let idSeq = 2;
        while (usedLensIds.has(lensDbId)) {
          lensDbId = `lens-${projHash}-${slug}-${idSeq++}`;
        }
        usedLensIds.add(lensDbId);

        const entityMembershipMap = new Map<
          string,
          {
            entityTypeId: string;
            overrideName: string | null;
            overrideDescription: string | null;
            overrideExamples: string | null;
          }
        >();

        for (const em of rawLens.entityMemberships) {
          const matched =
            keyToEntity.get(normalizeConceptKey(em.entityKey)) ??
            resolveEntityLookup(em.entityKey, resolvedEntities);
          if (!matched || entityMembershipMap.has(matched.id)) continue;
          entityMembershipMap.set(matched.id, {
            entityTypeId: matched.id,
            overrideName: cleanOverride(em.overrideName, matched.name),
            overrideDescription: cleanOverride(em.overrideDescription, matched.description),
            overrideExamples: cleanOverride(em.overrideExamples, matched.examples),
          });
        }

        const relationMembershipMap = new Map<
          string,
          {
            relationTypeId: string;
            overrideName: string | null;
            overrideLabel: string | null;
            overrideDescription: string | null;
          }
        >();

        for (const rm of rawLens.relationMemberships) {
          const matched =
            keyToRelation.get(normalizeConceptKey(rm.relationKey)) ??
            resolvedRelations.find(
              (r) =>
                r.id === rm.relationKey ||
                normalizeConceptKey(r.key) === normalizeConceptKey(rm.relationKey) ||
                normalizeConceptKey(r.name) === normalizeConceptKey(rm.relationKey) ||
                normalizeConceptKey(r.label) === normalizeConceptKey(rm.relationKey),
            );
          if (!matched || relationMembershipMap.has(matched.id)) continue;
          const formattedOverrideName = rm.overrideName
            ? normalizeRelationName(rm.overrideName)
            : null;
          relationMembershipMap.set(matched.id, {
            relationTypeId: matched.id,
            overrideName: cleanOverride(formattedOverrideName, matched.name),
            overrideLabel: cleanOverride(rm.overrideLabel, matched.label),
            overrideDescription: cleanOverride(rm.overrideDescription, matched.description),
          });
        }

        if (entityMembershipMap.size === 0) {
          for (const et of resolvedEntities) {
            entityMembershipMap.set(et.id, {
              entityTypeId: et.id,
              overrideName: null,
              overrideDescription: null,
              overrideExamples: null,
            });
          }
        }

        if (relationMembershipMap.size === 0) {
          for (const rt of resolvedRelations) {
            if (entityMembershipMap.has(rt.fromTypeId) && entityMembershipMap.has(rt.toTypeId)) {
              relationMembershipMap.set(rt.id, {
                relationTypeId: rt.id,
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
              });
            }
          }
        }

        // Enforce Endpoint Membership Closure: every relation's endpoints MUST be entity members
        for (const rm of relationMembershipMap.values()) {
          const rt = resolvedRelationById.get(rm.relationTypeId);
          if (!rt) continue;
          for (const endpointId of [rt.fromTypeId, rt.toTypeId]) {
            if (!entityMembershipMap.has(endpointId) && resolvedEntityById.has(endpointId)) {
              entityMembershipMap.set(endpointId, {
                entityTypeId: endpointId,
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              });
            }
          }
        }

        for (const eid of entityMembershipMap.keys()) coveredEntityIds.add(eid);
        for (const rid of relationMembershipMap.keys()) coveredRelationIds.add(rid);

        finalLenses.push({
          id: lensDbId,
          slug,
          name: rawLens.name.trim() || `Lens ${idx + 1}`,
          shortLabel: (rawLens.shortLabel.trim() || rawLens.name.trim() || `Lens ${idx + 1}`).slice(
            0,
            24,
          ),
          tagline:
            rawLens.tagline.trim() ||
            `Comparative research perspective ${idx + 1} grounded in Stage 01 slices.`,
          description:
            rawLens.description.trim() ||
            rawLens.tagline.trim() ||
            `Analytical lens ${idx + 1}.`,
          entityMemberships: Array.from(entityMembershipMap.values()),
          relationMemberships: Array.from(relationMembershipMap.values()),
        });
      }

      // Guarantee 100% union pool coverage across the 3 lenses by attaching any uncovered pool item to Lens 0
      const primaryLens = finalLenses[0]!;
      const primaryEntSet = new Set(primaryLens.entityMemberships.map((m) => m.entityTypeId));
      const primaryRelSet = new Set(primaryLens.relationMemberships.map((m) => m.relationTypeId));

      for (const et of resolvedEntities) {
        if (!coveredEntityIds.has(et.id) && !primaryEntSet.has(et.id)) {
          primaryLens.entityMemberships.push({
            entityTypeId: et.id,
            overrideName: null,
            overrideDescription: null,
            overrideExamples: null,
          });
          primaryEntSet.add(et.id);
        }
      }

      for (const rt of resolvedRelations) {
        if (!coveredRelationIds.has(rt.id) && !primaryRelSet.has(rt.id)) {
          for (const endpointId of [rt.fromTypeId, rt.toTypeId]) {
            if (!primaryEntSet.has(endpointId)) {
              primaryLens.entityMemberships.push({
                entityTypeId: endpointId,
                overrideName: null,
                overrideDescription: null,
                overrideExamples: null,
              });
              primaryEntSet.add(endpointId);
            }
          }
          primaryLens.relationMemberships.push({
            relationTypeId: rt.id,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
          });
          primaryRelSet.add(rt.id);
        }
      }

      const recNorm = deterministicSlug(data.recommendedActiveLensSlug || '', 'lens');
      const matchedActiveLens =
        finalLenses.find(
          (l) =>
            l.slug === data.recommendedActiveLensSlug.trim() ||
            l.slug === recNorm ||
            normalizeConceptKey(l.name) === normalizeConceptKey(data.recommendedActiveLensSlug),
        ) ?? finalLenses[0]!;
      const activeLensSlug = matchedActiveLens.slug;
      const nextSchemaVersion = project.schemaVersion + 1;
      const now = new Date();

      const referencedRelationTypeIds = new Set<string>();
      for (const tr of existingTriples) {
        if (tr.relationTypeId) referencedRelationTypeIds.add(tr.relationTypeId);
      }
      for (const ov of existingOverrides) {
        if (ov.active && ov.relationTypeId) {
          referencedRelationTypeIds.add(ov.relationTypeId);
        }
      }

      const referencedEntityTypeIds = new Set<string>();
      for (const n of existingNodes) {
        if (n.primaryTypeId) referencedEntityTypeIds.add(n.primaryTypeId);
      }
      for (const m of existingMentions) {
        if (m.entityTypeId) referencedEntityTypeIds.add(m.entityTypeId);
      }
      for (const ov of existingOverrides) {
        if (ov.active && typeof ov.payloadJson?.newEntityTypeId === 'string') {
          const retyped = ov.payloadJson.newEntityTypeId.trim();
          if (retyped) referencedEntityTypeIds.add(retyped);
        }
      }

      await ctx.db.transaction(async (tx) => {
        const [txNodes, txMentions, txTriples, txOverrides, txRelTypes, txEntTypes] =
          await Promise.all([
            tx
              .select({ primaryTypeId: schema.canonicalNodes.primaryTypeId })
              .from(schema.canonicalNodes)
              .where(eq(schema.canonicalNodes.projectId, ctx.projectId)),
            tx
              .select({ entityTypeId: schema.entityMentions.entityTypeId })
              .from(schema.entityMentions)
              .where(eq(schema.entityMentions.projectId, ctx.projectId)),
            tx
              .select({ relationTypeId: schema.relationTriples.relationTypeId })
              .from(schema.relationTriples)
              .where(eq(schema.relationTriples.projectId, ctx.projectId)),
            tx
              .select({
                relationTypeId: schema.userGraphOverrides.relationTypeId,
                payloadJson: schema.userGraphOverrides.payloadJson,
                active: schema.userGraphOverrides.active,
              })
              .from(schema.userGraphOverrides)
              .where(eq(schema.userGraphOverrides.projectId, ctx.projectId)),
            tx
              .select()
              .from(schema.ontologyRelationTypes)
              .where(eq(schema.ontologyRelationTypes.projectId, ctx.projectId)),
            tx
              .select()
              .from(schema.ontologyEntityTypes)
              .where(eq(schema.ontologyEntityTypes.projectId, ctx.projectId)),
          ]);

        for (const tr of txTriples) {
          if (tr.relationTypeId) referencedRelationTypeIds.add(tr.relationTypeId);
        }
        for (const ov of txOverrides) {
          if (ov.active && ov.relationTypeId) {
            referencedRelationTypeIds.add(ov.relationTypeId);
          }
          if (ov.active && typeof ov.payloadJson?.newEntityTypeId === 'string') {
            const retyped = ov.payloadJson.newEntityTypeId.trim();
            if (retyped) referencedEntityTypeIds.add(retyped);
          }
        }
        for (const n of txNodes) {
          if (n.primaryTypeId) referencedEntityTypeIds.add(n.primaryTypeId);
        }
        for (const m of txMentions) {
          if (m.entityTypeId) referencedEntityTypeIds.add(m.entityTypeId);
        }

        const txPreservedRelIds = new Set(
          txRelTypes
            .filter((rt) => rt.origin === 'user' || referencedRelationTypeIds.has(rt.id))
            .map((rt) => rt.id),
        );
        for (const rt of txRelTypes) {
          if (txPreservedRelIds.has(rt.id)) {
            referencedEntityTypeIds.add(rt.fromTypeId);
            referencedEntityTypeIds.add(rt.toTypeId);
          }
        }
        const txPreservedEntIds = new Set(
          txEntTypes
            .filter((et) => et.origin === 'user' || referencedEntityTypeIds.has(et.id))
            .map((et) => et.id),
        );

        // Guard against any concurrent insert/update between pre-LLM read and tx:
        // ensure no newly minted (!existingMatch -> isNew) ID collides with any surviving preserved row
        const txUsedEntIds = new Set<string>([
          ...txPreservedEntIds,
          ...resolvedEntities.map((e) => e.id),
        ]);
        for (const et of resolvedEntities) {
          if (et.isNew && txPreservedEntIds.has(et.id)) {
            const oldId = et.id;
            const baseId = `et-${projHash}-${deterministicSlug(et.name, 'entity')}`;
            let suffix = 2;
            let reminted = `${baseId}-${suffix++}`;
            while (txUsedEntIds.has(reminted)) {
              reminted = `${baseId}-${suffix++}`;
            }
            txUsedEntIds.add(reminted);
            et.id = reminted;
            for (const rt of resolvedRelations) {
              if (rt.fromTypeId === oldId) rt.fromTypeId = reminted;
              if (rt.toTypeId === oldId) rt.toTypeId = reminted;
            }
            for (const lens of finalLenses) {
              for (const em of lens.entityMemberships) {
                if (em.entityTypeId === oldId) em.entityTypeId = reminted;
              }
            }
          }
        }

        const txUsedRelIds = new Set<string>([
          ...txPreservedRelIds,
          ...resolvedRelations.map((r) => r.id),
        ]);
        for (const rt of resolvedRelations) {
          if (rt.isNew && txPreservedRelIds.has(rt.id)) {
            const oldId = rt.id;
            const baseId = `rt-${projHash}-${deterministicSlug(rt.name, 'rel')}`;
            let suffix = 2;
            let reminted = `${baseId}-${suffix++}`;
            while (txUsedRelIds.has(reminted)) {
              reminted = `${baseId}-${suffix++}`;
            }
            txUsedRelIds.add(reminted);
            rt.id = reminted;
            for (const lens of finalLenses) {
              for (const rm of lens.relationMemberships) {
                if (rm.relationTypeId === oldId) rm.relationTypeId = reminted;
              }
            }
          }
        }

        const newPoolEntityIds = new Set(resolvedEntities.map((e) => e.id));
        const newPoolRelationIds = new Set(resolvedRelations.map((r) => r.id));

        await tx
          .delete(schema.lensTypeMemberships)
          .where(eq(schema.lensTypeMemberships.projectId, ctx.projectId));
        await tx
          .delete(schema.ontologyLenses)
          .where(eq(schema.ontologyLenses.projectId, ctx.projectId));

        // Remove ONLY stale unreferenced agent relation/entity types so ON DELETE CASCADE never drops triples or user types
        const staleRelIds = txRelTypes
          .filter(
            (rt) =>
              rt.origin === 'agent' &&
              !newPoolRelationIds.has(rt.id) &&
              !referencedRelationTypeIds.has(rt.id),
          )
          .map((rt) => rt.id);
        const staleRelIdSet = new Set(staleRelIds);
        if (staleRelIds.length > 0) {
          await tx
            .delete(schema.ontologyRelationTypes)
            .where(inArray(schema.ontologyRelationTypes.id, staleRelIds));
        }

        // Protect endpoints of ALL surviving ontology_relation_types (e.g. 'user' custom relations or triple-backed relations)
        for (const rt of txRelTypes) {
          if (!staleRelIdSet.has(rt.id)) {
            referencedEntityTypeIds.add(rt.fromTypeId);
            referencedEntityTypeIds.add(rt.toTypeId);
          }
        }
        for (const rt of resolvedRelations) {
          referencedEntityTypeIds.add(rt.fromTypeId);
          referencedEntityTypeIds.add(rt.toTypeId);
        }

        const staleEntIds = txEntTypes
          .filter(
            (et) =>
              et.origin === 'agent' &&
              !newPoolEntityIds.has(et.id) &&
              !referencedEntityTypeIds.has(et.id),
          )
          .map((et) => et.id);
        if (staleEntIds.length > 0) {
          await tx
            .delete(schema.ontologyEntityTypes)
            .where(inArray(schema.ontologyEntityTypes.id, staleEntIds));
        }

        for (const et of resolvedEntities) {
          const isUserOrigin = et.origin === 'user';
          await tx
            .insert(schema.ontologyEntityTypes)
            .values({
              id: et.id,
              projectId: ctx.projectId,
              name: et.name,
              color: et.color,
              description: et.description,
              examples: et.examples,
              origin: et.origin,
              sortOrder: et.sortOrder,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: schema.ontologyEntityTypes.id,
              set: isUserOrigin
                ? {
                    sortOrder: et.sortOrder,
                    updatedAt: now,
                  }
                : {
                    name: et.name,
                    color: et.color,
                    description: et.description,
                    examples: et.examples,
                    sortOrder: et.sortOrder,
                    updatedAt: now,
                  },
            });
        }

        for (const rt of resolvedRelations) {
          const isUserOrigin = rt.origin === 'user';
          await tx
            .insert(schema.ontologyRelationTypes)
            .values({
              id: rt.id,
              projectId: ctx.projectId,
              name: rt.name,
              label: rt.label,
              fromTypeId: rt.fromTypeId,
              toTypeId: rt.toTypeId,
              description: rt.description,
              isSymmetric: rt.isSymmetric,
              origin: rt.origin,
              sortOrder: rt.sortOrder,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: schema.ontologyRelationTypes.id,
              set: isUserOrigin
                ? {
                    sortOrder: rt.sortOrder,
                    updatedAt: now,
                  }
                : {
                    name: rt.name,
                    label: rt.label,
                    fromTypeId: rt.fromTypeId,
                    toTypeId: rt.toTypeId,
                    description: rt.description,
                    isSymmetric: rt.isSymmetric,
                    sortOrder: rt.sortOrder,
                    updatedAt: now,
                  },
            });
        }

        for (let lIdx = 0; lIdx < finalLenses.length; lIdx++) {
          const lens = finalLenses[lIdx]!;
          await tx.insert(schema.ontologyLenses).values({
            id: lens.id,
            projectId: ctx.projectId,
            slug: lens.slug,
            name: lens.name,
            shortLabel: lens.shortLabel,
            tagline: lens.tagline,
            description: lens.description,
            origin: 'agent',
            sortOrder: lIdx,
            createdAt: now,
            updatedAt: now,
          });

          for (let eIdx = 0; eIdx < lens.entityMemberships.length; eIdx++) {
            const em = lens.entityMemberships[eIdx]!;
            await tx.insert(schema.lensTypeMemberships).values({
              id: `ltm-${projHash}-${lens.slug}-ent-${eIdx}-${shortHash(em.entityTypeId, 4)}`,
              projectId: ctx.projectId,
              lensId: lens.id,
              memberKind: 'entity',
              entityTypeId: em.entityTypeId,
              relationTypeId: null,
              overrideName: em.overrideName,
              overrideLabel: null,
              overrideDescription: em.overrideDescription,
              overrideExamples: em.overrideExamples,
              sortOrder: eIdx,
            });
          }

          for (let rIdx = 0; rIdx < lens.relationMemberships.length; rIdx++) {
            const rm = lens.relationMemberships[rIdx]!;
            await tx.insert(schema.lensTypeMemberships).values({
              id: `ltm-${projHash}-${lens.slug}-rel-${rIdx}-${shortHash(rm.relationTypeId, 4)}`,
              projectId: ctx.projectId,
              lensId: lens.id,
              memberKind: 'relation',
              entityTypeId: null,
              relationTypeId: rm.relationTypeId,
              overrideName: rm.overrideName,
              overrideLabel: rm.overrideLabel,
              overrideDescription: rm.overrideDescription,
              overrideExamples: null,
              sortOrder: rIdx,
            });
          }
        }

        const prevUi = project.uiStateJson ?? {};
        const nextNotice = `Induced 3 research lenses over ${resolvedEntities.length} entity types & ${resolvedRelations.length} relation types (Schema v${nextSchemaVersion}).`;
        await tx
          .update(schema.projects)
          .set({
            activeStage: project.activeStage === 'sources' ? 'ontology' : project.activeStage,
            ontologyColdStart: false,
            activeLensId: activeLensSlug,
            schemaVersion: nextSchemaVersion,
            uiStateJson: {
              ...prevUi,
              notice: nextNotice,
              seq: (prevUi.seq ?? 1) + 1,
            },
            updatedAt: now,
          })
          .where(eq(schema.projects.id, ctx.projectId));
      });

      const unionEntityTypeIds = resolvedEntities.map((e) => e.id);
      const unionRelationTypeIds = resolvedRelations.map((r) => r.id);

      await recordSkillRun(ctx.db, {
        skillRunId,
        projectExists,
        projectId: ctx.projectId,
        rawMessageId,
        rawProviderId,
        modelId: usedModelId,
        status: 'succeeded',
        inputSummary: {
          mode: input.mode,
          focusedSliceCount: focusedSlices.length,
          prompt: input.prompt ?? null,
        },
        outputSummary: {
          schemaVersion: nextSchemaVersion,
          activeLensId: activeLensSlug,
          lensSlugs: finalLenses.map((l) => l.slug),
          unionEntityTypeCount: unionEntityTypeIds.length,
          unionRelationTypeCount: unionRelationTypeIds.length,
        },
        startedAt,
      });

      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      const pageSummary = `Induced 3 comparative lenses (${finalLenses.map((l) => l.shortLabel).join(' · ')}) at Schema v${nextSchemaVersion}.`;
      const actions: AgentActionChip[] = [
        ...finalLenses.map((l) => ({
          id: `act-lens-${l.slug}`,
          label: `Switch to ${l.shortLabel}`,
          actionType: 'apply_lens' as const,
          payload: l.slug,
        })),
        {
          id: 'act-goto-studio',
          label: 'Explore Knowledge Graph',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      ];

      return {
        mode: 'induce_lenses',
        schemaVersion: nextSchemaVersion,
        activeLensId: activeLensSlug,
        lenses: workspace.lenses ?? [],
        unionEntityTypeIds,
        unionRelationTypeIds,
        targetEntityTypeIds: unionEntityTypeIds,
        targetRelationTypeIds: unionRelationTypeIds,
        addedEntityTypeIds: unionEntityTypeIds,
        addedRelationTypeIds: unionRelationTypeIds,
        replyText:
          data.replyText.trim() ||
          `Induced 3 complementary lenses (${finalLenses.map((l) => l.name).join(', ')}) over ${unionEntityTypeIds.length} shared entity types and ${unionRelationTypeIds.length} relation types.`,
        pageUpdate: {
          stage: 'ontology',
          summary: pageSummary,
        },
        actions,
        skillRunId,
        workspace,
      };
    }

    // --- Branch B: mode === 'evolve_dimension' ---
    ctx.emitStep?.('Evolving ontology schema with custom dimension…');

    const existingEntityLines = existingEntityTypes.map(
      (et) => `- [${et.id}] ${et.name} (${et.color}): ${et.description}`,
    );
    const existingRelationLines = existingRelationTypes.map(
      (rt) => `- [${rt.id}] ${rt.name} ("${rt.label}"): ${rt.fromTypeId} -> ${rt.toTypeId}`,
    );
    const sampledEvolutionSlices = sampleSlicesBalancedAcrossSources({
      slices: focusedSlices,
      sources: activeSources,
      maxSlices: 24,
      anchorsById,
    });
    const evolutionSliceLines = sampledEvolutionSlices.map(formatFocusedSliceLine);

    const evolutionPrompt = [
      `Project: ${project.title} (Current Schema v${project.schemaVersion}, activeLens=${project.activeLensId ?? 'none'})`,
      `Existing Shared Entity Types (${existingEntityTypes.length}):`,
      ...(existingEntityLines.length > 0 ? existingEntityLines : ['- (none)']),
      '',
      `Existing Shared Relation Types (${existingRelationTypes.length}):`,
      ...(existingRelationLines.length > 0 ? existingRelationLines : ['- (none)']),
      '',
      input.prompt ? `Researcher Evolution Request: ${input.prompt}` : null,
      input.explicitEvolution
        ? `Explicit Structured Hint: ${JSON.stringify(input.explicitEvolution)}`
        : null,
      '',
      `Active Sources Coverage Manifest (${activeSources.length} active source(s), ${focusedSlices.length} total focused slice(s)):`,
      ...(sourceCoverageManifest ? [sourceCoverageManifest] : ['- (none)']),
      '',
      `Focused Empirical Slices (stratified sample ${sampledEvolutionSlices.length} of ${focusedSlices.length} across all active sources):`,
      ...evolutionSliceLines,
      '',
      'Propose ONLY minimal new entity types and/or directed Domain -> Range relation types requested by the researcher. Reuse existing entity type IDs/names for existing concepts.',
    ]
      .filter((line): line is string => line !== null)
      .join('\n');

    const llmEvo = await ctx.modelRouter.generateStructured({
      slot: 'deep_reasoning',
      schemaName: 'ontology_evolution',
      outputSchema: OntologyEvolutionLlmSchema,
      systemInstruction: skillDoc.body,
      userPrompt: evolutionPrompt,
    });

    rawProviderId = llmEvo.providerId;
    usedModelId = llmEvo.modelId;
    const evoData = llmEvo.data;

    ctx.emitStep?.('Validating incremental Domain -> Range types & updating custom lens…');

    // Merge explicitEvolution hint at top priority if supplied
    const candidateRawEntities: LlmPoolEntityType[] = [...evoData.newEntityTypes];
    if (input.explicitEvolution?.entityName?.trim()) {
      const explicitName = input.explicitEvolution.entityName.trim();
      const alreadyPresent = candidateRawEntities.some(
        (e) => normalizeConceptKey(e.name) === normalizeConceptKey(explicitName),
      );
      if (!alreadyPresent) {
        candidateRawEntities.unshift({
          key: explicitName,
          name: explicitName,
          color: sanitizeEntityColor(
            input.explicitEvolution.color,
            existingEntityTypes.length,
          ),
          description:
            input.explicitEvolution.description?.trim() ||
            `Custom dimension: ${explicitName}.`,
          examples: input.explicitEvolution.examples?.trim() || '',
        });
      }
    }

    const candidateRawRelations = [...evoData.newRelationTypes];
    if (
      input.explicitEvolution?.relationName?.trim() &&
      input.explicitEvolution.fromTypeId?.trim() &&
      input.explicitEvolution.toTypeId?.trim()
    ) {
      const explicitRelName = input.explicitEvolution.relationName.trim();
      const alreadyPresent = candidateRawRelations.some(
        (r) =>
          normalizeRelationName(r.name, r.label) ===
          normalizeRelationName(explicitRelName, input.explicitEvolution?.relationLabel ?? ''),
      );
      if (!alreadyPresent) {
        candidateRawRelations.unshift({
          name: explicitRelName,
          label:
            input.explicitEvolution.relationLabel?.trim() ||
            normalizeRelationLabel('', explicitRelName),
          fromRef: input.explicitEvolution.fromTypeId.trim(),
          toRef: input.explicitEvolution.toTypeId.trim(),
          description:
            input.explicitEvolution.description?.trim() ||
            `Custom relation ${explicitRelName}.`,
          isSymmetric: Boolean(input.explicitEvolution.isSymmetric),
        });
      }
    }

    const poolEntities: ResolvedEntityPoolItem[] = existingEntityTypes.map((et, idx) => ({
      id: et.id,
      key: et.id,
      name: et.name,
      color: et.color,
      description: et.description,
      examples: et.examples,
      origin: et.origin,
      sortOrder: et.sortOrder ?? idx,
      isNew: false,
    }));

    const usedEntityIds = new Set(poolEntities.map((e) => e.id));
    const entityByNormName = new Map(
      poolEntities.map((e) => [normalizeConceptKey(e.name), e]),
    );
    const keyLookup = new Map<string, ResolvedEntityPoolItem>();
    for (const e of poolEntities) {
      keyLookup.set(normalizeConceptKey(e.id), e);
      keyLookup.set(normalizeConceptKey(e.name), e);
    }
    for (const [aliasNorm, targetId] of existingEntityAliasMap.entries()) {
      const found = poolEntities.find((e) => e.id === targetId);
      if (found) keyLookup.set(aliasNorm, found);
    }

    const newlyAddedEntities: ResolvedEntityPoolItem[] = [];
    const touchedEntityIds = new Set<string>();

    for (const rawEt of candidateRawEntities) {
      const cleanName = rawEt.name.trim();
      if (!cleanName) continue;
      const normName = normalizeConceptKey(cleanName);
      const existingMatch = entityByNormName.get(normName) ?? keyLookup.get(normName);
      if (existingMatch) {
        if (rawEt.key.trim()) {
          keyLookup.set(normalizeConceptKey(rawEt.key), existingMatch);
        }
        touchedEntityIds.add(existingMatch.id);
        continue;
      }

      let newId = `et-${projHash}-${deterministicSlug(cleanName, 'custom-et')}`;
      let suffix = 2;
      while (usedEntityIds.has(newId)) {
        newId = `et-${projHash}-${deterministicSlug(cleanName, 'custom-et')}-${suffix++}`;
      }
      usedEntityIds.add(newId);

      const created: ResolvedEntityPoolItem = {
        id: newId,
        key: rawEt.key.trim() || cleanName,
        name: cleanName,
        color: sanitizeEntityColor(rawEt.color, poolEntities.length),
        description: rawEt.description.trim() || `Custom entity type ${cleanName}.`,
        examples: rawEt.examples.trim(),
        origin: 'user',
        sortOrder: poolEntities.length,
        isNew: true,
      };
      poolEntities.push(created);
      newlyAddedEntities.push(created);
      touchedEntityIds.add(created.id);
      entityByNormName.set(normName, created);
      keyLookup.set(normName, created);
      keyLookup.set(normalizeConceptKey(created.id), created);
      keyLookup.set(normalizeConceptKey(created.key), created);
    }

    const poolRelations: ResolvedRelationPoolItem[] = existingRelationTypes.map((rt, idx) => ({
      id: rt.id,
      key: rt.id,
      name: rt.name,
      label: rt.label,
      fromTypeId: rt.fromTypeId,
      toTypeId: rt.toTypeId,
      description: rt.description,
      isSymmetric: rt.isSymmetric,
      origin: rt.origin,
      sortOrder: rt.sortOrder ?? idx,
      isNew: false,
    }));

    const usedRelationIds = new Set(poolRelations.map((r) => r.id));
    const existingRelKeys = new Map(
      poolRelations.map((r) => [
        `${normalizeConceptKey(r.name)}|${r.fromTypeId}|${r.toTypeId}`,
        r,
      ]),
    );

    const newlyAddedRelations: ResolvedRelationPoolItem[] = [];
    const touchedRelationIds = new Set<string>();

    for (const rawRt of candidateRawRelations) {
      const fromEt =
        keyLookup.get(normalizeConceptKey(rawRt.fromRef)) ??
        resolveEntityLookup(rawRt.fromRef, poolEntities, existingEntityAliasMap);
      const toEt =
        keyLookup.get(normalizeConceptKey(rawRt.toRef)) ??
        resolveEntityLookup(rawRt.toRef, poolEntities, existingEntityAliasMap);

      if (!fromEt || !toEt) {
        if (input.explicitEvolution?.relationName) {
          throw new OntologyValidationError(
            `Invalid Domain -> Range on relation "${rawRt.name}": could not resolve endpoints "${rawRt.fromRef}" -> "${rawRt.toRef}".`,
          );
        }
        continue;
      }

      const formattedName = normalizeRelationName(rawRt.name, rawRt.label);
      const formattedLabel = normalizeRelationLabel(rawRt.label, formattedName);
      const tripleKey = `${normalizeConceptKey(formattedName)}|${fromEt.id}|${toEt.id}`;

      const existingMatch = existingRelKeys.get(tripleKey);
      if (existingMatch) {
        touchedRelationIds.add(existingMatch.id);
        touchedEntityIds.add(existingMatch.fromTypeId);
        touchedEntityIds.add(existingMatch.toTypeId);
        continue;
      }

      let relId = `rt-${projHash}-${deterministicSlug(formattedName, 'custom-rt')}`;
      let suffix = 2;
      while (usedRelationIds.has(relId)) {
        relId = `rt-${projHash}-${deterministicSlug(formattedName, 'custom-rt')}-${suffix++}`;
      }
      usedRelationIds.add(relId);

      const createdRel: ResolvedRelationPoolItem = {
        id: relId,
        key: formattedName,
        name: formattedName,
        label: formattedLabel,
        fromTypeId: fromEt.id,
        toTypeId: toEt.id,
        description:
          rawRt.description.trim() || `${fromEt.name} ${formattedLabel} ${toEt.name}.`,
        isSymmetric: Boolean(rawRt.isSymmetric),
        origin: 'user',
        sortOrder: poolRelations.length,
        isNew: true,
      };
      poolRelations.push(createdRel);
      newlyAddedRelations.push(createdRel);
      existingRelKeys.set(tripleKey, createdRel);
      touchedRelationIds.add(createdRel.id);
      touchedEntityIds.add(fromEt.id);
      touchedEntityIds.add(toEt.id);
    }

    if (
      newlyAddedEntities.length === 0 &&
      newlyAddedRelations.length === 0 &&
      touchedEntityIds.size === 0 &&
      touchedRelationIds.size === 0
    ) {
      throw new OntologyValidationError(
        'Ontology evolution produced 0 valid Domain -> Range entity or relation updates.',
      );
    }

    const nextSchemaVersion = project.schemaVersion + 1;
    const now = new Date();

    // Resolve target lens: preserve the 3 induced/seed preset lenses untouched by cloning into 'custom' unless targeting an existing user lens
    const requestedTarget = input.targetLensId?.trim() || null;
    const matchedRequestedUserLens = requestedTarget
      ? existingLenses.find(
          (l) =>
            l.origin === 'user' &&
            (l.slug === requestedTarget || l.id === requestedTarget),
        )
      : null;
    const existingCustomLens = existingLenses.find((l) => l.slug === 'custom');
    const targetLensRow = matchedRequestedUserLens ?? existingCustomLens ?? null;
    const targetLensSlug = targetLensRow?.slug ?? 'custom';
    const targetLensDbId = targetLensRow?.id ?? `lens-${projHash}-custom`;

    // Determine source lens to clone memberships from when creating 'custom' for the first time
    const currentActiveLensRow =
      existingLenses.find(
        (l) => l.slug === project.activeLensId || l.id === project.activeLensId,
      ) ?? existingLenses[0] ?? null;

    await ctx.db.transaction(async (tx) => {
      for (const et of newlyAddedEntities) {
        await tx.insert(schema.ontologyEntityTypes).values({
          id: et.id,
          projectId: ctx.projectId,
          name: et.name,
          color: et.color,
          description: et.description,
          examples: et.examples,
          origin: 'user',
          sortOrder: et.sortOrder,
          createdAt: now,
          updatedAt: now,
        });
      }

      for (const rt of newlyAddedRelations) {
        await tx.insert(schema.ontologyRelationTypes).values({
          id: rt.id,
          projectId: ctx.projectId,
          name: rt.name,
          label: rt.label,
          fromTypeId: rt.fromTypeId,
          toTypeId: rt.toTypeId,
          description: rt.description,
          isSymmetric: rt.isSymmetric,
          origin: 'user',
          sortOrder: rt.sortOrder,
          createdAt: now,
          updatedAt: now,
        });
      }

      const currentTargetEntIds = new Set<string>();
      const currentTargetRelIds = new Set<string>();
      let entSortOrder = 0;
      let relSortOrder = 0;

      if (!targetLensRow) {
        await tx.insert(schema.ontologyLenses).values({
          id: targetLensDbId,
          projectId: ctx.projectId,
          slug: targetLensSlug,
          name: 'Custom Ontology',
          shortLabel: 'Custom',
          tagline: 'Researcher-evolved schema preserving induced candidate lenses.',
          description: 'Active lens extended with custom researcher entity and relation dimensions.',
          origin: 'user',
          sortOrder: existingLenses.length,
          createdAt: now,
          updatedAt: now,
        });

        // Clone memberships from currently active lens (or full existing pool if none)
        if (currentActiveLensRow) {
          const baseMemberships = existingMemberships.filter(
            (m) => m.lensId === currentActiveLensRow.id,
          );
          for (const bm of baseMemberships) {
            if (bm.memberKind === 'entity' && bm.entityTypeId) {
              currentTargetEntIds.add(bm.entityTypeId);
              await tx.insert(schema.lensTypeMemberships).values({
                id: `ltm-${projHash}-${targetLensSlug}-ent-${entSortOrder}-${shortHash(bm.entityTypeId, 4)}`,
                projectId: ctx.projectId,
                lensId: targetLensDbId,
                memberKind: 'entity',
                entityTypeId: bm.entityTypeId,
                relationTypeId: null,
                overrideName: bm.overrideName,
                overrideLabel: null,
                overrideDescription: bm.overrideDescription,
                overrideExamples: bm.overrideExamples,
                sortOrder: entSortOrder++,
              });
            } else if (bm.memberKind === 'relation' && bm.relationTypeId) {
              currentTargetRelIds.add(bm.relationTypeId);
              await tx.insert(schema.lensTypeMemberships).values({
                id: `ltm-${projHash}-${targetLensSlug}-rel-${relSortOrder}-${shortHash(bm.relationTypeId, 4)}`,
                projectId: ctx.projectId,
                lensId: targetLensDbId,
                memberKind: 'relation',
                entityTypeId: null,
                relationTypeId: bm.relationTypeId,
                overrideName: bm.overrideName,
                overrideLabel: bm.overrideLabel,
                overrideDescription: bm.overrideDescription,
                overrideExamples: null,
                sortOrder: relSortOrder++,
              });
            }
          }
        } else {
          for (const et of existingEntityTypes) {
            currentTargetEntIds.add(et.id);
            await tx.insert(schema.lensTypeMemberships).values({
              id: `ltm-${projHash}-${targetLensSlug}-ent-${entSortOrder}-${shortHash(et.id, 4)}`,
              projectId: ctx.projectId,
              lensId: targetLensDbId,
              memberKind: 'entity',
              entityTypeId: et.id,
              relationTypeId: null,
              overrideName: null,
              overrideLabel: null,
              overrideDescription: null,
              overrideExamples: null,
              sortOrder: entSortOrder++,
            });
          }
          for (const rt of existingRelationTypes) {
            currentTargetRelIds.add(rt.id);
            await tx.insert(schema.lensTypeMemberships).values({
              id: `ltm-${projHash}-${targetLensSlug}-rel-${relSortOrder}-${shortHash(rt.id, 4)}`,
              projectId: ctx.projectId,
              lensId: targetLensDbId,
              memberKind: 'relation',
              entityTypeId: null,
              relationTypeId: rt.id,
              overrideName: null,
              overrideLabel: null,
              overrideDescription: null,
              overrideExamples: null,
              sortOrder: relSortOrder++,
            });
          }
        }
      } else {
        const existingTargetMembers = existingMemberships.filter(
          (m) => m.lensId === targetLensDbId,
        );
        for (const m of existingTargetMembers) {
          if (m.memberKind === 'entity' && m.entityTypeId) {
            currentTargetEntIds.add(m.entityTypeId);
            entSortOrder = Math.max(entSortOrder, (m.sortOrder ?? 0) + 1);
          } else if (m.memberKind === 'relation' && m.relationTypeId) {
            currentTargetRelIds.add(m.relationTypeId);
            relSortOrder = Math.max(relSortOrder, (m.sortOrder ?? 0) + 1);
          }
        }
      }

      // Attach evolved entity types + Endpoint Closure entity types to target lens
      for (const eid of touchedEntityIds) {
        if (!currentTargetEntIds.has(eid)) {
          currentTargetEntIds.add(eid);
          await tx.insert(schema.lensTypeMemberships).values({
            id: `ltm-${projHash}-${targetLensSlug}-ent-${entSortOrder}-${shortHash(`${eid}-${nextSchemaVersion}`, 4)}`,
            projectId: ctx.projectId,
            lensId: targetLensDbId,
            memberKind: 'entity',
            entityTypeId: eid,
            relationTypeId: null,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
            overrideExamples: null,
            sortOrder: entSortOrder++,
          });
        }
      }

      for (const rid of touchedRelationIds) {
        const relObj = poolRelations.find((r) => r.id === rid);
        if (relObj) {
          for (const endpointId of [relObj.fromTypeId, relObj.toTypeId]) {
            if (!currentTargetEntIds.has(endpointId)) {
              currentTargetEntIds.add(endpointId);
              await tx.insert(schema.lensTypeMemberships).values({
                id: `ltm-${projHash}-${targetLensSlug}-ent-${entSortOrder}-${shortHash(`${endpointId}-${nextSchemaVersion}`, 4)}`,
                projectId: ctx.projectId,
                lensId: targetLensDbId,
                memberKind: 'entity',
                entityTypeId: endpointId,
                relationTypeId: null,
                overrideName: null,
                overrideLabel: null,
                overrideDescription: null,
                overrideExamples: null,
                sortOrder: entSortOrder++,
              });
            }
          }
        }
        if (!currentTargetRelIds.has(rid)) {
          currentTargetRelIds.add(rid);
          await tx.insert(schema.lensTypeMemberships).values({
            id: `ltm-${projHash}-${targetLensSlug}-rel-${relSortOrder}-${shortHash(`${rid}-${nextSchemaVersion}`, 4)}`,
            projectId: ctx.projectId,
            lensId: targetLensDbId,
            memberKind: 'relation',
            entityTypeId: null,
            relationTypeId: rid,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
            overrideExamples: null,
            sortOrder: relSortOrder++,
          });
        }
      }

      const prevUi = project.uiStateJson ?? {};
      const nextNotice = `Evolved ontology to Schema v${nextSchemaVersion} (+${newlyAddedEntities.length} entity types, +${newlyAddedRelations.length} relation types).`;
      await tx
        .update(schema.projects)
        .set({
          ontologyColdStart: false,
          activeLensId: targetLensSlug,
          schemaVersion: nextSchemaVersion,
          uiStateJson: {
            ...prevUi,
            notice: nextNotice,
            seq: (prevUi.seq ?? 1) + 1,
          },
          updatedAt: now,
        })
        .where(eq(schema.projects.id, ctx.projectId));
    });

    const addedEntityTypeIds = newlyAddedEntities.map((e) => e.id);
    const addedRelationTypeIds = newlyAddedRelations.map((r) => r.id);
    const unionEntityTypeIds = poolEntities.map((e) => e.id);
    const unionRelationTypeIds = poolRelations.map((r) => r.id);

    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'succeeded',
      inputSummary: {
        mode: input.mode,
        prompt: input.prompt ?? null,
        targetLensId: input.targetLensId ?? null,
      },
      outputSummary: {
        schemaVersion: nextSchemaVersion,
        activeLensId: targetLensSlug,
        addedEntityTypeIds,
        addedRelationTypeIds,
      },
      startedAt,
    });

    const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const pageSummary = `Schema v${nextSchemaVersion}: added ${addedEntityTypeIds.length} entity type(s) & ${addedRelationTypeIds.length} relation type(s).`;

    return {
      mode: 'evolve_dimension',
      schemaVersion: nextSchemaVersion,
      activeLensId: targetLensSlug,
      lenses: workspace.lenses ?? [],
      unionEntityTypeIds,
      unionRelationTypeIds,
      targetEntityTypeIds: addedEntityTypeIds,
      targetRelationTypeIds: addedRelationTypeIds,
      addedEntityTypeIds,
      addedRelationTypeIds,
      replyText:
        evoData.replyText.trim() ||
        `Evolved ontology to Schema v${nextSchemaVersion} with ${addedEntityTypeIds.length} new entity type(s) and ${addedRelationTypeIds.length} new relation type(s).`,
      pageUpdate: {
        stage: 'ontology',
        summary: pageSummary,
      },
      actions: [
        {
          id: 'act-goto-studio-evolved',
          label: 'Inspect Updated Graph',
          actionType: 'goto_stage',
          payload: 'studio',
        },
      ],
      skillRunId,
      workspace,
    };
  } catch (err) {
    if (err instanceof CurateFirstGateError) {
      throw err;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'failed',
      inputSummary: {
        mode: rawInput?.mode ?? 'unknown',
        prompt: rawInput?.prompt ?? null,
      },
      outputSummary: {},
      errorMessage: errMsg,
      startedAt,
    }).catch(() => undefined);
    throw err;
  }
}

export const ontologyArchitectSkill: SkillModule<OntologyArchitectInput, OntologyArchitectOutput> = {
  name: 'ontology-architect',
  slot: 'deep_reasoning',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: OntologyArchitectInputSchema,
  outputSchema: OntologyArchitectOutputSchema,
  run: runOntologyArchitect,
};

export const skill = ontologyArchitectSkill;
export default ontologyArchitectSkill;

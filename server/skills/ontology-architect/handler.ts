import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentActionChip, EntityColorKey } from '../../../src/domain/data';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState, ProjectNotFoundError } from '../../db/workspaceHydrator';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import { buildSourceCoverageManifest, sampleSlicesBalancedAcrossSources } from '../balancedSampler';
import { deterministicSlug, recordSkillRun, shortHash, type DbOrTx } from '../shared';
import { loadSkillMarkdown, ModelNotConfiguredError, type SkillExecutionContext, type SkillModule } from '../types';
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

export const SKILL_MD_PATH = resolveSkillMarkdownPath('ontology-architect', import.meta.url);
let skillRunSeq = 0;

export class CurateFirstGateError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'CURATE_FIRST_GATE';
  constructor(message?: string) {
    super(message ?? 'Curate-First gate: 0 focused evidence slices exist in Stage 01. Focus at least one slice in an included source before inducing ontology lenses.');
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

interface ResolvedEntity {
  id: string; key: string; name: string; color: EntityColorKey;
  description: string; examples: string; origin: 'agent' | 'user'; sortOrder: number; isNew: boolean;
}
interface ResolvedRelation {
  id: string; key: string; name: string; label: string; fromTypeId: string; toTypeId: string;
  description: string; isSymmetric: boolean; origin: 'agent' | 'user'; sortOrder: number; isNew: boolean;
}
interface EntMember { entityTypeId: string; overrideName: string | null; overrideDescription: string | null; overrideExamples: string | null; }
interface RelMember { relationTypeId: string; overrideName: string | null; overrideLabel: string | null; overrideDescription: string | null; }
interface ResolvedLens {
  id: string; slug: string; name: string; shortLabel: string; tagline: string; description: string;
  entityMemberships: EntMember[]; relationMemberships: RelMember[];
}

const normKey = (v: string) => v.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const slugify = (raw: string, fallback: string) => deterministicSlug(raw, fallback, 28);
const emptyEnt = (id: string): EntMember => ({ entityTypeId: id, overrideName: null, overrideDescription: null, overrideExamples: null });
const emptyRel = (id: string): RelMember => ({ relationTypeId: id, overrideName: null, overrideLabel: null, overrideDescription: null });

function normalizeRelationName(rawName: string, rawLabel?: string): string {
  const source = (rawName || rawLabel || '').normalize('NFKC').trim();
  const asciiUpper = source.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36);
  if (asciiUpper.length >= 2 && !/[^\x00-\x7f]/.test(source)) return asciiUpper;
  const digest = shortHash(source.toLowerCase(), 6).toUpperCase();
  return asciiUpper ? `${asciiUpper}_${digest}` : `REL_${digest}`;
}

function normalizeRelationLabel(rawLabel: string, fallbackName: string): string {
  const trimmed = (rawLabel || '').trim();
  return (trimmed || fallbackName.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || 'relates to').slice(0, 24);
}

function sanitizeEntityColor(raw: string | null | undefined, index: number): EntityColorKey {
  return raw && (VALID_ENTITY_COLORS as readonly string[]).includes(raw) ? (raw as EntityColorKey) : VALID_ENTITY_COLORS[index % VALID_ENTITY_COLORS.length]!;
}

function cleanOverride(candidate: string | null | undefined, baseValue: string): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return !trimmed || trimmed === baseValue.trim() ? null : trimmed;
}

function mintUniqueId(baseId: string, usedIds: Set<string>, startAt2 = false): string {
  let id = startAt2 ? `${baseId}-2` : baseId;
  for (let suffix = startAt2 ? 3 : 2; usedIds.has(id); suffix++) id = `${baseId}-${suffix}`;
  usedIds.add(id);
  return id;
}

function resolveEntityLookup(ref: string, entities: ReadonlyArray<ResolvedEntity>, aliasMap?: ReadonlyMap<string, string>): ResolvedEntity | null {
  const trimmed = (ref || '').trim();
  if (!trimmed) return null;
  const norm = normKey(trimmed);
  const direct = entities.find((e) => e.id === trimmed || normKey(e.id) === norm || normKey(e.key) === norm || normKey(e.name) === norm);
  if (direct) return direct;
  const mappedId = aliasMap?.get(norm);
  return mappedId ? entities.find((e) => e.id === mappedId) ?? null : null;
}

function buildFallbackLens(idx: number, entities: ReadonlyArray<ResolvedEntity>, relations: ReadonlyArray<ResolvedRelation>): LlmInducedLens {
  const span = idx === 0 ? entities.length : Math.max(2, Math.ceil(entities.length * 0.7));
  const slice = idx === 2 ? entities.slice(Math.max(0, entities.length - span)) : entities.slice(0, span);
  const allowed = new Set(slice.map((e) => e.id));
  const matchedRels = idx === 0 ? relations : relations.filter((r) => allowed.has(r.fromTypeId) && allowed.has(r.toTypeId));
  const chosenRels = matchedRels.length > 0 ? matchedRels : idx === 1 ? relations.slice(0, Math.max(1, Math.ceil(relations.length / 2))) : relations.slice(Math.floor(relations.length / 3));
  const meta = [
    { slug: 'integrative', name: 'Integrative Socio-Technical Lens', shortLabel: 'Integrative', tagline: 'Full cross-modal view linking actors, spaces, assets, and records.', description: 'Projects the complete shared entity and relation pool across focused field slices.' },
    { slug: 'experiential', name: 'Lived Experience & Practice Lens', shortLabel: 'Experiential', tagline: 'Foregrounds situated human navigation, perception, and everyday adaptations.', description: 'Focuses on actor-centered and spatial interactions surfaced in interviews and observations.' },
    { slug: 'diagnostic-audit', name: 'Technical & Institutional Audit Lens', shortLabel: 'Audit', tagline: 'Isolates material infrastructure, official records, and failure mechanisms.', description: 'Highlights structural, institutional, and causal accountability chains.' },
  ][idx]!;
  return {
    ...meta,
    entityMemberships: slice.map((e) => ({ entityKey: e.key, overrideName: null, overrideDescription: null, overrideExamples: null })),
    relationMemberships: chosenRels.map((r) => ({ relationKey: r.key, overrideName: null, overrideLabel: null, overrideDescription: null })),
  };
}

function collectRefs(
  nodes: ReadonlyArray<{ primaryTypeId: string }>,
  mentions: ReadonlyArray<{ entityTypeId: string }>,
  triples: ReadonlyArray<{ relationTypeId: string }>,
  overrides: ReadonlyArray<{ active: boolean; relationTypeId: string | null; payloadJson: { newEntityTypeId?: string | null } | null }>,
  relSeed?: Set<string>,
  entSeed?: Set<string>,
) {
  const refRelIds = new Set(relSeed);
  const refEntIds = new Set(entSeed);
  for (const tr of triples) if (tr.relationTypeId) refRelIds.add(tr.relationTypeId);
  for (const n of nodes) if (n.primaryTypeId) refEntIds.add(n.primaryTypeId);
  for (const m of mentions) if (m.entityTypeId) refEntIds.add(m.entityTypeId);
  for (const ov of overrides) {
    if (!ov.active) continue;
    if (ov.relationTypeId) refRelIds.add(ov.relationTypeId);
    const retyped = typeof ov.payloadJson?.newEntityTypeId === 'string' ? ov.payloadJson.newEntityTypeId.trim() : '';
    if (retyped) refEntIds.add(retyped);
  }
  return { refRelIds, refEntIds };
}

function collectPreserved(
  entities: ReadonlyArray<{ id: string; origin: 'agent' | 'user' }>,
  relations: ReadonlyArray<{ id: string; origin: 'agent' | 'user'; fromTypeId: string; toTypeId: string }>,
  refRelIds: Set<string>,
  refEntIds: Set<string>,
) {
  const preservedRelIds = new Set(relations.filter((rt) => rt.origin === 'user' || refRelIds.has(rt.id)).map((rt) => rt.id));
  for (const rt of relations) {
    if (preservedRelIds.has(rt.id)) {
      refEntIds.add(rt.fromTypeId);
      refEntIds.add(rt.toTypeId);
    }
  }
  const preservedEntIds = new Set(entities.filter((et) => et.origin === 'user' || refEntIds.has(et.id)).map((et) => et.id));
  return { preservedRelIds, preservedEntIds };
}

function remintCollisions<T extends { id: string; name: string; isNew: boolean }>(
  items: T[],
  preservedIds: Set<string>, prefix: string, fallback: string,
  onRemap: (oldId: string, newId: string) => void,
) {
  const used = new Set([...preservedIds, ...items.map((i) => i.id)]);
  for (const item of items) {
    if (!item.isNew || !preservedIds.has(item.id)) continue;
    const oldId = item.id;
    item.id = mintUniqueId(`${prefix}-${slugify(item.name, fallback)}`, used, true);
    onRemap(oldId, item.id);
  }
}

async function insertMembership(
  tx: DbOrTx,
  opts: {
    id: string; projectId: string; lensId: string; kind: 'entity' | 'relation'; targetId: string; sortOrder: number;
    overrideName?: string | null; overrideLabel?: string | null; overrideDescription?: string | null; overrideExamples?: string | null;
  },
) {
  await tx.insert(schema.lensTypeMemberships).values({
    id: opts.id, projectId: opts.projectId, lensId: opts.lensId, memberKind: opts.kind,
    entityTypeId: opts.kind === 'entity' ? opts.targetId : null,
    relationTypeId: opts.kind === 'relation' ? opts.targetId : null, overrideName: opts.overrideName ?? null, overrideLabel: opts.overrideLabel ?? null,
    overrideDescription: opts.overrideDescription ?? null, overrideExamples: opts.overrideExamples ?? null, sortOrder: opts.sortOrder,
  });
}

async function persistEntityRow(tx: DbOrTx, pid: string, et: ResolvedEntity, now: Date, upsert: boolean) {
  const vals = {
    id: et.id, projectId: pid, name: et.name, color: et.color, description: et.description, examples: et.examples, origin: et.origin, sortOrder: et.sortOrder, createdAt: now, updatedAt: now,
  };
  const q = tx.insert(schema.ontologyEntityTypes).values(vals);
  if (!upsert) {
    await q;
    return;
  }
  const baseSet = { sortOrder: et.sortOrder, updatedAt: now };
  const set = et.origin === 'user' ? baseSet : { name: et.name, color: et.color, description: et.description, examples: et.examples, ...baseSet };
  await q.onConflictDoUpdate({ target: schema.ontologyEntityTypes.id, set });
}

async function persistRelationRow(tx: DbOrTx, pid: string, rt: ResolvedRelation, now: Date, upsert: boolean) {
  const vals = {
    id: rt.id, projectId: pid, name: rt.name, label: rt.label, fromTypeId: rt.fromTypeId, toTypeId: rt.toTypeId,
    description: rt.description, isSymmetric: rt.isSymmetric, origin: rt.origin, sortOrder: rt.sortOrder, createdAt: now, updatedAt: now,
  };
  const q = tx.insert(schema.ontologyRelationTypes).values(vals);
  if (!upsert) {
    await q;
    return;
  }
  const baseSet = { sortOrder: rt.sortOrder, updatedAt: now };
  const set = rt.origin === 'user'
    ? baseSet
    : { name: rt.name, label: rt.label, fromTypeId: rt.fromTypeId, toTypeId: rt.toTypeId, description: rt.description, isSymmetric: rt.isSymmetric, ...baseSet };
  await q.onConflictDoUpdate({ target: schema.ontologyRelationTypes.id, set });
}

function buildLensProjections(
  projHash: string, rawLenses: LlmInducedLens[], entities: ResolvedEntity[], relations: ResolvedRelation[],
  keyToEntity: Map<string, ResolvedEntity>,
  keyToRelation: Map<string, ResolvedRelation>,
): ResolvedLens[] {
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const relationById = new Map(relations.map((r) => [r.id, r]));
  const candidates = [...rawLenses.slice(0, 3)];
  while (candidates.length < 3) candidates.push(buildFallbackLens(candidates.length, entities, relations));

  const usedSlugs = new Set<string>();
  const usedLensIds = new Set<string>();
  const coveredEnt = new Set<string>();
  const coveredRel = new Set<string>();
  const lenses: ResolvedLens[] = [];

  for (let idx = 0; idx < 3; idx++) {
    const raw = candidates[idx]!;
    let baseSlug = slugify(raw.slug || raw.shortLabel || raw.name, `lens-${idx + 1}`);
    if (baseSlug === 'custom') baseSlug = 'custom-view';
    const slug = mintUniqueId(baseSlug, usedSlugs);
    const id = mintUniqueId(`lens-${projHash}-${slug}`, usedLensIds);

    const entMap = new Map<string, EntMember>();
    for (const em of raw.entityMemberships) {
      const m = keyToEntity.get(normKey(em.entityKey)) ?? resolveEntityLookup(em.entityKey, entities);
      if (!m || entMap.has(m.id)) continue;
      entMap.set(m.id, {
        entityTypeId: m.id, overrideName: cleanOverride(em.overrideName, m.name),
        overrideDescription: cleanOverride(em.overrideDescription, m.description), overrideExamples: cleanOverride(em.overrideExamples, m.examples),
      });
    }
    const relMap = new Map<string, RelMember>();
    for (const rm of raw.relationMemberships) {
      const rk = normKey(rm.relationKey);
      const m = keyToRelation.get(rk) ?? relations.find((r) => r.id === rm.relationKey || normKey(r.key) === rk || normKey(r.name) === rk || normKey(r.label) === rk);
      if (!m || relMap.has(m.id)) continue;
      relMap.set(m.id, {
        relationTypeId: m.id, overrideName: cleanOverride(rm.overrideName ? normalizeRelationName(rm.overrideName) : null, m.name),
        overrideLabel: cleanOverride(rm.overrideLabel, m.label), overrideDescription: cleanOverride(rm.overrideDescription, m.description),
      });
    }

    if (entMap.size === 0) for (const et of entities) entMap.set(et.id, emptyEnt(et.id));
    if (relMap.size === 0) for (const rt of relations) if (entMap.has(rt.fromTypeId) && entMap.has(rt.toTypeId)) relMap.set(rt.id, emptyRel(rt.id));
    // Endpoint Membership Closure
    for (const rm of relMap.values()) {
      const rt = relationById.get(rm.relationTypeId);
      if (!rt) continue;
      for (const ep of [rt.fromTypeId, rt.toTypeId]) if (!entMap.has(ep) && entityById.has(ep)) entMap.set(ep, emptyEnt(ep));
    }

    for (const eid of entMap.keys()) coveredEnt.add(eid);
    for (const rid of relMap.keys()) coveredRel.add(rid);
    lenses.push({
      id, slug,
      name: raw.name.trim() || `Lens ${idx + 1}`,
      shortLabel: (raw.shortLabel.trim() || raw.name.trim() || `Lens ${idx + 1}`).slice(0, 24),
      tagline: raw.tagline.trim() || `Comparative research perspective ${idx + 1} grounded in Stage 01 slices.`,
      description: raw.description.trim() || raw.tagline.trim() || `Analytical lens ${idx + 1}.`, entityMemberships: Array.from(entMap.values()),
      relationMemberships: Array.from(relMap.values()),
    });
  }

  // Guarantee 100% union pool coverage by attaching uncovered items to Lens 0
  const primary = lenses[0]!;
  const pEnts = new Set(primary.entityMemberships.map((m) => m.entityTypeId));
  const pRels = new Set(primary.relationMemberships.map((m) => m.relationTypeId));
  const ensureEnt = (id: string) => {
    if (!pEnts.has(id)) {
      primary.entityMemberships.push(emptyEnt(id));
      pEnts.add(id);
    }
  };
  for (const et of entities) if (!coveredEnt.has(et.id)) ensureEnt(et.id);
  for (const rt of relations) {
    if (!coveredRel.has(rt.id) && !pRels.has(rt.id)) {
      ensureEnt(rt.fromTypeId);
      ensureEnt(rt.toTypeId);
      primary.relationMemberships.push(emptyRel(rt.id));
      pRels.add(rt.id);
    }
  }
  return lenses;
}

export async function runOntologyArchitect(rawInput: OntologyArchitectInput, ctx: SkillExecutionContext): Promise<OntologyArchitectOutput> {
  const startedAt = new Date();
  const pid = ctx.projectId;
  const projHash = shortHash(pid, 6);
  const skillRunId = `sr-ont-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = OntologyArchitectInputSchema.parse(rawInput);
  const rawMessageId = input.messageId ?? null;
  let projectExists = false;
  let rawProviderId: string | null = null;
  let usedModelId: string | null = null;

  const logRun = (status: 'succeeded' | 'failed', inputSummary: Record<string, unknown>, outputSummary: Record<string, unknown>, errorMessage?: string) =>
    recordSkillRun(ctx.db, {
      id: skillRunId, projectExists, projectId: pid, skillName: 'ontology-architect', slot: 'deep_reasoning', stage: 'ontology',
      rawMessageId, rawProviderId, modelId: usedModelId, status, errorMessage, startedAt, outputSummary,
      inputSummary: { ...inputSummary, ...(!projectExists ? { rawProjectId: pid } : {}) },
    });

  try {
    ctx.emitStep?.('Loading Stage 01 curated slices & current ontology pool…');
    const [project] = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, pid)).limit(1);
    if (!project) throw new ProjectNotFoundError(pid);
    projectExists = true;

    const [
      includedSources, projectAnchors, rawFocusedSlices, themes,
      existingEntityTypes, existingRelationTypes, existingLenses, existingMemberships,
      existingNodes, existingMentions, existingTriples, existingOverrides,
    ] = await Promise.all([
      ctx.db.select().from(schema.sources)
        .where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db.select({ id: schema.sourceAnchors.id, anchorKind: schema.sourceAnchors.anchorKind, structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson })
        .from(schema.sourceAnchors)
        .innerJoin(schema.sources, eq(schema.sourceAnchors.sourceId, schema.sources.id))
        .where(and(eq(schema.sourceAnchors.projectId, pid), isNull(schema.sources.deletedAt))),
      ctx.db.select({
        id: schema.dataSlices.id, projectId: schema.dataSlices.projectId, sourceId: schema.dataSlices.sourceId,
        anchorId: schema.dataSlices.anchorId, method: schema.dataSlices.method, locator: schema.dataSlices.locator,
        headline: schema.dataSlices.headline, summary: schema.dataSlices.summary, fieldsJson: schema.dataSlices.fieldsJson,
        signals: schema.dataSlices.signals, themeIds: schema.dataSlices.themeIds, epistemicBoundary: schema.dataSlices.epistemicBoundary,
        rawQuote: schema.dataSlices.rawQuote, highlightSpan: schema.dataSlices.highlightSpan,
        audioRangeJson: schema.dataSlices.audioRangeJson, videoRangeJson: schema.dataSlices.videoRangeJson,
        regionId: schema.dataSlices.regionId, keyframeId: schema.dataSlices.keyframeId,
        focused: schema.dataSlices.focused, isStagedPreset: schema.dataSlices.isStagedPreset, presetId: schema.dataSlices.presetId,
        embedding: schema.dataSlices.embedding, embeddingSpaceId: schema.dataSlices.embeddingSpaceId,
        sortOrder: schema.dataSlices.sortOrder, createdAt: schema.dataSlices.createdAt, updatedAt: schema.dataSlices.updatedAt,
      }).from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(eq(schema.dataSlices.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
      ctx.db.select().from(schema.projectThemes).where(eq(schema.projectThemes.projectId, pid)).orderBy(asc(schema.projectThemes.sortOrder), asc(schema.projectThemes.id)),
      ctx.db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, pid)).orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, pid))
        .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db.select().from(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, pid)).orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
      ctx.db.select().from(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, pid)).orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
      ctx.db.select({ id: schema.canonicalNodes.id, primaryTypeId: schema.canonicalNodes.primaryTypeId }).from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)),
      ctx.db.select({ entityTypeId: schema.entityMentions.entityTypeId }).from(schema.entityMentions).where(eq(schema.entityMentions.projectId, pid)),
      ctx.db.select({ relationTypeId: schema.relationTriples.relationTypeId }).from(schema.relationTriples).where(eq(schema.relationTriples.projectId, pid)),
      ctx.db.select({ relationTypeId: schema.userGraphOverrides.relationTypeId, payloadJson: schema.userGraphOverrides.payloadJson, active: schema.userGraphOverrides.active }).from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, pid)),
    ]);

    const activeSources = includedSources.filter((s) => !s.isStagedPreset && s.included);
    const activeSourceMap = new Map(activeSources.map((s) => [s.id, s]));
    const anchorsById = new Map(projectAnchors.map((a) => [a.id, a]));
    const focusedSlices = rawFocusedSlices.filter((sl) => !sl.isStagedPreset && sl.focused && activeSourceMap.has(sl.sourceId));

    if ((input.mode === 'induce_lenses' && focusedSlices.length === 0) || (input.mode === 'evolve_dimension' && focusedSlices.length === 0 && existingEntityTypes.length === 0)) {
      throw new CurateFirstGateError();
    }

    const existingEntityAliasMap = new Map<string, string>();
    for (const et of existingEntityTypes) {
      existingEntityAliasMap.set(normKey(et.id), et.id);
      existingEntityAliasMap.set(normKey(et.name), et.id);
    }
    for (const m of existingMemberships) if (m.memberKind === 'entity' && m.entityTypeId && m.overrideName) existingEntityAliasMap.set(normKey(m.overrideName), m.entityTypeId);

    const hint = input.explicitEvolution;
    if (input.mode === 'evolve_dimension' && hint) {
      const hintNewNorm = hint.entityName ? normKey(hint.entityName) : null;
      for (const ep of [hint.fromTypeId, hint.toTypeId]) {
        if (!ep?.trim()) continue;
        const normEnd = normKey(ep);
        if (!existingEntityAliasMap.has(normEnd) && (!hintNewNorm || normEnd !== hintNewNorm)) {
          throw new OntologyValidationError(`Invalid Domain -> Range endpoint "${ep}": entity type does not exist in shared ontology pool.`);
        }
      }
    }

    if (!(await ctx.modelRouter.isSlotConfigured('deep_reasoning'))) throw new ModelNotConfiguredError('deep_reasoning');

    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    const coverageManifest = buildSourceCoverageManifest(activeSources, focusedSlices, { anchorsById });
    const formatSlice = (sl: typeof focusedSlices[number]) => {
      const src = activeSourceMap.get(sl.sourceId);
      return [
        `- [${sl.id}] (${src?.modality ?? 'document'} · ${src?.title ?? sl.sourceId} · ${sl.locator})`,
        `  Headline: ${sl.headline}`,
        `  Summary: ${sl.summary}`,
        sl.rawQuote ? `  Quote: "${sl.rawQuote.slice(0, 220)}"` : null,
        sl.signals.length > 0 ? `  Signals: ${sl.signals.join(', ')}` : null,
        sl.epistemicBoundary ? `  Boundary: ${sl.epistemicBoundary}` : null,
      ].filter(Boolean).join('\n');
    };
    const updateProject = (tx: DbOrTx, patch: Record<string, unknown>, notice: string, now: Date) => {
      const prevUi = project.uiStateJson ?? {};
      return tx.update(schema.projects).set({ ...patch, uiStateJson: { ...prevUi, notice, seq: (prevUi.seq ?? 1) + 1 }, updatedAt: now }).where(eq(schema.projects.id, pid));
    };

    if (input.mode === 'induce_lenses') {
      ctx.emitStep?.('Inducing 3 comparative research lenses from focused slices…');
      const sampled = sampleSlicesBalancedAcrossSources({ slices: focusedSlices, sources: activeSources, maxSlices: 48, anchorsById });
      const themeLines = themes.map((th) => `- [${th.slug}] ${th.label}: ${th.takeaway}`);
      const userPrompt = [
        `Project: ${project.title} (${project.caseDossierTitle})`,
        input.prompt ? `Researcher Framing Request: ${input.prompt}` : null,
        `Curated Stage 01 Themes (${themes.length}):`, ...(themeLines.length > 0 ? themeLines : ['- (none)']), '',
        `Active Sources Coverage Manifest (${activeSources.length} active source(s), ${focusedSlices.length} total focused slice(s)):`, coverageManifest || '- (none)', '',
        `Focused Empirical Slices (stratified sample ${sampled.length} of ${focusedSlices.length} across all active sources):`, ...sampled.map(formatSlice), '',
        'Induce a project-shared pool of entity types (colors restricted to teal|lapis|amber|crimson|plum|forest) and directed Domain -> Range relation types covering ALL active sources in the manifest, and project EXACTLY 3 complementary research lenses over that shared pool.',
      ].filter((l): l is string => l !== null).join('\n');

      const llmRes = await ctx.modelRouter.generateStructured({
        slot: 'deep_reasoning', schemaName: 'ontology_induction', outputSchema: OntologyInductionLlmSchema, systemInstruction: skillDoc.body, userPrompt,
      });
      rawProviderId = llmRes.providerId;
      usedModelId = llmRes.modelId;
      const data = llmRes.data;

      ctx.emitStep?.('Validating Domain -> Range closure & persisting shared lens pool…');
      const preRefs = collectRefs(existingNodes, existingMentions, existingTriples, existingOverrides);
      const prePreserved = collectPreserved(existingEntityTypes, existingRelationTypes, preRefs.refRelIds, new Set(preRefs.refEntIds));

      const existingByNorm = new Map(existingEntityTypes.map((et) => [normKey(et.name), et]));
      const usedEntIds = new Set(prePreserved.preservedEntIds);
      const claimedEntIds = new Set<string>();
      const seenEntNames = new Map<string, ResolvedEntity>();
      const keyToEntity = new Map<string, ResolvedEntity>();
      const resolvedEntities: ResolvedEntity[] = [];

      for (const rawEt of data.sharedEntityTypes) {
        const cleanName = rawEt.name.trim();
        if (!cleanName) continue;
        const normName = normKey(cleanName);
        const dup = seenEntNames.get(normName);
        if (dup) {
          if (rawEt.key.trim()) keyToEntity.set(normKey(rawEt.key), dup);
          continue;
        }
        const match = existingByNorm.get(normName);
        const reuse = Boolean(match && !claimedEntIds.has(match.id));
        const id = reuse && match ? (usedEntIds.add(match.id), match.id) : mintUniqueId(`et-${projHash}-${slugify(cleanName, 'entity')}`, usedEntIds);
        claimedEntIds.add(id);
        const keep = Boolean(reuse && match?.origin === 'user');
        const item: ResolvedEntity = {
          id, key: rawEt.key.trim() || cleanName, name: keep && match ? match.name : cleanName,
          color: keep && match ? match.color : sanitizeEntityColor(rawEt.color, resolvedEntities.length),
          description: keep && match ? match.description : rawEt.description.trim() || `${cleanName} entity grounded in field slices.`,
          examples: keep && match ? match.examples : rawEt.examples.trim(), origin: keep ? 'user' : 'agent', sortOrder: resolvedEntities.length, isNew: !reuse,
        };
        resolvedEntities.push(item);
        seenEntNames.set(normName, item);
        for (const k of [item.key, cleanName, item.id]) keyToEntity.set(normKey(k), item);
      }
      if (resolvedEntities.length === 0) throw new OntologyValidationError('Ontology induction returned 0 valid entity types from focused slices.');

      const existingRelByKey = new Map(existingRelationTypes.map((rt) => [`${normKey(rt.name)}|${rt.fromTypeId}|${rt.toTypeId}`, rt]));
      const usedRelIds = new Set(prePreserved.preservedRelIds);
      const claimedRelIds = new Set<string>();
      const seenRelKeys = new Map<string, ResolvedRelation>();
      const keyToRelation = new Map<string, ResolvedRelation>();
      const resolvedRelations: ResolvedRelation[] = [];

      const registerRel = (key: string, name: string, label: string, fromEt: ResolvedEntity, toEt: ResolvedEntity, description: string, isSymmetric: boolean, baseSlug: string) => {
        const tripleKey = `${normKey(name)}|${fromEt.id}|${toEt.id}`;
        const dup = seenRelKeys.get(tripleKey);
        if (dup) {
          if (key.trim()) keyToRelation.set(normKey(key), dup);
          return;
        }
        const match = existingRelByKey.get(tripleKey);
        const reuse = Boolean(match && !claimedRelIds.has(match.id));
        const id = reuse && match ? (usedRelIds.add(match.id), match.id) : mintUniqueId(`rt-${projHash}-${baseSlug}`, usedRelIds);
        claimedRelIds.add(id);
        const keep = Boolean(reuse && match?.origin === 'user');
        const item: ResolvedRelation = {
          id, key: key.trim() || name, name: keep && match ? match.name : name, label: keep && match ? match.label : label,
          fromTypeId: fromEt.id, toTypeId: toEt.id, description: keep && match ? match.description : description,
          isSymmetric: keep && match ? Boolean(match.isSymmetric) : isSymmetric, origin: keep ? 'user' : 'agent', sortOrder: resolvedRelations.length, isNew: !reuse,
        };
        resolvedRelations.push(item);
        seenRelKeys.set(tripleKey, item);
        for (const k of [item.key, item.name, item.id]) keyToRelation.set(normKey(k), item);
      };

      for (const rawRt of data.sharedRelationTypes) {
        const fromEt = keyToEntity.get(normKey(rawRt.fromEntityKey)) ?? resolveEntityLookup(rawRt.fromEntityKey, resolvedEntities);
        const toEt = keyToEntity.get(normKey(rawRt.toEntityKey)) ?? resolveEntityLookup(rawRt.toEntityKey, resolvedEntities);
        if (!fromEt || !toEt) continue;
        const name = normalizeRelationName(rawRt.name, rawRt.label);
        const label = normalizeRelationLabel(rawRt.label, name);
        registerRel(rawRt.key, name, label, fromEt, toEt, rawRt.description.trim() || `${fromEt.name} ${label} ${toEt.name}.`, Boolean(rawRt.isSymmetric), slugify(name, 'rel'));
      }
      if (resolvedRelations.length === 0) {
        const fromEt = resolvedEntities[0]!;
        const toEt = resolvedEntities[Math.min(1, resolvedEntities.length - 1)]!;
        registerRel('ASSOCIATED_WITH', 'ASSOCIATED_WITH', 'associated with', fromEt, toEt, `Empirical association between ${fromEt.name} and ${toEt.name}.`, fromEt.id === toEt.id, 'associated-with');
      }

      const finalLenses = buildLensProjections(projHash, data.lenses, resolvedEntities, resolvedRelations, keyToEntity, keyToRelation);
      const recNorm = slugify(data.recommendedActiveLensSlug || '', 'lens');
      const activeLensSlug = (finalLenses.find((l) => l.slug === data.recommendedActiveLensSlug.trim() || l.slug === recNorm || normKey(l.name) === normKey(data.recommendedActiveLensSlug)) ?? finalLenses[0]!).slug;
      const nextSchemaVersion = project.schemaVersion + 1;
      const now = new Date();

      await ctx.db.transaction(async (tx) => {
        const [txNodes, txMentions, txTriples, txOverrides, txRelTypes, txEntTypes] = await Promise.all([
          tx.select({ primaryTypeId: schema.canonicalNodes.primaryTypeId }).from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)),
          tx.select({ entityTypeId: schema.entityMentions.entityTypeId }).from(schema.entityMentions).where(eq(schema.entityMentions.projectId, pid)),
          tx.select({ relationTypeId: schema.relationTriples.relationTypeId }).from(schema.relationTriples).where(eq(schema.relationTriples.projectId, pid)),
          tx.select({ relationTypeId: schema.userGraphOverrides.relationTypeId, payloadJson: schema.userGraphOverrides.payloadJson, active: schema.userGraphOverrides.active }).from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, pid)),
          tx.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, pid)),
          tx.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, pid)),
        ]);
        const { refRelIds, refEntIds } = collectRefs(txNodes, txMentions, txTriples, txOverrides, preRefs.refRelIds, preRefs.refEntIds);
        const { preservedRelIds, preservedEntIds } = collectPreserved(txEntTypes, txRelTypes, refRelIds, refEntIds);

        remintCollisions(resolvedEntities, preservedEntIds, `et-${projHash}`, 'entity', (oldId, newId) => {
          for (const rt of resolvedRelations) {
            if (rt.fromTypeId === oldId) rt.fromTypeId = newId;
            if (rt.toTypeId === oldId) rt.toTypeId = newId;
          }
          for (const lens of finalLenses) for (const em of lens.entityMemberships) if (em.entityTypeId === oldId) em.entityTypeId = newId;
        });
        remintCollisions(resolvedRelations, preservedRelIds, `rt-${projHash}`, 'rel', (oldId, newId) => {
          for (const lens of finalLenses) for (const rm of lens.relationMemberships) if (rm.relationTypeId === oldId) rm.relationTypeId = newId;
        });

        const newEntIds = new Set(resolvedEntities.map((e) => e.id));
        const newRelIds = new Set(resolvedRelations.map((r) => r.id));
        await tx.delete(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, pid));
        await tx.delete(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, pid));

        // Remove ONLY stale unreferenced agent types so ON DELETE CASCADE never drops triples or user types
        const staleRelIds = txRelTypes.filter((rt) => rt.origin === 'agent' && !newRelIds.has(rt.id) && !refRelIds.has(rt.id)).map((rt) => rt.id);
        const staleRelSet = new Set(staleRelIds);
        if (staleRelIds.length > 0) await tx.delete(schema.ontologyRelationTypes).where(inArray(schema.ontologyRelationTypes.id, staleRelIds));

        for (const rt of txRelTypes) if (!staleRelSet.has(rt.id)) {
          refEntIds.add(rt.fromTypeId);
          refEntIds.add(rt.toTypeId);
        }
        for (const rt of resolvedRelations) {
          refEntIds.add(rt.fromTypeId);
          refEntIds.add(rt.toTypeId);
        }
        const staleEntIds = txEntTypes.filter((et) => et.origin === 'agent' && !newEntIds.has(et.id) && !refEntIds.has(et.id)).map((et) => et.id);
        if (staleEntIds.length > 0) await tx.delete(schema.ontologyEntityTypes).where(inArray(schema.ontologyEntityTypes.id, staleEntIds));

        for (const et of resolvedEntities) await persistEntityRow(tx, pid, et, now, true);
        for (const rt of resolvedRelations) await persistRelationRow(tx, pid, rt, now, true);

        for (let lIdx = 0; lIdx < finalLenses.length; lIdx++) {
          const lens = finalLenses[lIdx]!;
          await tx.insert(schema.ontologyLenses).values({
            id: lens.id, projectId: pid, slug: lens.slug, name: lens.name, shortLabel: lens.shortLabel,
            tagline: lens.tagline, description: lens.description, origin: 'agent', sortOrder: lIdx, createdAt: now, updatedAt: now,
          });
          for (let i = 0; i < lens.entityMemberships.length; i++) {
            const em = lens.entityMemberships[i]!;
            await insertMembership(tx, {
              id: `ltm-${projHash}-${lens.slug}-ent-${i}-${shortHash(em.entityTypeId, 4)}`, projectId: pid, lensId: lens.id, kind: 'entity', targetId: em.entityTypeId, sortOrder: i,
              overrideName: em.overrideName, overrideDescription: em.overrideDescription, overrideExamples: em.overrideExamples,
            });
          }
          for (let i = 0; i < lens.relationMemberships.length; i++) {
            const rm = lens.relationMemberships[i]!;
            await insertMembership(tx, {
              id: `ltm-${projHash}-${lens.slug}-rel-${i}-${shortHash(rm.relationTypeId, 4)}`, projectId: pid, lensId: lens.id, kind: 'relation', targetId: rm.relationTypeId, sortOrder: i,
              overrideName: rm.overrideName, overrideLabel: rm.overrideLabel, overrideDescription: rm.overrideDescription,
            });
          }
        }
        await updateProject(
          tx,
          {
            activeStage: project.activeStage === 'sources' ? 'ontology' : project.activeStage, ontologyColdStart: false, activeLensId: activeLensSlug, schemaVersion: nextSchemaVersion,
          },
          `Induced 3 research lenses over ${resolvedEntities.length} entity types & ${resolvedRelations.length} relation types (Schema v${nextSchemaVersion}).`,
          now,
        );
      });

      const unionEntityTypeIds = resolvedEntities.map((e) => e.id);
      const unionRelationTypeIds = resolvedRelations.map((r) => r.id);
      await logRun(
        'succeeded',
        { mode: input.mode, focusedSliceCount: focusedSlices.length, prompt: input.prompt ?? null },
        {
          schemaVersion: nextSchemaVersion, activeLensId: activeLensSlug,
          lensSlugs: finalLenses.map((l) => l.slug), unionEntityTypeCount: unionEntityTypeIds.length, unionRelationTypeCount: unionRelationTypeIds.length,
        },
      );

      const workspace = await hydrateWorkspaceState(ctx.db, pid);
      const actions: AgentActionChip[] = [
        ...finalLenses.map((l) => ({ id: `act-lens-${l.slug}`, label: `Switch to ${l.shortLabel}`, actionType: 'apply_lens' as const, payload: l.slug })),
        { id: 'act-goto-studio', label: 'Explore Knowledge Graph', actionType: 'goto_stage', payload: 'studio' },
      ];
      return {
        mode: 'induce_lenses', schemaVersion: nextSchemaVersion, activeLensId: activeLensSlug, lenses: workspace.lenses ?? [],
        unionEntityTypeIds, unionRelationTypeIds, targetEntityTypeIds: unionEntityTypeIds, targetRelationTypeIds: unionRelationTypeIds,
        addedEntityTypeIds: unionEntityTypeIds, addedRelationTypeIds: unionRelationTypeIds,
        replyText: data.replyText.trim() || `Induced 3 complementary lenses (${finalLenses.map((l) => l.name).join(', ')}) over ${unionEntityTypeIds.length} shared entity types and ${unionRelationTypeIds.length} relation types.`,
        pageUpdate: { stage: 'ontology', summary: `Induced 3 comparative lenses (${finalLenses.map((l) => l.shortLabel).join(' · ')}) at Schema v${nextSchemaVersion}.` },
        actions, skillRunId, workspace,
      };
    }

    // Branch B: mode === 'evolve_dimension'
    ctx.emitStep?.('Evolving ontology schema with custom dimension…');
    const sampledEvo = sampleSlicesBalancedAcrossSources({ slices: focusedSlices, sources: activeSources, maxSlices: 24, anchorsById });
    const entLines = existingEntityTypes.map((et) => `- [${et.id}] ${et.name} (${et.color}): ${et.description}`);
    const relLines = existingRelationTypes.map((rt) => `- [${rt.id}] ${rt.name} ("${rt.label}"): ${rt.fromTypeId} -> ${rt.toTypeId}`);
    const evolutionPrompt = [
      `Project: ${project.title} (Current Schema v${project.schemaVersion}, activeLens=${project.activeLensId ?? 'none'})`,
      `Existing Shared Entity Types (${existingEntityTypes.length}):`, ...(entLines.length > 0 ? entLines : ['- (none)']), '',
      `Existing Shared Relation Types (${existingRelationTypes.length}):`, ...(relLines.length > 0 ? relLines : ['- (none)']), '',
      input.prompt ? `Researcher Evolution Request: ${input.prompt}` : null,
      hint ? `Explicit Structured Hint: ${JSON.stringify(hint)}` : null, '',
      `Active Sources Coverage Manifest (${activeSources.length} active source(s), ${focusedSlices.length} total focused slice(s)):`, coverageManifest || '- (none)', '',
      `Focused Empirical Slices (stratified sample ${sampledEvo.length} of ${focusedSlices.length} across all active sources):`, ...sampledEvo.map(formatSlice), '',
      'Propose ONLY minimal new entity types and/or directed Domain -> Range relation types requested by the researcher. Reuse existing entity type IDs/names for existing concepts.',
    ].filter((l): l is string => l !== null).join('\n');

    const llmEvo = await ctx.modelRouter.generateStructured({
      slot: 'deep_reasoning', schemaName: 'ontology_evolution', outputSchema: OntologyEvolutionLlmSchema, systemInstruction: skillDoc.body, userPrompt: evolutionPrompt,
    });
    rawProviderId = llmEvo.providerId;
    usedModelId = llmEvo.modelId;
    const evoData = llmEvo.data;
    ctx.emitStep?.('Validating incremental Domain -> Range types & updating custom lens…');

    const candEntities: LlmPoolEntityType[] = [...evoData.newEntityTypes];
    if (hint?.entityName?.trim() && !candEntities.some((e) => normKey(e.name) === normKey(hint.entityName!))) {
      const name = hint.entityName.trim();
      candEntities.unshift({ key: name, name, color: sanitizeEntityColor(hint.color, existingEntityTypes.length), description: hint.description?.trim() || `Custom dimension: ${name}.`, examples: hint.examples?.trim() || '' });
    }
    const candRelations = [...evoData.newRelationTypes];
    if (hint?.relationName?.trim() && hint.fromTypeId?.trim() && hint.toTypeId?.trim()) {
      const targetNorm = normalizeRelationName(hint.relationName, hint.relationLabel ?? '');
      if (!candRelations.some((r) => normalizeRelationName(r.name, r.label) === targetNorm)) {
        candRelations.unshift({
          name: hint.relationName.trim(), label: hint.relationLabel?.trim() || normalizeRelationLabel('', hint.relationName), fromRef: hint.fromTypeId.trim(), toRef: hint.toTypeId.trim(),
          description: hint.description?.trim() || `Custom relation ${hint.relationName.trim()}.`, isSymmetric: Boolean(hint.isSymmetric),
        });
      }
    }

    const poolEntities: ResolvedEntity[] = existingEntityTypes.map((et, i) => ({
      id: et.id, key: et.id, name: et.name, color: et.color, description: et.description, examples: et.examples, origin: et.origin, sortOrder: et.sortOrder ?? i, isNew: false,
    }));
    const usedEntIds = new Set(poolEntities.map((e) => e.id));
    const entByNorm = new Map(poolEntities.map((e) => [normKey(e.name), e]));
    const keyLookup = new Map<string, ResolvedEntity>();
    for (const e of poolEntities) {
      keyLookup.set(normKey(e.id), e);
      keyLookup.set(normKey(e.name), e);
    }
    for (const [alias, id] of existingEntityAliasMap) {
      const f = poolEntities.find((e) => e.id === id);
      if (f) keyLookup.set(alias, f);
    }

    const newEntities: ResolvedEntity[] = [];
    const touchedEntIds = new Set<string>();
    for (const rawEt of candEntities) {
      const name = rawEt.name.trim();
      if (!name) continue;
      const n = normKey(name);
      const match = entByNorm.get(n) ?? keyLookup.get(n);
      if (match) {
        if (rawEt.key.trim()) keyLookup.set(normKey(rawEt.key), match);
        touchedEntIds.add(match.id);
        continue;
      }
      const created: ResolvedEntity = {
        id: mintUniqueId(`et-${projHash}-${slugify(name, 'custom-et')}`, usedEntIds), key: rawEt.key.trim() || name, name,
        color: sanitizeEntityColor(rawEt.color, poolEntities.length), description: rawEt.description.trim() || `Custom entity type ${name}.`,
        examples: rawEt.examples.trim(), origin: 'user', sortOrder: poolEntities.length, isNew: true,
      };
      poolEntities.push(created);
      newEntities.push(created);
      touchedEntIds.add(created.id);
      entByNorm.set(n, created);
      for (const k of [name, created.id, created.key]) keyLookup.set(normKey(k), created);
    }

    const poolRelations: ResolvedRelation[] = existingRelationTypes.map((rt, i) => ({
      id: rt.id, key: rt.id, name: rt.name, label: rt.label, fromTypeId: rt.fromTypeId, toTypeId: rt.toTypeId,
      description: rt.description, isSymmetric: rt.isSymmetric, origin: rt.origin, sortOrder: rt.sortOrder ?? i, isNew: false,
    }));
    const usedRelIds = new Set(poolRelations.map((r) => r.id));
    const relByKey = new Map(poolRelations.map((r) => [`${normKey(r.name)}|${r.fromTypeId}|${r.toTypeId}`, r]));
    const newRelations: ResolvedRelation[] = [];
    const touchedRelIds = new Set<string>();

    for (const rawRt of candRelations) {
      const fromEt = keyLookup.get(normKey(rawRt.fromRef)) ?? resolveEntityLookup(rawRt.fromRef, poolEntities, existingEntityAliasMap);
      const toEt = keyLookup.get(normKey(rawRt.toRef)) ?? resolveEntityLookup(rawRt.toRef, poolEntities, existingEntityAliasMap);
      if (!fromEt || !toEt) {
        if (hint?.relationName) throw new OntologyValidationError(`Invalid Domain -> Range on relation "${rawRt.name}": could not resolve endpoints "${rawRt.fromRef}" -> "${rawRt.toRef}".`);
        continue;
      }
      const name = normalizeRelationName(rawRt.name, rawRt.label);
      const label = normalizeRelationLabel(rawRt.label, name);
      const tk = `${normKey(name)}|${fromEt.id}|${toEt.id}`;
      const match = relByKey.get(tk);
      if (match) {
        touchedRelIds.add(match.id);
        touchedEntIds.add(match.fromTypeId);
        touchedEntIds.add(match.toTypeId);
        continue;
      }
      const created: ResolvedRelation = {
        id: mintUniqueId(`rt-${projHash}-${slugify(name, 'custom-rt')}`, usedRelIds), key: name, name, label,
        fromTypeId: fromEt.id, toTypeId: toEt.id, description: rawRt.description.trim() || `${fromEt.name} ${label} ${toEt.name}.`,
        isSymmetric: Boolean(rawRt.isSymmetric), origin: 'user', sortOrder: poolRelations.length, isNew: true,
      };
      poolRelations.push(created);
      newRelations.push(created);
      relByKey.set(tk, created);
      touchedRelIds.add(created.id);
      touchedEntIds.add(fromEt.id);
      touchedEntIds.add(toEt.id);
    }

    if (newEntities.length === 0 && newRelations.length === 0 && touchedEntIds.size === 0 && touchedRelIds.size === 0) {
      throw new OntologyValidationError('Ontology evolution produced 0 valid Domain -> Range entity or relation updates.');
    }

    const nextSchemaVersion = project.schemaVersion + 1;
    const now = new Date();
    const reqTarget = input.targetLensId?.trim() || null;
    const targetLensRow = (reqTarget ? existingLenses.find((l) => l.origin === 'user' && (l.slug === reqTarget || l.id === reqTarget)) : null) ?? existingLenses.find((l) => l.slug === 'custom') ?? null;
    const targetSlug = targetLensRow?.slug ?? 'custom';
    const targetDbId = targetLensRow?.id ?? `lens-${projHash}-custom`;
    const activeLensRow = existingLenses.find((l) => l.slug === project.activeLensId || l.id === project.activeLensId) ?? existingLenses[0] ?? null;

    await ctx.db.transaction(async (tx) => {
      for (const et of newEntities) await persistEntityRow(tx, pid, et, now, false);
      for (const rt of newRelations) await persistRelationRow(tx, pid, rt, now, false);

      const curEntIds = new Set<string>();
      const curRelIds = new Set<string>();
      let entSort = 0;
      let relSort = 0;
      const attach = async (kind: 'entity' | 'relation', id: string, seed: string, ov?: { name?: string | null; label?: string | null; desc?: string | null; ex?: string | null }) => {
        const set = kind === 'entity' ? curEntIds : curRelIds;
        if (set.has(id)) return;
        set.add(id);
        const sortOrder = kind === 'entity' ? entSort++ : relSort++;
        await insertMembership(tx, {
          id: `ltm-${projHash}-${targetSlug}-${kind === 'entity' ? 'ent' : 'rel'}-${sortOrder}-${shortHash(seed, 4)}`, projectId: pid, lensId: targetDbId, kind, targetId: id, sortOrder,
          overrideName: ov?.name, overrideLabel: ov?.label, overrideDescription: ov?.desc, overrideExamples: ov?.ex,
        });
      };

      if (!targetLensRow) {
        await tx.insert(schema.ontologyLenses).values({
          id: targetDbId, projectId: pid, slug: targetSlug, name: 'Custom Ontology', shortLabel: 'Custom', tagline: 'Researcher-evolved schema preserving induced candidate lenses.',
          description: 'Active lens extended with custom researcher entity and relation dimensions.', origin: 'user', sortOrder: existingLenses.length, createdAt: now, updatedAt: now,
        });
        if (activeLensRow) {
          for (const bm of existingMemberships.filter((m) => m.lensId === activeLensRow.id)) {
            if (bm.memberKind === 'entity' && bm.entityTypeId) await attach('entity', bm.entityTypeId, bm.entityTypeId, { name: bm.overrideName, desc: bm.overrideDescription, ex: bm.overrideExamples });
            else if (bm.memberKind === 'relation' && bm.relationTypeId) await attach('relation', bm.relationTypeId, bm.relationTypeId, { name: bm.overrideName, label: bm.overrideLabel, desc: bm.overrideDescription });
          }
        } else {
          for (const et of existingEntityTypes) await attach('entity', et.id, et.id);
          for (const rt of existingRelationTypes) await attach('relation', rt.id, rt.id);
        }
      } else {
        for (const m of existingMemberships.filter((m) => m.lensId === targetDbId)) {
          if (m.memberKind === 'entity' && m.entityTypeId) {
            curEntIds.add(m.entityTypeId);
            entSort = Math.max(entSort, (m.sortOrder ?? 0) + 1);
          } else if (m.memberKind === 'relation' && m.relationTypeId) {
            curRelIds.add(m.relationTypeId);
            relSort = Math.max(relSort, (m.sortOrder ?? 0) + 1);
          }
        }
      }

      for (const eid of touchedEntIds) await attach('entity', eid, `${eid}-${nextSchemaVersion}`);
      for (const rid of touchedRelIds) {
        const rel = poolRelations.find((r) => r.id === rid);
        if (rel) {
          await attach('entity', rel.fromTypeId, `${rel.fromTypeId}-${nextSchemaVersion}`);
          await attach('entity', rel.toTypeId, `${rel.toTypeId}-${nextSchemaVersion}`);
        }
        await attach('relation', rid, `${rid}-${nextSchemaVersion}`);
      }
      await updateProject(
        tx,
        { ontologyColdStart: false, activeLensId: targetSlug, schemaVersion: nextSchemaVersion },
        `Evolved ontology to Schema v${nextSchemaVersion} (+${newEntities.length} entity types, +${newRelations.length} relation types).`,
        now,
      );
    });

    const addedEntityTypeIds = newEntities.map((e) => e.id);
    const addedRelationTypeIds = newRelations.map((r) => r.id);
    await logRun('succeeded', { mode: input.mode, prompt: input.prompt ?? null, targetLensId: input.targetLensId ?? null }, { schemaVersion: nextSchemaVersion, activeLensId: targetSlug, addedEntityTypeIds, addedRelationTypeIds });

    const workspace = await hydrateWorkspaceState(ctx.db, pid);
    return {
      mode: 'evolve_dimension', schemaVersion: nextSchemaVersion, activeLensId: targetSlug, lenses: workspace.lenses ?? [], workspace,
      unionEntityTypeIds: poolEntities.map((e) => e.id), unionRelationTypeIds: poolRelations.map((r) => r.id),
      targetEntityTypeIds: addedEntityTypeIds, targetRelationTypeIds: addedRelationTypeIds,
      addedEntityTypeIds, addedRelationTypeIds,
      replyText: evoData.replyText.trim() || `Evolved ontology to Schema v${nextSchemaVersion} with ${addedEntityTypeIds.length} new entity type(s) and ${addedRelationTypeIds.length} new relation type(s).`,
      pageUpdate: { stage: 'ontology', summary: `Schema v${nextSchemaVersion}: added ${addedEntityTypeIds.length} entity type(s) & ${addedRelationTypeIds.length} relation type(s).` },
      actions: [{ id: 'act-goto-studio-evolved', label: 'Inspect Updated Graph', actionType: 'goto_stage', payload: 'studio' }],
      skillRunId,
    };
  } catch (err) {
    if (err instanceof CurateFirstGateError) throw err;
    await logRun('failed', { mode: rawInput?.mode ?? 'unknown', prompt: rawInput?.prompt ?? null }, {}, err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }
}

export const ontologyArchitectSkill: SkillModule<OntologyArchitectInput, OntologyArchitectOutput> = {
  name: 'ontology-architect', slot: 'deep_reasoning', skillMdPath: SKILL_MD_PATH,
  inputSchema: OntologyArchitectInputSchema, outputSchema: OntologyArchitectOutputSchema, run: runOntologyArchitect,
};
export const skill = ontologyArchitectSkill;
export default ontologyArchitectSkill;

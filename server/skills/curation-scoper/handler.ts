import crypto from 'node:crypto';
import {
  and,
  arrayOverlaps,
  asc,
  cosineDistance,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { AgentActionChip, AgentMessage, PageUpdateNotice, SliceFocusThemeId } from '../../../src/domain/data';
import * as schema from '../../db/schema';
import { ProjectNotFoundError, hydrateWorkspaceState } from '../../db/workspaceHydrator';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import {
  bumpProjectUiState,
  cleanNonEmptyStrings,
  computeQueryEmbedding768,
  escapeLikePattern,
  formatHHMM,
  persistAgentMessage,
  recordSkillRun,
} from '../shared';
import {
  ModelNotConfiguredError,
  loadSkillMarkdown,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  CompiledCurationPlanSchema,
  CurationScoperInputSchema,
  CurationScoperOutputSchema,
  slugifySignalFilterId,
  type CompiledCurationPlan,
  type CurationScoperInput,
  type CurationScoperOutput,
  type ExplicitCurationFilters,
} from './schema';

const SKILL_MD_PATH = resolveSkillMarkdownPath('curation-scoper', import.meta.url);
const PRESET_SLICE_THEMES = new Set<string>(['all', 'contradiction', 'mobility', 'hardware']);
const isPresetSliceTheme = (slug: string): slug is SliceFocusThemeId => PRESET_SLICE_THEMES.has(slug);

function buildPlanFromExplicit(explicit: ExplicitCurationFilters, base?: CompiledCurationPlan): CompiledCurationPlan {
  const mergedThemes = [...(explicit.themeSlugs ?? []), ...(explicit.themeIds ?? [])];
  const pickList = (next: ReadonlyArray<string> | null | undefined, prev: string[] | null | undefined) =>
    next !== undefined ? cleanNonEmptyStrings(next) : (prev ?? null);

  return {
    mode: explicit.mode ?? base?.mode ?? 'filter',
    modalities: explicit.modalities !== undefined
      ? (explicit.modalities?.length ? [...explicit.modalities] : null)
      : (base?.modalities ?? null),
    sourceIds: pickList(explicit.sourceIds, base?.sourceIds),
    excludeSourceIds: pickList(explicit.excludeSourceIds, base?.excludeSourceIds),
    includeSourceIds: pickList(explicit.includeSourceIds, base?.includeSourceIds),
    themeSlugs: explicit.themeSlugs !== undefined || explicit.themeIds !== undefined
      ? cleanNonEmptyStrings(mergedThemes)
      : (base?.themeSlugs ?? null),
    signals: pickList(explicit.signals, base?.signals),
    keywords: pickList(explicit.keywords, base?.keywords),
    semanticQuery: explicit.semanticQuery !== undefined ? (explicit.semanticQuery?.trim() || null) : (base?.semanticQuery ?? null),
    minSimilarity: explicit.minSimilarity !== undefined ? (explicit.minSimilarity ?? null) : (base?.minSimilarity ?? null),
    topK: explicit.topK !== undefined ? (explicit.topK ?? null) : (base?.topK ?? null),
    rationale: base?.rationale || (explicit.mode === 'reset_all'
      ? 'Restored all Stage 01 slices and sources into active curation scope.'
      : 'Applied explicit multi-dimensional & semantic curation scope.'),
  };
}

function makeScopeMessage(text: string, actions: AgentActionChip[], pageUpdate: PageUpdateNotice): AgentMessage {
  return {
    id: `MSG-SCOPE-${crypto.randomBytes(4).toString('hex')}`,
    role: 'agent',
    timestamp: formatHHMM(),
    stage: 'sources',
    text,
    actions,
    pageUpdate,
  };
}

export const curationScoperSkill: SkillModule<CurationScoperInput, CurationScoperOutput> = {
  name: 'curation-scoper',
  slot: 'fast_extract',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: CurationScoperInputSchema,
  outputSchema: CurationScoperOutputSchema,

  async run(rawInput: CurationScoperInput, ctx: SkillExecutionContext): Promise<CurationScoperOutput> {
    const startedAt = new Date();
    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    const input = CurationScoperInputSchema.parse(rawInput ?? {});

    // 1. Preload project & Stage 01 inventory outside transaction
    const [projectRows, activeSources, projectThemes, activeSlices] = await Promise.all([
      ctx.db.select().from(schema.projects).where(eq(schema.projects.id, ctx.projectId)),
      ctx.db
        .select({ id: schema.sources.id, title: schema.sources.title, modality: schema.sources.modality, included: schema.sources.included })
        .from(schema.sources)
        .where(and(eq(schema.sources.projectId, ctx.projectId), eq(schema.sources.isStagedPreset, false), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db
        .select({ id: schema.projectThemes.id, slug: schema.projectThemes.slug, label: schema.projectThemes.label, takeaway: schema.projectThemes.takeaway })
        .from(schema.projectThemes)
        .where(eq(schema.projectThemes.projectId, ctx.projectId))
        .orderBy(asc(schema.projectThemes.sortOrder), asc(schema.projectThemes.id)),
      ctx.db
        .select({ id: schema.dataSlices.id, sourceId: schema.dataSlices.sourceId, signals: schema.dataSlices.signals, themeIds: schema.dataSlices.themeIds, focused: schema.dataSlices.focused })
        .from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(
          eq(schema.dataSlices.projectId, ctx.projectId),
          eq(schema.dataSlices.isStagedPreset, false),
          eq(schema.sources.isStagedPreset, false),
          isNull(schema.sources.deletedAt),
        ))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
    ]);

    const project = projectRows[0];
    if (!project) throw new ProjectNotFoundError(ctx.projectId);

    const totalSliceCount = activeSlices.length;
    const existingFocusedCount = activeSlices.filter((sl) => sl.focused).length;
    const distinctSignals = Array.from(new Set(activeSlices.flatMap((sl) => sl.signals ?? [])));
    const cleanPrompt = (input.prompt ?? '').trim();
    const fastExtractConfigured = await ctx.modelRouter.isSlotConfigured('fast_extract');

    // 2. Compile plan via LLM and/or explicitFilters
    let compiledPlan: CompiledCurationPlan;
    let usedProviderId: string | null = null;
    let usedModelId: string | null = null;

    if (!input.explicitFilters || (cleanPrompt && fastExtractConfigured)) {
      if (!input.explicitFilters && !fastExtractConfigured) {
        throw new ModelNotConfiguredError(
          'fast_extract',
          'Slot "fast_extract" must be configured to compile natural-language curation scope instructions.',
        );
      }
      ctx.emitStep?.(input.explicitFilters
        ? 'Compiling hybrid natural-language + explicit curation scope…'
        : 'Compiling natural-language Stage 01 curation scope…');
      const userPrompt = [
        `Project: ${project.title} (${totalSliceCount} active slices)`,
        `Researcher Instruction: ${cleanPrompt || 'Show all slices'}`,
        `Available Active Sources:\n${activeSources.map((s) => `- id="${s.id}" | modality="${s.modality}" | title="${s.title}"`).join('\n') || '(none)'}`,
        `Available Project Themes:\n${projectThemes.map((t) => `- slug="${t.slug}" | id="${t.id}" | label="${t.label}" | takeaway="${t.takeaway}"`).join('\n') || '(none)'}`,
        `Distinct Slice Signals: ${distinctSignals.slice(0, input.explicitFilters ? 50 : 60).join(', ') || '(none)'}`,
      ].join('\n\n');

      const genRes = await ctx.modelRouter.generateStructured({
        slot: 'fast_extract',
        schemaName: 'curation_scoper_plan',
        outputSchema: CompiledCurationPlanSchema,
        systemInstruction: skillDoc.body,
        userPrompt,
      });
      usedProviderId = genRes.providerId;
      usedModelId = genRes.modelId;
      compiledPlan = input.explicitFilters ? buildPlanFromExplicit(input.explicitFilters, genRes.data) : genRes.data;
    } else {
      compiledPlan = buildPlanFromExplicit(input.explicitFilters);
    }

    const fkSafeProviderId = usedProviderId
      ? (await ctx.db.select({ id: schema.providerProfiles.id }).from(schema.providerProfiles).where(eq(schema.providerProfiles.id, usedProviderId)))[0]?.id ?? null
      : null;

    const finalize = async (params: {
      mode: 'filter' | 'reset_all';
      matchedIds: string[];
      focusedSliceCount: number;
      usedSemanticVector: boolean;
      zeroMatchSafeguard: boolean;
      pageUpdate: PageUpdateNotice;
      assistantMessage: AgentMessage;
      uiPatch: Record<string, unknown>;
      inputSummary: Record<string, unknown>;
      outputSummary: Record<string, unknown>;
      mutateScope?: (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0], now: Date) => Promise<void>;
    }): Promise<CurationScoperOutput> => {
      const now = new Date();
      await ctx.db.transaction(async (tx) => {
        if (params.mutateScope) await params.mutateScope(tx, now);
        await bumpProjectUiState(tx, ctx.projectId, project.uiStateJson, params.uiPatch, now);
        const persistedMsgId = input.persistMessage
          ? await persistAgentMessage(tx, ctx.projectId, params.assistantMessage, { stage: 'sources', createdAt: now })
          : null;
        await recordSkillRun(tx, {
          id: `run-scoper-${crypto.randomUUID()}`,
          projectExists: true,
          projectId: ctx.projectId,
          skillName: 'curation-scoper',
          slot: 'fast_extract',
          stage: 'sources',
          rawMessageId: persistedMsgId,
          rawProviderId: fkSafeProviderId,
          modelId: usedModelId,
          status: 'succeeded',
          inputSummary: params.inputSummary,
          outputSummary: { rawProviderId: usedProviderId, ...params.outputSummary },
          startedAt,
          skipFkCheck: true,
        });
      });
      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      return {
        mode: params.mode,
        compiledPlan,
        matchedSliceIds: params.matchedIds,
        focusedSliceCount: params.focusedSliceCount,
        totalSliceCount,
        usedSemanticVector: params.usedSemanticVector,
        zeroMatchSafeguard: params.zeroMatchSafeguard,
        pageUpdate: params.pageUpdate,
        assistantMessage: params.assistantMessage,
        workspace,
      };
    };

    // 3. reset_all fast path
    if (compiledPlan.mode === 'reset_all') {
      ctx.emitStep?.('Restoring all Stage 01 sources and slices into active scope…');
      const allIds = activeSlices.map((sl) => sl.id);
      const pageUpdate: PageUpdateNotice = {
        stage: 'sources',
        summary: `Restored all ${totalSliceCount} slices across ${activeSources.length} sources into scope`,
      };
      const assistantMessage = makeScopeMessage(
        `Cleared Stage 01 curation filters — all **${totalSliceCount}** slices across **${activeSources.length}** sources are now in active focus.`,
        [{ id: 'act-goto-ontology-after-reset', label: 'Proceed to Stage 02 Ontology', actionType: 'goto_stage', payload: 'ontology' }],
        pageUpdate,
      );
      return finalize({
        mode: 'reset_all',
        matchedIds: allIds,
        focusedSliceCount: allIds.length,
        usedSemanticVector: false,
        zeroMatchSafeguard: false,
        pageUpdate,
        assistantMessage,
        uiPatch: {
          sourcesSubPage: 'curation', sourceFilterId: null, curateModalityFilter: null,
          curateContentCategoryFilter: null, curateSignalFilterId: null,
          activeSliceTheme: 'all', activeThemeSlug: 'all', highlightedSliceId: null,
          notice: `All ${totalSliceCount} slices in scope.`,
        },
        inputSummary: { prompt: cleanPrompt || null, mode: 'reset_all' },
        outputSummary: { mode: 'reset_all', matchedSliceCount: allIds.length, focusedSliceCount: allIds.length, totalSliceCount, zeroMatchSafeguard: false },
        mutateScope: async (tx, now) => {
          if (allIds.length > 0) {
            await tx.update(schema.dataSlices).set({ focused: true, updatedAt: now })
              .where(and(eq(schema.dataSlices.projectId, ctx.projectId), eq(schema.dataSlices.isStagedPreset, false), inArray(schema.dataSlices.id, allIds)));
          }
          await tx.update(schema.sources).set({ included: true, updatedAt: now })
            .where(and(eq(schema.sources.projectId, ctx.projectId), eq(schema.sources.isStagedPreset, false), isNull(schema.sources.deletedAt)));
        },
      });
    }

    // 4. Build SQL structural & keyword predicates
    const conditions: SQL[] = [
      eq(schema.dataSlices.projectId, ctx.projectId),
      eq(schema.dataSlices.isStagedPreset, false),
      eq(schema.sources.isStagedPreset, false),
      isNull(schema.sources.deletedAt),
    ];
    let hasStructuralOrKeywordPredicate = false;
    let hasNarrowingFilterCondition = false;

    const modalities = cleanNonEmptyStrings(compiledPlan.modalities) as Array<'document' | 'audio' | 'image' | 'video'> | null;
    let resolvedContentCategoryFilter: 'text' | 'image' | 'table' | 'formula' | 'audio' | 'video' | null = null;
    if (modalities?.length) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      if (modalities.length === 1 && modalities[0] === 'image' && !activeSources.some((s) => s.modality === 'image')) {
        resolvedContentCategoryFilter = 'image';
        conditions.push(or(
          inArray(schema.sources.modality, modalities),
          sql`EXISTS (SELECT 1 FROM ${schema.sourceAnchors} sa WHERE sa.id = ${schema.dataSlices.anchorId} AND sa.anchor_kind IN ('figure', 'image_region'))`,
        )!);
      } else {
        conditions.push(inArray(schema.sources.modality, modalities));
      }
    }

    const sourceIds = cleanNonEmptyStrings(compiledPlan.sourceIds);
    if (sourceIds?.length) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      conditions.push(inArray(schema.dataSlices.sourceId, sourceIds));
    }

    const excludeSourceIds = cleanNonEmptyStrings(compiledPlan.excludeSourceIds);
    const excludeSet = new Set(excludeSourceIds ?? []);
    if (excludeSourceIds?.length) {
      hasStructuralOrKeywordPredicate = true;
      conditions.push(notInArray(schema.dataSlices.sourceId, excludeSourceIds));
    }
    const rawIncludeIds = cleanNonEmptyStrings(compiledPlan.includeSourceIds);
    const effectiveIncludeIds = rawIncludeIds ? rawIncludeIds.filter((id) => !excludeSet.has(id)) : null;

    // Themes
    const requestedThemes = cleanNonEmptyStrings((compiledPlan.themeSlugs ?? []).filter((t) => t.toLowerCase() !== 'all'));
    let singleResolvedThemeSlug: string | null = null;
    if (requestedThemes?.length) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      const tokens = new Set<string>();
      const matchedSlugs = new Set<string>();
      for (const req of requestedThemes) {
        const lower = req.toLowerCase();
        const hits = projectThemes.filter((t) => t.slug.toLowerCase() === lower || t.id.toLowerCase() === lower || t.label.toLowerCase() === lower);
        if (hits.length > 0) hits.forEach((t) => {
          tokens.add(t.slug);
          tokens.add(t.id);
          matchedSlugs.add(t.slug);
        });
        else tokens.add(req);
      }
      if (matchedSlugs.size === 1) singleResolvedThemeSlug = Array.from(matchedSlugs)[0]!;
      if (tokens.size > 0) conditions.push(arrayOverlaps(schema.dataSlices.themeIds, Array.from(tokens)));
    }

    // Signals
    const requestedSignals = cleanNonEmptyStrings(compiledPlan.signals);
    let singleResolvedSignalFilterId: string | null = null;
    if (requestedSignals?.length) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      const matched = new Set<string>();
      const unmatched: string[] = [];
      for (const req of requestedSignals) {
        const lower = req.toLowerCase();
        const slug = lower.startsWith('sig-') ? lower : slugifySignalFilterId(req);
        const hits = distinctSignals.filter((c) => {
          const lc = c.toLowerCase();
          return lc === lower || slugifySignalFilterId(c) === lower || slugifySignalFilterId(c) === slug || lc.includes(lower);
        });
        if (hits.length > 0) hits.forEach((h) => matched.add(h));
        else unmatched.push(req);
      }
      if (requestedSignals.length === 1) {
        const first = Array.from(matched)[0];
        singleResolvedSignalFilterId = first
          ? slugifySignalFilterId(first)
          : requestedSignals[0]!.startsWith('sig-') ? requestedSignals[0]! : slugifySignalFilterId(requestedSignals[0]!);
      }
      const sigClauses: SQL[] = [];
      if (matched.size > 0) sigClauses.push(arrayOverlaps(schema.dataSlices.signals, Array.from(matched)));
      for (const u of unmatched) {
        const pat = `%${escapeLikePattern(u)}%`;
        sigClauses.push(sql`EXISTS (SELECT 1 FROM unnest(${schema.dataSlices.signals}) AS sig_item WHERE sig_item ILIKE ${pat})`);
      }
      if (sigClauses.length === 1) conditions.push(sigClauses[0]!);
      else if (sigClauses.length > 1) conditions.push(or(...sigClauses)!);
    }

    // Keywords
    const keywords = cleanNonEmptyStrings(compiledPlan.keywords);
    if (keywords?.length) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      const kwClauses: SQL[] = [];
      for (const kw of keywords) {
        const pat = `%${escapeLikePattern(kw)}%`;
        kwClauses.push(
          ilike(schema.dataSlices.headline, pat),
          ilike(schema.dataSlices.summary, pat),
          ilike(schema.dataSlices.rawQuote, pat),
          ilike(schema.dataSlices.epistemicBoundary, pat),
          ilike(schema.dataSlices.locator, pat),
          sql`EXISTS (SELECT 1 FROM unnest(${schema.dataSlices.signals}) AS kw_sig WHERE kw_sig ILIKE ${pat})`,
        );
      }
      conditions.push(or(...kwClauses)!);
    }

    // 5. Semantic pgvector query
    const semanticText = compiledPlan.semanticQuery?.trim() || '';
    let queryEmbedding: { vector: number[]; spaceId: string } | null = null;
    if (semanticText) {
      const candidateSpaces = await ctx.db
        .selectDistinct({ spaceId: schema.dataSlices.embeddingSpaceId })
        .from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(...conditions, isNotNull(schema.dataSlices.embedding), isNotNull(schema.dataSlices.embeddingSpaceId)));
      const spaceIds = new Set(candidateSpaces.map((r) => r.spaceId).filter((s): s is string => Boolean(s)));
      ctx.emitStep?.('Embedding semantic curation query (768-d query vector)…');
      queryEmbedding = await computeQueryEmbedding768(ctx, semanticText, spaceIds);
    }

    ctx.emitStep?.('Executing hybrid multi-dimensional + pgvector cosine slice search…');
    const distExpr = queryEmbedding ? cosineDistance(schema.dataSlices.embedding, queryEmbedding.vector) : null;
    let effectiveTopK = (!semanticText || queryEmbedding) && compiledPlan.topK !== null && compiledPlan.topK > 0 ? compiledPlan.topK : null;

    if (distExpr && queryEmbedding) {
      conditions.push(eq(schema.dataSlices.embeddingSpaceId, queryEmbedding.spaceId), isNotNull(schema.dataSlices.embedding));
      hasNarrowingFilterCondition = true;
      if (compiledPlan.minSimilarity !== null && Number.isFinite(compiledPlan.minSimilarity)) {
        const maxDist = 1 - Math.max(-1, Math.min(1, compiledPlan.minSimilarity));
        conditions.push(sql`(${distExpr})::float8 <= ${maxDist}`);
      } else if (!hasStructuralOrKeywordPredicate && effectiveTopK === null) {
        effectiveTopK = Math.max(1, Math.min(5, Math.ceil(totalSliceCount * 0.5)));
      }
    }

    if (!hasNarrowingFilterCondition && rawIncludeIds?.length) {
      hasStructuralOrKeywordPredicate = true;
      if (effectiveIncludeIds?.length) conditions.push(inArray(schema.dataSlices.sourceId, effectiveIncludeIds));
      else if (!excludeSourceIds?.length) conditions.push(sql`1 = 0`);
    }
    if (semanticText && !queryEmbedding && !hasStructuralOrKeywordPredicate) conditions.push(sql`FALSE`);

    const baseQuery = ctx.db
      .select({ id: schema.dataSlices.id, sourceId: schema.dataSlices.sourceId })
      .from(schema.dataSlices)
      .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
      .where(and(...conditions))
      .orderBy(...(distExpr
        ? [sql`${distExpr} ASC NULLS LAST`, asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)]
        : [asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)]));

    const matchedIds = (effectiveTopK !== null ? await baseQuery.limit(effectiveTopK) : await baseQuery).map((r) => r.id);

    if (hasNarrowingFilterCondition && effectiveIncludeIds?.length) {
      const includeSet = new Set(effectiveIncludeIds);
      const matchedIdSet = new Set(matchedIds);
      for (const sl of activeSlices) {
        if (includeSet.has(sl.sourceId) && !matchedIdSet.has(sl.id)) {
          matchedIds.push(sl.id);
          matchedIdSet.add(sl.id);
        }
      }
    }

    // 6. 0-Match Safeguard
    if (matchedIds.length === 0) {
      const preservedIds = activeSlices.filter((sl) => sl.focused).map((sl) => sl.id);
      const sfx = preservedIds.length === 1 ? '' : 's';
      const pageUpdate: PageUpdateNotice = {
        stage: 'sources',
        summary: `0 slices matched scope — preserved ${preservedIds.length} focused slice${sfx}`,
      };
      const assistantMessage = makeScopeMessage(
        `No Stage 01 slices matched your filter criteria (${compiledPlan.rationale}). Safeguard activated: preserved your existing **${preservedIds.length}** focused slice${sfx} so your research scope is never emptied.`,
        [{ id: 'act-restore-all-slices', label: 'Restore All Slices', actionType: 'focus_theme', payload: 'all' }],
        pageUpdate,
      );
      return finalize({
        mode: 'filter',
        matchedIds: [],
        focusedSliceCount: existingFocusedCount,
        usedSemanticVector: Boolean(queryEmbedding),
        zeroMatchSafeguard: true,
        pageUpdate,
        assistantMessage,
        uiPatch: { notice: `No slices matched filter — preserved ${preservedIds.length} focused slices.` },
        inputSummary: { prompt: cleanPrompt || null, compiledPlan },
        outputSummary: { mode: 'filter', matchedSliceCount: 0, focusedSliceCount: preservedIds.length, totalSliceCount, usedSemanticVector: Boolean(queryEmbedding), zeroMatchSafeguard: true },
      });
    }

    // 7. Apply matched focus + sync sources.included + reconcile filter pills
    const matchedSet = new Set(matchedIds);
    const includeSet = new Set(effectiveIncludeIds ?? []);
    const sourceUpdates = activeSources.map((src) => {
      if (excludeSet.has(src.id)) return { sourceId: src.id, included: false };
      const srcSlices = activeSlices.filter((sl) => sl.sourceId === src.id);
      if (srcSlices.length === 0) return { sourceId: src.id, included: includeSet.size > 0 ? includeSet.has(src.id) : src.included };
      return { sourceId: src.id, included: srcSlices.some((sl) => matchedSet.has(sl.id)) };
    });

    const includedCount = sourceUpdates.filter((u) => u.included).length;
    const singleIncludedId = includedCount === 1 ? (sourceUpdates.find((u) => u.included)?.sourceId ?? null) : null;
    const resolvedSourceFilterId = singleIncludedId !== null && (
      (sourceIds?.length === 1 && sourceIds[0] === singleIncludedId) ||
      (!hasNarrowingFilterCondition && effectiveIncludeIds?.length === 1 && effectiveIncludeIds[0] === singleIncludedId)
    ) ? singleIncludedId : null;

    const activeThemeSlug = singleResolvedThemeSlug ?? 'all';
    const pageUpdate: PageUpdateNotice = {
      stage: 'sources',
      summary: `Scoped ${matchedIds.length} of ${totalSliceCount} slices across ${includedCount} active source${includedCount === 1 ? '' : 's'}`,
    };
    const assistantMessage = makeScopeMessage(
      `Focused **${matchedIds.length}** of **${totalSliceCount}** Stage 01 slices across **${includedCount}** source${includedCount === 1 ? '' : 's'} (${compiledPlan.rationale}).`,
      [
        { id: 'act-induce-from-scoped', label: 'Proceed to Stage 02 Ontology', actionType: 'goto_stage', payload: 'ontology' },
        { id: 'act-reset-curation-scope', label: 'Restore All Slices', actionType: 'focus_theme', payload: 'all' },
      ],
      pageUpdate,
    );

    return finalize({
      mode: 'filter',
      matchedIds,
      focusedSliceCount: matchedIds.length,
      usedSemanticVector: Boolean(queryEmbedding),
      zeroMatchSafeguard: false,
      pageUpdate,
      assistantMessage,
      uiPatch: {
        sourcesSubPage: 'curation',
        sourceFilterId: resolvedSourceFilterId,
        curateModalityFilter: resolvedSourceFilterId !== null || resolvedContentCategoryFilter !== null ? null : (modalities?.length === 1 ? modalities[0]! : null),
        curateContentCategoryFilter: resolvedSourceFilterId !== null ? null : resolvedContentCategoryFilter,
        curateSignalFilterId: singleResolvedSignalFilterId,
        activeThemeSlug,
        activeSliceTheme: isPresetSliceTheme(activeThemeSlug) ? activeThemeSlug : 'all',
        highlightedSliceId: null,
        notice: `${matchedIds.length} of ${totalSliceCount} slices in scope.`,
      },
      inputSummary: { prompt: cleanPrompt || null, compiledPlan },
      outputSummary: { mode: 'filter', matchedSliceIds: matchedIds, focusedSliceCount: matchedIds.length, totalSliceCount, usedSemanticVector: Boolean(queryEmbedding), zeroMatchSafeguard: false },
      mutateScope: async (tx, now) => {
        const activeSliceIds = activeSlices.map((sl) => sl.id);
        await tx.update(schema.dataSlices).set({ focused: true, updatedAt: now })
          .where(and(eq(schema.dataSlices.projectId, ctx.projectId), eq(schema.dataSlices.isStagedPreset, false), inArray(schema.dataSlices.id, matchedIds)));
        if (activeSliceIds.length > 0) {
          await tx.update(schema.dataSlices).set({ focused: false, updatedAt: now })
            .where(and(
              eq(schema.dataSlices.projectId, ctx.projectId),
              eq(schema.dataSlices.isStagedPreset, false),
              inArray(schema.dataSlices.id, activeSliceIds),
              notInArray(schema.dataSlices.id, matchedIds),
            ));
        }
        for (const upd of sourceUpdates) {
          await tx.update(schema.sources).set({ included: upd.included, updatedAt: now })
            .where(and(eq(schema.sources.projectId, ctx.projectId), eq(schema.sources.id, upd.sourceId), isNull(schema.sources.deletedAt)));
        }
      },
    });
  },
};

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
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type {
  AgentMessage,
  PageUpdateNotice,
  SliceFocusThemeId,
} from '../../../src/domain/data';
import * as schema from '../../db/schema';
import {
  computeDeterministicTextEmbedding768,
  DETERMINISTIC_EMBEDDING_SPACE_ID,
} from '../../db/seedCase04';
import {
  ProjectNotFoundError,
  hydrateWorkspaceState,
} from '../../db/workspaceHydrator';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import {
  ModelNotConfiguredError,
  loadSkillMarkdown,
  normalizeEmbeddingTo768,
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

function formatHHMM(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function isPresetSliceTheme(slug: string): slug is SliceFocusThemeId {
  return (
    slug === 'all' ||
    slug === 'contradiction' ||
    slug === 'mobility' ||
    slug === 'hardware'
  );
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function cleanNonEmptyStrings(arr: ReadonlyArray<string> | null | undefined): string[] | null {
  if (!arr || arr.length === 0) return null;
  const cleaned = Array.from(
    new Set(arr.map((s) => s.trim()).filter((s) => s.length > 0)),
  );
  return cleaned.length > 0 ? cleaned : null;
}

function buildPlanFromExplicit(
  explicit: ExplicitCurationFilters,
  base?: CompiledCurationPlan,
): CompiledCurationPlan {
  const mergedThemes = [
    ...(explicit.themeSlugs ?? []),
    ...(explicit.themeIds ?? []),
  ];

  return {
    mode: explicit.mode ?? base?.mode ?? 'filter',
    modalities:
      explicit.modalities !== undefined
        ? (explicit.modalities && explicit.modalities.length > 0 ? [...explicit.modalities] : null)
        : (base?.modalities ?? null),
    sourceIds:
      explicit.sourceIds !== undefined
        ? cleanNonEmptyStrings(explicit.sourceIds)
        : (base?.sourceIds ?? null),
    excludeSourceIds:
      explicit.excludeSourceIds !== undefined
        ? cleanNonEmptyStrings(explicit.excludeSourceIds)
        : (base?.excludeSourceIds ?? null),
    includeSourceIds:
      explicit.includeSourceIds !== undefined
        ? cleanNonEmptyStrings(explicit.includeSourceIds)
        : (base?.includeSourceIds ?? null),
    themeSlugs:
      explicit.themeSlugs !== undefined || explicit.themeIds !== undefined
        ? cleanNonEmptyStrings(mergedThemes)
        : (base?.themeSlugs ?? null),
    signals:
      explicit.signals !== undefined
        ? cleanNonEmptyStrings(explicit.signals)
        : (base?.signals ?? null),
    keywords:
      explicit.keywords !== undefined
        ? cleanNonEmptyStrings(explicit.keywords)
        : (base?.keywords ?? null),
    semanticQuery:
      explicit.semanticQuery !== undefined
        ? (explicit.semanticQuery?.trim() || null)
        : (base?.semanticQuery ?? null),
    minSimilarity:
      explicit.minSimilarity !== undefined
        ? (explicit.minSimilarity ?? null)
        : (base?.minSimilarity ?? null),
    topK:
      explicit.topK !== undefined
        ? (explicit.topK ?? null)
        : (base?.topK ?? null),
    rationale:
      base?.rationale ||
      (explicit.mode === 'reset_all'
        ? 'Restored all Stage 01 slices and sources into active curation scope.'
        : 'Applied explicit multi-dimensional & semantic curation scope.'),
  };
}

export const curationScoperSkill: SkillModule<CurationScoperInput, CurationScoperOutput> = {
  name: 'curation-scoper',
  slot: 'fast_extract',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: CurationScoperInputSchema,
  outputSchema: CurationScoperOutputSchema,

  async run(
    rawInput: CurationScoperInput,
    ctx: SkillExecutionContext,
  ): Promise<CurationScoperOutput> {
    const startedAt = new Date();
    const startMs = Date.now();
    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    const input = CurationScoperInputSchema.parse(rawInput ?? {});

    // 1. Validate project & load active Stage 01 inventory (outside transaction)
    const [projectRows, activeSources, projectThemes, activeSlices] = await Promise.all([
      ctx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, ctx.projectId)),
      ctx.db
        .select({
          id: schema.sources.id,
          title: schema.sources.title,
          modality: schema.sources.modality,
          included: schema.sources.included,
        })
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.projectId, ctx.projectId),
            eq(schema.sources.isStagedPreset, false),
          ),
        )
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db
        .select({
          id: schema.projectThemes.id,
          slug: schema.projectThemes.slug,
          label: schema.projectThemes.label,
          takeaway: schema.projectThemes.takeaway,
        })
        .from(schema.projectThemes)
        .where(eq(schema.projectThemes.projectId, ctx.projectId))
        .orderBy(asc(schema.projectThemes.sortOrder), asc(schema.projectThemes.id)),
      ctx.db
        .select({
          id: schema.dataSlices.id,
          sourceId: schema.dataSlices.sourceId,
          signals: schema.dataSlices.signals,
          themeIds: schema.dataSlices.themeIds,
          focused: schema.dataSlices.focused,
        })
        .from(schema.dataSlices)
        .where(
          and(
            eq(schema.dataSlices.projectId, ctx.projectId),
            eq(schema.dataSlices.isStagedPreset, false),
          ),
        )
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
    ]);

    const project = projectRows[0];
    if (!project) {
      throw new ProjectNotFoundError(ctx.projectId);
    }

    const totalSliceCount = activeSlices.length;
    const existingFocusedCount = activeSlices.filter((sl) => sl.focused).length;
    const distinctSignals = Array.from(
      new Set(activeSlices.flatMap((sl) => sl.signals ?? [])),
    );

    // 2. Compile curation plan via `fast_extract` LLM slot and/or `explicitFilters` (outside transaction)
    let compiledPlan: CompiledCurationPlan;
    let usedProviderId: string | null = null;
    let usedModelId: string | null = null;

    const cleanPrompt = (input.prompt ?? '').trim();
    const fastExtractConfigured = await ctx.modelRouter.isSlotConfigured('fast_extract');

    if (!input.explicitFilters) {
      if (!fastExtractConfigured) {
        throw new ModelNotConfiguredError(
          'fast_extract',
          'Slot "fast_extract" must be configured to compile natural-language curation scope instructions.',
        );
      }

      ctx.emitStep?.('Compiling natural-language Stage 01 curation scope…');
      const inventoryPrompt = [
        `Project: ${project.title} (${totalSliceCount} active slices)`,
        `Researcher Instruction: ${cleanPrompt || 'Show all slices'}`,
        '',
        'Available Active Sources:',
        activeSources
          .map((s) => `- id="${s.id}" | modality="${s.modality}" | title="${s.title}"`)
          .join('\n') || '(none)',
        '',
        'Available Project Themes:',
        projectThemes
          .map((t) => `- slug="${t.slug}" | id="${t.id}" | label="${t.label}" | takeaway="${t.takeaway}"`)
          .join('\n') || '(none)',
        '',
        `Distinct Slice Signals: ${distinctSignals.slice(0, 60).join(', ') || '(none)'}`,
      ].join('\n');

      const genRes = await ctx.modelRouter.generateStructured({
        slot: 'fast_extract',
        schemaName: 'curation_scoper_plan',
        outputSchema: CompiledCurationPlanSchema,
        systemInstruction: skillDoc.body,
        userPrompt: inventoryPrompt,
      });

      compiledPlan = genRes.data;
      usedProviderId = genRes.providerId;
      usedModelId = genRes.modelId;
    } else if (cleanPrompt && fastExtractConfigured) {
      ctx.emitStep?.('Compiling hybrid natural-language + explicit curation scope…');
      const inventoryPrompt = [
        `Project: ${project.title} (${totalSliceCount} active slices)`,
        `Researcher Instruction: ${cleanPrompt}`,
        `Active Sources: ${activeSources.map((s) => `${s.id} (${s.modality}: ${s.title})`).join('; ')}`,
        `Project Themes: ${projectThemes.map((t) => `${t.slug} (${t.label})`).join('; ')}`,
        `Distinct Signals: ${distinctSignals.slice(0, 50).join(', ')}`,
      ].join('\n');

      const genRes = await ctx.modelRouter.generateStructured({
        slot: 'fast_extract',
        schemaName: 'curation_scoper_plan',
        outputSchema: CompiledCurationPlanSchema,
        systemInstruction: skillDoc.body,
        userPrompt: inventoryPrompt,
      });
      usedProviderId = genRes.providerId;
      usedModelId = genRes.modelId;
      compiledPlan = buildPlanFromExplicit(input.explicitFilters, genRes.data);
    } else {
      compiledPlan = buildPlanFromExplicit(input.explicitFilters);
    }

    // Check FK safety for `agent_skill_runs.provider_id`
    let fkSafeProviderId: string | null = null;
    if (usedProviderId) {
      const provRows = await ctx.db
        .select({ id: schema.providerProfiles.id })
        .from(schema.providerProfiles)
        .where(eq(schema.providerProfiles.id, usedProviderId));
      fkSafeProviderId = provRows[0]?.id ?? null;
    }

    // 3. Handle `mode === 'reset_all'`
    if (compiledPlan.mode === 'reset_all') {
      ctx.emitStep?.('Restoring all Stage 01 sources and slices into active scope…');
      const allIds = activeSlices.map((sl) => sl.id);
      const pageUpdate: PageUpdateNotice = {
        stage: 'sources',
        summary: `Restored all ${totalSliceCount} slices across ${activeSources.length} sources into scope`,
      };
      const assistantMessage: AgentMessage = {
        id: `MSG-SCOPE-${crypto.randomBytes(4).toString('hex')}`,
        role: 'agent',
        timestamp: formatHHMM(),
        stage: 'sources',
        text: `Cleared Stage 01 curation filters — all **${totalSliceCount}** slices across **${activeSources.length}** sources are now in active focus.`,
        actions: [
          {
            id: 'act-goto-ontology-after-reset',
            label: 'Proceed to Stage 02 Ontology',
            actionType: 'goto_stage',
            payload: 'ontology',
          },
        ],
        pageUpdate,
      };

      const now = new Date();
      const prevUi =
        project.uiStateJson && typeof project.uiStateJson === 'object'
          ? { ...project.uiStateJson }
          : {};

      await ctx.db.transaction(async (tx) => {
        await tx
          .update(schema.dataSlices)
          .set({ focused: true, updatedAt: now })
          .where(
            and(
              eq(schema.dataSlices.projectId, ctx.projectId),
              eq(schema.dataSlices.isStagedPreset, false),
            ),
          );

        await tx
          .update(schema.sources)
          .set({ included: true, updatedAt: now })
          .where(
            and(
              eq(schema.sources.projectId, ctx.projectId),
              eq(schema.sources.isStagedPreset, false),
            ),
          );

        await tx
          .update(schema.projects)
          .set({
            uiStateJson: {
              ...prevUi,
              sourcesSubPage: 'curation',
              sourceFilterId: null,
              curateModalityFilter: null,
              curateContentCategoryFilter: null,
              curateSignalFilterId: null,
              activeSliceTheme: 'all',
              activeThemeSlug: 'all',
              highlightedSliceId: null,
              notice: `All ${totalSliceCount} slices in scope.`,
              seq: (typeof prevUi.seq === 'number' ? prevUi.seq : 1) + 1,
            },
            updatedAt: now,
          })
          .where(eq(schema.projects.id, ctx.projectId));

        let persistedMsgId: string | null = null;
        if (input.persistMessage) {
          const msgSortRes = await tx
            .select({
              maxSort: sql<number>`COALESCE(MAX(${schema.agentMessages.sortOrder}), -1)`,
            })
            .from(schema.agentMessages)
            .where(eq(schema.agentMessages.projectId, ctx.projectId));
          const nextMsgSort = Number(msgSortRes[0]?.maxSort ?? -1) + 1;

          await tx.insert(schema.agentMessages).values({
            id: assistantMessage.id,
            projectId: ctx.projectId,
            role: 'agent',
            timestamp: assistantMessage.timestamp,
            stage: 'sources',
            text: assistantMessage.text,
            actionsJson: assistantMessage.actions ?? null,
            pageUpdateJson: pageUpdate,
            artifactId: null,
            artifactSnapshotJson: null,
            artifactMarkdown: null,
            modelSetupCard: false,
            sortOrder: nextMsgSort,
            createdAt: now,
          });
          persistedMsgId = assistantMessage.id;
        }

        await tx.insert(schema.agentSkillRuns).values({
          id: `run-scoper-${crypto.randomUUID()}`,
          projectId: ctx.projectId,
          messageId: persistedMsgId,
          skillName: 'curation-scoper',
          slot: 'fast_extract',
          providerId: fkSafeProviderId,
          modelId: usedModelId,
          stage: 'sources',
          status: 'succeeded',
          inputSummaryJson: {
            prompt: cleanPrompt || null,
            mode: 'reset_all',
          },
          outputSummaryJson: {
            mode: 'reset_all',
            rawProviderId: usedProviderId,
            matchedSliceCount: allIds.length,
            focusedSliceCount: allIds.length,
            totalSliceCount,
            zeroMatchSafeguard: false,
          },
          errorMessage: null,
          latencyMs: Math.max(1, Date.now() - startMs),
          startedAt,
          completedAt: new Date(),
        });
      });

      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      return {
        mode: 'reset_all',
        compiledPlan,
        matchedSliceIds: allIds,
        focusedSliceCount: allIds.length,
        totalSliceCount,
        usedSemanticVector: false,
        zeroMatchSafeguard: false,
        pageUpdate,
        assistantMessage,
        workspace,
      };
    }

    // 4. Build structural and keyword predicates for the candidate slices.

    const conditions: SQL[] = [
      eq(schema.dataSlices.projectId, ctx.projectId),
      eq(schema.dataSlices.isStagedPreset, false),
      eq(schema.sources.isStagedPreset, false),
    ];

    let hasStructuralOrKeywordPredicate = false;
    let hasNarrowingFilterCondition = false;

    const modalities = cleanNonEmptyStrings(compiledPlan.modalities) as
      | Array<'document' | 'audio' | 'image' | 'video'>
      | null;
    let resolvedContentCategoryFilter:
      | 'text'
      | 'image'
      | 'table'
      | 'formula'
      | 'audio'
      | 'video'
      | null = null;
    const hasStandaloneImageSource = activeSources.some(
      (s) => s.modality === 'image',
    );
    if (modalities && modalities.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      if (
        modalities.length === 1 &&
        modalities[0] === 'image' &&
        !hasStandaloneImageSource
      ) {
        resolvedContentCategoryFilter = 'image';
        conditions.push(
          or(
            inArray(schema.sources.modality, modalities),
            sql`EXISTS (SELECT 1 FROM ${schema.sourceAnchors} sa WHERE sa.id = ${schema.dataSlices.anchorId} AND sa.anchor_kind IN ('figure', 'image_region'))`,
          )!,
        );
      } else {
        conditions.push(inArray(schema.sources.modality, modalities));
      }
    }

    const sourceIds = cleanNonEmptyStrings(compiledPlan.sourceIds);
    if (sourceIds && sourceIds.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      conditions.push(inArray(schema.dataSlices.sourceId, sourceIds));
    }

    const excludeSourceIds = cleanNonEmptyStrings(compiledPlan.excludeSourceIds);
    const excludeSourceSet = new Set(excludeSourceIds ?? []);
    if (excludeSourceIds && excludeSourceIds.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      conditions.push(notInArray(schema.dataSlices.sourceId, excludeSourceIds));
    }

    const rawIncludeSourceIds = cleanNonEmptyStrings(compiledPlan.includeSourceIds);
    const effectiveIncludeSourceIds = rawIncludeSourceIds
      ? rawIncludeSourceIds.filter((id) => !excludeSourceSet.has(id))
      : null;

    // Resolve themeSlugs / themeIds against both `project_themes.slug` and `project_themes.id`
    const requestedThemes = cleanNonEmptyStrings(
      (compiledPlan.themeSlugs ?? []).filter((t) => t.toLowerCase() !== 'all'),
    );
    let singleResolvedThemeSlug: string | null = null;

    if (requestedThemes && requestedThemes.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      const resolvedThemeTokens = new Set<string>();
      const matchedSlugs = new Set<string>();

      for (const reqToken of requestedThemes) {
        const lowerTok = reqToken.toLowerCase();
        const matchedRows = projectThemes.filter(
          (t) =>
            t.slug.toLowerCase() === lowerTok ||
            t.id.toLowerCase() === lowerTok ||
            t.label.toLowerCase() === lowerTok,
        );
        if (matchedRows.length > 0) {
          for (const t of matchedRows) {
            resolvedThemeTokens.add(t.slug);
            resolvedThemeTokens.add(t.id);
            matchedSlugs.add(t.slug);
          }
        } else {
          resolvedThemeTokens.add(reqToken);
        }
      }

      if (matchedSlugs.size === 1) {
        singleResolvedThemeSlug = Array.from(matchedSlugs)[0]!;
      }

      const tokenArr = Array.from(resolvedThemeTokens);
      if (tokenArr.length > 0) {
        conditions.push(arrayOverlaps(schema.dataSlices.themeIds, tokenArr));
      }
    }

    // Resolve signals (`sig-...`, case-insensitive exact, or substring)
    const requestedSignals = cleanNonEmptyStrings(compiledPlan.signals);
    let singleResolvedSignalFilterId: string | null = null;

    if (requestedSignals && requestedSignals.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      const matchedProjectSignals = new Set<string>();
      const unmatchedSignals: string[] = [];

      for (const reqSig of requestedSignals) {
        const lowerReq = reqSig.toLowerCase();
        const reqSigSlug = lowerReq.startsWith('sig-')
          ? lowerReq
          : slugifySignalFilterId(reqSig);

        const hits = distinctSignals.filter((cand) => {
          const lowerCand = cand.toLowerCase();
          return (
            lowerCand === lowerReq ||
            slugifySignalFilterId(cand) === lowerReq ||
            slugifySignalFilterId(cand) === reqSigSlug ||
            lowerCand.includes(lowerReq)
          );
        });

        if (hits.length > 0) {
          for (const h of hits) {
            matchedProjectSignals.add(h);
          }
        } else {
          unmatchedSignals.push(reqSig);
        }
      }

      if (requestedSignals.length === 1) {
        const firstHit = Array.from(matchedProjectSignals)[0];
        singleResolvedSignalFilterId = firstHit
          ? slugifySignalFilterId(firstHit)
          : requestedSignals[0]!.startsWith('sig-')
            ? requestedSignals[0]!
            : slugifySignalFilterId(requestedSignals[0]!);
      }

      const sigClauses: SQL[] = [];
      if (matchedProjectSignals.size > 0) {
        sigClauses.push(
          arrayOverlaps(schema.dataSlices.signals, Array.from(matchedProjectSignals)),
        );
      }
      for (const rawUnmatched of unmatchedSignals) {
        const pat = `%${escapeLikePattern(rawUnmatched)}%`;
        sigClauses.push(
          sql`EXISTS (SELECT 1 FROM unnest(${schema.dataSlices.signals}) AS sig_item WHERE sig_item ILIKE ${pat})`,
        );
      }
      if (sigClauses.length === 1) {
        conditions.push(sigClauses[0]!);
      } else if (sigClauses.length > 1) {
        conditions.push(or(...sigClauses)!);
      }
    }

    // Keywords across headline, summary, rawQuote, epistemicBoundary, locator, and signals
    const keywords = cleanNonEmptyStrings(compiledPlan.keywords);
    if (keywords && keywords.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      hasNarrowingFilterCondition = true;
      const kwOrClauses: SQL[] = [];
      for (const kw of keywords) {
        const pat = `%${escapeLikePattern(kw)}%`;
        kwOrClauses.push(
          ilike(schema.dataSlices.headline, pat),
          ilike(schema.dataSlices.summary, pat),
          ilike(schema.dataSlices.rawQuote, pat),
          ilike(schema.dataSlices.epistemicBoundary, pat),
          ilike(schema.dataSlices.locator, pat),
          sql`EXISTS (SELECT 1 FROM unnest(${schema.dataSlices.signals}) AS kw_sig WHERE kw_sig ILIKE ${pat})`,
        );
      }
      if (kwOrClauses.length > 0) {
        conditions.push(or(...kwOrClauses)!);
      }
    }

    // 5. Choose a comparable query embedding from the filtered candidates.
    let queryEmbedding: { vector: number[]; spaceId: string } | null = null;
    const semanticText = compiledPlan.semanticQuery?.trim() || '';

    if (semanticText) {
      const candidateSpaces = await ctx.db
        .selectDistinct({ spaceId: schema.dataSlices.embeddingSpaceId })
        .from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(
          ...conditions,
          isNotNull(schema.dataSlices.embedding),
          isNotNull(schema.dataSlices.embeddingSpaceId),
        ));
      const spaceIds = new Set(candidateSpaces.map((row) => row.spaceId));
      if (spaceIds.size > 0 && await ctx.modelRouter.isSlotConfigured('embedding')) {
        ctx.emitStep?.('Embedding semantic curation query (768-d query vector)…');
        const embRes = await ctx.modelRouter.embedTexts([semanticText], { isQuery: true });
        const spaceId = embRes.embeddingSpaceId ?? embRes.modelId;
        if (embRes.vectors[0]?.length && spaceIds.has(spaceId)) {
          const normalized = normalizeEmbeddingTo768(embRes.vectors[0]);
          if (normalized.some((v) => v !== 0)) {
            queryEmbedding = { vector: normalized, spaceId };
          }
        }
      }
      if (!queryEmbedding && spaceIds.has(DETERMINISTIC_EMBEDDING_SPACE_ID)) {
        const detVec = computeDeterministicTextEmbedding768(semanticText);
        if (detVec.some((v) => v !== 0)) {
          queryEmbedding = { vector: detVec, spaceId: DETERMINISTIC_EMBEDDING_SPACE_ID };
        }
      }
    }

    ctx.emitStep?.('Executing hybrid multi-dimensional + pgvector cosine slice search…');
    const distExpr = queryEmbedding
      ? cosineDistance(schema.dataSlices.embedding, queryEmbedding.vector)
      : null;

    let effectiveTopK =
      (!semanticText || queryEmbedding) && compiledPlan.topK !== null && compiledPlan.topK > 0
        ? compiledPlan.topK
        : null;

    if (distExpr && queryEmbedding) {
      conditions.push(eq(schema.dataSlices.embeddingSpaceId, queryEmbedding.spaceId));
      conditions.push(isNotNull(schema.dataSlices.embedding));
      hasNarrowingFilterCondition = true;
      if (compiledPlan.minSimilarity !== null && Number.isFinite(compiledPlan.minSimilarity)) {
        const clampedMinSim = Math.max(-1, Math.min(1, compiledPlan.minSimilarity));
        const maxCosineDist = 1 - clampedMinSim;
        conditions.push(sql`(${distExpr})::float8 <= ${maxCosineDist}`);
      } else if (!hasStructuralOrKeywordPredicate && effectiveTopK === null) {
        // Pure semantic query without explicit threshold/topK: scope to top relevant embedded slices
        effectiveTopK = Math.max(1, Math.min(5, Math.ceil(totalSliceCount * 0.5)));
      }
    }

    if (!hasNarrowingFilterCondition && rawIncludeSourceIds && rawIncludeSourceIds.length > 0) {
      hasStructuralOrKeywordPredicate = true;
      if (effectiveIncludeSourceIds && effectiveIncludeSourceIds.length > 0) {
        conditions.push(inArray(schema.dataSlices.sourceId, effectiveIncludeSourceIds));
      } else if (!excludeSourceIds || excludeSourceIds.length === 0) {
        conditions.push(sql`1 = 0`);
      }
    }

    if (semanticText && !queryEmbedding && !hasStructuralOrKeywordPredicate) {
      // Keep the existing focus when a pure semantic request has no comparable vectors.
      conditions.push(sql`FALSE`);
    }

    const baseQuery = ctx.db
      .select({
        id: schema.dataSlices.id,
        sourceId: schema.dataSlices.sourceId,
        similarity: distExpr
          ? sql<number | null>`CASE WHEN ${schema.dataSlices.embedding} IS NULL THEN NULL ELSE (1 - (${distExpr})::float8) END`
          : sql<number | null>`NULL`,
      })
      .from(schema.dataSlices)
      .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
      .where(and(...conditions))
      .orderBy(
        ...(distExpr
          ? [sql`${distExpr} ASC NULLS LAST`, asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)]
          : [asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)]),
      );

    const matchedRows =
      effectiveTopK !== null ? await baseQuery.limit(effectiveTopK) : await baseQuery;
    const matchedIds = matchedRows.map((r) => r.id);

    if (
      hasNarrowingFilterCondition &&
      effectiveIncludeSourceIds &&
      effectiveIncludeSourceIds.length > 0
    ) {
      const includeSet = new Set(effectiveIncludeSourceIds);
      const matchedIdSet = new Set(matchedIds);
      for (const sl of activeSlices) {
        if (includeSet.has(sl.sourceId) && !matchedIdSet.has(sl.id)) {
          matchedIds.push(sl.id);
          matchedIdSet.add(sl.id);
        }
      }
    }

    const now = new Date();
    const prevUi =
      project.uiStateJson && typeof project.uiStateJson === 'object'
        ? { ...project.uiStateJson }
        : {};

    // 6. 0-Match Safeguard: NEVER collapse Stage 01 focus to 0 slices!
    if (matchedIds.length === 0) {
      const preservedIds = activeSlices.filter((sl) => sl.focused).map((sl) => sl.id);
      const pageUpdate: PageUpdateNotice = {
        stage: 'sources',
        summary: `0 slices matched scope — preserved ${preservedIds.length} focused slice${preservedIds.length === 1 ? '' : 's'}`,
      };
      const assistantMessage: AgentMessage = {
        id: `MSG-SCOPE-${crypto.randomBytes(4).toString('hex')}`,
        role: 'agent',
        timestamp: formatHHMM(),
        stage: 'sources',
        text: `No Stage 01 slices matched your filter criteria (${compiledPlan.rationale}). Safeguard activated: preserved your existing **${preservedIds.length}** focused slice${preservedIds.length === 1 ? '' : 's'} so your research scope is never emptied.`,
        actions: [
          {
            id: 'act-restore-all-slices',
            label: 'Restore All Slices',
            actionType: 'focus_theme',
            payload: 'all',
          },
        ],
        pageUpdate,
      };

      await ctx.db.transaction(async (tx) => {
        await tx
          .update(schema.projects)
          .set({
            uiStateJson: {
              ...prevUi,
              notice: `No slices matched filter — preserved ${preservedIds.length} focused slices.`,
              seq: (typeof prevUi.seq === 'number' ? prevUi.seq : 1) + 1,
            },
            updatedAt: now,
          })
          .where(eq(schema.projects.id, ctx.projectId));

        let persistedMsgId: string | null = null;
        if (input.persistMessage) {
          const msgSortRes = await tx
            .select({
              maxSort: sql<number>`COALESCE(MAX(${schema.agentMessages.sortOrder}), -1)`,
            })
            .from(schema.agentMessages)
            .where(eq(schema.agentMessages.projectId, ctx.projectId));
          const nextMsgSort = Number(msgSortRes[0]?.maxSort ?? -1) + 1;

          await tx.insert(schema.agentMessages).values({
            id: assistantMessage.id,
            projectId: ctx.projectId,
            role: 'agent',
            timestamp: assistantMessage.timestamp,
            stage: 'sources',
            text: assistantMessage.text,
            actionsJson: assistantMessage.actions ?? null,
            pageUpdateJson: pageUpdate,
            artifactId: null,
            artifactSnapshotJson: null,
            artifactMarkdown: null,
            modelSetupCard: false,
            sortOrder: nextMsgSort,
            createdAt: now,
          });
          persistedMsgId = assistantMessage.id;
        }

        await tx.insert(schema.agentSkillRuns).values({
          id: `run-scoper-${crypto.randomUUID()}`,
          projectId: ctx.projectId,
          messageId: persistedMsgId,
          skillName: 'curation-scoper',
          slot: 'fast_extract',
          providerId: fkSafeProviderId,
          modelId: usedModelId,
          stage: 'sources',
          status: 'succeeded',
          inputSummaryJson: {
            prompt: cleanPrompt || null,
            compiledPlan,
          },
          outputSummaryJson: {
            mode: 'filter',
            rawProviderId: usedProviderId,
            matchedSliceCount: 0,
            focusedSliceCount: preservedIds.length,
            totalSliceCount,
            usedSemanticVector: Boolean(queryEmbedding),
            zeroMatchSafeguard: true,
          },
          errorMessage: null,
          latencyMs: Math.max(1, Date.now() - startMs),
          startedAt,
          completedAt: new Date(),
        });
      });

      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      return {
        mode: 'filter',
        compiledPlan,
        matchedSliceIds: [],
        focusedSliceCount: existingFocusedCount,
        totalSliceCount,
        usedSemanticVector: Boolean(queryEmbedding),
        zeroMatchSafeguard: true,
        pageUpdate,
        assistantMessage,
        workspace,
      };
    }

    // 7. Apply matched slice focus, synchronize `sources.included`, and update `uiStateJson`
    const matchedSet = new Set(matchedIds);
    const effectiveIncludeSet = new Set(effectiveIncludeSourceIds ?? []);

    const sourceInclusionUpdates: Array<{ sourceId: string; included: boolean }> = activeSources.map(
      (src) => {
        if (excludeSourceSet.has(src.id)) {
          return { sourceId: src.id, included: false };
        }
        const srcSlices = activeSlices.filter((sl) => sl.sourceId === src.id);
        if (srcSlices.length === 0) {
          return {
            sourceId: src.id,
            included: effectiveIncludeSet.size > 0 ? effectiveIncludeSet.has(src.id) : src.included,
          };
        }
        const hasFocused = srcSlices.some((sl) => matchedSet.has(sl.id));
        return {
          sourceId: src.id,
          included: hasFocused,
        };
      },
    );

    const includedSourceCount = sourceInclusionUpdates.filter((u) => u.included).length;
    const activeThemeSlug = singleResolvedThemeSlug ?? 'all';
    const activeSliceTheme: SliceFocusThemeId = isPresetSliceTheme(activeThemeSlug)
      ? activeThemeSlug
      : 'all';

    const pageUpdate: PageUpdateNotice = {
      stage: 'sources',
      summary: `Scoped ${matchedIds.length} of ${totalSliceCount} slices across ${includedSourceCount} active source${includedSourceCount === 1 ? '' : 's'}`,
    };

    const assistantMessage: AgentMessage = {
      id: `MSG-SCOPE-${crypto.randomBytes(4).toString('hex')}`,
      role: 'agent',
      timestamp: formatHHMM(),
      stage: 'sources',
      text: `Focused **${matchedIds.length}** of **${totalSliceCount}** Stage 01 slices across **${includedSourceCount}** source${includedSourceCount === 1 ? '' : 's'} (${compiledPlan.rationale}).`,
      actions: [
        {
          id: 'act-induce-from-scoped',
          label: 'Proceed to Stage 02 Ontology',
          actionType: 'goto_stage',
          payload: 'ontology',
        },
        {
          id: 'act-reset-curation-scope',
          label: 'Restore All Slices',
          actionType: 'focus_theme',
          payload: 'all',
        },
      ],
      pageUpdate,
    };

    await ctx.db.transaction(async (tx) => {
      await tx
        .update(schema.dataSlices)
        .set({ focused: true, updatedAt: now })
        .where(
          and(
            eq(schema.dataSlices.projectId, ctx.projectId),
            eq(schema.dataSlices.isStagedPreset, false),
            inArray(schema.dataSlices.id, matchedIds),
          ),
        );

      await tx
        .update(schema.dataSlices)
        .set({ focused: false, updatedAt: now })
        .where(
          and(
            eq(schema.dataSlices.projectId, ctx.projectId),
            eq(schema.dataSlices.isStagedPreset, false),
            notInArray(schema.dataSlices.id, matchedIds),
          ),
        );

      for (const upd of sourceInclusionUpdates) {
        await tx
          .update(schema.sources)
          .set({ included: upd.included, updatedAt: now })
          .where(
            and(
              eq(schema.sources.projectId, ctx.projectId),
              eq(schema.sources.id, upd.sourceId),
            ),
          );
      }

      const singleIncludedSourceId =
        includedSourceCount === 1
          ? (sourceInclusionUpdates.find((u) => u.included)?.sourceId ?? null)
          : null;
      const resolvedSourceFilterId =
        singleIncludedSourceId !== null
          ? sourceIds && sourceIds.length === 1 && sourceIds[0] === singleIncludedSourceId
            ? singleIncludedSourceId
            : !hasNarrowingFilterCondition &&
                effectiveIncludeSourceIds &&
                effectiveIncludeSourceIds.length === 1 &&
                effectiveIncludeSourceIds[0] === singleIncludedSourceId
              ? singleIncludedSourceId
              : null
          : null;
      const resolvedModalityFilter =
        resolvedSourceFilterId !== null || resolvedContentCategoryFilter !== null
          ? null
          : modalities && modalities.length === 1
            ? modalities[0]!
            : null;

      await tx
        .update(schema.projects)
        .set({
          uiStateJson: {
            ...prevUi,
            sourcesSubPage: 'curation',
            sourceFilterId: resolvedSourceFilterId,
            curateModalityFilter: resolvedModalityFilter,
            curateContentCategoryFilter:
              resolvedSourceFilterId !== null
                ? null
                : resolvedContentCategoryFilter,
            curateSignalFilterId: singleResolvedSignalFilterId,
            activeThemeSlug,
            activeSliceTheme,
            highlightedSliceId: null,
            notice: `${matchedIds.length} of ${totalSliceCount} slices in scope.`,
            seq: (typeof prevUi.seq === 'number' ? prevUi.seq : 1) + 1,
          },
          updatedAt: now,
        })
        .where(eq(schema.projects.id, ctx.projectId));

      let persistedMsgId: string | null = null;
      if (input.persistMessage) {
        const msgSortRes = await tx
          .select({
            maxSort: sql<number>`COALESCE(MAX(${schema.agentMessages.sortOrder}), -1)`,
          })
          .from(schema.agentMessages)
          .where(eq(schema.agentMessages.projectId, ctx.projectId));
        const nextMsgSort = Number(msgSortRes[0]?.maxSort ?? -1) + 1;

        await tx.insert(schema.agentMessages).values({
          id: assistantMessage.id,
          projectId: ctx.projectId,
          role: 'agent',
          timestamp: assistantMessage.timestamp,
          stage: 'sources',
          text: assistantMessage.text,
          actionsJson: assistantMessage.actions ?? null,
          pageUpdateJson: pageUpdate,
          artifactId: null,
          artifactSnapshotJson: null,
          artifactMarkdown: null,
          modelSetupCard: false,
          sortOrder: nextMsgSort,
          createdAt: now,
        });
        persistedMsgId = assistantMessage.id;
      }

      await tx.insert(schema.agentSkillRuns).values({
        id: `run-scoper-${crypto.randomUUID()}`,
        projectId: ctx.projectId,
        messageId: persistedMsgId,
        skillName: 'curation-scoper',
        slot: 'fast_extract',
        providerId: fkSafeProviderId,
        modelId: usedModelId,
        stage: 'sources',
        status: 'succeeded',
        inputSummaryJson: {
          prompt: cleanPrompt || null,
          compiledPlan,
        },
        outputSummaryJson: {
          mode: 'filter',
          rawProviderId: usedProviderId,
          matchedSliceIds: matchedIds,
          focusedSliceCount: matchedIds.length,
          totalSliceCount,
          usedSemanticVector: Boolean(queryEmbedding),
          zeroMatchSafeguard: false,
        },
        errorMessage: null,
        latencyMs: Math.max(1, Date.now() - startMs),
        startedAt,
        completedAt: new Date(),
      });
    });

    const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);

    return {
      mode: 'filter',
      compiledPlan,
      matchedSliceIds: matchedIds,
      focusedSliceCount: matchedIds.length,
      totalSliceCount,
      usedSemanticVector: Boolean(queryEmbedding),
      zeroMatchSafeguard: false,
      pageUpdate,
      assistantMessage,
      workspace,
    };
  },
};

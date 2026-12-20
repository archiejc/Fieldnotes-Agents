import { eq } from 'drizzle-orm';
import type {
  EdgeNature,
  EntityColorKey,
  PageUpdateNotice,
  StageId,
  StudioState,
} from '../../src/domain/apiTypes';
import { schema, type AppDatabase } from '../db/client';
import type { ExplicitEvolutionHint } from '../skills/ontology-architect/schema';
import type { SkillRegistry } from '../skills/registry';
import type { SkillExecutionContext } from '../skills/types';
import { enrichWorkspaceNonSeedSlices } from '../routes/projects';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function httpErrorDto(
  code: string,
  message: string,
  extras?: Record<string, unknown>,
): Record<string, unknown> {
  return { errorCode: code, code, error: message, message, ...extras };
}

export const ENTITY_COLORS: ReadonlySet<EntityColorKey> = new Set([
  'teal',
  'lapis',
  'amber',
  'crimson',
  'plum',
  'forest',
]);

export const EDGE_NATURES: ReadonlySet<EdgeNature> = new Set([
  'observed',
  'tension',
  'hypothesis',
]);

export function resolveEffectivePgDataDir(
  baseDataDir: string,
  env: Record<string, string | undefined>,
  isVirtual: (uri: string) => boolean,
  hasExplicitDataDir: boolean,
  pathMod: { isAbsolute(p: string): boolean; join(...s: string[]): string; resolve(...s: string[]): string },
): string {
  const raw = env.FIELDNOTES_PGDATA_DIR?.trim() || '';
  if (!raw) return pathMod.join(baseDataDir, 'pgdata');
  if (isVirtual(raw) || pathMod.isAbsolute(raw)) return raw;
  return hasExplicitDataDir ? pathMod.resolve(baseDataDir, raw) : pathMod.resolve(raw);
}

export type KgChainBranch = 'cold_start_induce' | 'rebuild_existing' | 'evolve_incremental';

export interface RunKgChainParams {
  branch: KgChainBranch;
  db: AppDatabase;
  registry: SkillRegistry;
  makeCtx: (skillName: string) => SkillExecutionContext;
  prompt: string | null;
  messageId?: string | null;
  explicitEvolution?: ExplicitEvolutionHint | null;
  existingEntityTypeIds?: string[];
  existingRelationTypeIds?: string[];
  runKgAndAudit?: boolean;
  runEpistemicAudit?: boolean;
  resume?: boolean;
  auditPrompt?: string;
  onAfterSk3?: (ws: StudioState, pageUpdate: PageUpdateNotice) => void;
  onAfterSk4?: (ws: StudioState) => void;
  onAfterSk5?: (ws: StudioState) => void;
  onAuditWarning?: (message: string) => void;
  checkAuditSlotConfigured?: () => Promise<boolean>;
  catchAuditErrors?: boolean;
}

export interface RunKgChainResult {
  sk3Out: Awaited<ReturnType<NonNullable<ReturnType<SkillRegistry['getSkill']>>['run']>> | null;
  sk4Out: {
    workspace: StudioState;
    canonicalNodesCreated: number;
    canonicalNodesMerged?: number;
    mentionsInserted: number;
    observedTriplesInserted: number;
    batchesTotal?: number;
    batchesSucceeded?: number;
    batchesFailed?: number;
    partialSuccess?: boolean;
    warnings?: string[];
  } | null;
  sk5Out: {
    workspace: StudioState;
    tensionsInferred: number;
    hypothesesInferred: number;
    evidenceGaps: unknown[];
  } | null;
  targetEntityTypeIds: string[];
  targetRelationTypeIds: string[];
  warnings: string[];
}

export async function runKgBuildChain(params: RunKgChainParams): Promise<RunKgChainResult> {
  const { branch, db, registry, makeCtx } = params;
  const warnings: string[] = [];
  let targetEntityTypeIds = params.existingEntityTypeIds ?? [];
  let targetRelationTypeIds = params.existingRelationTypeIds ?? [];
  let sk3Out: Record<string, unknown> | null = null;
  let sk4Out: RunKgChainResult['sk4Out'] = null;
  let sk5Out: RunKgChainResult['sk5Out'] = null;

  if (branch === 'cold_start_induce' || branch === 'evolve_incremental') {
    const sk3 = registry.getSkill('ontology-architect');
    const mode = branch === 'cold_start_induce' ? 'induce_lenses' : 'evolve_dimension';
    const out = await sk3.run(
      {
        mode,
        prompt: params.prompt,
        ...(branch === 'evolve_incremental' ? { explicitEvolution: params.explicitEvolution ?? null } : {}),
        ...(params.messageId !== undefined ? { messageId: params.messageId } : {}),
      },
      makeCtx('ontology-architect'),
    );
    sk3Out = out as unknown as Record<string, unknown>;
    targetEntityTypeIds =
      branch === 'cold_start_induce' ? out.unionEntityTypeIds : out.addedEntityTypeIds;
    targetRelationTypeIds =
      branch === 'cold_start_induce' ? out.unionRelationTypeIds : out.addedRelationTypeIds;
    if (params.onAfterSk3) {
      params.onAfterSk3(await enrichWorkspaceNonSeedSlices(db, out.workspace), out.pageUpdate);
    }
  }

  const shouldRunKg =
    branch === 'evolve_incremental'
      ? Boolean(params.runKgAndAudit) &&
        (targetEntityTypeIds.length > 0 || targetRelationTypeIds.length > 0)
      : params.runKgAndAudit !== false;

  if (shouldRunKg) {
    const sk4 = registry.getSkill('kg-extractor-resolver');
    const kgMode = branch === 'evolve_incremental' ? 'incremental' : 'full';
    const out = await sk4.run(
      {
        mode: kgMode,
        ...(params.resume !== undefined ? { resume: params.resume } : {}),
        entityTypeIds: targetEntityTypeIds,
        relationTypeIds: targetRelationTypeIds,
        ...(params.messageId !== undefined ? { messageId: params.messageId } : {}),
      },
      makeCtx('kg-extractor-resolver'),
    );
    sk4Out = out;
    if (out.warnings?.length) warnings.push(...out.warnings);
    if (params.onAfterSk4) {
      params.onAfterSk4(await enrichWorkspaceNonSeedSlices(db, out.workspace));
    }
  }

  const shouldRunAudit = shouldRunKg && params.runEpistemicAudit !== false;
  if (shouldRunAudit) {
    const canAudit = params.checkAuditSlotConfigured
      ? await params.checkAuditSlotConfigured()
      : true;
    if (!canAudit) {
      const msg = 'Skipped epistemic audit: deep_reasoning model slot is not configured.';
      warnings.push(msg);
      params.onAuditWarning?.(msg);
    } else {
      const invokeAudit = async () => {
        const sk5 = registry.getSkill('epistemic-auditor');
        const out = await sk5.run(
          {
            prompt:
              params.auditPrompt ??
              params.prompt ??
              'Audit cross-source epistemic tensions, causal hypotheses, and evidence gaps across the built knowledge graph.',
            ...(params.messageId !== undefined ? { messageId: params.messageId } : {}),
            ...(params.catchAuditErrors ? { readOnly: false } : {}),
          },
          makeCtx('epistemic-auditor'),
        );
        sk5Out = out;
        if (params.onAfterSk5) {
          params.onAfterSk5(await enrichWorkspaceNonSeedSlices(db, out.workspace));
        }
      };
      if (params.catchAuditErrors) {
        try {
          await invokeAudit();
        } catch (err) {
          const msg = `Epistemic audit warning (non-fatal): ${err instanceof Error ? err.message : String(err)}`;
          warnings.push(msg);
          params.onAuditWarning?.(msg);
        }
      } else {
        await invokeAudit();
      }
    }
  }

  return {
    sk3Out: sk3Out as RunKgChainResult['sk3Out'],
    sk4Out,
    sk5Out,
    targetEntityTypeIds,
    targetRelationTypeIds,
    warnings,
  };
}

export async function updateProjectStageAndUi(
  db: AppDatabase,
  projectId: string,
  stage: StageId | undefined,
  uiPatch: Record<string, unknown>,
): Promise<void> {
  const rows = await db
    .select({ uiStateJson: schema.projects.uiStateJson })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .limit(1);
  const prevUi = isPlainObject(rows[0]?.uiStateJson) ? rows[0]!.uiStateJson : {};
  await db
    .update(schema.projects)
    .set({
      ...(stage ? { activeStage: stage } : {}),
      uiStateJson: { ...prevUi, ...uiPatch },
      updatedAt: new Date(),
    })
    .where(eq(schema.projects.id, projectId));
}

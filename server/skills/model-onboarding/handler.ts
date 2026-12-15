import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { AgentMessage, StageId } from '../../../src/domain/data';
import {
  ALL_TASK_MODEL_SLOTS,
  type TaskModelSlot,
  type TestProviderResponse,
  type UpsertProviderRequest,
} from '../../../src/domain/apiTypes';
import type { StudioState } from '../../../src/domain/workspace';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState } from '../../db/workspaceHydrator';
import { maskApiKey } from '../../providers/crypto';
import {
  InvalidSlotBindingError,
  type ManageableModelRouter,
} from '../../providers/modelRouter';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import {
  loadSkillMarkdown,
  type ModelRouterInterface,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  ModelOnboardingInputSchema,
  ModelOnboardingOutputSchema,
  isModelOnboardingIntent,
  type ModelOnboardingInput,
  type ModelOnboardingOutput,
} from './schema';

export { isModelOnboardingIntent };

const SKILL_MD_PATH = resolveSkillMarkdownPath('model-onboarding', import.meta.url);

function isManageableModelRouter(router: ModelRouterInterface): router is ManageableModelRouter {
  return (
    typeof (router as ManageableModelRouter).upsertProviderProfile === 'function' &&
    typeof (router as ManageableModelRouter).updateSlotBindings === 'function' &&
    typeof (router as ManageableModelRouter).testProviderConnection === 'function'
  );
}

function formatHHMM(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function normalizeExtraConfigHeadersField(extra: unknown): unknown {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
    return extra;
  }
  const extraObj = extra as Record<string, unknown>;
  const rawHeaders = extraObj.headers;
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    const converted = Object.entries(rawHeaders as Record<string, unknown>).map(([name, value]) => ({
      name,
      value: String(value ?? ''),
    }));
    return {
      ...extraObj,
      headers: converted,
    };
  }
  return extra;
}

function normalizeRawOnboardingInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw ?? {};
  }
  const clone: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (clone.stage === 'graph') {
    clone.stage = 'studio';
  } else if (clone.stage === 'report') {
    clone.stage = 'synthesis';
  }
  if (clone.upsertProvider && typeof clone.upsertProvider === 'object' && !Array.isArray(clone.upsertProvider)) {
    const up = { ...(clone.upsertProvider as Record<string, unknown>) };
    if ('extraConfig' in up) {
      up.extraConfig = normalizeExtraConfigHeadersField(up.extraConfig);
    }
    clone.upsertProvider = up;
  }
  if (clone.testProvider && typeof clone.testProvider === 'object' && !Array.isArray(clone.testProvider)) {
    const tp = { ...(clone.testProvider as Record<string, unknown>) };
    if ('extraConfig' in tp) {
      tp.extraConfig = normalizeExtraConfigHeadersField(tp.extraConfig);
    }
    clone.testProvider = tp;
  }
  return clone;
}

function headersEntriesToRecord(
  entries: ReadonlyArray<{ name: string; value: string }> | null | undefined,
): Record<string, string> | undefined {
  if (!entries || entries.length === 0) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const item of entries) {
    const key = item.name.trim();
    if (key) {
      out[key] = item.value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function inferOnboardingAction(
  input: ModelOnboardingInput,
): ModelOnboardingOutput['action'] {
  if (input.action) return input.action;
  if (input.upsertProvider) return 'upsert_provider';
  if (input.updateBindings) return 'update_bindings';
  if (input.deleteProviderId) return 'delete_provider';
  if (input.testProvider) return 'test_provider';
  return 'status';
}

function redactInputSummary(input: ModelOnboardingInput): Record<string, unknown> {
  return {
    action: inferOnboardingAction(input),
    prompt: input.prompt ?? null,
    stage: input.stage ?? null,
    missingSlot: input.missingSlot ?? null,
    upsertProvider: input.upsertProvider
      ? {
          id: input.upsertProvider.id ?? null,
          kind: input.upsertProvider.kind,
          label: input.upsertProvider.label,
          baseUrl: input.upsertProvider.baseUrl ?? null,
          maskedApiKey: maskApiKey(input.upsertProvider.apiKey ?? null),
          hasCredentialsJson: Boolean(
            input.upsertProvider.credentialsJson ||
              input.upsertProvider.extraConfig?.credentialsJson,
          ),
          bindSlots: input.upsertProvider.bindSlots ?? null,
        }
      : null,
    updateBindingsCount: input.updateBindings?.length ?? 0,
    deleteProviderId: input.deleteProviderId ?? null,
    testProvider: input.testProvider
      ? {
          providerId: input.testProvider.providerId ?? null,
          kind: input.testProvider.kind,
          baseUrl: input.testProvider.baseUrl ?? null,
          maskedApiKey: maskApiKey(input.testProvider.apiKey ?? null),
          modelId: input.testProvider.modelId ?? null,
          slot: input.testProvider.slot ?? null,
        }
      : null,
  };
}

function buildAssistantOnboardingText(params: {
  action: ModelOnboardingOutput['action'];
  status: ModelOnboardingOutput['status'];
  missingSlot?: TaskModelSlot | null;
  testResult: TestProviderResponse | null;
  validationError: string | null;
}): string {
  const { action, status, missingSlot, testResult, validationError } = params;
  const lines: string[] = [];

  if (validationError) {
    lines.push(`Model binding guardrail blocked the request: ${validationError}`);
  } else if (missingSlot) {
    lines.push(
      `Capability slot \`${missingSlot}\` is not yet configured. Configure a provider below to continue without losing your current workspace state.`,
    );
  } else if (action === 'test_provider' && testResult) {
    lines.push(
      testResult.ok
        ? `Connectivity verified: ${testResult.message}`
        : `Connectivity probe failed: ${testResult.message}`,
    );
  } else if (action === 'upsert_provider' || action === 'update_bindings') {
    const boundCount = ALL_TASK_MODEL_SLOTS.filter((s) => status.slots[s].configured).length;
    lines.push(
      `Updated model routing (${boundCount}/4 capability slots active: ${ALL_TASK_MODEL_SLOTS.map((s) => `${s}=${status.slots[s].configured ? status.slots[s].modelId : 'unbound'}`).join(', ')}).`,
    );
  } else if (action === 'delete_provider') {
    lines.push('Removed provider profile and unbound its dependent capability slots.');
  } else if (status.allSlotsConfigured) {
    lines.push(
      'All 4 capability slots (`multimodal_ingest`, `fast_extract`, `deep_reasoning`, `embedding`) are configured and ready.',
    );
  } else {
    const unbound = ALL_TASK_MODEL_SLOTS.filter((s) => !status.slots[s].configured);
    lines.push(
      `Model setup card opened (${4 - unbound.length}/4 slots bound; pending: ${unbound.map((s) => `\`${s}\``).join(', ')}).`,
    );
  }

  lines.push(
    `**${status.complianceNotice.headline}**: ${status.complianceNotice.prohibitedChannelWarning}`,
  );
  lines.push(
    `Recommended compliant channels: Google AI Studio API Key (\`gemini_api\`), Vertex AI ADC (\`vertex_adc\`), Google Cloud Credits, local \`codex login\` session (\`codex_cli\` for \`fast_extract\` & \`deep_reasoning\`), or any OpenAI-compatible \`baseURL\` (\`openai_compatible\`).`,
  );

  return lines.join('\n\n');
}

export const modelOnboardingSkill: SkillModule<ModelOnboardingInput, ModelOnboardingOutput> = {
  name: 'model-onboarding',
  slot: 'none',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: ModelOnboardingInputSchema,
  outputSchema: ModelOnboardingOutputSchema,

  async run(rawInput: ModelOnboardingInput, ctx: SkillExecutionContext): Promise<ModelOnboardingOutput> {
    const startedAt = new Date();
    const startMs = Date.now();
    // Ensure SKILL.md frontmatter + body parse cleanly on invocation
    loadSkillMarkdown(SKILL_MD_PATH);

    const input = ModelOnboardingInputSchema.parse(normalizeRawOnboardingInput(rawInput));
    const action = inferOnboardingAction(input);
    const activeStage: StageId = input.stage ?? 'sources';

    ctx.emitStep?.('Inspecting 4-slot model routing & subscription compliance status…');

    let ok = true;
    let validationError: string | null = null;
    let testResult: TestProviderResponse | null = null;

    const manageable = isManageableModelRouter(ctx.modelRouter) ? ctx.modelRouter : null;

    try {
      if (action === 'upsert_provider' && input.upsertProvider) {
        if (!manageable) {
          throw new Error('Active ModelRouter does not support upsertProviderProfile.');
        }
        ctx.emitStep?.(`Saving encrypted provider profile "${input.upsertProvider.label}"…`);

        const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
        if (input.upsertProvider.bindSlots) {
          for (const slot of ALL_TASK_MODEL_SLOTS) {
            const val = input.upsertProvider.bindSlots[slot];
            if (typeof val === 'string' && val.trim().length > 0) {
              bindSlots[slot] = val.trim();
            }
          }
        }

        const upsertReq: UpsertProviderRequest = {
          ...(input.upsertProvider.id ? { id: input.upsertProvider.id } : {}),
          kind: input.upsertProvider.kind,
          label: input.upsertProvider.label,
          ...(input.upsertProvider.baseUrl !== undefined
            ? { baseUrl: input.upsertProvider.baseUrl }
            : {}),
          ...(input.upsertProvider.apiKey !== undefined
            ? { apiKey: input.upsertProvider.apiKey }
            : {}),
          ...(input.upsertProvider.defaultModel !== undefined
            ? { defaultModel: input.upsertProvider.defaultModel }
            : {}),
          extraConfig: {
            ...(input.upsertProvider.extraConfig?.project !== undefined
              ? { project: input.upsertProvider.extraConfig.project ?? undefined }
              : input.upsertProvider.project !== undefined
                ? { project: input.upsertProvider.project ?? undefined }
                : {}),
            ...(input.upsertProvider.extraConfig?.location !== undefined
              ? { location: input.upsertProvider.extraConfig.location ?? undefined }
              : input.upsertProvider.location !== undefined
                ? { location: input.upsertProvider.location ?? undefined }
                : {}),
            ...(input.upsertProvider.extraConfig?.credentialsJson !== undefined
              ? { credentialsJson: input.upsertProvider.extraConfig.credentialsJson ?? undefined }
              : input.upsertProvider.credentialsJson !== undefined
                ? { credentialsJson: input.upsertProvider.credentialsJson ?? undefined }
                : {}),
            ...(headersEntriesToRecord(input.upsertProvider.extraConfig?.headers)
              ? { headers: headersEntriesToRecord(input.upsertProvider.extraConfig?.headers) }
              : {}),
          },
          ...(input.upsertProvider.enabled !== null && input.upsertProvider.enabled !== undefined
            ? { enabled: input.upsertProvider.enabled }
            : {}),
          ...(Object.keys(bindSlots).length > 0 ? { bindSlots } : {}),
        };

        await manageable.upsertProviderProfile(upsertReq);
      } else if (action === 'update_bindings' && input.updateBindings) {
        if (!manageable) {
          throw new Error('Active ModelRouter does not support updateSlotBindings.');
        }
        ctx.emitStep?.('Validating and updating 4-slot task model bindings…');
        await manageable.updateSlotBindings({
          bindings: input.updateBindings,
        });
      } else if (action === 'delete_provider' && input.deleteProviderId) {
        if (!manageable) {
          throw new Error('Active ModelRouter does not support deleteProviderProfile.');
        }
        ctx.emitStep?.(`Removing provider profile "${input.deleteProviderId}"…`);
        await manageable.deleteProviderProfile(input.deleteProviderId);
      } else if (action === 'test_provider' && input.testProvider) {
        if (!manageable) {
          throw new Error('Active ModelRouter does not support testProviderConnection.');
        }
        ctx.emitStep?.(`Testing connectivity for ${input.testProvider.kind}…`);
        const inlineTestHeaders = headersEntriesToRecord(input.testProvider.extraConfig?.headers);
        testResult = await manageable.testProviderConnection({
          ...(input.testProvider.providerId ? { providerId: input.testProvider.providerId } : {}),
          kind: input.testProvider.kind,
          ...(input.testProvider.baseUrl ? { baseUrl: input.testProvider.baseUrl } : {}),
          ...(input.testProvider.apiKey ? { apiKey: input.testProvider.apiKey } : {}),
          ...(input.testProvider.modelId ? { modelId: input.testProvider.modelId } : {}),
          ...(input.testProvider.slot ? { slot: input.testProvider.slot } : {}),
          extraConfig: {
            project:
              input.testProvider.extraConfig?.project ??
              input.testProvider.project ??
              undefined,
            location:
              input.testProvider.extraConfig?.location ??
              input.testProvider.location ??
              undefined,
            credentialsJson:
              input.testProvider.extraConfig?.credentialsJson ??
              input.testProvider.credentialsJson ??
              undefined,
            ...(inlineTestHeaders ? { headers: inlineTestHeaders } : {}),
          },
        });
        ok = testResult.ok;
      } else if (action === 'codex_status' && manageable) {
        ctx.emitStep?.('Probing local `codex login status`…');
        await manageable.getCodexCliStatus();
      }
    } catch (err) {
      if (err instanceof InvalidSlotBindingError) {
        ok = false;
        validationError = err.message;
      } else {
        throw err;
      }
    }

    const status = await ctx.modelRouter.getOnboardingStatus();
    const codexStatus = manageable ? await manageable.getCodexCliStatus() : status.codexCli;

    const assistantMessage: AgentMessage = {
      id: `MSG-ONBOARD-${crypto.randomBytes(4).toString('hex')}`,
      role: 'agent',
      timestamp: formatHHMM(),
      stage: activeStage,
      text: buildAssistantOnboardingText({
        action,
        status,
        missingSlot: input.missingSlot ?? null,
        testResult,
        validationError,
      }),
      actions: [
        {
          id: 'act-open-model-setup',
          label: 'Configure 4-Slot Models',
          actionType: 'open_model_setup',
          payload: 'open_model_setup',
        },
      ],
      modelSetupCard: true,
    };

    // Check whether ctx.projectId exists in DB before FK-constrained inserts
    const cleanProjectId = (ctx.projectId ?? '').trim();
    const existingProjectRows = cleanProjectId
      ? await ctx.db
          .select({ id: schema.projects.id })
          .from(schema.projects)
          .where(eq(schema.projects.id, cleanProjectId))
      : [];
    const validProjectId = existingProjectRows[0]?.id ?? null;

    if (validProjectId && input.persistMessage) {
      const countRes = await ctx.db
        .select({ maxSort: sql<number>`COALESCE(MAX(${schema.agentMessages.sortOrder}), -1)` })
        .from(schema.agentMessages)
        .where(eq(schema.agentMessages.projectId, validProjectId));
      const nextSort = Number(countRes[0]?.maxSort ?? -1) + 1;

      await ctx.db.insert(schema.agentMessages).values({
        id: assistantMessage.id,
        projectId: validProjectId,
        role: 'agent',
        timestamp: assistantMessage.timestamp,
        stage: activeStage,
        text: assistantMessage.text,
        actionsJson: assistantMessage.actions ?? null,
        pageUpdateJson: null,
        artifactId: null,
        artifactSnapshotJson: null,
        artifactMarkdown: null,
        modelSetupCard: true,
        sortOrder: nextSort,
        createdAt: new Date(),
      });
    }

    const completedAt = new Date();
    const latencyMs = Math.max(1, Date.now() - startMs);

    await ctx.db.insert(schema.agentSkillRuns).values({
      id: `run-onboard-${crypto.randomUUID()}`,
      projectId: validProjectId,
      messageId: validProjectId && input.persistMessage ? assistantMessage.id : null,
      skillName: 'model-onboarding',
      slot: 'none',
      providerId: null,
      modelId: null,
      stage: activeStage,
      status: ok ? 'succeeded' : 'failed',
      inputSummaryJson: redactInputSummary(input),
      outputSummaryJson: {
        ok,
        action,
        configured: status.configured,
        allSlotsConfigured: status.allSlotsConfigured,
        providerCount: status.providers.length,
        codexLoggedIn: codexStatus.loggedIn,
        ...(testResult ? { testOk: testResult.ok, testLatencyMs: testResult.latencyMs } : {}),
      },
      errorMessage: validationError,
      latencyMs,
      startedAt,
      completedAt,
    });

    const workspace: StudioState | null = validProjectId
      ? await hydrateWorkspaceState(ctx.db, validProjectId)
      : null;

    return {
      ok,
      action,
      status,
      codexStatus,
      testResult,
      validationError,
      assistantMessage,
      workspace,
    };
  },
};

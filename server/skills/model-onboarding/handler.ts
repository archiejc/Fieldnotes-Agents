import crypto from 'node:crypto';
import type { AgentMessage, StageId } from '../../../src/domain/data';
import {
  ALL_TASK_MODEL_SLOTS,
  type TaskModelSlot,
  type TestProviderResponse,
  type UpsertProviderRequest,
} from '../../../src/domain/apiTypes';
import { hydrateWorkspaceState } from '../../db/workspaceHydrator';
import { maskApiKey } from '../../providers/crypto';
import { InvalidSlotBindingError, type ManageableModelRouter } from '../../providers/modelRouter';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import { formatHHMM, persistAgentMessage, recordSkillRun, resolveSafeSkillRunFks } from '../shared';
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

const isManageableModelRouter = (router: ModelRouterInterface): router is ManageableModelRouter =>
  typeof (router as ManageableModelRouter).upsertProviderProfile === 'function' &&
  typeof (router as ManageableModelRouter).updateSlotBindings === 'function' &&
  typeof (router as ManageableModelRouter).testProviderConnection === 'function';

function normalizeExtraConfigHeaders(extra: unknown): unknown {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra;
  const obj = extra as Record<string, unknown>;
  if (obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers)) {
    return {
      ...obj,
      headers: Object.entries(obj.headers as Record<string, unknown>).map(([name, value]) => ({
        name,
        value: String(value ?? ''),
      })),
    };
  }
  return extra;
}

function normalizeRawOnboardingInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw ?? {};
  const clone: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (clone.stage === 'graph') clone.stage = 'studio';
  else if (clone.stage === 'report') clone.stage = 'synthesis';
  for (const key of ['upsertProvider', 'testProvider'] as const) {
    const val = clone[key];
    if (val && typeof val === 'object' && !Array.isArray(val) && 'extraConfig' in val) {
      clone[key] = { ...val, extraConfig: normalizeExtraConfigHeaders((val as Record<string, unknown>).extraConfig) };
    }
  }
  return clone;
}

function headersEntriesToRecord(
  entries: ReadonlyArray<{ name: string; value: string }> | null | undefined,
): Record<string, string> | undefined {
  if (!entries?.length) return undefined;
  const out: Record<string, string> = {};
  for (const item of entries) {
    const key = item.name.trim();
    if (key) out[key] = item.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveExtraConfig(target: {
  project?: string | null;
  location?: string | null;
  credentialsJson?: string | null;
  extraConfig?: {
    project?: string | null;
    location?: string | null;
    credentialsJson?: string | null;
    headers?: ReadonlyArray<{ name: string; value: string }> | null;
  } | null;
}) {
  const headers = headersEntriesToRecord(target.extraConfig?.headers);
  return {
    project: target.extraConfig?.project ?? target.project ?? undefined,
    location: target.extraConfig?.location ?? target.location ?? undefined,
    credentialsJson: target.extraConfig?.credentialsJson ?? target.credentialsJson ?? undefined,
    ...(headers ? { headers } : {}),
  };
}

function inferOnboardingAction(input: ModelOnboardingInput): ModelOnboardingOutput['action'] {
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
          hasCredentialsJson: Boolean(input.upsertProvider.credentialsJson || input.upsertProvider.extraConfig?.credentialsJson),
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
  let lead: string;
  if (validationError) {
    lead = `Model binding guardrail blocked the request: ${validationError}`;
  } else if (missingSlot) {
    lead = `Capability slot \`${missingSlot}\` is not yet configured. Configure a provider below to continue without losing your current workspace state.`;
  } else if (action === 'test_provider' && testResult) {
    lead = testResult.ok ? `Connectivity verified: ${testResult.message}` : `Connectivity probe failed: ${testResult.message}`;
  } else if (action === 'upsert_provider' || action === 'update_bindings') {
    const boundCount = ALL_TASK_MODEL_SLOTS.filter((s) => status.slots[s].configured).length;
    const summary = ALL_TASK_MODEL_SLOTS.map((s) => `${s}=${status.slots[s].configured ? status.slots[s].modelId : 'unbound'}`).join(', ');
    lead = `Updated model routing (${boundCount}/4 capability slots active: ${summary}).`;
  } else if (action === 'delete_provider') {
    lead = 'Removed provider profile and unbound its dependent capability slots.';
  } else if (status.allSlotsConfigured) {
    lead = 'All 4 capability slots (`multimodal_ingest`, `fast_extract`, `deep_reasoning`, `embedding`) are configured and ready.';
  } else {
    const unbound = ALL_TASK_MODEL_SLOTS.filter((s) => !status.slots[s].configured);
    lead = `Model setup card opened (${4 - unbound.length}/4 slots bound; pending: ${unbound.map((s) => `\`${s}\``).join(', ')}).`;
  }

  return [
    lead,
    `**${status.complianceNotice.headline}**: ${status.complianceNotice.prohibitedChannelWarning}`,
    'Recommended compliant channels: Google AI Studio API Key (`gemini_api`), Vertex AI ADC (`vertex_adc`), Google Cloud Credits, local `codex login` session (`codex_cli` for `fast_extract` & `deep_reasoning`), or any OpenAI-compatible `baseURL` (`openai_compatible`).',
  ].join('\n\n');
}

export const modelOnboardingSkill: SkillModule<ModelOnboardingInput, ModelOnboardingOutput> = {
  name: 'model-onboarding',
  slot: 'none',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: ModelOnboardingInputSchema,
  outputSchema: ModelOnboardingOutputSchema,

  async run(rawInput: ModelOnboardingInput, ctx: SkillExecutionContext): Promise<ModelOnboardingOutput> {
    const startedAt = new Date();
    loadSkillMarkdown(SKILL_MD_PATH);

    const input = ModelOnboardingInputSchema.parse(normalizeRawOnboardingInput(rawInput));
    const action = inferOnboardingAction(input);
    const activeStage: StageId = input.stage ?? 'sources';
    ctx.emitStep?.('Inspecting 4-slot model routing & subscription compliance status…');

    let ok = true;
    let validationError: string | null = null;
    let testResult: TestProviderResponse | null = null;
    const manageable = isManageableModelRouter(ctx.modelRouter) ? ctx.modelRouter : null;

    const requireManageable = (op: string): ManageableModelRouter => {
      if (!manageable) throw new Error(`Active ModelRouter does not support ${op}.`);
      return manageable;
    };

    try {
      if (action === 'upsert_provider' && input.upsertProvider) {
        const up = input.upsertProvider;
        const router = requireManageable('upsertProviderProfile');
        ctx.emitStep?.(`Saving encrypted provider profile "${up.label}"…`);
        const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
        for (const slot of ALL_TASK_MODEL_SLOTS) {
          const val = up.bindSlots?.[slot];
          if (typeof val === 'string' && val.trim()) bindSlots[slot] = val.trim();
        }
        const upsertReq: UpsertProviderRequest = {
          ...(up.id ? { id: up.id } : {}),
          kind: up.kind,
          label: up.label,
          ...(up.baseUrl !== undefined ? { baseUrl: up.baseUrl } : {}),
          ...(up.apiKey !== undefined ? { apiKey: up.apiKey } : {}),
          ...(up.defaultModel !== undefined ? { defaultModel: up.defaultModel } : {}),
          extraConfig: resolveExtraConfig(up),
          ...(up.enabled !== null && up.enabled !== undefined ? { enabled: up.enabled } : {}),
          ...(Object.keys(bindSlots).length > 0 ? { bindSlots } : {}),
        };
        await router.upsertProviderProfile(upsertReq);
      } else if (action === 'update_bindings' && input.updateBindings) {
        const router = requireManageable('updateSlotBindings');
        ctx.emitStep?.('Validating and updating 4-slot task model bindings…');
        await router.updateSlotBindings({ bindings: input.updateBindings });
      } else if (action === 'delete_provider' && input.deleteProviderId) {
        const router = requireManageable('deleteProviderProfile');
        ctx.emitStep?.(`Removing provider profile "${input.deleteProviderId}"…`);
        await router.deleteProviderProfile(input.deleteProviderId);
      } else if (action === 'test_provider' && input.testProvider) {
        const tp = input.testProvider;
        const router = requireManageable('testProviderConnection');
        ctx.emitStep?.(`Testing connectivity for ${tp.kind}…`);
        testResult = await router.testProviderConnection({
          ...(tp.providerId ? { providerId: tp.providerId } : {}),
          kind: tp.kind,
          ...(tp.baseUrl ? { baseUrl: tp.baseUrl } : {}),
          ...(tp.apiKey ? { apiKey: tp.apiKey } : {}),
          ...(tp.modelId ? { modelId: tp.modelId } : {}),
          ...(tp.slot ? { slot: tp.slot } : {}),
          extraConfig: resolveExtraConfig(tp),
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
      text: buildAssistantOnboardingText({ action, status, missingSlot: input.missingSlot ?? null, testResult, validationError }),
      actions: [{ id: 'act-open-model-setup', label: 'Configure 4-Slot Models', actionType: 'open_model_setup', payload: 'open_model_setup' }],
      modelSetupCard: true,
    };

    const { projectId: validProjectId } = await resolveSafeSkillRunFks(ctx.db, { projectId: ctx.projectId });
    const persistedMsgId = validProjectId && input.persistMessage
      ? await persistAgentMessage(ctx.db, validProjectId, assistantMessage, { stage: activeStage })
      : null;

    await recordSkillRun(ctx.db, {
      id: `run-onboard-${crypto.randomUUID()}`,
      projectExists: Boolean(validProjectId),
      projectId: validProjectId,
      skillName: 'model-onboarding',
      slot: 'none',
      stage: activeStage,
      rawMessageId: persistedMsgId,
      status: ok ? 'succeeded' : 'failed',
      inputSummary: redactInputSummary(input),
      outputSummary: {
        ok, action, configured: status.configured, allSlotsConfigured: status.allSlotsConfigured,
        providerCount: status.providers.length, codexLoggedIn: codexStatus.loggedIn,
        ...(testResult ? { testOk: testResult.ok, testLatencyMs: testResult.latencyMs } : {}),
      },
      errorMessage: validationError,
      startedAt,
      skipFkCheck: true,
    });

    const workspace = validProjectId ? await hydrateWorkspaceState(ctx.db, validProjectId) : null;
    return { ok, action, status, codexStatus, testResult, validationError, assistantMessage, workspace };
  },
};

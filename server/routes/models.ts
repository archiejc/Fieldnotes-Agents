import { Router, type Request } from 'express';
import {
  ALL_TASK_MODEL_SLOTS,
  type ModelResetMode,
  type ParserServiceStatus,
  type ProviderAuthMode,
  type ProviderKind,
  type SlotBindingMode,
  type TaskModelSlot,
  type TestProviderResponse,
  type UpdateBindingsRequest,
  type UpsertProviderRequest,
} from '../../src/domain/apiTypes';
import { formatSafePrimitive, scrubSafeErrorMessage } from '../orchestrator/sidekickOrchestrator';
import { isPlainObject } from '../orchestrator/orchShared';
import { buildMultimodalPlanContext, computePlannedParserRoute } from '../parsers/ppStructureV3Parser';
import {
  InvalidSlotBindingError,
  isVirtualProviderId,
  type ManageableModelRouter,
  type TestProviderConnectionInput,
} from '../providers/modelRouter';
import { scrubSecretFromMessage } from '../providers/localDeployConfig';
import type { ParserStatusProbeOptions } from '../skills/types';
import { asyncHandler, HttpRequestError } from './projects';

const VALID_PROVIDER_KINDS: ReadonlySet<ProviderKind> = new Set([
  'gemini_api', 'vertex_adc', 'openai_compatible', 'codex_cli', 'antigravity_acp',
  'pi_cli', 'claude_cli', 'dsh_cli', 'local_deterministic',
]);
const VALID_AUTH_MODES: ReadonlySet<ProviderAuthMode> = new Set(['saved', 'anonymous', 'replace']);
const VALID_BINDING_MODES: ReadonlySet<SlotBindingMode> = new Set(['auto', 'explicit', 'disabled']);
const VALID_RESET_MODES: ReadonlySet<ModelResetMode> = new Set(['routing_only', 'full_local_reset']);
const CONTROL_OR_DEL_ASCII_RE = /[\x00-\x08\x0A-\x1F\x7F]/;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7E]/;
const INVALID_HEADER_NAME_RE = /[^!#$%&'*+\-.^_`|~0-9A-Za-z]/;
const INVALID_HEADER_VAL_RE = /[^ \t\x21-\x7E]/;
const FORBIDDEN_HEADER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function optApiKey(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== 'string') throw new HttpRequestError(400, 'INVALID_API_KEY', 'Provider API key must be a string or null.');
  if (CONTROL_OR_DEL_ASCII_RE.test(raw)) throw new HttpRequestError(400, 'INVALID_API_KEY', 'Provider API key must contain only printable ASCII characters.');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (NON_PRINTABLE_ASCII_RE.test(trimmed) || trimmed.startsWith('••••')) {
    throw new HttpRequestError(400, 'INVALID_API_KEY', 'Provider API key must contain only printable ASCII characters.');
  }
  return trimmed;
}

function optTimeoutSec(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(num) || num < 5 || num > 600) {
    throw new HttpRequestError(400, 'INVALID_TIMEOUT_SEC', 'Timeout must be a number between 5 and 600 seconds.');
  }
  return Math.round(num);
}

function optEnum<T extends string>(raw: unknown, allowed: ReadonlySet<T>, code: string, msg: string): T | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !allowed.has(raw as T)) throw new HttpRequestError(400, code, msg);
  return raw as T;
}

function optStr(raw: unknown, field: string, nullable = false, code = 'BAD_REQUEST'): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return nullable ? null : undefined;
  if (typeof raw !== 'string') throw new HttpRequestError(400, code, `Field "${field}" must be a string${nullable ? ' or null' : ''}.`, field);
  return raw;
}

function optBool(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw new HttpRequestError(400, 'BAD_REQUEST', `Field "${field}" must be a boolean.`, field);
  return raw;
}

function parseHeaders(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new HttpRequestError(400, 'INVALID_HEADERS', 'Field "extraConfig.headers" must be an object mapping valid HTTP header names to printable ASCII string values.');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_HEADER_NAMES.has(k)) throw new HttpRequestError(400, 'INVALID_HEADERS', 'Invalid HTTP header name in "extraConfig.headers".');
    if (!k || k.length > 256 || INVALID_HEADER_NAME_RE.test(k)) {
      throw new HttpRequestError(400, 'INVALID_HEADERS', `Invalid HTTP header name "${formatSafePrimitive(k)}" in "extraConfig.headers": must contain only RFC 9110 token ASCII characters.`);
    }
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw new HttpRequestError(400, 'INVALID_HEADERS', `Invalid HTTP header value for "${formatSafePrimitive(k)}": must be a printable ASCII string.`);
    if (v.length > 8192 || INVALID_HEADER_VAL_RE.test(v)) {
      throw new HttpRequestError(400, 'INVALID_HEADERS', `Invalid HTTP header value for "${formatSafePrimitive(k)}": must contain only printable ASCII characters without CR/LF.`);
    }
    out[k] = v;
  }
  return out;
}

function parseExtraConfig(body: Record<string, unknown>) {
  if (body.extraConfig !== undefined && body.extraConfig !== null && !isPlainObject(body.extraConfig)) {
    throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "extraConfig" must be a JSON object.');
  }
  const extra = isPlainObject(body.extraConfig) ? body.extraConfig : null;
  const timeoutSec = optTimeoutSec(body.timeoutSec !== undefined ? body.timeoutSec : extra?.timeoutSec);
  const extraConfig = extra || timeoutSec !== undefined
    ? {
        ...(extra
          ? {
              project: optStr(extra.project, 'extraConfig.project') as string | undefined,
              location: optStr(extra.location, 'extraConfig.location') as string | undefined,
              credentialsJson: optStr(extra.credentialsJson, 'extraConfig.credentialsJson', false, 'INVALID_CREDENTIALS_JSON') as string | undefined,
              headers: parseHeaders(extra.headers),
            }
          : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      }
    : undefined;
  return { timeoutSec, extraConfig };
}

async function runModelOp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    if (err instanceof InvalidSlotBindingError) throw new HttpRequestError(err.statusCode, err.code, err.message);
    throw err;
  }
}

function requireProviderId(req: Request): string {
  const id = String(req.params.providerId ?? '').trim();
  if (!id) throw new HttpRequestError(400, 'BAD_REQUEST', 'Provider ID is required.');
  return id;
}

export interface ModelsRouterDeps {
  modelRouter: ManageableModelRouter;
  getParserStatus?: (opts?: ParserStatusProbeOptions) => Promise<ParserServiceStatus>;
}

export function createModelsRouter(deps: ModelsRouterDeps): Router {
  const router = Router();
  const { modelRouter, getParserStatus } = deps;

  const handleStatus = asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const status = await runModelOp(() => modelRouter.getOnboardingStatus({ refresh }));
    let parserService = status.parserService;
    let parserProbeError = status.probeDiagnostics?.parserProbeError ?? null;
    const activeHarnessId = status.activeCliHarnessId ?? null;
    const recordedPref = parserService?.channels?.hostCliVision?.preferredHarness;
    const mismatch = parserService !== undefined && recordedPref !== undefined && recordedPref !== activeHarnessId;
    const mmSlot = status.slots.multimodal_ingest;
    const mmProv = mmSlot.providerId && !isVirtualProviderId(mmSlot.providerId) ? status.providers.find((p) => p.id === mmSlot.providerId) : undefined;
    const mmPlan =
      (typeof modelRouter.resolveMultimodalSlotPlan === 'function' ? await modelRouter.resolveMultimodalSlotPlan(mmSlot, status.providers) : undefined) ??
      buildMultimodalPlanContext({ configured: mmSlot.configured, providerLabel: mmSlot.providerLabel, baseUrl: mmProv?.baseUrl });

    if (getParserStatus && (!parserService || mismatch)) {
      try {
        const fresh = await getParserStatus({
          preferredCliHarnessId: activeHarnessId,
          multimodalConfigured: mmPlan.configured,
          multimodalProviderLabel: mmPlan.providerLabel,
          multimodalIsRemote: mmPlan.isRemote,
        });
        parserService = fresh;
        parserProbeError = fresh.probeError ?? null;
      } catch (err) {
        parserProbeError = scrubSecretFromMessage(err instanceof Error ? err.message : String(err));
        if (mismatch) parserService = undefined;
      }
    }
    if (parserService && (parserService.channels !== undefined || parserService.plannedRoute !== undefined)) {
      parserService = { ...parserService, plannedRoute: computePlannedParserRoute(parserService, mmPlan) };
    }
    const { parserService: _unused, ...rest } = status;
    res.status(200).json({
      ...rest,
      ...(parserService ? { parserService } : {}),
      ...(status.probeDiagnostics || parserProbeError
        ? {
            probeDiagnostics: {
              checkedAt: status.probeDiagnostics?.checkedAt ?? new Date().toISOString(),
              stale: status.probeDiagnostics?.stale ?? false,
              ...(status.probeDiagnostics ?? {}),
              parserProbeError,
            },
          }
        : {}),
    });
  });

  router.get('/models/status', handleStatus);
  router.get('/providers/status', handleStatus);

  router.get('/models/cli-status', asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const status = await runModelOp(() => modelRouter.getOnboardingStatus({ refresh }));
    const harnesses = status.cliHarnesses ?? (typeof modelRouter.getCliHarnessesStatus === 'function' ? await modelRouter.getCliHarnessesStatus({ refresh }) : []);
    res.status(200).json({ harnesses, activeHarnessId: status.activeCliHarnessId ?? null });
  }));
  router.get('/models/codex-status', asyncHandler(async (_req, res) => res.status(200).json(await runModelOp(() => modelRouter.getCodexCliStatus()))));
  router.get('/models/agy-status', asyncHandler(async (_req, res) => res.status(200).json(await runModelOp(() => modelRouter.getAntigravityAcpStatus()))));

  router.post('/models/providers', asyncHandler(async (req, res) => {
    if (!isPlainObject(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Provider profile request body must be a JSON object.');
    const kind = optEnum(req.body.kind, VALID_PROVIDER_KINDS, 'INVALID_PROVIDER_KIND', `Invalid provider kind "${formatSafePrimitive(req.body.kind)}".`);
    if (!kind) throw new HttpRequestError(400, 'INVALID_PROVIDER_KIND', `Invalid provider kind "${formatSafePrimitive(req.body.kind)}".`);

    const clearApiKeyOnly = optBool(req.body.clearApiKeyOnly, 'clearApiKeyOnly') === true;
    const saveAsDraft = optBool(req.body.saveAsDraft, 'saveAsDraft') === true;
    const createNew = optBool(req.body.createNew, 'createNew') === true;
    const enabled = optBool(req.body.enabled, 'enabled');
    if (!clearApiKeyOnly && typeof req.body.label !== 'string') {
      throw new HttpRequestError(400, 'INVALID_PROVIDER_LABEL', 'Provider "label" must be a non-empty string.');
    }

    if (req.body.bindSlots !== undefined && req.body.bindSlots !== null) {
      if (!isPlainObject(req.body.bindSlots)) throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', 'Field "bindSlots" must be an object mapping task slots to model IDs.');
      for (const [k, v] of Object.entries(req.body.bindSlots)) {
        if (!ALL_TASK_MODEL_SLOTS.includes(k as TaskModelSlot)) throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', `Unknown slot "${formatSafePrimitive(k)}" in "bindSlots".`);
        if (v !== undefined && v !== null && typeof v !== 'string') throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', `Field "bindSlots.${formatSafePrimitive(k)}" must be a string or null.`);
      }
    }

    let slotModes: Partial<Record<TaskModelSlot, SlotBindingMode>> | undefined;
    if (req.body.slotModes !== undefined && req.body.slotModes !== null) {
      if (!isPlainObject(req.body.slotModes)) throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', 'Field "slotModes" must be an object mapping task slots to binding modes.');
      slotModes = {};
      for (const [k, v] of Object.entries(req.body.slotModes)) {
        if (!ALL_TASK_MODEL_SLOTS.includes(k as TaskModelSlot)) throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', `Unknown slot "${formatSafePrimitive(k)}" in "slotModes".`);
        if (typeof v !== 'string' || !VALID_BINDING_MODES.has(v as SlotBindingMode)) throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', `Invalid slotModes.${formatSafePrimitive(k)}: expected "auto", "explicit", or "disabled".`);
        slotModes[k as TaskModelSlot] = v as SlotBindingMode;
      }
    }

    const authMode = optEnum(req.body.authMode, VALID_AUTH_MODES, 'INVALID_AUTH_MODE', `Invalid authMode "${formatSafePrimitive(req.body.authMode)}". Expected "saved", "anonymous", or "replace".`);
    const { timeoutSec, extraConfig } = parseExtraConfig(req.body);
    const payload: UpsertProviderRequest = {
      id: optStr(req.body.id, 'id') as string | undefined,
      kind,
      label: (optStr(req.body.label, 'label', false, 'INVALID_PROVIDER_LABEL') as string | undefined) ?? '',
      baseUrl: optStr(req.body.baseUrl, 'baseUrl', true),
      apiKey: optApiKey(req.body.apiKey),
      ...(authMode ? { authMode } : {}),
      ...(clearApiKeyOnly ? { clearApiKeyOnly: true } : {}),
      ...(saveAsDraft ? { saveAsDraft: true } : {}),
      ...(createNew ? { createNew: true } : {}),
      defaultModel: optStr(req.body.defaultModel, 'defaultModel', true),
      timeoutSec,
      extraConfig,
      enabled,
      bindSlots: isPlainObject(req.body.bindSlots) ? (req.body.bindSlots as Partial<Record<TaskModelSlot, string>>) : undefined,
      ...(slotModes ? { slotModes } : {}),
    };
    res.status(200).json(await runModelOp(() => modelRouter.upsertProviderProfile(payload, { requireVerification: true })));
  }));

  router.post('/models/providers/:providerId/draft/promote', asyncHandler(async (req, res) => {
    const id = requireProviderId(req);
    res.status(200).json(await runModelOp(() => modelRouter.promoteUnverifiedDraft(id, { requireVerification: true })));
  }));
  router.delete('/models/providers/:providerId/draft', asyncHandler(async (req, res) => {
    const id = requireProviderId(req);
    res.status(200).json(await runModelOp(() => modelRouter.discardUnverifiedDraft(id)));
  }));
  router.delete('/models/providers/:providerId/credential', asyncHandler(async (req, res) => {
    const id = requireProviderId(req);
    res.status(200).json(await runModelOp(() => modelRouter.clearProviderCredential(id)));
  }));
  router.delete('/models/providers/:providerId', asyncHandler(async (req, res) => {
    const id = requireProviderId(req);
    res.status(200).json(await runModelOp(() => modelRouter.deleteProviderProfileWithImpact(id)));
  }));

  router.post('/models/reset', asyncHandler(async (req, res) => {
    if (!isPlainObject(req.body) || typeof req.body.mode !== 'string' || !VALID_RESET_MODES.has(req.body.mode as ModelResetMode)) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "mode" must be "routing_only" or "full_local_reset".');
    }
    const mode = req.body.mode as ModelResetMode;
    res.status(200).json(await runModelOp(() => modelRouter.resetModels({ mode })));
  }));

  router.post('/models/bindings', asyncHandler(async (req, res) => {
    if (!isPlainObject(req.body) || !Array.isArray(req.body.bindings)) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Request body must contain a "bindings" array.');
    }
    const bindings: UpdateBindingsRequest['bindings'] = req.body.bindings.map((item) => {
      if (!isPlainObject(item) || typeof item.slot !== 'string' || !ALL_TASK_MODEL_SLOTS.includes(item.slot as TaskModelSlot)) {
        throw new HttpRequestError(400, 'INVALID_SLOT_BINDING', 'Each binding entry must be an object with a valid task model "slot".');
      }
      const providerId = optStr(item.providerId, 'providerId', true, 'INVALID_SLOT_BINDING') ?? null;
      const modelId = optStr(item.modelId, 'modelId', true, 'INVALID_SLOT_BINDING') ?? null;
      const mode = optEnum(item.mode, VALID_BINDING_MODES, 'INVALID_SLOT_BINDING', 'Each binding entry "mode" must be "auto", "explicit", or "disabled".');
      return { slot: item.slot as TaskModelSlot, providerId, modelId, ...(mode ? { mode } : {}) };
    });
    res.status(200).json(await runModelOp(() => modelRouter.updateSlotBindings({ bindings }, { requireVerification: true })));
  }));

  router.post('/models/test', asyncHandler(async (req, res) => {
    if (!isPlainObject(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Test provider request body must be a JSON object.');
    const providerId = optStr(req.body.providerId, 'providerId') as string | undefined;
    const kind = req.body.kind !== undefined
      ? optEnum(req.body.kind, VALID_PROVIDER_KINDS, 'INVALID_PROVIDER_KIND', `Invalid provider kind "${formatSafePrimitive(req.body.kind)}".`)
      : undefined;
    if (kind === undefined && !providerId?.trim()) {
      throw new HttpRequestError(400, 'INVALID_PROVIDER_KIND', 'Provider "kind" is required when "providerId" is omitted.');
    }
    const authMode = optEnum(req.body.authMode, VALID_AUTH_MODES, 'INVALID_AUTH_MODE', `Invalid authMode "${formatSafePrimitive(req.body.authMode)}". Expected "saved", "anonymous", or "replace".`);
    const exactModelRequired = optBool(req.body.exactModelRequired, 'exactModelRequired');
    const slot = optEnum(req.body.slot, new Set(ALL_TASK_MODEL_SLOTS), 'INVALID_SLOT_BINDING', `Invalid slot "${formatSafePrimitive(req.body.slot)}" in "slot".`);
    const apiKey = optApiKey(req.body.apiKey);
    const { timeoutSec, extraConfig } = parseExtraConfig(req.body);
    const input: TestProviderConnectionInput = {
      providerId,
      ...(kind !== undefined ? { kind } : {}),
      baseUrl: optStr(req.body.baseUrl, 'baseUrl', true),
      apiKey,
      ...(authMode ? { authMode } : {}),
      ...(exactModelRequired !== undefined ? { exactModelRequired } : {}),
      modelId: optStr(req.body.modelId, 'modelId', true),
      slot,
      timeoutSec,
      extraConfig,
    };
    const startMs = Date.now();
    try {
      res.status(200).json(await modelRouter.testProviderConnection(input));
    } catch (err: unknown) {
      if (err instanceof InvalidSlotBindingError) throw new HttpRequestError(err.statusCode, err.code, err.message);
      const clean = scrubSafeErrorMessage(scrubSecretFromMessage(err instanceof Error ? err.message : '', apiKey), 'Provider connectivity test failed.');
      const fallback: TestProviderResponse = { ok: false, latencyMs: Math.max(1, Date.now() - startMs), errorKind: 'unknown', error: clean, message: clean };
      res.status(200).json(fallback);
    }
  }));

  return router;
}

import { Router } from 'express';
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
import {
  formatSafePrimitive,
  scrubSafeErrorMessage,
} from '../orchestrator/sidekickOrchestrator';
import {
  buildMultimodalPlanContext,
  computePlannedParserRoute,
} from '../parsers/ppStructureV3Parser';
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
  'gemini_api',
  'vertex_adc',
  'openai_compatible',
  'codex_cli',
  'antigravity_acp',
  'pi_cli',
  'claude_cli',
  'dsh_cli',
  'local_deterministic',
]);

const VALID_AUTH_MODES: ReadonlySet<ProviderAuthMode> = new Set([
  'saved',
  'anonymous',
  'replace',
]);

const VALID_BINDING_MODES: ReadonlySet<SlotBindingMode> = new Set([
  'auto',
  'explicit',
  'disabled',
]);

const VALID_RESET_MODES: ReadonlySet<ModelResetMode> = new Set([
  'routing_only',
  'full_local_reset',
]);

const CONTROL_OR_DEL_ASCII_RE = /[\x00-\x08\x0A-\x1F\x7F]/;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7E]/;
const INVALID_HTTP_HEADER_NAME_CHAR_RE = /[^!#$%&'*+\-.^_`|~0-9A-Za-z]/;
const INVALID_HTTP_HEADER_VALUE_CHAR_RE = /[^ \t\x21-\x7E]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOptionalApiKey(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpRequestError(
      400,
      'INVALID_API_KEY',
      'Provider API key must be a string or null.',
    );
  }
  if (CONTROL_OR_DEL_ASCII_RE.test(raw)) {
    throw new HttpRequestError(
      400,
      'INVALID_API_KEY',
      'Provider API key must contain only printable ASCII characters.',
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (NON_PRINTABLE_ASCII_RE.test(trimmed) || trimmed.startsWith('••••')) {
    throw new HttpRequestError(
      400,
      'INVALID_API_KEY',
      'Provider API key must contain only printable ASCII characters.',
    );
  }
  return trimmed;
}

function validateOptionalTimeoutSec(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(num) || num < 5 || num > 600) {
    throw new HttpRequestError(
      400,
      'INVALID_TIMEOUT_SEC',
      'Timeout must be a number between 5 and 600 seconds.',
    );
  }
  return Math.round(num);
}

function validateOptionalAuthMode(raw: unknown): ProviderAuthMode | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !VALID_AUTH_MODES.has(raw as ProviderAuthMode)) {
    throw new HttpRequestError(
      400,
      'INVALID_AUTH_MODE',
      `Invalid authMode "${formatSafePrimitive(raw)}". Expected "saved", "anonymous", or "replace".`,
    );
  }
  return raw as ProviderAuthMode;
}

function validateOptionalNullableString(
  raw: unknown,
  fieldName: string,
  code = 'BAD_REQUEST',
): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpRequestError(
      400,
      code,
      `Field "${fieldName}" must be a string or null.`,
      fieldName,
    );
  }
  return raw;
}

function validateOptionalString(
  raw: unknown,
  fieldName: string,
  code = 'BAD_REQUEST',
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new HttpRequestError(
      400,
      code,
      `Field "${fieldName}" must be a string.`,
      fieldName,
    );
  }
  return raw;
}

function validateOptionalBoolean(
  raw: unknown,
  fieldName: string,
): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new HttpRequestError(
      400,
      'BAD_REQUEST',
      `Field "${fieldName}" must be a boolean.`,
      fieldName,
    );
  }
  return raw;
}

function validateOptionalSlot(raw: unknown, fieldName = 'slot'): TaskModelSlot | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !ALL_TASK_MODEL_SLOTS.includes(raw as TaskModelSlot)) {
    throw new HttpRequestError(
      400,
      'INVALID_SLOT_BINDING',
      `Invalid slot "${formatSafePrimitive(raw)}" in "${fieldName}".`,
      fieldName,
    );
  }
  return raw as TaskModelSlot;
}

function parseAndValidateExtraHeaders(
  rawHeaders: unknown,
): Record<string, string> | undefined {
  if (rawHeaders === undefined || rawHeaders === null) {
    return undefined;
  }
  if (!isPlainObject(rawHeaders)) {
    throw new HttpRequestError(
      400,
      'INVALID_HEADERS',
      'Field "extraConfig.headers" must be an object mapping valid HTTP header names to printable ASCII string values.',
    );
  }
  const validated: Record<string, string> = {};
  for (const [rawName, rawVal] of Object.entries(rawHeaders)) {
    if (
      rawName === '__proto__' ||
      rawName === 'constructor' ||
      rawName === 'prototype'
    ) {
      throw new HttpRequestError(
        400,
        'INVALID_HEADERS',
        'Invalid HTTP header name in "extraConfig.headers".',
      );
    }
    if (
      rawName.length === 0 ||
      rawName.length > 256 ||
      INVALID_HTTP_HEADER_NAME_CHAR_RE.test(rawName)
    ) {
      throw new HttpRequestError(
        400,
        'INVALID_HEADERS',
        `Invalid HTTP header name "${formatSafePrimitive(rawName)}" in "extraConfig.headers": must contain only RFC 9110 token ASCII characters.`,
      );
    }
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'string') {
      throw new HttpRequestError(
        400,
        'INVALID_HEADERS',
        `Invalid HTTP header value for "${formatSafePrimitive(rawName)}": must be a printable ASCII string.`,
      );
    }
    if (
      rawVal.length > 8192 ||
      INVALID_HTTP_HEADER_VALUE_CHAR_RE.test(rawVal)
    ) {
      throw new HttpRequestError(
        400,
        'INVALID_HEADERS',
        `Invalid HTTP header value for "${formatSafePrimitive(rawName)}": must contain only printable ASCII characters without CR/LF.`,
      );
    }
    validated[rawName] = rawVal;
  }
  return validated;
}

export interface ModelsRouterDeps {
  modelRouter: ManageableModelRouter;
  getParserStatus?: (opts?: ParserStatusProbeOptions) => Promise<ParserServiceStatus>;
}

export function createModelsRouter(deps: ModelsRouterDeps): Router {
  const router = Router();
  const { modelRouter, getParserStatus } = deps;

  const handleGetModelAndProviderStatus = asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    let status;
    try {
      status = await modelRouter.getOnboardingStatus({ refresh });
    } catch (err: unknown) {
      if (err instanceof InvalidSlotBindingError) {
        throw new HttpRequestError(err.statusCode, err.code, err.message);
      }
      throw err;
    }

    let parserService = status.parserService;
    let parserProbeError = status.probeDiagnostics?.parserProbeError ?? null;

    // hq#18: the parser snapshot must be derived from the SAME live inputs as this
    // response (active CLI incl. `null`, multimodal slot state). The router already
    // aligns its snapshot; this guard only repairs snapshots that record a different
    // input preference (e.g. a router stub). It compares the recorded INPUT, never
    // `selectedHarness`: a hard pin (`FIELDNOTES_VISION_CLI_HARNESS`) or an offline
    // soft fallback legitimately selects another CLI and must not trigger re-probing.
    const activeHarnessId = status.activeCliHarnessId ?? null;
    const recordedPreference = parserService?.channels?.hostCliVision?.preferredHarness;
    const snapshotMismatch =
      parserService !== undefined &&
      recordedPreference !== undefined &&
      recordedPreference !== activeHarnessId;

    const mmSlotForProbe = status.slots.multimodal_ingest;
    const mmProviderForProbe =
      mmSlotForProbe.providerId && !isVirtualProviderId(mmSlotForProbe.providerId)
        ? status.providers.find((p) => p.id === mmSlotForProbe.providerId)
        : undefined;
    // hq#18 R3 P2-1: ask the router to resolve the slot's REAL endpoint - including
    // `env:*` virtual fallback slots whose URL only exists in the environment - instead
    // of recomputing `isRemote` from a possibly missing provider URL, so both status
    // surfaces can never disagree about loopback vs remote. Because the returned plan is
    // the SAME metadata the router used to align `parserService` (incl. its
    // `plannedRoute`), the enrichment below can never overwrite a correct router-side
    // plan with a URL-less one. Stub routers without the method keep the local fallback.
    const mmPlan =
      (typeof modelRouter.resolveMultimodalSlotPlan === 'function'
        ? await modelRouter.resolveMultimodalSlotPlan(mmSlotForProbe, status.providers)
        : undefined) ??
      buildMultimodalPlanContext({
        configured: mmSlotForProbe.configured,
        providerLabel: mmSlotForProbe.providerLabel,
        baseUrl: mmProviderForProbe?.baseUrl,
      });

    // The router hands over a snapshot that was freshly aligned in THIS call (also for
    // `refresh=1`), so the route only probes when none exists or its input is wrong -
    // never a second time for the same round. No CLI list from `status` is forwarded: it
    // may predate a binding change that happened while this request was in flight.
    if (getParserStatus && (!parserService || snapshotMismatch)) {
      try {
        const freshParser = await getParserStatus({
          preferredCliHarnessId: activeHarnessId,
          multimodalConfigured: mmPlan.configured,
          multimodalProviderLabel: mmPlan.providerLabel,
          multimodalIsRemote: mmPlan.isRemote,
        });
        parserService = freshParser;
        parserProbeError = freshParser.probeError ?? null;
      } catch (err) {
        parserProbeError = scrubSecretFromMessage(
          err instanceof Error ? err.message : String(err),
        );
        if (snapshotMismatch) {
          // Never keep announcing a vision channel derived for another CLI.
          parserService = undefined;
        }
      }
    }

    if (
      parserService &&
      (parserService.channels !== undefined || parserService.plannedRoute !== undefined)
    ) {
      parserService = {
        ...parserService,
        plannedRoute: computePlannedParserRoute(parserService, mmPlan),
      };
    }

    // The original `status.parserService` must not leak back through the spread when the
    // route decided to revoke or replace it.
    const { parserService: _routerParserService, ...statusWithoutParser } = status;
    const enriched = {
      ...statusWithoutParser,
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
    };
    res.status(200).json(enriched);
  });

  router.get('/models/status', handleGetModelAndProviderStatus);
  router.get('/providers/status', handleGetModelAndProviderStatus);

  router.get(
    '/models/cli-status',
    asyncHandler(async (req, res) => {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      try {
        const status = await modelRouter.getOnboardingStatus({ refresh });
        const harnesses =
          status.cliHarnesses ??
          (typeof modelRouter.getCliHarnessesStatus === 'function'
            ? await modelRouter.getCliHarnessesStatus({ refresh })
            : []);
        const activeHarnessId = status.activeCliHarnessId ?? null;
        res.status(200).json({
          harnesses,
          activeHarnessId,
        });
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.get(
    '/models/codex-status',
    asyncHandler(async (_req, res) => {
      try {
        const codexStatus = await modelRouter.getCodexCliStatus();
        res.status(200).json(codexStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.get(
    '/models/agy-status',
    asyncHandler(async (_req, res) => {
      try {
        const agyStatus = await modelRouter.getAntigravityAcpStatus();
        res.status(200).json(agyStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.post(
    '/models/providers',
    asyncHandler(async (req, res) => {
      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Provider profile request body must be a JSON object.',
        );
      }

      const rawKind = req.body.kind;
      if (
        typeof rawKind !== 'string' ||
        !VALID_PROVIDER_KINDS.has(rawKind as ProviderKind)
      ) {
        throw new HttpRequestError(
          400,
          'INVALID_PROVIDER_KIND',
          `Invalid provider kind "${formatSafePrimitive(rawKind)}".`,
        );
      }

      const clearApiKeyOnly = validateOptionalBoolean(
        req.body.clearApiKeyOnly,
        'clearApiKeyOnly',
      ) === true;
      const saveAsDraft = validateOptionalBoolean(req.body.saveAsDraft, 'saveAsDraft') === true;
      const createNew = validateOptionalBoolean(req.body.createNew, 'createNew') === true;
      const validatedEnabled = validateOptionalBoolean(req.body.enabled, 'enabled');

      if (!clearApiKeyOnly && typeof req.body.label !== 'string') {
        throw new HttpRequestError(
          400,
          'INVALID_PROVIDER_LABEL',
          'Provider "label" must be a non-empty string.',
        );
      }
      const validatedLabel =
        validateOptionalString(req.body.label, 'label', 'INVALID_PROVIDER_LABEL') ?? '';

      const validatedId = validateOptionalString(req.body.id, 'id');
      const validatedBaseUrl = validateOptionalNullableString(req.body.baseUrl, 'baseUrl');
      const validatedDefaultModel = validateOptionalNullableString(
        req.body.defaultModel,
        'defaultModel',
      );
      const validatedAuthMode = validateOptionalAuthMode(req.body.authMode);

      if (req.body.bindSlots !== undefined && req.body.bindSlots !== null) {
        if (!isPlainObject(req.body.bindSlots)) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Field "bindSlots" must be an object mapping task slots to model IDs.',
          );
        }
        for (const [slotKey, modelVal] of Object.entries(req.body.bindSlots)) {
          if (!ALL_TASK_MODEL_SLOTS.includes(slotKey as TaskModelSlot)) {
            throw new HttpRequestError(
              400,
              'INVALID_SLOT_BINDING',
              `Unknown slot "${formatSafePrimitive(slotKey)}" in "bindSlots".`,
            );
          }
          if (
            modelVal !== undefined &&
            modelVal !== null &&
            typeof modelVal !== 'string'
          ) {
            throw new HttpRequestError(
              400,
              'INVALID_SLOT_BINDING',
              `Field "bindSlots.${formatSafePrimitive(slotKey)}" must be a string or null.`,
            );
          }
        }
      }

      let validatedSlotModes: Partial<Record<TaskModelSlot, SlotBindingMode>> | undefined;
      if (req.body.slotModes !== undefined && req.body.slotModes !== null) {
        if (!isPlainObject(req.body.slotModes)) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Field "slotModes" must be an object mapping task slots to binding modes.',
          );
        }
        validatedSlotModes = {};
        for (const [slotKey, modeVal] of Object.entries(req.body.slotModes)) {
          if (!ALL_TASK_MODEL_SLOTS.includes(slotKey as TaskModelSlot)) {
            throw new HttpRequestError(
              400,
              'INVALID_SLOT_BINDING',
              `Unknown slot "${formatSafePrimitive(slotKey)}" in "slotModes".`,
            );
          }
          if (typeof modeVal !== 'string' || !VALID_BINDING_MODES.has(modeVal as SlotBindingMode)) {
            throw new HttpRequestError(
              400,
              'INVALID_SLOT_BINDING',
              `Invalid slotModes.${formatSafePrimitive(slotKey)}: expected "auto", "explicit", or "disabled".`,
            );
          }
          validatedSlotModes[slotKey as TaskModelSlot] = modeVal as SlotBindingMode;
        }
      }

      const validatedApiKey = validateOptionalApiKey(req.body.apiKey);
      if (
        req.body.extraConfig !== undefined &&
        req.body.extraConfig !== null &&
        !isPlainObject(req.body.extraConfig)
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Field "extraConfig" must be a JSON object.',
        );
      }
      const validatedHeaders = isPlainObject(req.body.extraConfig)
        ? parseAndValidateExtraHeaders(req.body.extraConfig.headers)
        : undefined;
      const validatedExtraProject = isPlainObject(req.body.extraConfig)
        ? validateOptionalString(req.body.extraConfig.project, 'extraConfig.project')
        : undefined;
      const validatedExtraLocation = isPlainObject(req.body.extraConfig)
        ? validateOptionalString(req.body.extraConfig.location, 'extraConfig.location')
        : undefined;
      const validatedExtraCredentialsJson = isPlainObject(req.body.extraConfig)
        ? validateOptionalString(
            req.body.extraConfig.credentialsJson,
            'extraConfig.credentialsJson',
            'INVALID_CREDENTIALS_JSON',
          )
        : undefined;
      const validatedTimeoutSec = validateOptionalTimeoutSec(
        req.body.timeoutSec !== undefined
          ? req.body.timeoutSec
          : isPlainObject(req.body.extraConfig)
            ? req.body.extraConfig.timeoutSec
            : undefined,
      );

      try {
        const payload: UpsertProviderRequest = {
          id: validatedId,
          kind: rawKind as ProviderKind,
          label: validatedLabel,
          baseUrl: validatedBaseUrl,
          apiKey: validatedApiKey,
          ...(validatedAuthMode ? { authMode: validatedAuthMode } : {}),
          ...(clearApiKeyOnly ? { clearApiKeyOnly: true } : {}),
          ...(saveAsDraft ? { saveAsDraft: true } : {}),
          ...(createNew ? { createNew: true } : {}),
          defaultModel: validatedDefaultModel,
          timeoutSec: validatedTimeoutSec,
          extraConfig:
            isPlainObject(req.body.extraConfig) || validatedTimeoutSec !== undefined
              ? {
                  ...(isPlainObject(req.body.extraConfig)
                    ? {
                        project: validatedExtraProject,
                        location: validatedExtraLocation,
                        credentialsJson: validatedExtraCredentialsJson,
                        headers: validatedHeaders,
                      }
                    : {}),
                  ...(validatedTimeoutSec !== undefined
                    ? { timeoutSec: validatedTimeoutSec }
                    : {}),
                }
              : undefined,
          enabled: validatedEnabled,
          bindSlots: isPlainObject(req.body.bindSlots)
            ? (req.body.bindSlots as Partial<Record<TaskModelSlot, string>>)
            : undefined,
          ...(validatedSlotModes ? { slotModes: validatedSlotModes } : {}),
        };

        const updatedStatus = await modelRouter.upsertProviderProfile(payload, {
          requireVerification: true,
        });
        res.status(200).json(updatedStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.post(
    '/models/providers/:providerId/draft/promote',
    asyncHandler(async (req, res) => {
      const providerId = String(req.params.providerId ?? '').trim();
      if (!providerId) {
        throw new HttpRequestError(400, 'BAD_REQUEST', 'Provider ID is required.');
      }
      try {
        const updatedStatus = await modelRouter.promoteUnverifiedDraft(providerId, {
          requireVerification: true,
        });
        res.status(200).json(updatedStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.delete(
    '/models/providers/:providerId/draft',
    asyncHandler(async (req, res) => {
      const providerId = String(req.params.providerId ?? '').trim();
      if (!providerId) {
        throw new HttpRequestError(400, 'BAD_REQUEST', 'Provider ID is required.');
      }
      try {
        const updatedStatus = await modelRouter.discardUnverifiedDraft(providerId);
        res.status(200).json(updatedStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.delete(
    '/models/providers/:providerId/credential',
    asyncHandler(async (req, res) => {
      const providerId = String(req.params.providerId ?? '').trim();
      if (!providerId) {
        throw new HttpRequestError(400, 'BAD_REQUEST', 'Provider ID is required.');
      }
      try {
        const updatedStatus = await modelRouter.clearProviderCredential(providerId);
        res.status(200).json(updatedStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.delete(
    '/models/providers/:providerId',
    asyncHandler(async (req, res) => {
      const providerId = String(req.params.providerId ?? '').trim();
      if (!providerId) {
        throw new HttpRequestError(400, 'BAD_REQUEST', 'Provider ID is required.');
      }
      try {
        const deleted = await modelRouter.deleteProviderProfileWithImpact(providerId);
        res.status(200).json(deleted);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.post(
    '/models/reset',
    asyncHandler(async (req, res) => {
      if (!isPlainObject(req.body) || typeof req.body.mode !== 'string' || !VALID_RESET_MODES.has(req.body.mode as ModelResetMode)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Field "mode" must be "routing_only" or "full_local_reset".',
        );
      }
      try {
        const result = await modelRouter.resetModels({
          mode: req.body.mode as ModelResetMode,
        });
        res.status(200).json(result);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.post(
    '/models/bindings',
    asyncHandler(async (req, res) => {
      if (!isPlainObject(req.body) || !Array.isArray(req.body.bindings)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Request body must contain a "bindings" array.',
        );
      }

      const normalizedBindings: UpdateBindingsRequest['bindings'] = [];
      for (const item of req.body.bindings) {
        if (
          !isPlainObject(item) ||
          typeof item.slot !== 'string' ||
          !ALL_TASK_MODEL_SLOTS.includes(item.slot as TaskModelSlot)
        ) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Each binding entry must be an object with a valid task model "slot".',
          );
        }
        if (
          item.providerId !== undefined &&
          item.providerId !== null &&
          typeof item.providerId !== 'string'
        ) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Each binding entry "providerId" must be a string or null.',
          );
        }
        if (
          item.modelId !== undefined &&
          item.modelId !== null &&
          typeof item.modelId !== 'string'
        ) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Each binding entry "modelId" must be a string or null.',
          );
        }
        if (
          item.mode !== undefined &&
          item.mode !== null &&
          (typeof item.mode !== 'string' || !VALID_BINDING_MODES.has(item.mode as SlotBindingMode))
        ) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Each binding entry "mode" must be "auto", "explicit", or "disabled".',
          );
        }
        normalizedBindings.push({
          slot: item.slot as TaskModelSlot,
          providerId:
            item.providerId === null || item.providerId === undefined
              ? null
              : item.providerId,
          modelId:
            item.modelId === null || item.modelId === undefined
              ? null
              : item.modelId,
          ...(typeof item.mode === 'string'
            ? { mode: item.mode as SlotBindingMode }
            : {}),
        });
      }

      try {
        const updatedStatus = await modelRouter.updateSlotBindings(
          { bindings: normalizedBindings },
          { requireVerification: true },
        );
        res.status(200).json(updatedStatus);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  router.post(
    '/models/test',
    asyncHandler(async (req, res) => {
      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Test provider request body must be a JSON object.',
        );
      }

      const validatedTestProviderId = validateOptionalString(
        req.body.providerId,
        'providerId',
      );
      if (
        req.body.kind !== undefined &&
        (typeof req.body.kind !== 'string' ||
          !VALID_PROVIDER_KINDS.has(req.body.kind as ProviderKind))
      ) {
        throw new HttpRequestError(
          400,
          'INVALID_PROVIDER_KIND',
          `Invalid provider kind "${formatSafePrimitive(req.body.kind)}".`,
        );
      }
      if (req.body.kind === undefined && !validatedTestProviderId?.trim()) {
        throw new HttpRequestError(
          400,
          'INVALID_PROVIDER_KIND',
          'Provider "kind" is required when "providerId" is omitted.',
        );
      }

      const validatedTestAuthMode = validateOptionalAuthMode(req.body.authMode);
      const validatedExactModelRequired = validateOptionalBoolean(
        req.body.exactModelRequired,
        'exactModelRequired',
      );
      const validatedTestBaseUrl = validateOptionalNullableString(
        req.body.baseUrl,
        'baseUrl',
      );
      const validatedTestModelId = validateOptionalNullableString(
        req.body.modelId,
        'modelId',
      );
      const validatedTestSlot = validateOptionalSlot(req.body.slot, 'slot');

      const validatedTestApiKey = validateOptionalApiKey(req.body.apiKey);
      if (
        req.body.extraConfig !== undefined &&
        req.body.extraConfig !== null &&
        !isPlainObject(req.body.extraConfig)
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Field "extraConfig" must be a JSON object.',
        );
      }
      const validatedTestHeaders = isPlainObject(req.body.extraConfig)
        ? parseAndValidateExtraHeaders(req.body.extraConfig.headers)
        : undefined;
      const validatedTestProject = isPlainObject(req.body.extraConfig)
        ? validateOptionalString(req.body.extraConfig.project, 'extraConfig.project')
        : undefined;
      const validatedTestLocation = isPlainObject(req.body.extraConfig)
        ? validateOptionalString(req.body.extraConfig.location, 'extraConfig.location')
        : undefined;
      const validatedTestCredentialsJson = isPlainObject(req.body.extraConfig)
        ? validateOptionalString(
            req.body.extraConfig.credentialsJson,
            'extraConfig.credentialsJson',
            'INVALID_CREDENTIALS_JSON',
          )
        : undefined;
      const validatedTestTimeoutSec = validateOptionalTimeoutSec(
        req.body.timeoutSec !== undefined
          ? req.body.timeoutSec
          : isPlainObject(req.body.extraConfig)
            ? req.body.extraConfig.timeoutSec
            : undefined,
      );

      const startMs = Date.now();
      try {
        const input: TestProviderConnectionInput = {
          providerId: validatedTestProviderId,
          ...(req.body.kind !== undefined
            ? { kind: req.body.kind as ProviderKind }
            : {}),
          baseUrl: validatedTestBaseUrl,
          apiKey: validatedTestApiKey,
          ...(validatedTestAuthMode ? { authMode: validatedTestAuthMode } : {}),
          ...(validatedExactModelRequired !== undefined
            ? { exactModelRequired: validatedExactModelRequired }
            : {}),
          modelId: validatedTestModelId,
          slot: validatedTestSlot,
          timeoutSec: validatedTestTimeoutSec,
          extraConfig:
            isPlainObject(req.body.extraConfig) || validatedTestTimeoutSec !== undefined
              ? {
                  ...(isPlainObject(req.body.extraConfig)
                    ? {
                        project: validatedTestProject,
                        location: validatedTestLocation,
                        credentialsJson: validatedTestCredentialsJson,
                        headers: validatedTestHeaders,
                      }
                    : {}),
                  ...(validatedTestTimeoutSec !== undefined
                    ? { timeoutSec: validatedTestTimeoutSec }
                    : {}),
                }
              : undefined,
        };

        const result = await modelRouter.testProviderConnection(input);
        res.status(200).json(result);
      } catch (err: unknown) {
        if (err instanceof InvalidSlotBindingError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        const rawErrMsg = scrubSecretFromMessage(
          err instanceof Error ? err.message : '',
          validatedTestApiKey,
        );
        const fallback: TestProviderResponse = {
          ok: false,
          latencyMs: Math.max(1, Date.now() - startMs),
          errorKind: 'unknown',
          error: scrubSafeErrorMessage(rawErrMsg, 'Provider connectivity test failed.'),
          message: scrubSafeErrorMessage(
            rawErrMsg,
            'Provider connectivity test failed.',
          ),
        };
        res.status(200).json(fallback);
      }
    }),
  );

  return router;
}

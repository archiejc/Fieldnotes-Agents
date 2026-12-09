import { Router } from 'express';
import type {
  ParserServiceStatus,
  ProviderKind,
  TaskModelSlot,
  TestProviderResponse,
  UpdateBindingsRequest,
  UpsertProviderRequest,
} from '../../src/domain/apiTypes';
import {
  formatSafePrimitive,
  scrubSafeErrorMessage,
} from '../orchestrator/sidekickOrchestrator';
import {
  InvalidSlotBindingError,
  type ManageableModelRouter,
  type TestProviderConnectionInput,
} from '../providers/modelRouter';
import { scrubSecretFromMessage } from '../providers/localDeployConfig';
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
  getParserStatus?: () => Promise<ParserServiceStatus>;
}

export function createModelsRouter(deps: ModelsRouterDeps): Router {
  const router = Router();
  const { modelRouter, getParserStatus } = deps;

  const handleGetModelAndProviderStatus = asyncHandler(async (_req, res) => {
    const [status, parserService] = await Promise.all([
      modelRouter.getOnboardingStatus(),
      getParserStatus
        ? getParserStatus().catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    const enriched = parserService
      ? { ...status, parserService }
      : status;
    res.status(200).json(enriched);
  });

  router.get('/models/status', handleGetModelAndProviderStatus);
  router.get('/providers/status', handleGetModelAndProviderStatus);

  router.get(
    '/models/cli-status',
    asyncHandler(async (_req, res) => {
      const status = await modelRouter.getOnboardingStatus();
      const harnesses =
        status.cliHarnesses ??
        (typeof modelRouter.getCliHarnessesStatus === 'function'
          ? await modelRouter.getCliHarnessesStatus()
          : []);
      const activeHarnessId = status.activeCliHarnessId ?? null;
      res.status(200).json({
        harnesses,
        activeHarnessId,
      });
    }),
  );

  router.get(
    '/models/codex-status',
    asyncHandler(async (_req, res) => {
      const codexStatus = await modelRouter.getCodexCliStatus();
      res.status(200).json(codexStatus);
    }),
  );

  router.get(
    '/models/agy-status',
    asyncHandler(async (_req, res) => {
      const agyStatus = await modelRouter.getAntigravityAcpStatus();
      res.status(200).json(agyStatus);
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

      if (typeof req.body.label !== 'string') {
        throw new HttpRequestError(
          400,
          'INVALID_PROVIDER_LABEL',
          'Provider "label" must be a non-empty string.',
        );
      }

      if (req.body.bindSlots !== undefined && req.body.bindSlots !== null) {
        if (!isPlainObject(req.body.bindSlots)) {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Field "bindSlots" must be an object mapping task slots to model IDs.',
          );
        }
        for (const [slotKey, modelVal] of Object.entries(req.body.bindSlots)) {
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
      const validatedTimeoutSec = validateOptionalTimeoutSec(
        req.body.timeoutSec !== undefined
          ? req.body.timeoutSec
          : isPlainObject(req.body.extraConfig)
            ? req.body.extraConfig.timeoutSec
            : undefined,
      );

      try {
        const payload: UpsertProviderRequest = {
          id: typeof req.body.id === 'string' ? req.body.id : undefined,
          kind: rawKind as ProviderKind,
          label: req.body.label,
          baseUrl:
            req.body.baseUrl === null
              ? null
              : typeof req.body.baseUrl === 'string'
                ? req.body.baseUrl
                : undefined,
          apiKey: validatedApiKey,
          defaultModel:
            req.body.defaultModel === null
              ? null
              : typeof req.body.defaultModel === 'string'
                ? req.body.defaultModel
                : undefined,
          timeoutSec: validatedTimeoutSec,
          extraConfig:
            isPlainObject(req.body.extraConfig) || validatedTimeoutSec !== undefined
              ? {
                  ...(isPlainObject(req.body.extraConfig)
                    ? {
                        project:
                          typeof req.body.extraConfig.project === 'string'
                            ? req.body.extraConfig.project
                            : undefined,
                        location:
                          typeof req.body.extraConfig.location === 'string'
                            ? req.body.extraConfig.location
                            : undefined,
                        credentialsJson:
                          typeof req.body.extraConfig.credentialsJson === 'string'
                            ? req.body.extraConfig.credentialsJson
                            : undefined,
                        headers: validatedHeaders,
                      }
                    : {}),
                  ...(validatedTimeoutSec !== undefined
                    ? { timeoutSec: validatedTimeoutSec }
                    : {}),
                }
              : undefined,
          enabled:
            typeof req.body.enabled === 'boolean' ? req.body.enabled : undefined,
          bindSlots: isPlainObject(req.body.bindSlots)
            ? (req.body.bindSlots as Partial<Record<TaskModelSlot, string>>)
            : undefined,
        };

        const updatedStatus = await modelRouter.upsertProviderProfile(payload);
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
        if (!isPlainObject(item) || typeof item.slot !== 'string') {
          throw new HttpRequestError(
            400,
            'INVALID_SLOT_BINDING',
            'Each binding entry must be an object with a string "slot".',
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
        });
      }

      try {
        const updatedStatus = await modelRouter.updateSlotBindings({
          bindings: normalizedBindings,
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
    '/models/test',
    asyncHandler(async (req, res) => {
      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Test provider request body must be a JSON object.',
        );
      }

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
          providerId:
            typeof req.body.providerId === 'string'
              ? req.body.providerId
              : undefined,
          kind: (req.body.kind as ProviderKind) ?? 'openai_compatible',
          baseUrl:
            req.body.baseUrl === null
              ? null
              : typeof req.body.baseUrl === 'string'
                ? req.body.baseUrl
                : undefined,
          apiKey: validatedTestApiKey,
          modelId:
            req.body.modelId === null
              ? null
              : typeof req.body.modelId === 'string'
                ? req.body.modelId
                : undefined,
          slot:
            typeof req.body.slot === 'string'
              ? (req.body.slot as TaskModelSlot)
              : undefined,
          timeoutSec: validatedTestTimeoutSec,
          extraConfig:
            isPlainObject(req.body.extraConfig) || validatedTestTimeoutSec !== undefined
              ? {
                  ...(isPlainObject(req.body.extraConfig)
                    ? {
                        project:
                          typeof req.body.extraConfig.project === 'string'
                            ? req.body.extraConfig.project
                            : undefined,
                        location:
                          typeof req.body.extraConfig.location === 'string'
                            ? req.body.extraConfig.location
                            : undefined,
                        credentialsJson:
                          typeof req.body.extraConfig.credentialsJson === 'string'
                            ? req.body.extraConfig.credentialsJson
                            : undefined,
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
        const rawErrMsg = scrubSecretFromMessage(
          err instanceof Error ? err.message : '',
          validatedTestApiKey,
        );
        const fallback: TestProviderResponse = {
          ok: false,
          latencyMs: Math.max(1, Date.now() - startMs),
          errorKind: 'unknown',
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
